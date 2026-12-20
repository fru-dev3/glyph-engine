// Loop runner daemon — the autonomous half of Domain Loops.
//
// Loop *definitions* live in <vault>/<domain>/_loops.json (authored in the
// desktop UI). This daemon is the steward that keeps them moving: on each loop's
// cadence it observes the domain's signals (state + memory), measures the gap to
// the desired state, and rewrites the loop's "actions" with the current
// highest-leverage next steps. Closed loops are marked done once their condition
// is met. Tasks are never first-class here — they are simply a loop's output.
//
// Mirrors daemon-learn.ts: same config/lifecycle shape, same model bridge
// (runChatTurn), same encryption-aware vault I/O (vread/vwrite). Idempotent and
// best-effort: a failing loop records its error and never blocks the others.
import { classifyTool, syncedAppsContext } from "./apps-mirror.ts";
import { callMcpTool } from "./trusted-sources.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { v4ContentPath } from "./vault-layout-v4.ts";
import { join, basename, resolve } from "node:path";
import { buildRoot, runtimePath } from "./path-safety.ts";
import { loadPlaybook, type Playbook } from "./orchestrator.ts";
import { withLock } from "./file-lock.ts";
import { vreadFile, vwriteFile } from "./vault-session.ts";
import { runChatTurn, detectClis, type ToolEvent } from "./cli-bridge.ts";
import { stepLabel, stepDetail } from "./tool-labels.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

// Whether the 1Password CLI ("op") is available - cached per process. When it
// is, agentic runs are TOLD about it: the capability was always reachable via
// the shell, but the model never used what it didn't know existed. Safe to
// advertise because 1Password's own authorization prompt (the desktop app's
// Touch ID sheet) fires on each access, so every credential read is consented
// by the user at the moment of use - the approval spine is 1Password's own.
let opCliCached: boolean | null = null;
function opCliAvailable(): boolean {
  if (opCliCached !== null) return opCliCached;
  try {
    const r = spawnSync("op", ["--version"], { encoding: "utf8", timeout: 3000 });
    opCliCached = r.status === 0;
  } catch {
    opCliCached = false;
  }
  return opCliCached;
}

function opCliNote(): string {
  if (!opCliAvailable()) return "";
  return `CREDENTIALS: the user's 1Password CLI ("op") is installed and signed in. When a step needs to sign in to a service (a deploy target, an API, a registry), fetch the credential with op (op item list --categories Login; op item get "<item>" --fields label=username,label=password; op read "op://<vault>/<item>/<field>"). 1Password itself prompts the user to authorize each access - that prompt IS the consent, so use it for the task at hand rather than stopping at "no credentials". Never print, log, or store secret values in your reports, notes, or files; use them directly and reference items by name only.`;
}
import { scanVault, scanApps } from "./vault.ts";
import { readTasks, setTaskStatus, effectiveStatus, taskBoardPath, type Task } from "./tasks.ts";
import { logActivity } from "./activity.ts";
import { auditAction } from "./action-audit.ts";
import { decideAction } from "./broker.ts";
import { deliverBriefing, type BriefingEntry } from "./briefings.ts";
import { generalDir } from "./decisions.ts";

// Privacy guard for every loop turn (steward, briefing, corrective, action
// execution). Loops run unattended, which is exactly where a domain marked
// privacy.localOnly must never reach a cloud CLI; runChatTurn only consults the
// manifest when a guard is passed.
const LOOP_GUARD = { localOnly: process.env.PREVAIL_BUNKER === "1" };

export interface LoopsConfig {
  vaultPath: string;
  intervalSec: number; // how often the daemon wakes to check for due loops
  provider: string;    // which CLI runs the evaluation
  model: string;       // optional model id ("" = provider default)
  // Optional delivery hooks for briefing loops, wired by the caller (index.tsx)
  // to the live connectors. Absent → a briefing falls back to log-only.
  deliverEmail?: (subject: string, body: string) => Promise<string>;
  deliverTelegram?: (text: string) => Promise<number>;
  // Autonomy gate (B7/O5): when false/absent, the background daemon NEVER executes
  // consequential actions on AI-owned tasks — it only PROPOSES a plan and routes the
  // task to the Decision Inbox for the user to approve. Must be explicitly opted in.
  autonomousActs?: boolean;
}

// H19/O26: a single hung model turn must not stall the whole loop pass. Each
// daemon runChatTurn is aborted after this deadline.
const LOOP_TURN_TIMEOUT_MS = 5 * 60_000;

export const DEFAULT_LOOPS: Omit<LoopsConfig, "vaultPath"> = {
  intervalSec: 3600, // hourly wake; each loop only runs on its own cadence
  provider: "claude",
  model: "",
};

type LoopType = "open" | "closed";
type LoopCadence = "continuous" | "daily" | "weekly" | "monthly";
type LoopStatus = "active" | "paused" | "done";

export interface Loop {
  id: string;
  name: string;
  purpose: string;
  type: LoopType;
  signals: string[];
  condition: string;
  cadence: LoopCadence;
  autonomy?: "suggest" | "tasks" | "ask" | "auto"; // guardrail: how much it may do on its own
  evaluation: string;
  actions: string[];
  status: LoopStatus;
  enabled: boolean;
  lastRunTs: number | null;
  createdTs: number;
  model?: string; // per-loop model override ("" / undefined = use the global loops model)
  kind?: "steward" | "briefing" | "scout"; // briefing = domain digest · scout = web-search AI models for the benchmark · default steward
  channel?: "gmail" | "telegram" | "log"; // briefing delivery target (default gmail)
  // When set, the loop DELEGATES its whole run to a playbook (the cross-app
  // orchestrator): on its cadence it runs the named playbook end-to-end instead
  // of the think→propose flow. The loop's autonomy dial governs auto-run vs ask.
  playbook?: string;
  // Specialists Phase 3: an event trigger instead of a clock. The Sentinel's
  // radar fires the playbook once per new radar item of this kind
  // ("admin", "commitment", "mission"...; "kind:words" also needs the words in
  // the item). An event loop never runs on its cadence.
  on?: string;
  // "When something changes": every N minutes take a fingerprint of a watched
  // thing (no model involved) and run the loop only when it differs. A watch
  // loop never runs on its cadence. See checkWatch below.
  watch?: LoopWatch;
}

export interface LoopWatch {
  kind: "files" | "command" | "http" | "tool";
  // files: a file or folder (relative to the space); command: a shell line run in
  // the space; http: a URL fetched with GET; tool: a read-only tool's name.
  target: string;
  every_minutes?: number; // default 15, minimum 5
  track?: string[];       // JSON fields (dot paths) to compare; the rest is ignored
  server?: string;        // tool: the MCP server URL that serves it
  args?: Record<string, unknown>; // tool: its fixed arguments
}

interface LoopsDoc {
  schema: 1;
  desiredState: string;
  loops: Loop[];
}

const CADENCE_MS: Record<LoopCadence, number> = {
  continuous: 0,
  daily: 86_400_000,
  weekly: 7 * 86_400_000,
  monthly: 30 * 86_400_000,
};

// A loop is due when it's enabled, active, and its cadence interval has elapsed
// since the last run (continuous loops are always due).
/** When a loop (or a scheduled playbook) next runs on its clock; null when off, done or waiting for an event. */
export function nextRun(loop: Pick<Loop, "enabled" | "status" | "on" | "cadence" | "lastRunTs" | "watch">, now = Date.now()): number | null {
  if (!loop.enabled || loop.status !== "active" || loop.on || loop.watch) return null;
  if (loop.cadence === "continuous" || !loop.lastRunTs) return now;
  const ms = CADENCE_MS[loop.cadence];
  return ms ? loop.lastRunTs + ms : null;
}

function isDue(loop: Loop, now: number): boolean {
  if (!loop.enabled || loop.status !== "active") return false;
  if (loop.on || loop.watch) return false; // event and watch loops wait for their event
  if (!CADENCE_MS[loop.cadence] && loop.cadence !== "continuous") return false;
  if (!loop.lastRunTs) return true;
  return now - loop.lastRunTs >= CADENCE_MS[loop.cadence];
}

function loopsFile(domainDir: string): string {
  return join(domainDir, "_loops.json");
}

// The loops file as it is on disk (a hub on the released daemon still runs it).
function rawDoc(domainDir: string): LoopsDoc | null {
  try {
    const raw = vreadFile(loopsFile(domainDir));
    if (!raw.trim()) return null;
    const doc = JSON.parse(raw) as LoopsDoc;
    if (!Array.isArray(doc.loops)) return null;
    return doc;
  } catch {
    return null;
  }
}

// ── Playbooks replace loops ──────────────────────────────────────────────────
// `prevail playbooks migrate-loops` carries each loop into a scheduled playbook
// (build/playbooks/<id>.json: `schedule` plus one `loop` step holding the
// loop's own definition). The runner reads both: a loop in _loops.json that a
// scheduled playbook names (schedule.space + schedule.loop) is skipped and the
// playbook runs it instead, as the very same Loop object, so nothing runs
// twice and nothing behaves differently. _loops.json is left as it was, so a
// hub still on the released daemon keeps running the loops until it updates.

type Sched = NonNullable<Playbook["schedule"]>;
interface SchedPb { file: string; pb: Playbook & { schedule: Sched } }
// Loops that came from a playbook, and the file their run state goes back to.
const FROM_PB = new WeakMap<Loop, string>();
const SCHED_KEYS = ["cadence", "on", "enabled", "status", "autonomy", "model", "lastRunTs"] as const;

const playbooksDir = (root: string) => join(buildRoot(root), "playbooks");

/** Every playbook with a schedule (yours, in build/playbooks), with its file. */
export function scheduledPlaybooks(root: string, space?: string): SchedPb[] {
  const dir = playbooksDir(root);
  if (!existsSync(dir)) return [];
  const out: SchedPb[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const pb = JSON.parse(readFileSync(join(dir, f), "utf8")) as Playbook;
      if (pb?.schedule?.space && Array.isArray(pb.steps) && (space === undefined || pb.schedule.space === space)) out.push({ file: join(dir, f), pb: pb as SchedPb["pb"] });
    } catch { /* malformed */ }
  }
  return out;
}

/** The loop a scheduled playbook runs as: its loop step, or a loop that runs the playbook. */
export function loopOfPlaybook(pb: Playbook & { schedule: Sched }): Loop {
  const s = pb.schedule;
  const step = pb.steps.length === 1 && pb.steps[0]!.kind === "loop" ? (pb.steps[0] as { loop: Record<string, unknown> }).loop : null;
  const base = (step ?? { id: `pb-${pb.id}`, name: pb.name, purpose: pb.goal, type: "open", signals: [], condition: "", evaluation: "", actions: [], kind: "steward", playbook: pb.id, createdTs: s.createdTs ?? 0 }) as unknown as Loop;
  const loop = { ...base, id: s.loop ?? base.id } as Loop & Record<string, unknown>;
  for (const k of SCHED_KEYS) { if (s[k] !== undefined) loop[k] = s[k] as never; else delete loop[k]; }
  loop.enabled = s.enabled !== false;
  loop.lastRunTs = s.lastRunTs ?? null;
  return loop;
}

/** A space's loops: the ones still only in _loops.json, then the scheduled playbooks. */
function readDoc(domainDir: string, root: string): LoopsDoc | null {
  const disk = rawDoc(domainDir);
  const sched = scheduledPlaybooks(root, loopSpace(root, domainDir));
  if (!sched.length) return disk;
  const fromPb = sched.map((x) => { const l = loopOfPlaybook(x.pb); FROM_PB.set(l, x.file); return l; });
  const taken = new Set(fromPb.map((l) => l.id));
  return {
    schema: 1,
    desiredState: disk?.desiredState ?? sched.find((x) => x.pb.desiredState)?.pb.desiredState ?? "",
    loops: [...(disk?.loops ?? []).filter((l) => !taken.has(l.id)), ...fromPb],
  };
}

/** Run state goes back where each loop lives: the playbook's schedule, or _loops.json. */
function writeDoc(root: string, domainDir: string, doc: LoopsDoc): void {
  const own = doc.loops.filter((l) => !FROM_PB.has(l));
  for (const l of doc.loops) {
    const file = FROM_PB.get(l);
    if (!file) continue;
    try {
      const pb = JSON.parse(readFileSync(file, "utf8")) as Playbook & { schedule: Sched };
      pb.schedule.lastRunTs = l.lastRunTs;
      if (l.status) pb.schedule.status = l.status;
      const step = pb.steps.length === 1 && pb.steps[0]!.kind === "loop" ? (pb.steps[0] as { loop: Record<string, unknown> }) : null;
      if (step) step.loop.actions = l.actions;
      writeFileSync(file, `${JSON.stringify(pb, null, 2)}\n`);
    } catch { /* best effort, like the loops file */ }
  }
  if (!own.length) return; // every loop here is a playbook now: the loops file stays as it was
  const disk = rawDoc(domainDir);
  // Loops carried into playbooks stay in the file exactly as they were.
  const ids = new Set(own.map((l) => l.id));
  const kept = (disk?.loops ?? []).map((l) => (ids.has(l.id) ? own.find((o) => o.id === l.id)! : l));
  for (const l of own) if (!kept.some((k) => k.id === l.id)) kept.push(l);
  vwriteFile(loopsFile(domainDir), JSON.stringify({ ...(disk ?? { schema: 1 }), desiredState: doc.desiredState, loops: kept }, null, 2));
}

/** Every loop as the runner sees it in a space, for readers outside the daemon (MCP, facts). */
export function readLoops(root: string, domainDir: string): Loop[] {
  return readDoc(domainDir, resolve(root))?.loops ?? [];
}

export interface MigrateReport { migrated: { space: string; loop: string; playbook: string }[]; already: number; backups: string[]; dryRun: boolean }

const ymdOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Carry every loop into a scheduled playbook. One playbook per loop, its id
 * the loop id (with the space in front when that id is taken). Each loops
 * file gets a dated copy beside it first; the file itself is left as it is.
 * Run it again and it only carries loops added since.
 */
export function migrateLoops(vaultPath: string, o: { dryRun?: boolean; now?: number } = {}): MigrateReport {
  const root = resolve(vaultPath);
  const now = o.now ?? Date.now();
  const report: MigrateReport = { migrated: [], already: 0, backups: [], dryRun: !!o.dryRun };
  const taken = new Set<string>();
  for (const t of discoverLoopTargets(root)) {
    const disk = rawDoc(t.path);
    if (!disk?.loops.length) continue;
    const space = loopSpace(root, t.path);
    const have = new Set(scheduledPlaybooks(root, space).map((x) => loopOfPlaybook(x.pb).id));
    const todo = disk.loops.filter((l) => l && typeof l.id === "string" && !have.has(l.id));
    report.already += disk.loops.length - todo.length;
    if (!todo.length) continue;
    const backup = `${loopsFile(t.path)}.pre-playbooks-${ymdOf(now)}`;
    if (!o.dryRun && !existsSync(backup)) { vwriteFile(backup, vreadFile(loopsFile(t.path))); report.backups.push(backup); }
    for (const l of todo) {
      const base = l.id.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 70) || "loop";
      const prefix = space.replace(/[^A-Za-z0-9_-]+/g, "-");
      const free = (id: string) => !taken.has(id) && !existsSync(join(playbooksDir(root), `${id}.json`)) && !loadPlaybook(root, id);
      let id = free(base) ? base : `${prefix}-${base}`.slice(0, 78);
      for (let n = 2; !free(id); n++) id = `${prefix}-${base}`.slice(0, 74) + `-${n}`;
      taken.add(id);
      const def: Record<string, unknown> = { ...l };
      for (const k of SCHED_KEYS) delete def[k];
      const schedule: Sched = {
        space, loop: l.id, cadence: l.cadence, ...(l.on ? { on: l.on } : {}), enabled: l.enabled !== false,
        ...(l.status ? { status: l.status } : {}), ...(l.autonomy ? { autonomy: l.autonomy } : {}), ...(l.model ? { model: l.model } : {}),
        lastRunTs: l.lastRunTs ?? null, ...(l.createdTs ? { createdTs: l.createdTs } : {}), migrated: ymdOf(now),
      };
      const pb: Playbook = {
        id, name: l.name || l.id, goal: l.purpose || l.name || l.id, domain: space,
        ...(disk.desiredState ? { desiredState: disk.desiredState } : {}),
        schedule, steps: [{ kind: "loop", id: "s1", label: l.name || l.id, loop: def as Record<string, unknown> & { id: string } }],
      };
      if (!o.dryRun) { mkdirSync(playbooksDir(root), { recursive: true }); writeFileSync(join(playbooksDir(root), `${id}.json`), `${JSON.stringify(pb, null, 2)}\n`); }
      report.migrated.push({ space, loop: l.id, playbook: id });
    }
  }
  return report;
}

/**
 * The proof that a migrated playbook runs as its loop did: for every loop in
 * every loops file, the Loop the runner now gets (from the playbook) is the
 * same object, field for field, with the same desired state and the same
 * answer to "is it due now".
 */
export function verifyMigration(vaultPath: string, now = Date.now()): { checked: number; same: number; differ: { space: string; loop: string; why: string }[] } {
  const root = resolve(vaultPath);
  const out = { checked: 0, same: 0, differ: [] as { space: string; loop: string; why: string }[] };
  // A missing field and null read the same to the runner (a loop never run has either).
  const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, y]) => y !== undefined && y !== null).sort(([a], [b]) => a.localeCompare(b))) : v));
  for (const t of discoverLoopTargets(root)) {
    const disk = rawDoc(t.path);
    if (!disk) continue;
    const space = loopSpace(root, t.path);
    const now2 = readDoc(t.path, root);
    for (const l of disk.loops) {
      out.checked++;
      const m = now2?.loops.find((x) => x.id === l.id);
      if (!m) { out.differ.push({ space, loop: l.id, why: "not found after migration" }); continue; }
      if (!FROM_PB.has(m)) { out.differ.push({ space, loop: l.id, why: "still read from the loops file" }); continue; }
      // A run since the migration only moves lastRunTs, status and actions forward.
      const a = { ...l } as Record<string, unknown>, b = { ...m } as Record<string, unknown>;
      if (canon(a) !== canon(b)) {
        const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => canon(a[k]) !== canon(b[k]));
        out.differ.push({ space, loop: l.id, why: `differs in ${keys.join(", ")}` });
        continue;
      }
      if ((now2?.desiredState ?? "") !== (disk.desiredState ?? "")) { out.differ.push({ space, loop: l.id, why: "desired state differs" }); continue; }
      if (isDue(l, now) !== isDue(m, now)) { out.differ.push({ space, loop: l.id, why: "due differs" }); continue; }
      out.same++;
    }
  }
  return out;
}

function safeRead(path: string): string {
  try { return existsSync(path) ? vreadFile(path) : ""; } catch { return ""; }
}

// ── Self-driving loop state ──────────────────────────────────────────────────
// A loop is not a stateless re-suggester: it remembers what it tried, learns
// whether the gap is closing, persists pending decisions that need the user, and
// turns concrete steps into real tracked tasks. Runtime state lives in its OWN
// file (_loops_runtime.json) so the desktop loop editor — which rewrites the
// whole _loops.json with a fixed schema — can never strip it.
const MAX_HISTORY = 6;

interface LoopAction { text: string; task: boolean; needsApproval: boolean; due?: string; priority?: string; did?: boolean }
interface LoopRun { ts: number; actions: string[]; note: string; done: boolean; tasksCreated: string[] }
interface WatchState { fp?: string; lastCheck: number; nextCheck: number; changedTs?: number; error?: string; failures?: number }
interface LoopRtEntry { history: LoopRun[]; pending: { text: string; ts: number }[]; watch?: WatchState }
interface LoopRuntime { schema: 1; loops: Record<string, LoopRtEntry> }

function runtimeFile(domainDir: string): string { return join(domainDir, "_loops_runtime.json"); }
function readRuntime(domainDir: string): LoopRuntime {
  try {
    const raw = safeRead(runtimeFile(domainDir));
    if (raw.trim()) {
      const d = JSON.parse(raw) as LoopRuntime;
      if (d && typeof d === "object" && d.loops) return d;
    }
  } catch { /* fall through */ }
  return { schema: 1, loops: {} };
}
function writeRuntime(domainDir: string, rt: LoopRuntime): void {
  try { vwriteFile(runtimeFile(domainDir), JSON.stringify(rt, null, 2)); } catch { /* best effort */ }
}

// ── Watches: run a loop when something changes ───────────────────────────────
// A fingerprint is a sha256 of what was observed. The first observation only
// records it; a later different one fires the loop. An error never fires: it is
// recorded and the next check backs off (doubling, up to a day).
const WATCH_MIN = 5, WATCH_DEFAULT = 15, WATCH_MAX_BACKOFF_MS = 86_400_000;
const WATCH_TIMEOUT_MS = 30_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function watchEveryMs(w: LoopWatch): number {
  const n = Number(w.every_minutes ?? WATCH_DEFAULT);
  return Math.max(WATCH_MIN, Number.isFinite(n) ? n : WATCH_DEFAULT) * 60_000;
}

function pick(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
}

// With `track`, only the listed JSON fields count; otherwise the whole text does.
function tracked(text: string, track?: string[]): string {
  if (!track?.length) return text;
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { throw new Error("track needs a JSON answer"); }
  return JSON.stringify(track.map((f) => [f, pick(doc, f) ?? null]));
}

function listFiles(path: string, rel = ""): string[] {
  const st = statSync(path);
  if (!st.isDirectory()) return [`${rel || basename(path)}\t${st.mtimeMs}\t${st.size}`];
  return readdirSync(path).sort().flatMap((n) => listFiles(join(path, n), rel ? `${rel}/${n}` : n));
}

export interface WatchDeps { fetch?: typeof fetch; callTool?: (url: string, tool: string, args: Record<string, unknown>) => Promise<string> }

/** The fingerprint of a watched thing, or a throw when it cannot be read (or a tool is not a read). */
export async function watchFingerprint(w: LoopWatch, cwd: string, deps: WatchDeps = {}): Promise<string> {
  const target = String(w.target ?? "").trim();
  if (!target) throw new Error("watch has no target");
  switch (w.kind) {
    case "files": {
      const p = resolve(cwd, target);
      if (!existsSync(p)) throw new Error(`no such file or folder: ${target}`);
      return sha256(listFiles(p).join("\n"));
    }
    case "command": {
      if (process.env.PREVAIL_ALLOW_VAULT_SHELL !== "1") {
        throw new Error("refused: command watch is disabled (set PREVAIL_ALLOW_VAULT_SHELL=1 to allow vault-driven shell commands)");
      }
      const r = spawnSync("/bin/sh", ["-c", target], { cwd, encoding: "utf8", timeout: WATCH_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`command exited ${r.status}: ${(r.stderr || "").trim().slice(0, 160)}`);
      return sha256(tracked(r.stdout, w.track));
    }
    case "http": {
      const { fetchGuarded, isUnsafeRemoteUrl } = await import("./runners.ts");
      if (!deps.fetch) {
        if (isUnsafeRemoteUrl(target)) throw new Error(`refused unsafe http watch url (SSRF guard): ${target.slice(0, 80)}`);
        const res = await fetchGuarded(target, { method: "GET", signal: AbortSignal.timeout(WATCH_TIMEOUT_MS) });
        if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
        return sha256(tracked(await res.text(), w.track));
      }
      const res = await deps.fetch(target, { method: "GET", signal: AbortSignal.timeout(WATCH_TIMEOUT_MS) });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
      return sha256(tracked(await res.text(), w.track));
    }
    case "tool": {
      // A watch only ever reads: anything not classified a read is refused.
      const k = classifyTool(target).kind;
      if (k !== "read") throw new Error(`refused: ${target} is a ${k} tool, a watch only reads`);
      if (!w.server) throw new Error("tool watch needs a server");
      if (!deps.callTool) {
        const { isUnsafeRemoteUrl } = await import("./runners.ts");
        if (isUnsafeRemoteUrl(w.server)) throw new Error(`refused unsafe tool watch server (SSRF guard): ${w.server.slice(0, 80)}`);
      }
      const call = deps.callTool ?? ((u, t, a) => callMcpTool(u, t, a, { timeoutMs: WATCH_TIMEOUT_MS }));
      return sha256(tracked(await call(w.server, target, w.args ?? {}), w.track));
    }
    default:
      throw new Error(`unknown watch kind: ${String((w as { kind?: unknown }).kind)}`);
  }
}

/**
 * Check a watch loop when its check is due. Updates entry.watch and returns
 * true only when the fingerprint changed since the last good observation.
 */
export async function checkWatch(loop: Pick<Loop, "enabled" | "status" | "on" | "watch">, entry: { watch?: WatchState }, cwd: string, now = Date.now(), deps: WatchDeps = {}): Promise<boolean> {
  const w = loop.watch;
  if (!w || !loop.enabled || loop.status !== "active" || loop.on) return false;
  const st = entry.watch;
  if (st && now < st.nextCheck) return false;
  const every = watchEveryMs(w);
  try {
    const fp = await watchFingerprint(w, cwd, deps);
    const changed = !!st?.fp && st.fp !== fp;
    entry.watch = { fp, lastCheck: now, nextCheck: now + every, ...(changed ? { changedTs: now } : st?.changedTs ? { changedTs: st.changedTs } : {}) };
    return changed;
  } catch (e) {
    const failures = (st?.failures ?? 0) + 1;
    entry.watch = { ...(st ?? {}), lastCheck: now, nextCheck: now + Math.min(every * 2 ** failures, WATCH_MAX_BACKOFF_MS), error: String((e as Error)?.message ?? e).slice(0, 200), failures };
    return false;
  }
}

function todayYmd(): string { return new Date().toISOString().slice(0, 10); }

// Turn a concrete loop step into a real, tracked task in the domain's _tasks.md
// (the same ledger the desktop reads/writes). Deduped by text. Returns whether a
// new task was actually created. This is how a loop "works on the goal" — it
// files trackable work the rest of the system (and the user) acts on.
export function appendTask(domainDir: string, text: string, opts?: { due?: string; priority?: string }): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const f = taskBoardPath(domainDir);
  const cur = safeRead(f) || "# Tasks\n\n";
  const already = cur.split("\n").some((l) => {
    const m = /^- \[[ xX]\]\s+(.+?)(?:\s+[@+~][^\s]*)*\s*$/.exec(l.trim());
    return !!m && m[1].trim().toLowerCase() === clean.toLowerCase();
  });
  if (already) return false;
  const body = cur.endsWith("\n") ? cur : `${cur}\n`;
  // Optional due date (@) and priority let the steward file time-sensitive
  // obligations (e.g. annual physical) that land in the right horizon bucket and
  // trigger the Due alert. Validate to keep the line well-formed.
  const due = opts?.due && /^\d{4}-\d{2}-\d{2}$/.test(opts.due) ? ` @${opts.due}` : "";
  const prio = opts?.priority && ["high", "critical"].includes(opts.priority) ? ` ~priority:${opts.priority}` : "";
  vwriteFile(f, `${body}- [ ] ${clean}${due} +${todayYmd()} ~loop${prio}\n`);
  return true;
}

// The high-level intents the user is actually pursuing — curated by the intent
// distiller into <vault>/_meta/intents_distilled.json from their activity across
// sessions and domains — filtered to those that touch THIS domain. Feeding these
// into the loop is what makes loops COMPOUND on the user's real goals over time,
// not just react to the domain's own state. (Cross-component: written by the
// desktop intent daemon, read here by the loop runner.)
export function readDomainIntents(vaultRoot: string, domainName: string): string {
  try {
    const raw = safeRead(join(runtimePath(vaultRoot, "_meta"), "intents_distilled.json"));
    if (!raw.trim()) return "";
    const doc = JSON.parse(raw) as { intents?: Array<{ title?: string; goal?: string; domains?: string[]; status?: string; recommendations?: string[] }> };
    const dn = domainName.toLowerCase();
    const relevant = (doc.intents ?? []).filter((it) =>
      it.status !== "resolved" &&
      (!it.domains?.length || it.domains.some((d) => String(d).toLowerCase() === dn)));
    if (relevant.length === 0) return "";
    return relevant.slice(0, 6).map((it) => {
      const recs = (it.recommendations ?? []).slice(0, 2).join("; ");
      return `- ${it.title || "intent"}: ${it.goal || ""}${recs ? ` (suggested: ${recs})` : ""}`;
    }).join("\n");
  } catch { return ""; }
}

function renderHistory(entry: LoopRtEntry | undefined): string {
  if (!entry || entry.history.length === 0) return "(no prior runs — this is the first)";
  return entry.history
    .map((r, i) => {
      const when = new Date(r.ts).toISOString().slice(0, 16).replace("T", " ");
      const acts = r.actions.length ? r.actions.join(" | ") : "(none)";
      const made = r.tasksCreated.length ? ` [filed tasks: ${r.tasksCreated.length}]` : "";
      return `${i + 1}. ${when} — ${r.note || "(no note)"}${made}\n   tried: ${acts}`;
    })
    .join("\n");
}

// Ask the model for this loop's current next actions and (for closed loops)
// whether its condition is now satisfied. Strict JSON so parsing is reliable.
// Translate the loop's guardrail into an instruction the steward must honor when
// deciding the `task` / `needs_approval` flags on each action.
function guardrailRule(a: "suggest" | "tasks" | "ask" | "auto"): string {
  switch (a) {
    case "suggest": return "SUGGEST ONLY. Propose next steps but set every action's \"task\" to false and \"needs_approval\" to false; do not file or act.";
    case "tasks": return "May FILE tasks (set \"task\": true) but never act externally; set \"needs_approval\": false for everything (no external actions proposed).";
    case "auto": return "May act within guardrails; still set \"needs_approval\": true for anything that spends money, contacts someone, or is irreversible.";
    case "ask":
    default: return "May propose actions; anything consequential (spend/contact/irreversible/decision) must set \"needs_approval\": true and waits for the user.";
  }
}

function buildPrompt(doc: LoopsDoc, loop: Loop, domainLabel: string, state: string, memory: string, entry: LoopRtEntry | undefined, intents: string, autonomous = false, ideal = "", syncedApps = ""): string {
  const desired = (doc.desiredState || "").trim() || ideal.trim();
  return [
    `You are the steward of the "${loop.name}" loop in the ${domainLabel} domain of a personal life-OS.`,
    `A loop is a persistent, self-driving control loop: it continuously reduces the gap between the current state and the desired state, learning and escalating over time. Your job each run: decide the smallest set of highest-leverage next actions (1-3) that move this loop forward RIGHT NOW, building on everything already tried.`,
    "",
    `DESIRED STATE (domain):\n${desired || "(not set)"}`,
    "",
    desired
      ? ""
      : [
          `MISSING IDEAL STATE - THIS IS A BLOCKER YOU FIX, NOT A REASON TO STOP: the desired state is not set, so the gap cannot be measured. Your FIRST action this run is to unblock yourself by DRAFTING it: 3-6 concrete sentences of what thriving looks like for the ${domainLabel} domain (the key numbers, coverage, cadences, and outcomes), grounded in the domain's purpose, current state, memory, and the user's intents.`,
          autonomous
            ? `Write your draft to the file ideal-state.md at the ROOT of this domain directory (create it; this is the same file the app's Ideal State panel edits), then report it as a completed action with "did": true. Continue the rest of the run measuring against your draft.`
            : `File it as a task (set "task": true) whose text begins "Approve this draft ideal state:" followed by your full draft, so the user only has to accept or edit it. Then continue the run measuring against your draft.`,
          "",
        ].join("\n"),
    `LOOP`,
    `- purpose / goal: ${loop.purpose || loop.name}`,
    `- type: ${loop.type}${loop.type === "closed" ? ` (closed: finishes when the condition is met)` : " (open: ongoing)"}`,
    `- guardrail: ${loop.autonomy ?? "ask"} — ${guardrailRule(loop.autonomy ?? "ask")}`,
    `- signals to weigh: ${loop.signals.join(", ") || "(none listed)"}`,
    `- condition: ${loop.condition || "(none)"}`,
    `- what good looks like: ${loop.evaluation || "(not specified)"}`,
    "",
    `CURRENT STATE (from the domain's _state.md):\n${state.slice(0, 4000) || "(none yet)"}`,
    "",
    `LONG-TERM MEMORY (excerpt):\n${memory.slice(0, 2000) || "(none yet)"}`,
    "",
    syncedApps ? `${syncedApps}\n` : "",
    intents
      ? `WHAT THE USER IS ACTUALLY TRYING TO DO (high-level intents distilled from their activity across sessions; this loop should ACTIVELY ADVANCE the ones it can):\n${intents}\n`
      : "",
    `RUN HISTORY (most recent first) — what this loop already tried:`,
    renderHistory(entry),
    "",
    `Think like an operator who PERSISTS: do not repeat actions already tried unless they're genuinely the next step; judge from the state + history whether the gap is closing; if it's stalled, change approach and escalate. Each run should build on the last and get better.`,
    "",
    autonomous
      ? [
          `AUTONOMY IS ON (guardrail "auto"): you have REAL tools and connectors in this run - file operations in this domain, web search, the google_workspace connector, and Glyph Bot's own action tools. For every next action that is NOT consequential (does not spend money, does not contact anyone other than the user, is not irreversible), DO IT NOW in this run instead of only proposing it: create or update the files, run the search, organize the data, produce the document.`,
          `If a step needs something you don't have (data, a file, a lookup), FIGURE IT OUT: gather it with the tools you have and continue. Do not stop at "the user should provide X" when a tool could get X.`,
          `The google_workspace connector executes reads immediately and QUEUES writes (like sending email) for the user's one-tap approval under Needs you - queuing a write there counts as completing your part of the action.`,
          opCliNote(),
          `Consequential actions (spend / contact someone else / irreversible / a decision only the user can make) must NOT be attempted - report them with "needs_approval": true as usual.`,
          `In the final JSON, report every action you COMPLETED with "did": true and past-tense text of exactly what you did (include ids/paths/links). Unfinished or consequential steps use "did": false with the usual flags.`,
          "",
        ].filter(Boolean).join("\n")
      : "",
    `FIRST RUN / MISSING BASELINE: if there is no baseline yet, or the foundational data this loop needs does not exist (common right after setup), do NOT end the run with only a passive "no baseline exists" observation. Your highest-leverage move is to ESTABLISH the baseline by FILING concrete trackable tasks (set "task": true) that build it - for example "Document the current ${domainLabel.toLowerCase()} state in state.md", "List the 3-5 things this loop should track", "Gather the key numbers/dates from <source>". Bootstrapping the baseline IS forward progress, and the next run will build on those tasks. Never stall waiting for a baseline you could create.`,
    "",
    `RECURRING OBLIGATIONS: this domain has cyclical things that must happen on a cadence (for example: an annual health physical or screening; quarterly estimated taxes; an annual insurance or policy review; a yearly financial/tax filing). From the desired state, memory, and what's been done, infer the obligations that apply to THIS domain. If one appears DUE or OVERDUE for its current period and is not already a tracked task, propose it as a task with a "due" date and a "priority" ("high", or "critical" if overdue / legally or health time-sensitive). Today is ${todayYmd()}.`,
    "",
    `Respond with ONLY a JSON object on a single line. Each action is an object:`,
    `{"actions":[{"text":"the next step","task":true,"needs_approval":false,"did":false,"due":"YYYY-MM-DD","priority":"high"}],"done":false,"note":"one-line read on progress + why these steps"}`,
    `- "task": true if this is a concrete, trackable step — it will be FILED as a real task in this domain and worked on. false for pure observations/notes.`,
    `- "did": true ONLY for an action you already completed during this run (autonomy "auto"); it is recorded as done, not filed again.`,
    `- "needs_approval": true if it spends money, contacts someone, is irreversible, or needs a decision/info only the user can give. Those are PROPOSED and wait for the user instead of being done automatically. Be conservative: when unsure, set true.`,
    `- "due": OPTIONAL YYYY-MM-DD deadline. Set it for anything time-sensitive (especially recurring obligations) so it surfaces on the right horizon and alerts. Omit if there's no real deadline.`,
    `- "priority": OPTIONAL "high" or "critical". Use for important or time-critical work; omit for normal. Overdue obligations are "critical".`,
    `- Write task text in plain punctuation. NEVER use em dashes ("—"); use a hyphen "-", a colon, or two short phrases instead.`,
    loop.type === "closed"
      ? `Set "done" to true only if the loop's condition is clearly satisfied by the current state.`
      : `"done" must be false for open loops.`,
  ].join("\n");
}

// Pull the first JSON object out of model output (tolerates code fences / prose).
// Accepts actions as rich objects {text,task,needs_approval} OR plain strings
// (back-compat — a plain string defaults to a trackable, auto-approved task).
export function parseResult(out: string): { actions: LoopAction[]; done: boolean; note: string } | null {
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(out.slice(start, end + 1)) as { actions?: unknown; done?: unknown; note?: unknown };
    const raw = Array.isArray(obj.actions) ? obj.actions : [];
    const actions: LoopAction[] = raw
      .map((a): LoopAction | null => {
        if (typeof a === "string") {
          return a.trim() ? { text: a.trim(), task: true, needsApproval: false } : null;
        }
        if (a && typeof a === "object") {
          const o = a as { text?: unknown; task?: unknown; needs_approval?: unknown; due?: unknown; priority?: unknown };
          const text = typeof o.text === "string" ? o.text.trim() : "";
          if (!text) return null;
          const due = typeof o.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.due) ? o.due : undefined;
          const priority = (o.priority === "high" || o.priority === "critical") ? o.priority : undefined;
          const did = (o as { did?: unknown }).did === true;
          return { text, task: o.task !== false, needsApproval: o.needs_approval === true, due, priority, ...(did ? { did } : {}) };
        }
        return null;
      })
      .filter((a): a is LoopAction => a !== null)
      .slice(0, 5);
    const note = typeof obj.note === "string" ? obj.note.trim() : "";
    return { actions, done: obj.done === true, note };
  } catch {
    return null;
  }
}

// Result of an on-demand single-loop run (the desktop "Run now" button). Reports
// exactly what the loop did this pass so the UI can show it without guesswork.
export interface LoopRunResult {
  ok: boolean;
  loop: string;
  note: string;
  done: boolean;
  actions: { text: string; disposition: "task" | "approval" | "suggested" | "done" }[];
  tasksCreated: string[];
  pending: string[];
  briefing?: string; // for briefing loops: the rendered digest that was delivered
  error?: string;
}

// Run ONE loop right now, regardless of its cadence, and apply the result per the
// loop's autonomy (file tasks / queue approvals / just suggest). Returns a precise
// summary of what happened. Powers the per-loop "Run now" button.
export async function runOneLoop(
  cfg: LoopsConfig,
  domainName: string,
  loopRef: string,
  // Live progress callback. The desktop streams these to show what the loop is
  // doing instead of a blank spinner (resolve → read → think → apply → done).
  onPhase: (phase: string, label: string) => void = () => {},
): Promise<LoopRunResult> {
  const empty = (error: string, loop = loopRef): LoopRunResult => ({ ok: false, loop, note: "", done: false, actions: [], tasksCreated: [], pending: [], error });
  const root = resolve(cfg.vaultPath);
  onPhase("resolve", "Locating the loop");
  // Resolve to whichever layout actually holds this domain's _loops.json (a vault
  // can be split across data/domains, domains/, or the legacy root during migration).
  // "general" is a first-class domain: its canonical home is generalDir
  // (data/domains/general on a v4 vault, else the legacy vault root).
  const isGeneral = domainName.toLowerCase() === "general";
  const gdir = generalDir(root);
  // Match the domain by name case-INSENSITIVELY and prefer the path scanVault
  // actually found on disk. This matters for encrypted vaults, where files are
  // keyed by their canonical (lowercased slug) relative path: a mis-cased name
  // (e.g. "Career" vs the on-disk "career") still resolves via the case-
  // insensitive macOS filesystem for existsSync, but then fails to decrypt -
  // which surfaced as a bogus "no loops in this domain" on Run now.
  const dl = domainName.toLowerCase().trim();
  const scanned = scanVault(root).find((d) => d.name.toLowerCase() === dl)?.path;
  // Apps run loops too (app/domain parity): a "Run now" target may be an app id
  // whose home is data/apps/<id>, not a domain. Resolve it the same way so the
  // desktop per-loop run works for an app's loop, not just a domain's.
  const scannedApp = scanApps(root).find((a) => a.id.toLowerCase() === dl)?.path;
  const candidates = [scanned, scannedApp, isGeneral ? gdir : null, join(root, "data", "domains", dl), join(root, "domains", dl), join(root, "data", "apps", dl), join(root, dl)].filter(Boolean) as string[];
  const missionDir = dl.startsWith("mission/") ? join(root, "data", "missions", dl.slice(8)) : null;
  const domainDir = candidates.find((d) => existsSync(join(d, "_loops.json"))) ?? missionDir ?? (isGeneral ? gdir : scanned ?? scannedApp ?? join(root, "data", "domains", dl));
  const doc = readDoc(domainDir, root);
  if (!doc) return empty("no loops in this domain");
  const loop = doc.loops.find((l) => l.id === loopRef || l.name === loopRef);
  if (!loop) return empty("loop not found");

  const domainLabel = basename(domainDir);
  onPhase("read", "Reading state and memory");
  const state = safeRead(v4ContentPath(domainDir, "memory/state.md", "_state.md")) || safeRead(join(domainDir, "state.md"));
  const memory = safeRead(v4ContentPath(domainDir, "memory/memory.md", "_memory.md"));
  // The domain's ideal state - what "loops measure the gap to". CANONICAL file
  // is ideal-state.md at the domain root (the one the desktop's Ideal State
  // panel reads/writes and the chat preamble injects); ideal.md and soul.md are
  // legacy fallbacks. It MUST reach the steward even when the loop doc's own
  // desiredState was never filled in.
  const ideal = safeRead(join(domainDir, "ideal-state.md"))
    || safeRead(join(domainDir, "ideal.md"))
    || safeRead(join(domainDir, "soul.md"));
  const domainIntents = readDomainIntents(root, domainLabel);
  const clis = await detectClis();
  const cli = clis.find((c) => c.kind === cfg.provider) ?? clis[0];
  // A playbook loop finds its own CLI when its playbook runs.
  if (!cli && !loop.playbook) return empty("no CLI available to run loops", loop.name);
  // Per-loop model override wins over the global loops model.
  const runModel = (loop.model && loop.model.trim()) ? loop.model.trim() : (cfg.model || "");

  const now = Date.now();
  const rt = readRuntime(domainDir);
  const entry: LoopRtEntry = rt.loops[loop.id] ?? { history: [], pending: [] };

  // Playbook loops delegate their whole run to the cross-app orchestrator. The
  // orchestrator applies the same safety spine (pause + per-class policy + audit)
  // to every step; the loop's autonomy dial maps to the orchestrator opt-in
  // ("auto" → may auto-run allowed steps; otherwise steps that need consent are
  // gated to "ask" and skipped this pass).
  if (loop.playbook) {
    onPhase("playbook", `Running playbook: ${loop.playbook}`);
    const pr = await runPlaybookLoop(cfg, root, domainDir, loop, entry, runModel, now, "manual", (l) => onPhase("playbook", l));
    rt.loops[loop.id] = entry;
    writeRuntime(domainDir, rt);
    try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
    if (!pr) return empty(`playbook "${loop.playbook}" not found`, loop.name);
    onPhase("done", pr.note);
    return { ok: pr.ok, loop: loop.name, note: pr.note, done: false, actions: pr.steps.map((s) => ({ text: s.label, disposition: (s.decision === "auto" ? "task" : "approval") as "task" | "approval" | "suggested" })), tasksCreated: [], pending: [], error: pr.ok ? undefined : pr.note };
  }

  // Briefing loops take a different path: synthesize a digest of the domain and
  // deliver it to the configured channel, rather than proposing gap-closing steps.
  if (loop.kind === "briefing") {
    return runBriefingLoop({ cfg, root, domainDir, domainLabel, doc, loop, cli, runModel, state, memory, now, rt, entry, onPhase });
  }

  // Scout loops search the WEB for AI models worth adding to the Arena benchmark
  // (open-weight + frontier) and write build/_meta/model_suggestions.json, which
  // the Arena surfaces as "New models to add". The loop's own actions become the
  // current shortlist so it's visible in the Loops board too.
  if (loop.kind === "scout") {
    onPhase("think", `Scouting AI models with ${runModel || cli.label} (web)`);
    try {
      const { scoutModels } = await import("./model-scout.ts");
      const known = (loop.actions ?? []).map((a) => a.split(" (")[0].trim()).filter(Boolean);
      const items = await scoutModels({ vault: root, cli, model: runModel, known });
      onPhase("apply", "Recording suggestions");
      loop.lastRunTs = now;
      loop.actions = items.map((m) => `${m.name} (${m.provider}, ${m.kind})`);
      entry.history.unshift({ ts: now, actions: loop.actions, note: `Found ${items.length} models to consider`, done: false, tasksCreated: [] });
      entry.history = entry.history.slice(0, MAX_HISTORY);
      rt.loops[loop.id] = entry;
      try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
      writeRuntime(domainDir, rt);
      onPhase("done", "Done");
      logActivity(root, { type: "loop_run", domain: domainLabel, title: `${loop.name} ran`, detail: `${items.length} models found`, status: "ok", ref: loop.id });
      return { ok: true, loop: loop.name, note: `Found ${items.length} AI models to consider for the benchmark.`, done: false, actions: loop.actions.map((t) => ({ text: t, disposition: "suggested" as const })), tasksCreated: [], pending: [] };
    } catch (e) {
      loop.lastRunTs = now;
      try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
      return empty(String(e).slice(0, 200), loop.name);
    }
  }

  try {
    // Agentic steward: with autonomy "auto" (per-loop or global) the run is an
    // ACT turn - real tools/connectors, full operating manual - so the loop DOES
    // its non-consequential next actions in this pass instead of only proposing
    // them. The broker rules stay in the prompt (consequential = needs_approval)
    // and gws writes still queue for approval, so the safety spine is unchanged.
    // Non-auto loops keep the propose-only bare turn, byte-identical to before.
    const autonomous = loop.autonomy === "auto" || cfg.autonomousActs === true;
    onPhase("think", autonomous ? `Working the loop with ${runModel || cli.label}` : `Measuring the gap with ${runModel || cli.label}`);
    // Live visibility for act runs: stream the model's own plan (its TodoWrite
    // list) and every REAL tool step (Searching the web, Checking your calendar,
    // Writing a file) into the run's phase label, so the user watches the loop
    // walk its plan instead of staring at an opaque "working" state.
    const onTool = autonomous
      ? (ev: ToolEvent) => {
          if (ev.phase !== "call") return;
          try {
            if (ev.name === "TodoWrite") {
              const todos = (ev.input as { todos?: Array<{ content?: unknown }> } | undefined)?.todos;
              if (Array.isArray(todos)) {
                const plan = todos.map((t) => (typeof t?.content === "string" ? t.content.trim() : "")).filter(Boolean);
                if (plan.length) onPhase("think", `Plan: ${plan.join(" · ")}`.slice(0, 240));
              }
              return;
            }
            const detail = stepDetail(ev.name, ev.input);
            onPhase("think", detail ? `${stepLabel(ev.name, ev.input)} · ${detail}`.slice(0, 200) : stepLabel(ev.name, ev.input));
          } catch { /* display only */ }
        }
      : undefined;
    const out = await runChatTurn({
      prompt: buildPrompt(doc, loop, domainLabel, state, memory, entry, domainIntents, autonomous, ideal, syncedAppsContext(domainDir, 4000)),
      cwd: domainDir, cli, model: runModel, isFirst: true, bare: !autonomous,
      guard: LOOP_GUARD,
      act: autonomous,
      onTool,
      // Acting takes real time (tool calls, retries); give an act run more room.
      signal: AbortSignal.timeout(autonomous ? LOOP_TURN_TIMEOUT_MS * 3 : LOOP_TURN_TIMEOUT_MS),
    });
    onPhase("apply", "Applying the decision");
    let res = parseResult(out);
    // Rigor guard (anti-fluff): a pass may conclude "nothing to do" ONLY when
    // the domain state carries actual evidence. On a thin/empty domain, zero
    // actions means the model took the lazy exit - the honest move there is to
    // BUILD the baseline. Force one corrective retry; if the model still
    // returns nothing, the note says plainly that nothing was verified. A run
    // must never read as "handled" without evidence.
    const evidence = state.trim().length >= 80 || (doc.desiredState ?? "").trim().length >= 40 || ideal.trim().length >= 40;
    if (res && res.actions.length === 0 && !evidence) {
      onPhase("think", "Empty pass on a domain with no baseline - demanding real work");
      const corrective = [
        buildPrompt(doc, loop, domainLabel, state, memory, entry, domainIntents, autonomous, ideal, syncedAppsContext(domainDir, 4000)),
        "",
        `REJECTED: you returned zero actions, but this domain has NO recorded baseline or ideal state - there is no evidence the gap is handled, so "nothing to do" is not an acceptable conclusion. Do the FIRST RUN / MISSING BASELINE work now: ${autonomous ? "gather the data with your tools and write the baseline into the domain, reporting each completed step with \"did\": true" : "file 2-4 concrete baseline-building tasks (\"task\": true)"}. Respond with ONLY the JSON object.`,
      ].join("\n");
      const out2 = await runChatTurn({
        prompt: corrective, cwd: domainDir, cli, model: runModel, isFirst: true, bare: !autonomous,
        guard: LOOP_GUARD,
        act: autonomous, onTool,
        signal: AbortSignal.timeout(autonomous ? LOOP_TURN_TIMEOUT_MS * 3 : LOOP_TURN_TIMEOUT_MS),
      });
      const res2 = parseResult(out2);
      if (res2 && res2.actions.length > 0) res = res2;
      else if (res) res = { ...res, note: "No baseline exists for this domain yet and the model produced no baseline-building work. Nothing was verified as handled - add context (ideal state, state.md) or re-run." };
    }
    loop.lastRunTs = now;
    const actions: LoopRunResult["actions"] = [];
    const created: string[] = [];
    if (res) {
      loop.actions = res.actions.map((a) => a.text);
      // A loop's pending list reflects its LATEST run, not an ever-growing pile.
      // Each run re-evaluates from scratch, so rebuild pending from this run's
      // needs-approval actions (deduped within the run) rather than appending to
      // the old set. Items the loop still wants reappear (same text, refreshed
      // ts); items it no longer proposes drop off. This stops the Decision Inbox
      // from accumulating near-duplicates across repeated runs.
      const nextPending: { text: string; ts: number }[] = [];
      const seenP = new Set<string>();
      for (const a of res.actions) {
        if (a.did) {
          // Completed during this (autonomy "auto") run: record it as DONE work,
          // never file it as a task or approval again.
          actions.push({ text: a.text, disposition: "done" });
          logActivity(root, { type: "loop_exec", domain: domainLabel, title: `Loop did: ${a.text.length > 80 ? a.text.slice(0, 80) + "…" : a.text}`, status: "ok", ref: loop.id });
        } else if (a.needsApproval) {
          const key = a.text.trim().toLowerCase();
          if (!seenP.has(key)) { seenP.add(key); nextPending.push({ text: a.text, ts: now }); }
          actions.push({ text: a.text, disposition: "approval" });
        } else if (a.task) {
          if (appendTask(domainDir, a.text, { due: a.due, priority: a.priority })) created.push(a.text);
          actions.push({ text: a.text, disposition: "task" });
        } else {
          actions.push({ text: a.text, disposition: "suggested" });
        }
      }
      entry.pending = nextPending;
      if (loop.type === "closed" && res.done) loop.status = "done";
      entry.history.unshift({ ts: now, actions: res.actions.map((a) => a.text), note: res.note, done: res.done, tasksCreated: created });
      entry.history = entry.history.slice(0, MAX_HISTORY);
      rt.loops[loop.id] = entry;
    }
    try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
    writeRuntime(domainDir, rt);
    onPhase("done", "Done");
    // Record this run in the system activity log (one event per run + per filed task).
    logActivity(root, { type: "loop_run", domain: domainLabel, title: `${loop.name} ran`, detail: res?.note || undefined, status: "ok", ref: loop.id });
    for (const t of created) logActivity(root, { type: "task_filed", domain: domainLabel, title: `Filed task: ${t}`, status: "ok", ref: loop.id });
    return { ok: true, loop: loop.name, note: res?.note ?? "", done: res?.done ?? false, actions, tasksCreated: created, pending: entry.pending.map((p) => p.text) };
  } catch (e) {
    loop.lastRunTs = now;
    try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
    return empty(String(e).slice(0, 200), loop.name);
  }
}

// Prompt for a briefing loop: turn the domain's state, memory, and task rollup
// into a tight, skimmable digest written FOR the user (second person).
function buildBriefingDigestPrompt(domainLabel: string, loop: Loop, state: string, memory: string, taskRollup: string, pending: string[]): string {
  return [
    `You are preparing a ${loop.cadence} briefing for the "${domainLabel}" domain of a personal life-OS. Write it FOR the user, addressing them as "you".`,
    `Synthesize what matters NOW: where things stand, what changed, what needs attention, and the clear next steps. Be concise and skimmable - a busy person reads this on their phone.`,
    "",
    `CURRENT STATE:\n${state.slice(0, 4000) || "(none yet)"}`,
    "",
    `DURABLE MEMORY:\n${memory.slice(0, 1500) || "(none)"}`,
    "",
    `TASKS:\n${taskRollup}`,
    pending.length ? `\nAWAITING YOUR APPROVAL:\n- ${pending.slice(0, 10).join("\n- ")}` : "",
    "",
    `OUTPUT - markdown only, no preamble, no sign-off, in this shape:`,
    `## ${domainLabel} briefing`,
    `**TL;DR**: one or two sentences on the single most important thing.`,
    `**Where things stand**: 2-4 bullets.`,
    `**Needs your attention**: blocked items, approvals, decisions - or "Nothing right now".`,
    `**Next steps**: 2-4 concrete actions.`,
    `Keep it tight, grounded in the data above. NEVER use em dashes; use hyphens or colons. No fluff, no invented facts.`,
  ].filter(Boolean).join("\n");
}

// Briefing-loop run: gather the domain, synthesize a digest, deliver to the
// configured channel (default Gmail), and record it. Reuses the tested briefing
// delivery layer (deliverBriefing) so channels behave identically to scheduled
// briefings. Falls back to log-only when no delivery hook is wired.
async function runBriefingLoop(p: {
  cfg: LoopsConfig; root: string; domainDir: string; domainLabel: string; doc: LoopsDoc;
  loop: Loop; cli: Awaited<ReturnType<typeof detectClis>>[number]; runModel: string;
  state: string; memory: string; now: number; rt: LoopRuntime; entry: LoopRtEntry;
  onPhase: (phase: string, label: string) => void;
}): Promise<LoopRunResult> {
  const { cfg, root, domainDir, domainLabel, doc, loop, cli, runModel, state, memory, now, rt, entry, onPhase } = p;
  // O18: default a briefing to the on-device journal, NOT off-device email — a
  // briefing must not silently mail domain digests off the machine unless the
  // user explicitly chose gmail/telegram.
  const channel = loop.channel ?? "log";
  try {
    onPhase("read", "Gathering tasks and context");
    const tasks = readTasks(domainDir).filter((t) => !t.trashed); // never surface trashed tasks
    // icebox = set aside by the user; never actionable, so it's excluded here
    // along with done (now that icebox is a persisted status, not a no-op).
    const open = tasks.filter((t) => !t.done && effectiveStatus(t) !== "done" && effectiveStatus(t) !== "icebox");
    const doing = open.filter((t) => effectiveStatus(t) === "doing");
    const blocked = open.filter((t) => effectiveStatus(t) === "blocked");
    const todo = open.filter((t) => { const s = effectiveStatus(t); return s !== "doing" && s !== "blocked"; });
    const review = tasks.filter((t) => effectiveStatus(t) === "review");
    // Time-sensitive + important work the briefing should lead with.
    const today = new Date().toISOString().slice(0, 10);
    const fmtT = (t: Task) => `${t.text}${t.due ? ` (due ${t.due})` : ""}`;
    const overdue = open.filter((t) => t.due && t.due < today);
    const dueSoon = open.filter((t) => t.due && t.due >= today && t.due <= new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10));
    const critical = open.filter((t) => t.priority === "critical" || t.priority === "high");
    const taskRollup = [
      overdue.length ? `OVERDUE (${overdue.length}): ${overdue.map(fmtT).join("; ")}` : "",
      dueSoon.length ? `Due within 7 days (${dueSoon.length}): ${dueSoon.map(fmtT).join("; ")}` : "",
      critical.length ? `Important/critical (${critical.length}): ${critical.map(fmtT).join("; ")}` : "",
      doing.length ? `In progress (${doing.length}): ${doing.map((t) => t.text).join("; ")}` : "",
      blocked.length ? `Blocked or waiting (${blocked.length}): ${blocked.map((t) => t.text).join("; ")}` : "",
      todo.length ? `To do (${todo.length}): ${todo.slice(0, 12).map((t) => t.text).join("; ")}` : "",
      review.length ? `Awaiting your review (${review.length}): ${review.map((t) => t.text).join("; ")}` : "",
    ].filter(Boolean).join("\n") || "(no open tasks)";
    const pendingAll = Object.values(rt.loops).flatMap((e) => e.pending.map((x) => x.text));

    onPhase("think", `Writing the briefing with ${runModel || cli.label}`);
    // The knowledge sources in scope for this domain (briefings on) lead the
    // prompt, read under the ceilings; the provenance line is added in code.
    const { briefingKnowledge } = await import("./briefings.ts");
    const known = await briefingKnowledge(root, { domain: basename(domainDir), prompt: buildBriefingDigestPrompt(domainLabel, loop, state, memory, taskRollup, pendingAll) });
    const prompt = known.prompt;
    let output = (await runChatTurn({ prompt, cwd: domainDir, cli, model: runModel, isFirst: true, bare: true, guard: LOOP_GUARD, signal: AbortSignal.timeout(LOOP_TURN_TIMEOUT_MS) })).trim();
    const footer = (await import("./knowledge-sources.ts")).sourcesFooter(known.reads);
    if (footer) output = `${output}\n\n${footer}`;

    onPhase("apply", `Delivering to ${channel}`);
    // Synthetic briefing entry so we reuse the same delivery code paths.
    const briefEntry: BriefingEntry = {
      id: loop.id, name: loop.name, cron: "", domain: domainLabel, prompt: "", mode: "single",
      deliver: channel === "telegram" ? "telegram" : "log",
      channels: channel === "gmail" ? ["email"] : [],
      enabled: true, last_run: null, created_at: 0,
    };
    const cliLabel = `${cli.label} (briefing)`;
    const delivered = await deliverBriefing(briefEntry, output, now, cliLabel, domainDir, cfg.deliverTelegram, { email: cfg.deliverEmail });

    const emailResult = typeof delivered.channels?.email === "string" ? delivered.channels.email : "";
    const emailSkipped = /^skipped/.test(emailResult);   // channel requested but not connected
    const emailErr = /^error/.test(emailResult);         // a real send failure
    const sentTo: string[] = [];
    if (delivered.log) sentTo.push("journal");
    if (delivered.telegram) sentTo.push(`telegram (${delivered.telegram})`);
    if (emailResult && !emailSkipped && !emailErr) sentTo.push("gmail");
    let note = sentTo.length ? `Briefing delivered to ${sentTo.join(", ")}` : "Briefing generated (not delivered)";
    if (emailSkipped) note += " - connect Google (and, with several accounts, bind or pick one) to email it";
    else if (emailErr) note += ` - gmail failed: ${emailResult.replace(/^error:?\s*/i, "")}`;

    loop.lastRunTs = now;
    entry.history.unshift({ ts: now, actions: [], note, done: false, tasksCreated: [] });
    entry.history = entry.history.slice(0, MAX_HISTORY);
    rt.loops[loop.id] = entry;
    const lref = doc.loops.find((x) => x.id === loop.id);
    if (lref) lref.lastRunTs = now;
    try { writeDoc(root, domainDir, doc); } catch { /* best effort */ }
    writeRuntime(domainDir, rt);
    onPhase("done", "Done");
    logActivity(root, { type: "briefing", domain: domainLabel, title: `${loop.name} delivered`, detail: note, status: emailErr ? "error" : emailSkipped ? "pending" : "ok", ref: loop.id });
    return { ok: true, loop: loop.name, note, done: false, actions: [], tasksCreated: [], pending: [], briefing: output };
  } catch (e) {
    loop.lastRunTs = now;
    return { ok: false, loop: loop.name, note: "", done: false, actions: [], tasksCreated: [], pending: [], error: String(e).slice(0, 200) };
  }
}

// Run every due loop in one domain. Returns how many loops advanced.
/** The space a loop's playbook runs in: a mission folder runs as mission/<slug>, a domain by its name. */
function loopSpace(root: string, domainDir: string): string {
  const name = domainDir.split("/").filter(Boolean).pop() ?? "general";
  const missions = resolve(join(root, "data", "missions"));
  return resolve(domainDir).startsWith(`${missions}/`) ? `mission/${name}` : resolve(domainDir) === resolve(generalDir(root)) ? "general" : name;
}

/**
 * A loop that names a playbook runs it end to end through the orchestrator
 * (the same safety spine: pause, the policy, audit). Scheduled passes and
 * "Run now" both come here, so a playbook loop never falls back to the
 * steward prompt. The loop's autonomy dial maps to the orchestrator opt-in.
 */
async function runPlaybookLoop(cfg: LoopsConfig, root: string, domainDir: string, loop: Loop, entry: LoopRtEntry, runModel: string, now: number, trigger: "schedule" | "event" | "manual", onPhase: (label: string) => void = () => {}, event?: string) {
  const { loadPlaybook, runPlaybook } = await import("./orchestrator.ts");
  const { isAuto } = await import("./autonomy.ts");
  const pb = loadPlaybook(root, loop.playbook!);
  loop.lastRunTs = now;
  if (!pb) { entry.history = [{ ts: now, actions: [], note: `playbook "${loop.playbook}" not found`, done: false, tasksCreated: [] }, ...entry.history].slice(0, 6); return null; }
  const autonomousActs = loop.autonomy === "auto" || cfg.autonomousActs === true || isAuto(root);
  const pr = await runPlaybook(`${trigger === "event" ? "event" : "loop"}-${loop.id}-${now}`, pb, {
    vault: root, provider: cfg.provider, model: runModel, autonomousActs,
    domain: loopSpace(root, domainDir), trigger, ...(event ? { event } : {}),
    onProgress: (e) => onPhase(String(e.label ?? e.phase ?? "")),
  });
  entry.history = [{ ts: now, actions: pr.steps.map((s) => `[${s.decision}] ${s.label}`), note: `${trigger === "event" ? `on ${event}: ` : ""}${pr.note}`, done: false, tasksCreated: [] }, ...entry.history].slice(0, 6);
  logActivity(root, { type: "loop_run", domain: basename(domainDir), title: `${loop.name} ran its playbook ${pb.name}`, detail: pr.note, status: pr.ok ? "ok" : "error", ref: loop.id });
  return pr;
}

// ── Event triggers (the Sentinel fires playbooks) ──────────────────────────

const triggersLedger = (root: string) => join(runtimePath(root, "_meta"), "triggers.jsonl");
/** Most event runs one pass may start; the rest wait for the next pass. */
export const EVENT_RUNS_PER_PASS = 2;

export function readFired(root: string): Set<string> {
  const p = triggersLedger(root);
  if (!existsSync(p)) return new Set();
  return new Set(safeRead(p).split("\n").flatMap((l) => { try { return l.trim() ? [(JSON.parse(l) as { key: string }).key] : []; } catch { return []; } }));
}

/** Does this radar item fire this loop? kind, optional words, and the loop's own domain (General hears every domain). */
export function triggerMatches(on: string, space: string, item: { kind: string; domain: string; mission?: string; text: string }): boolean {
  const [kind, ...words] = on.split(":");
  if (!kind || item.kind !== kind.trim()) return false;
  const w = words.join(":").trim().toLowerCase();
  if (w && !item.text.toLowerCase().includes(w)) return false;
  if (space === "general") return true;
  if (space.startsWith("mission/")) return item.mission === space.slice(8);
  return item.domain === space;
}

/**
 * One pass of event triggers: every enabled loop with `on` and a playbook,
 * against the radar (computed by code). Each radar item fires a loop once,
 * ever (build/_meta/triggers.jsonl), at most EVENT_RUNS_PER_PASS a pass.
 */
export async function fireEventTriggers(cfg: LoopsConfig, items: { key: string; kind: string; domain: string; mission?: string; text: string }[], now = Date.now()): Promise<{ fired: { loop: string; item: string; ok: boolean }[] }> {
  const root = resolve(cfg.vaultPath);
  const fired: { loop: string; item: string; ok: boolean }[] = [];
  const done = readFired(root);
  for (const t of discoverLoopTargets(root)) {
    const doc = readDoc(t.path, root);
    if (!doc) continue;
    const space = loopSpace(root, t.path);
    let touched = false;
    const rt = readRuntime(t.path);
    for (const loop of doc.loops) {
      if (!loop.on || !loop.playbook || !loop.enabled || loop.status !== "active") continue;
      for (const it of items) {
        if (fired.length >= EVENT_RUNS_PER_PASS) break;
        const key = `${space}/${loop.id}/${it.key}`;
        if (done.has(key) || !triggerMatches(loop.on, space, it)) continue;
        done.add(key);
        mkdirSync(runtimePath(root, "_meta"), { recursive: true });
        const { appendFileSync } = await import("node:fs");
        appendFileSync(triggersLedger(root), `${JSON.stringify({ ts: now, key, loop: loop.id, space, item: it.key, text: it.text.slice(0, 160) })}\n`);
        const entry: LoopRtEntry = rt.loops[loop.id] ?? { history: [], pending: [] };
        const pr = await runPlaybookLoop(cfg, root, t.path, loop, entry, (loop.model ?? "").trim() || cfg.model || "", now, "event", () => {}, it.text);
        rt.loops[loop.id] = entry;
        touched = true;
        fired.push({ loop: `${space}/${loop.id}`, item: it.key, ok: !!pr?.ok });
      }
    }
    if (touched) { writeRuntime(t.path, rt); try { writeDoc(root, t.path, doc); } catch { /* best effort */ } }
  }
  return { fired };
}

async function runDomain(domainDir: string, cfg: LoopsConfig, now: number): Promise<number> {
  const doc = readDoc(domainDir, resolve(cfg.vaultPath));
  if (!doc) return 0;
  const rt = readRuntime(domainDir);
  const due = doc.loops.filter((l) => isDue(l, now));
  // Watch loops: fingerprint what they watch; run only the ones that changed.
  let watched = false;
  for (const l of doc.loops) {
    if (!l.watch) continue;
    const entry: LoopRtEntry = rt.loops[l.id] ?? { history: [], pending: [] };
    const before = entry.watch?.lastCheck;
    if (await checkWatch(l, entry, domainDir, now)) due.push(l);
    if (entry.watch?.lastCheck !== before) { rt.loops[l.id] = entry; watched = true; }
  }
  if (due.length === 0) { if (watched) writeRuntime(domainDir, rt); return 0; }

  // The general domain dir maps to the label "general"; everything else by dir name.
  const domainLabel = resolve(domainDir) === resolve(generalDir(cfg.vaultPath)) || resolve(domainDir) === resolve(cfg.vaultPath) ? "general" : basename(domainDir);
  const state = safeRead(v4ContentPath(domainDir, "memory/state.md", "_state.md")) || safeRead(join(domainDir, "state.md"));
  // Domains keep durable memory in _memory.md; apps (domain parity) use MEMORY.md.
  // Read whichever exists so an app loop gets the same standing context.
  const memory = safeRead(v4ContentPath(domainDir, "memory/memory.md", "_memory.md")) || safeRead(join(domainDir, "MEMORY.md"));
  // Curated high-level intents touching this domain — the compounding signal.
  const domainIntents = readDomainIntents(resolve(cfg.vaultPath), domainLabel);

  const clis = await detectClis();
  // A playbook loop runs its playbook, which finds its own CLI; only the
  // steward and briefing loops below need one here.
  const cli = clis.find((c) => c.kind === cfg.provider) ?? clis[0];

  let advanced = 0;
  for (const loop of due) {
    try {
      const entry: LoopRtEntry = rt.loops[loop.id] ?? { history: [], pending: [] };
      // Playbook loops run their playbook on the cadence (never the steward prompt).
      if (loop.playbook) {
        const pr = await runPlaybookLoop(cfg, resolve(cfg.vaultPath), domainDir, loop, entry, (loop.model ?? "").trim() || cfg.model || "", now, "schedule");
        rt.loops[loop.id] = entry;
        if (pr?.ok) advanced += 1;
        continue;
      }
      if (!cli) throw new Error("no CLI available to run loops");
      // Briefing loops synthesize + deliver a digest on their cadence (no steward pass).
      if (loop.kind === "briefing") {
        const bModel = (loop.model && loop.model.trim()) ? loop.model.trim() : (cfg.model || "");
        const r = await runBriefingLoop({ cfg, root: resolve(cfg.vaultPath), domainDir, domainLabel, doc, loop, cli, runModel: bModel, state, memory, now, rt, entry, onPhase: () => {} });
        if (r.ok) advanced += 1;
        continue;
      }
      const out = await runChatTurn({
        prompt: buildPrompt(doc, loop, domainLabel, state, memory, entry, domainIntents, false, "", syncedAppsContext(domainDir, 4000)),
        cwd: domainDir,
        cli,
        model: cfg.model || "",
        guard: LOOP_GUARD,
        isFirst: true,
        signal: AbortSignal.timeout(LOOP_TURN_TIMEOUT_MS),
        bare: true,
      });
      const res = parseResult(out);
      loop.lastRunTs = now;
      if (res) {
        // Surface text actions on the loop (back-compat: the UI reads loop.actions).
        loop.actions = res.actions.map((a) => a.text);
        // Act: file concrete auto-approved steps as real tasks; queue the rest
        // (anything needing money/contact/decision) as pending approvals so the
        // loop ASKS instead of assuming.
        const created: string[] = [];
        // Rebuild pending from THIS run's approvals (deduped) rather than
        // appending, so repeated scheduled runs don't pile up near-duplicates.
        const nextPending: { text: string; ts: number }[] = [];
        const seenP = new Set<string>();
        for (const a of res.actions) {
          if (a.needsApproval) {
            const key = a.text.trim().toLowerCase();
            if (!seenP.has(key)) { seenP.add(key); nextPending.push({ text: a.text, ts: now }); }
          } else if (a.task) {
            if (appendTask(domainDir, a.text, { due: a.due, priority: a.priority })) created.push(a.text);
          }
        }
        entry.pending = nextPending;
        if (loop.type === "closed" && res.done) loop.status = "done";
        // Learn: record this run so the next one builds on it and doesn't repeat.
        entry.history.unshift({ ts: now, actions: res.actions.map((a) => a.text), note: res.note, done: res.done, tasksCreated: created });
        entry.history = entry.history.slice(0, MAX_HISTORY);
        rt.loops[loop.id] = entry;
        advanced += 1;
        // System activity: one event per scheduled run + per filed task.
        logActivity(resolve(cfg.vaultPath), { type: "loop_run", domain: basename(domainDir), title: `${loop.name} ran`, detail: res.note || undefined, status: "ok", ref: loop.id });
        for (const t of created) logActivity(resolve(cfg.vaultPath), { type: "task_filed", domain: basename(domainDir), title: `Filed task: ${t}`, status: "ok", ref: loop.id });
      }
    } catch (e) {
      // Best-effort: stamp the run so a persistently-failing loop doesn't spin
      // every wake, and move on to the next loop.
      loop.lastRunTs = now;
      console.error(`[loops] ${domainLabel}/${loop.name}: ${String(e).slice(0, 160)}`);
    }
  }

  // Persist the whole doc once per domain (full-document write, like _state.md),
  // plus the engine-owned runtime (history + pending approvals).
  try { writeDoc(resolve(cfg.vaultPath), domainDir, doc); } catch { /* best effort */ }
  writeRuntime(domainDir, rt);
  return advanced;
}

// Execute a single APPROVED loop action for real, using the agent's actual tools
// and connectors (MCP servers, file ops, configured app connectors). The user has
// already approved this specific action in the UI, so the agent is told to DO it —
// but only it, and to refuse cleanly if no connector can. Returns the agent's
// report of what it did (captured by the desktop, recorded as a decision).
export async function executeAction(cfg: LoopsConfig, domainName: string, action: string): Promise<string> {
  const root = resolve(cfg.vaultPath);
  // Presence first (agent mesh): a live tab holding this domain gets the work
  // instead of a second, headless runner on the same domain.
  const { routeDelivery } = await import("./hub.ts");
  const route = await routeDelivery(domainName);
  if (route.to === "wait") return `NO_CONNECTOR: the ${domainName} tab is busy (held by ${route.holder}); run it again when that tab is idle.`;
  if (route.to === "tab") {
    const { realHerdr } = await import("./spaces.ts");
    realHerdr(["pane", "run", route.pane, `Approved action, do it now with your tools and nothing beyond it, then report what you did: ${action.replace(/\s+/g, " ").slice(0, 2000)}`]);
    const report = `Handed to the live ${domainName} tab, which holds the domain; it reports there.`;
    logActivity(root, { type: "loop_exec", domain: domainName, title: `Handed to the ${domainName} tab`, detail: action.slice(0, 400), status: "ok" });
    auditAction(root, { ts: Date.now(), domain: domainName, action, outcome: "executed", provider: "tab", report });
    return report;
  }
  const found = scanVault(root).find((d) => d.name === domainName);
  const domainDir = found?.path ?? join(root, "domains", domainName);
  const clis = await detectClis();
  const cli = clis.find((c) => c.kind === cfg.provider) ?? clis[0];
  if (!cli) throw new Error("no CLI available to execute the action");
  const state = safeRead(v4ContentPath(domainDir, "memory/state.md", "_state.md")) || safeRead(join(domainDir, "state.md"));
  const prompt = [
    `You are carrying out an action the user has EXPLICITLY APPROVED in the "${domainName}" domain of their personal life-OS.`,
    `Do it now using the tools and connectors available to you: MCP servers, file operations, and any configured app connectors (email, calendar, etc.).`,
    "",
    `APPROVED ACTION:`,
    action,
    "",
    state ? `DOMAIN CONTEXT (from _state.md):\n${state.slice(0, 2000)}` : "",
    "",
    `RULES:`,
    `- Actually perform the action with a real tool/connector. Do not merely describe it.`,
    `- Do NOT do anything beyond this one approved action.`,
    `- If NO available tool or connector can perform it, do nothing and reply with exactly: "NO_CONNECTOR: <one-line reason>".`,
    `- When finished, reply with a one-paragraph report of precisely what you did, including any IDs, links, or recipients.`,
    opCliNote(),
  ].filter(Boolean).join("\n");
  const out = await runChatTurn({
    prompt,
    cwd: domainDir,
    cli,
    model: cfg.model || "",
    guard: LOOP_GUARD,
    isFirst: true,
    signal: AbortSignal.timeout(LOOP_TURN_TIMEOUT_MS),
    bare: false, // full operating manual — the agent SHOULD take action here
    act: true,   // user-approved: let the agent actually use its tools/connectors
  });
  const report = out.trim();
  // System activity: record the execution + its outcome.
  const noConn = report.startsWith("NO_CONNECTOR");
  logActivity(root, {
    type: "loop_exec",
    domain: domainName,
    title: `Executed: ${action.length > 80 ? action.slice(0, 80) + "…" : action}`,
    detail: report.slice(0, 400),
    status: noConn ? "error" : "ok",
  });
  // Append-only action audit (C1/O94).
  auditAction(root, {
    ts: Date.now(), domain: domainName, action,
    outcome: noConn ? "no_connector" : "executed",
    provider: cfg.provider, model: cfg.model || undefined, report,
  });
  return report;
}

// ── AI-task steward (Workflows-Kanban P0) ────────────────────────────────────
// A task with `~owner:ai` is work the user HANDED to the AI from the board. This
// is the autonomous half: pick up AI-owned tasks that are still open (todo/doing,
// not blocked/review/done) and either DO them or, if consequential, pause them for
// the user. Outcomes flow back through the same files the desktop reads:
//   - did it          → task `~status:review`  (shows in the Decision Inbox to accept)
//   - needs a decision → task `~status:blocked` (shows in the Decision Inbox to approve)
//   - no connector     → task `~status:blocked` (surfaced so the user can intervene)
// Capped per pass so a backlog can't fan out into a runaway of agent runs.
const AI_TASK_BUDGET = 3;

function openAiTasks(domainDir: string): Task[] {
  return readTasks(domainDir).filter((t) => {
    if (t.owner !== "ai" || t.done || !t.id || t.trashed) return false; // skip trashed
    const st = effectiveStatus(t);
    return st === "todo" || st === "doing";
  });
}

// Run ONE AI-owned task. Returns the resulting status it was moved to (or null on
// a transient failure — the task is left as-is to retry next pass).
async function runAiTask(domainDir: string, cfg: LoopsConfig, task: Task): Promise<string | null> {
  const clis = await detectClis();
  const cli = clis.find((c) => c.kind === cfg.provider) ?? clis[0];
  if (!cli) throw new Error("no CLI available to run AI tasks");
  const domainName = basename(domainDir);
  const state = safeRead(v4ContentPath(domainDir, "memory/state.md", "_state.md")) || safeRead(join(domainDir, "state.md"));
  // Autonomy gate (B7/O5/A-05): only ACT when the user opted in AND the action
  // isn't consequential. A financial/irreversible/external-send/credential task
  // is NEVER auto-executed — it's always proposed for explicit approval, even
  // with autonomy enabled.
  // Single policy decision via the broker (C1): taxonomy + autonomy gate.
  const { cls, mayAutoExecute: autonomous } = decideAction(task.text, { autonomousActs: cfg.autonomousActs === true });
  const actLines = autonomous
    ? [
        `DECIDE then ACT:`,
        `- If this task SPENDS money, CONTACTS someone, is IRREVERSIBLE, or needs a decision/info only the user can give: do NOT do it. Reply with exactly "NEEDS_APPROVAL: <one-line what you'd do and why it needs the user>".`,
        `- Else, actually perform it now using your tools/connectors (MCP servers, file ops, configured app connectors). Don't merely describe it.`,
        `- If no available tool/connector can perform it, reply with exactly "NO_CONNECTOR: <one-line reason>".`,
        `- When you DID it, reply with a one-paragraph report of precisely what you did (IDs, links, recipients).`,
        ...(opCliNote() ? [opCliNote()] : []),
      ]
    : [
        `PROPOSE ONLY — autonomous execution is OFF. You must NOT use any tools/connectors, send anything, spend anything, or modify anything.`,
        `- Produce a concise PLAN of exactly what you would do to complete this task: the steps, who/what each step touches, and anything irreversible.`,
        `- Reply with "NEEDS_APPROVAL: <your plan>". The user reviews and approves in the Decision Inbox before anything runs.`,
      ];
  const prompt = [
    `You are working an AI-owned task the user assigned to you on their board, in the "${domainName}" domain of their personal life-OS.`,
    `You are in the LABOR seat, not the decision seat: do the legwork, but the user makes any real call.`,
    "",
    `TASK:`,
    task.text,
    "",
    state ? `DOMAIN CONTEXT (from _state.md):\n${state.slice(0, 1500)}` : "",
    "",
    ...actLines,
  ].filter(Boolean).join("\n");
  const out = (await runChatTurn({
    prompt,
    cwd: domainDir,
    cli,
    model: cfg.model || "",
    guard: LOOP_GUARD,
    isFirst: true,
    signal: AbortSignal.timeout(LOOP_TURN_TIMEOUT_MS),
    bare: false,
    act: autonomous,
  })).trim();

  const head = out.slice(0, 40).toUpperCase();
  const next = head.startsWith("NEEDS_APPROVAL") || head.startsWith("NO_CONNECTOR") ? "blocked" : "review";
  if (task.id) setTaskStatus(domainDir, task.id, next);
  // Append-only action audit (C1/O94).
  auditAction(resolve(cfg.vaultPath), {
    ts: Date.now(), domain: basename(domainDir), action: task.text, cls,
    outcome: head.startsWith("NO_CONNECTOR") ? "no_connector"
      : head.startsWith("NEEDS_APPROVAL") ? "proposed" : "executed",
    provider: cfg.provider, model: cfg.model || undefined, report: out,
  });
  return next;
}

// Work this domain's AI-owned tasks (up to the per-pass budget). Returns count handled.
async function consumeAiTasks(domainDir: string, cfg: LoopsConfig): Promise<number> {
  const queue = openAiTasks(domainDir).slice(0, AI_TASK_BUDGET);
  let handled = 0;
  for (const task of queue) {
    try {
      const r = await runAiTask(domainDir, cfg, task);
      if (r) handled += 1;
    } catch (e) {
      console.error(`[loops] ${basename(domainDir)} ai-task: ${String(e).slice(0, 160)}`);
    }
  }
  return handled;
}

// Every loop/AI-task target in the vault, by display name + resolved path:
// scanned domains (v3 + legacy layouts), the general domain, AND connected apps
// (#32 app-scoped loops: an app is "a domain with a little bit more", so it can
// carry _loops.json + AI tasks just like a domain). A DISABLED app is fully
// inert and never returned, so its loops never run. Deduped by resolved path so
// an app surfaced by more than one scanner is visited once.
export function discoverLoopTargets(root: string): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  const seen = new Set<string>();
  const add = (name: string, path: string): void => {
    const r = resolve(path);
    if (seen.has(r)) return;
    seen.add(r);
    out.push({ name, path });
  };
  for (const d of scanVault(root)) add(d.name, d.path);
  add("general", generalDir(root));
  // App targets: vault apps (data/apps/<id>) that aren't disabled. They run the
  // SAME runDomain path as a domain (reads <dir>/_loops.json, state.md, MEMORY.md).
  for (const a of scanApps(root)) {
    if (a.enabled === false) continue;
    add(a.id, a.path);
  }
  // Active missions run their own loops (a weekly practice check-in, a fare
  // watch); paused, completed and archived ones never do.
  const mroot = join(root, "data", "missions");
  if (existsSync(mroot)) {
    for (const slug of readdirSync(mroot)) {
      if (slug.startsWith("_") || slug.startsWith(".")) continue;
      const md = safeRead(join(mroot, slug, "mission.md"));
      if (/^status:\s*active\s*$/m.test(md)) add(`mission/${slug}`, join(mroot, slug));
    }
  }
  return out;
}

// One pass across every domain AND connected app. Discovery goes through
// scanVault + scanApps so it finds domains in BOTH the v3 (vault/domains/<d>)
// and legacy (vault/<d>) layouts, the general domain, and every enabled app,
// with each one's resolved path. Advances due loops AND works AI-owned tasks.
export async function loopsOnce(cfg: LoopsConfig): Promise<{ domains: number; loops: number; aiTasks: number }> {
  const root = resolve(cfg.vaultPath);
  // Cross-process lock (B7/O25): the desktop and the launchd daemon can both fire
  // this pass; without a lock they race on _loops/_tasks and can double-run AI
  // tasks (lost writes / duplicate actions). Skip the pass if another holds it.
  const logDir = runtimePath(root, "_log");
  try { mkdirSync(logDir, { recursive: true }); } catch { /* already exists */ }
  const result = await withLock(join(logDir, "loops.lock"), async () => {
    const now = Date.now();
    let domains = 0;
    let loops = 0;
    let aiTasks = 0;

    // Playbooks replace loops: a loop added since (by an agent, a fold, an
    // older app on another machine) is carried into a playbook first.
    try { migrateLoops(root, { now }); } catch (e) { console.error(`[loops] carry loops into playbooks: ${String(e).slice(0, 160)}`); }
    // Domains + the general domain + every enabled app (app-scoped loops).
    const targets = discoverLoopTargets(root);
    for (const d of targets) {
      try {
        let touched = false;
        if (existsSync(loopsFile(d.path)) || scheduledPlaybooks(root, loopSpace(root, d.path)).length) {
          const n = await runDomain(d.path, cfg, now);
          if (n > 0) { loops += n; touched = true; }
        }
        // AI tasks are independent of loop definitions — a domain can have AI-owned
        // tasks without any loops.
        const a = await consumeAiTasks(d.path, cfg);
        if (a > 0) { aiTasks += a; touched = true; }
        if (touched) domains += 1;
      } catch (e) {
        console.error(`[loops] ${d.name}: ${String(e).slice(0, 160)}`);
      }
    }
    // The Sentinel's radar fires event playbooks (hub only, like every loop).
    try {
      const { readRadar, computeRadar } = await import("./radar.ts");
      const r = readRadar(root, now) ?? (await computeRadar(root, { now }));
      const ev = await fireEventTriggers(cfg, r.items, now);
      loops += ev.fired.length;
    } catch (e) { console.error(`[loops] event triggers: ${String(e).slice(0, 160)}`); }
    return { domains, loops, aiTasks };
  });
  // null = another process held the lock; treat as a no-op pass.
  return result ?? { domains: 0, loops: 0, aiTasks: 0 };
}

// The long-running daemon: wake on the interval, advance any due loops.
export async function runLoopsDaemon(cfg: LoopsConfig): Promise<void> {
  const interval = Math.max(60, cfg.intervalSec) * 1000;
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on("SIGINT", () => { stop(); console.log("\n[loops] stopped"); process.exit(0); });
  process.on("SIGTERM", () => { stop(); process.exit(0); });

  const live = { ...cfg, vaultPath: resolve(cfg.vaultPath) };
  console.log(`[loops] running domain loops every ${Math.round(interval / 1000)}s (each loop on its own cadence)`);
  while (!stopped) {
    try {
      const { domains, loops, aiTasks } = await loopsOnce(live);
      if (loops > 0 || aiTasks > 0) console.log(`[loops] advanced ${loops} loop(s) + ${aiTasks} AI task(s) across ${domains} domain(s)`);
    } catch (e) {
      console.error(`[loops] pass error: ${String(e).slice(0, 200)}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}
