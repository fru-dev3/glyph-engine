import { hostname } from "node:os";
import { scopeFromEnv, scopeToolCall, scopedTools, validScope } from "./mcp-scope.ts";
import { parseHandoff } from "./agent-contract.ts";
import { logActivity } from "./activity.ts";
import { existsSync } from "node:fs";
// Every vault read goes through the crypto-aware reader: on an encrypted vault
// a raw readFileSync handed MCP clients ciphertext for every read tool.
import { vreadFile } from "./vault-session.ts";
import { dirname, join } from "node:path";
import { v4ContentPath, v4DirPath } from "./vault-layout-v4.ts";
import { timingSafeEqual } from "node:crypto";
import { buildRoot } from "./path-safety.ts";
import { detectClis, runChatTurn } from "./cli-bridge.ts";
import { scanVault, scanApps, type Domain } from "./vault.ts";
import { buildCouncilPanel, runCouncilOneShot } from "./council-runner.ts";
import { classifyAsCouncilWorthy } from "./auto-council.ts";
import { readAutoCouncil, readBunker } from "./config.ts";
import { isLockSet } from "./lock.ts";
import { writeTurnSummary } from "./auto-summary.ts";
import { appendDecision, readDecisions, domainDir, runtimeFile } from "./decisions.ts";
import { buildRecommendations } from "./recommendations.ts";
import { runSurface } from "./surface.ts";
import { readTasks, writeTasks, setTaskStatus, effectiveStatus } from "./tasks.ts";
import { appendTask, runOneLoop, executeAction, readLoops, DEFAULT_LOOPS, type LoopsConfig } from "./daemon-loops.ts";
import { gateAction } from "./broker.ts";
import { isAuto } from "./autonomy.ts";
import { syncApp } from "./daemon-sync.ts";
import { mergeApp, readMirrorCache, syncMirrorApp, type MirrorApp, type MirrorDoc } from "./apps-mirror.ts";
import { connectApp } from "./connect-app.ts";
import { vappendLine } from "./vault-session.ts";
import { VERSION } from "./version.ts";
import { mcpConfigPath, readOrCreateMcpToken } from "./mcp-config.ts";

// Minimal MCP server (Model Context Protocol). Speaks JSON-RPC 2.0 over
// stdio - the standard transport every MCP client (Claude Desktop, Cursor,
// Continue, Goose, ChatGPT Desktop with MCP) speaks. No SDK dependency:
// the protocol is small enough that hand-rolling it is cleaner than
// pulling in @modelcontextprotocol/sdk and keeping it pinned.
//
// What we expose: prevAIl's intelligence layer (council, vault domains,
// state, briefings) as MCP tools. The host LLM does the chat UX; we
// provide the parallel-models + vault-aware reasoning.
//
// Stdio rules: stdin lines are JSON-RPC requests, stdout lines are JSON-RPC
// responses. ALL logging goes to stderr (anything on stdout that isn't
// valid JSON-RPC crashes the client). No exceptions.

export interface JsonRpcReq {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: unknown;
}

interface JsonRpcRes {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}

const SERVER_INFO = {
  name: "glyph-bot",
  version: VERSION,
};

const PROTOCOL_VERSION = "2024-11-05";

// The connected MCP client, captured from initialize's clientInfo.name and
// normalized to a surface slug, so prompts captured over MCP carry their TRUE
// provenance (codex / gemini / claude / antigravity / cursor / …) - not the
// answering CLI or, worse, the domain. One client per stdio process, so a
// module-level value is correct.
let mcpClientSurface = "mcp";

function normalizeClientSurface(name: string | undefined): string {
  const n = (name ?? "").toLowerCase();
  if (!n) return "mcp";
  if (n.includes("claude")) return "claude";
  if (n.includes("codex")) return "codex";
  if (n.includes("gemini")) return "gemini";
  if (n.includes("antigravity") || n.includes("agy")) return "antigravity";
  if (n.includes("cursor")) return "cursor";
  if (n.includes("cline")) return "cline";
  if (n.includes("goose")) return "goose";
  if (n.includes("continue")) return "continue";
  if (n.includes("opencode")) return "opencode";
  const slug = n.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "mcp";
}

function log(line: string): void {
  process.stderr.write(`[prevail-mcp] ${line}\n`);
}

function send(msg: JsonRpcRes | { jsonrpc: "2.0"; method: string; params?: unknown }): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

export interface McpServerOptions {
  // Skip the parent-process safety check. Lets the server boot from cron,
  // launchd, systemd, or any detached parent - the user is explicitly
  // taking responsibility for the trust boundary.
  unsafeDetach?: boolean;
  // MCP-1: require the per-request `_meta.authorization` token. This is a
  // NETWORK control - meaningful only when the server is exposed beyond the
  // local stdio pipe. Over plain stdio the OS process boundary plus
  // verifyParentProcess() already secure the channel, and generic stdio
  // clients (Claude Code, Codex, Gemini CLI) can't attach the token, so
  // requiring it there just breaks them. Default: false (stdio).
  network?: boolean;
}

export async function runMcpServer(
  vaultPath: string,
  opts: McpServerOptions = {},
): Promise<void> {
  if (!existsSync(vaultPath)) {
    log(`vault not found: ${vaultPath}`);
    process.exit(1);
  }

  // Parent-process verification. Refuse to run when the parent isn't a
  // TTY and isn't a known IDE / MCP-host binary - the typical case for
  // "something unexpected started the server" (cron, launchd, an
  // attacker-controlled wrapper). The user can override with
  // --unsafe-detach when they actually want a detached launch.
  if (!opts.unsafeDetach) {
    const verdict = verifyParentProcess();
    if (!verdict.ok) {
      log(verdict.message);
      process.exit(1);
    }
  }

  // Read (or create) the persisted auth token. Only ENFORCED in network mode
  // (see McpServerOptions.network); over stdio the token is not required so
  // generic stdio clients work out of the box.
  const requireToken = !!opts.network;
  const token = readOrCreateMcpToken();

  log(`starting · vault=${vaultPath}${requireToken ? " · network (token required)" : " · stdio"}`);

  const scope = scopeFromEnv();
  if (scope && !validScope(vaultPath, scope)) {
    log(`PREVAIL_DOMAIN="${scope}" is not a domain in this vault`);
    process.exit(1);
  }
  const tools = mcpTools();

  // Print the token-discovery hint once, on stderr, so a human launching the
  // server in network mode can find their token. Never on stdout - that
  // channel is reserved for valid JSON-RPC frames. Skipped over stdio (no
  // token is required there).
  if (requireToken) {
    log(`send your token in _meta.authorization. Token: prevail-<...> (${mcpConfigPath()})`);
  }

  for await (const line of readStdinLines()) {
    let req: JsonRpcReq;
    try {
      req = JSON.parse(line) as JsonRpcReq;
    } catch {
      log(`malformed JSON-RPC: ${line.slice(0, 200)}`);
      continue;
    }
    const id = req.id ?? null;
    // Auth check - only in network mode, and initialize is always exempt
    // (it's the handshake). Over stdio (requireToken=false) the token is not
    // required, so generic stdio clients work without attaching `_meta`.
    if (requireToken && req.method !== "initialize" && !isAuthorized(req, token)) {
      if (req.id !== undefined && req.id !== null) {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32001,
            message:
              "unauthorized - Glyph Bot MCP requires a valid token; see ~/.prevail/mcp.json",
          },
        });
      }
      continue;
    }
    try {
      const result = await dispatch(req, tools, vaultPath, scope);
      // Notifications have id=null and expect no response.
      if (req.id !== undefined && req.id !== null) {
        send({ jsonrpc: "2.0", id, result });
      }
    } catch (err) {
      const e = err as Error;
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: e.message ?? "tool error" },
      });
    }
  }
}

// Pull the bearer token off a JSON-RPC request and verify it against the
// persisted server token in constant time. Accepts either MCP's
// `_meta.authorization` convention or a top-level `authorization` field
// (some clients put it there). Both must be `prevail-<hex>`.
function isAuthorized(req: JsonRpcReq, expectedToken: string): boolean {
  const params = (req.params ?? {}) as Record<string, unknown> & {
    _meta?: Record<string, unknown>;
  };
  const fromMeta = typeof params._meta?.authorization === "string"
    ? (params._meta!.authorization as string)
    : null;
  const fromTop = typeof params.authorization === "string"
    ? (params.authorization as string)
    : null;
  const raw = fromMeta ?? fromTop;
  if (!raw) return false;
  const prefix = "prevail-";
  if (!raw.startsWith(prefix)) return false;
  const presented = raw.slice(prefix.length);
  // timingSafeEqual requires equal length - guard up front so we never
  // throw + leak timing via the catch path.
  if (presented.length !== expectedToken.length) return false;
  try {
    return timingSafeEqual(
      Buffer.from(presented, "utf8"),
      Buffer.from(expectedToken, "utf8"),
    );
  } catch {
    return false;
  }
}

// Inspect process.ppid to confirm the parent is something we expect to
// see launching a stdio MCP server (a TTY-attached shell, an IDE/agent
// binary, a known MCP host). Anything else gets refused unless the user
// passed --unsafe-detach. The check is conservative on purpose: a false
// positive (refusing a legitimate launch) is cheaper than a false
// negative (silently serving cron / a random daemon).
interface ParentVerdict {
  ok: boolean;
  message: string;
}

const KNOWN_PARENT_HINTS = [
  "vscode",
  "Code Helper",
  "Code.app",
  "cursor",
  "Cursor.app",
  "jetbrains",
  "intellij",
  "claude",
  "Claude",
  "ides",
  // Common MCP host launchers - Goose, Continue, Cline, mcp-cli, the
  // official @modelcontextprotocol/inspector + sdk.
  "goose",
  "continue",
  "cline",
  "mcp",
];

function verifyParentProcess(): ParentVerdict {
  // A TTY-attached stdin is the easy path: the user typed `prevail mcp`
  // themselves. We don't need to know who the parent is in that case.
  if (process.stdin.isTTY === true) {
    return { ok: true, message: "tty parent" };
  }
  const ppid = process.ppid;
  if (typeof ppid !== "number" || ppid <= 0) {
    return {
      ok: false,
      message:
        "glyph-bot mcp refuses to run from detached / unknown parent (no ppid available). " +
        "If you're sure this is intentional, pass --unsafe-detach.",
    };
  }
  let cmd = "";
  try {
    // ps is portable across macOS + Linux; argv-array form so prompt
    // content / paths with spaces can never be interpreted as shell.
    const proc = Bun.spawnSync({
      cmd: ["ps", "-o", "command=", "-p", String(ppid)],
      stdout: "pipe",
      stderr: "pipe",
    });
    cmd = (proc.stdout?.toString() ?? "").trim();
  } catch {
    cmd = "";
  }
  const lower = cmd.toLowerCase();
  for (const hint of KNOWN_PARENT_HINTS) {
    if (cmd.includes(hint) || lower.includes(hint.toLowerCase())) {
      return { ok: true, message: `known parent: ${cmd}` };
    }
  }
  return {
    ok: false,
    message:
      `glyph-bot mcp refuses to run from detached / unknown parent ` +
      `(PID ${ppid}, command ${cmd || "<unknown>"}). ` +
      `If you're sure this is intentional, pass --unsafe-detach.`,
  };
}

export async function dispatch(req: JsonRpcReq, tools: McpTool[], vaultPath: string, scope: string | null = null): Promise<unknown> {
  switch (req.method) {
    case "initialize": {
      const p = (req.params ?? {}) as { clientInfo?: { name?: string } };
      mcpClientSurface = normalizeClientSurface(p.clientInfo?.name);
      log(`client: ${mcpClientSurface}${p.clientInfo?.name ? ` (${p.clientInfo.name})` : ""}`);
      return {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: SERVER_INFO,
        capabilities: { tools: {} },
      };
    }
    case "notifications/initialized":
      // Spec-required notification from the client after init. No response.
      return undefined;
    case "tools/list":
      return { tools: scopedTools(scope, tools) };
    case "tools/call": {
      const p = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      const name = p.name ?? "";
      const verdict = scopeToolCall(vaultPath, scope, name, p.arguments ?? {});
      if (!verdict.ok) throw new Error(verdict.error);
      const content = await callTool(name, verdict.args, vaultPath);
      return { content };
    }
    case "ping":
      return {};
    default:
      throw new Error(`method not found: ${req.method}`);
  }
}

interface McpContent {
  type: "text";
  text: string;
}

async function callTool(name: string, args: Record<string, unknown>, vaultPath: string): Promise<McpContent[]> {
  switch (name) {
    case "council":
      return wrapText(await tCouncil(args, vaultPath));
    case "chat":
      return wrapText(await tChat(args, vaultPath));
    case "list_domains":
      return wrapText(tListDomains(vaultPath));
    case "read_state":
      return wrapText(tReadState(args, vaultPath));
    case "read_log":
      return wrapText(tReadLog(args, vaultPath));
    case "read_intents":
      return wrapText(tReadIntents(args, vaultPath));
    case "read_decisions":
      return wrapText(tReadDecisions(args, vaultPath));
    case "entities_search": {
      const en = await import("./entities.ts");
      const idx = en.readIndex(vaultPath).generated_ts ? en.readIndex(vaultPath) : en.buildIndex(vaultPath);
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(200, Math.floor(args.limit)) : 20;
      const hits = en.searchEntities(idx, typeof args.query === "string" ? args.query : "", { kind: typeof args.kind === "string" ? args.kind : undefined, limit });
      if (!hits.length) return wrapText("No matching entities.");
      return wrapText(hits.map((e) => `${e.id}  ${e.name} (${e.kind})  ${e.conversations} conversations${e.saved ? ", saved" : ""}`).join("\n"));
    }
    case "entity_context": {
      const en = await import("./entities.ts");
      const idx = en.readIndex(vaultPath).generated_ts ? en.readIndex(vaultPath) : en.buildIndex(vaultPath);
      const d = en.entityDetail(vaultPath, idx, typeof args.id === "string" ? args.id : "");
      return wrapText(d ? en.entityContextText(d) : `No entity "${String(args.id ?? "")}".`);
    }
    case "list_projects": {
      const { readProjectsIndex } = await import("./prompt-projects.ts");
      const idx = readProjectsIndex(vaultPath);
      if (!idx) return wrapText("No projects yet. Run `prevail projects build`.");
      const projects = idx.projects.map(({ keys: _k, tools: _t, monthly: _m, ...p }) => p);
      return wrapText(JSON.stringify({ generated_ts: idx.generated_ts, model: idx.model, projects, recommendations: idx.recommendations }, null, 2));
    }
    case "read_project": {
      const { replayPrompt } = await import("./prompt-projects.ts");
      const slug = typeof args.slug === "string" ? args.slug : "";
      try { return wrapText(replayPrompt(vaultPath, slug, args.with_prompts === true)); } catch (e) { return wrapText((e as Error).message); }
    }
    case "create_mission":
    case "set_mission_status":
    case "complete_mission":
      return wrapText(await (await import("./missions-mcp.ts")).missionWriteTool(vaultPath, name as import("./missions-mcp.ts").MissionWrite, args));
    case "list_missions": {
      const { listMissions } = await import("./missions.ts");
      const st = typeof args.status === "string" ? args.status : "all";
      const l = listMissions(vaultPath, { status: st as "all" });
      if (!l.length) return wrapText("No projects yet.");
      return wrapText(JSON.stringify(l.map((m) => ({ id: m.id, name: m.name, status: m.status, outcome: m.outcome, target: m.target, domains: m.domains, milestones: `${m.progress.milestones.done} of ${m.progress.milestones.total}`, budget: m.progress.budget.planned ? `$${m.progress.budget.used} of $${m.progress.budget.planned}` : null, days_left: m.progress.days.left })), null, 2));
    }
    case "read_mission": {
      const { missionView, missionTasks } = await import("./missions.ts");
      const slug = typeof args.slug === "string" ? args.slug : "";
      const v = missionView(vaultPath, slug);
      if (!v) return wrapText(`No project "${slug}".`);
      const { readFileSync } = await import("node:fs");
      const { resolveDomainDir } = await import("./path-safety.ts");
      let log: string[] = [];
      try { log = readFileSync(`${resolveDomainDir(vaultPath, `_mission-${v.slug}`)}/memory/log.md`, "utf8").split("\n").filter((l) => l.startsWith("- ")).slice(0, 10); } catch { /* none */ }
      const today = new Date().toISOString().slice(0, 10);
      return wrapText(JSON.stringify({ ...v, next_events: v.links.calendar.filter((e) => e.start.slice(0, 10) >= today).slice(0, 5), open_tasks: missionTasks(vaultPath, v.slug).filter((t) => !t.done), recent_log: log }, null, 2));
    }
    case "mission_context": {
      const { resolveScope, leadText } = await import("./scope.ts");
      try { const sc = await resolveScope(vaultPath, { mission: typeof args.slug === "string" ? args.slug : "" }); return wrapText(leadText(sc.blocks)); } catch (e) { return wrapText((e as Error).message); }
    }
    case "mission_log": {
      const { logLine, readMission } = await import("./missions.ts");
      const slug = typeof args.slug === "string" ? args.slug : "";
      const m = readMission(vaultPath, slug);
      if (!m) return wrapText(`No project "${slug}".`);
      const text = String(args.text ?? "").trim();
      if (!text) return wrapText("text is required");
      return wrapText(`Logged: ${logLine(vaultPath, m.slug, text)}`);
    }
    case "intent_findings":
    case "mirror_findings": {
      const { readFindings, findingsText } = await import("./mirror.ts");
      return wrapText(findingsText(readFindings(vaultPath)));
    }
    case "project_restart": {
      const { restartText } = await import("./project-restart.ts");
      const slug = typeof args.slug === "string" ? args.slug : "";
      const format = args.format === "intent" || args.format === "raw" ? args.format : "handoff";
      try { return wrapText(restartText(vaultPath, slug, format, { withPrompts: args.with_prompts === true })); } catch (e) { return wrapText((e as Error).message); }
    }
    case "read_metrics":
      return wrapText(await tReadMetrics(args, vaultPath));
    case "metric_series":
      return wrapText(await tMetricSeries(args, vaultPath));
    case "read_compass":
      return wrapText(await tReadCompass(args, vaultPath));
    case "check_alignment": {
      const ca = await import("./compass-align.ts");
      const action = String(args.action ?? "").slice(0, 2000);
      if (!action.trim()) throw new Error("action is required");
      const domain = typeof args.domain === "string" && /^[a-z0-9][a-z0-9_-]{0,60}$/.test(args.domain) ? args.domain : "general";
      const gate = ca.ruleGate(vaultPath, action);
      const jc = ca.jobCompass(vaultPath, { ask: action, domains: { owner: domain, consulted: [] } });
      const open = ca.openConflicts(vaultPath).slice(0, 5);
      const lines = [
        gate ? `Rule (${gate.enforcement}): ${gate.decision === "block" ? "BLOCKED" : "asks first"}, ${gate.reason}.` : "Touches no rule that code can check.",
        jc.serves.length ? `Serves: ${jc.serves.map((x) => x.title).join(", ")}.` : "Serves no Compass goal in this domain (unlinked).",
        ...(jc.costs.length ? [`Watch: ${jc.costs.map((x) => `${x.title} (${x.why})`).join("; ")}.`] : []),
        ...(open.length ? ["Open conflicts:", ...open.map((c) => `- ${c.question} Evidence: ${c.evidence.join("; ")}`)] : []),
      ];
      return wrapText(lines.join("\n"));
    }
    case "read_today": {
      const t = await import("./today.ts");
      const c = t.composeToday(vaultPath);
      return wrapText(args.format === "json" ? JSON.stringify(c, null, 2) : t.todayText(c));
    }
    case "search_meetings":
      return wrapText((await import("./jot-meetings.ts")).tSearchMeetings(args, vaultPath));
    case "get_meeting_transcript":
      return wrapText((await import("./jot-meetings.ts")).tMeetingTranscript(args, vaultPath));
    case "get_meeting_summary":
      return wrapText((await import("./jot-meetings.ts")).tMeetingSummary(args, vaultPath));
    case "list_meeting_actions":
      return wrapText((await import("./jot-meetings.ts")).tMeetingActions(args, vaultPath));
    case "tell": {
      const t = await import("./tell.ts");
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text is required");
      const r = await t.tell(vaultPath, text, { surface: "mcp", ...(typeof args.domain === "string" && args.domain ? { domain: args.domain } : {}), ...(typeof args.mission === "string" && args.mission ? { mission: args.mission } : {}) });
      return wrapText(`${t.toldReply(r)} (id ${r.id}; undo with: prevail tell undo ${r.id})`);
    }
    case "what_am_i_forgetting": {
      const t = await import("./tell.ts");
      const f = await t.forgetting(vaultPath);
      return wrapText(args.format === "json" ? JSON.stringify(f, null, 2) : t.forgettingText(f));
    }
    case "read_time": {
      const t = await import("./time.ts");
      const r = await t.timeReview(vaultPath);
      if (args.format === "json") return wrapText(JSON.stringify(r, null, 2));
      const w = r.thisWeek;
      return wrapText([w.connected ? `This week: ${w.hours} h on the calendar, ${w.meetings} h of meetings, ${w.focus} h focus, ${w.afterHours} h after hours.` : w.note ?? "", ...w.byValue.map((v) => `- ${v.title}: ${v.hours} h (${v.share}%, rank ${v.rank})`), ...w.lines, r.warning ?? "", ...r.holds.map((h) => `Waiting for a yes: ${h.title}, ${h.start}`), ...r.declines.map((d) => `Drafted, yours to send: ${d.body}`)].filter(Boolean).join("\n"));
    }
    case "weekly_review": {
      const r = await import("./review.ts");
      const card = await r.weeklyReview(vaultPath);
      return wrapText(args.format === "json" ? JSON.stringify(card, null, 2) : r.reviewText(card));
    }
    case "log_checkin": {
      const r = await import("./review.ts");
      try { const c = r.checkin(vaultPath, Number(args.calm), typeof args.note === "string" ? args.note : undefined); return wrapText(`Recorded calm ${c.calm} for the week of ${c.week}.`); } catch (e) { return wrapText((e as Error).message); }
    }
    case "list_specialists": {
      const { loadSpecialists } = await import("./specialists.ts");
      return wrapText(loadSpecialists(vaultPath).map((x) => `${x.on ? "on " : "off"} ${x.name}: returns ${x.returns}, ceiling ${x.ceiling}${x.mandate ? `. ${x.mandate}` : ""}`).join("\n"));
    }
    case "hand_off": {
      const j = await import("./jobs.ts");
      const message = typeof args.message === "string" ? args.message : "";
      if (!message.trim()) return wrapText("message is required");
      const d = await j.dispatch({ vault: vaultPath, message, domain: typeof args.domain === "string" ? args.domain : "general", trigger: "cli" });
      if (d.kind !== "job" || !d.job) return wrapText("That reads as a question, not a job; answer it directly.");
      j.saveJob(vaultPath, d.job);
      if (d.job.startsAlone) j.startJob(vaultPath, d.job.id);
      return wrapText(JSON.stringify({ ...d.job, status: d.job.startsAlone ? "running" : d.job.status }, null, 2));
    }
    case "list_jobs": {
      const j = await import("./jobs.ts");
      if (typeof args.id === "string" && args.id) return wrapText(JSON.stringify(j.jobView(vaultPath, args.id) ?? { error: "no such job" }, null, 2));
      return wrapText(j.listJobs(vaultPath, 30).map((x) => `${x.status.padEnd(14)} ${x.id}  ${x.domains.owner}  ${x.ask.slice(0, 80)}`).join("\n") || "No jobs yet.");
    }
    case "open_decisions": {
      const d = await import("./decision-records.ts");
      // Gut first: a recommendation is shown only after the user's gut call (decisionView).
      const { decisionView } = await import("./decisions-open.ts");
      const open = d.listDecisions(vaultPath).map(decisionView).map((r) => `${r.due ?? "no date"}  ${r.domain}/${r.slug}: ${r.question}${r.gut ? ` (gut: ${r.gut})` : ""}${r.recommendation ? ` (recommendation: ${r.recommendation}, ${r.confidence ?? "medium"} confidence)` : r.recommendationReady ? " (a recommendation is ready once they give a gut call)" : ""}`);
      return wrapText([...(open.length ? open : ["No open decisions."]), "", "Calibration:", d.calibrationText(vaultPath) || "no retros yet"].join("\n"));
    }
    case "read_recommendations":
      return wrapText(tReadRecommendations(vaultPath));
    case "read_surface":
      return wrapText(await tReadSurface(args, vaultPath));
    case "read_memory":
      return wrapText(tReadMemory(args, vaultPath));
    case "list_tasks":
      return wrapText(tListTasks(args, vaultPath));
    case "add_task":
      return wrapText(tAddTask(args, vaultPath));
    case "update_task":
      return wrapText(tUpdateTask(args, vaultPath));
    case "log_decision":
      return wrapText(tLogDecision(args, vaultPath));
    case "list_loops":
      return wrapText(tListLoops(args, vaultPath));
    case "run_loop":
      return wrapText(await tRunLoop(args, vaultPath));
    case "approve_loop_action":
      return wrapText(await tApproveLoopAction(args, vaultPath));
    case "list_apps":
      return wrapText(tListApps(vaultPath) + tListMirrorApps(vaultPath));
    // Knowledge sources, read-only (knowledge-sources.ts enforces every limit).
    case "list_knowledge_sources":
    case "read_knowledge_source":
    case "query_knowledge_database": {
      const { sourceToolCall } = await import("./knowledge-sources.ts");
      const tool = name === "list_knowledge_sources" ? "list_sources" : name === "read_knowledge_source" ? "read_source" : "query_database";
      return wrapText(await sourceToolCall(vaultPath, tool, args));
    }
    case "vault_status":
      return wrapText(tVaultStatus(vaultPath));
    case "sync_app":
      return wrapText(await tSyncApp(args, vaultPath));
    case "list_playbooks":
      return wrapText(await tListPlaybooks(vaultPath));
    case "run_playbook":
      return wrapText(await tRunPlaybook(args, vaultPath));
    case "connect_app":
      return wrapText(await tConnectApp(args, vaultPath));
    case "glyph_agents":
      return wrapText(glyphAgents(["agents"], vaultPath));
    case "glyph_agent_run":
      return wrapText(glyphAgents(["run", String(args.agent ?? ""), String(args.tool ?? ""), JSON.stringify(args.args ?? {})], vaultPath));
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export function mcpTools(): McpTool[] {
  return [
    {
      name: "council",
      description:
        "Run a council across Claude, Codex, Antigravity, and local Ollama in parallel for a high-stakes question. Returns a synthesized verdict that explicitly surfaces where the panel disagreed. Use for decisions where one model's answer would be a single point of view (financial, medical, career, contract review).",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The question to ask the panel." },
          domain: { type: "string", description: "Life domain context (wealth, health, tax, etc.) - must match a folder in the vault." },
        },
        required: ["prompt", "domain"],
      },
    },
    {
      name: "chat",
      description: "Single-CLI chat turn against the named engine. Faster + cheaper than council for routine questions. Returns the assistant reply as a string. Note: when the user has auto-council set to \"auto\" for the domain, a high-stakes judgment call is automatically escalated to the full council and you receive the council verdict instead.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          domain: { type: "string" },
          cli: { type: "string", description: "claude | codex | gemini | ollama" },
          model: { type: "string", description: "Optional model name; defaults to the CLI's default." },
          mission: { type: "string", description: "Optional project slug (from list_missions): the turn runs in the project with its context; domain is then ignored." },
        },
        required: ["prompt", "domain"],
      },
    },
    {
      name: "list_domains",
      description: "List all life domains in the vault with their open-loop count and last-modified timestamp.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_state",
      description: "Read the state.md for a given domain. Returns the raw markdown.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        required: ["domain"],
      },
    },
    {
      name: "read_log",
      description: "Read today's _log/YYYY-MM-DD.md for a domain - the self-curating decision log written by Glyph Engine after every turn.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          date: { type: "string", description: "Optional YYYY-MM-DD; defaults to today." },
        },
        required: ["domain"],
      },
    },
    {
      name: "read_intents",
      description: "Read the intent ledger for a domain - the chronological record of what the user actually asked (their prompts), newest first. Use to understand recent context and recurring themes before answering.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          limit: { type: "number", description: "Max records (default 30)." },
        },
        required: ["domain"],
      },
    },
    {
      name: "entities_search",
      description: "Search the user's Entities (people, places, products such as companies and apps, and things they own) and Events, from their chats, prompts and pages. Returns ids, names, kinds and how many conversations mention each. Use entity_context on an id for the details.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Name or part of a name; empty lists the most mentioned." },
          kind: { type: "string", enum: ["person", "place", "org", "thing"] },
          limit: { type: "number", description: "Max results (default 20)." },
        },
      },
    },
    {
      name: "entity_context",
      description: "Everything the vault knows about one person, place, company/product or thing: the digest of what the user has discussed about it, the user's own notes, recent mentions with dates and excerpts, and what it is often mentioned with.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Entity id (person/sam-rivera) or a name." } },
        required: ["id"],
      },
    },
    {
      name: "read_decisions",
      description: "Read the decision log for a domain - past decisions and council verdicts with their rationale, newest first. Use to avoid re-litigating settled questions and to stay consistent with prior reasoning.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          limit: { type: "number", description: "Max records (default 20)." },
        },
        required: ["domain"],
      },
    },
    {
      name: "list_projects",
      description: "The user's projects: everything they have been building or working on, distilled from their full prompt history across every AI tool, with prompt counts, dates, status, takeaways and open questions, plus cross-project recommendations (tasks, skills, apps, habits, automations).",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_project",
      description: "A project's REPLAY BRIEF: one prompt, distilled by the most capable model from every prompt the user typed about the project (requirements, their corrections and taste rules, decisions, pitfalls), written so a model can rebuild the project from scratch. with_prompts=true appends the full verbatim prompt history.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Project slug from list_projects." },
          with_prompts: { type: "boolean", description: "Append every original prompt, in order (large)." },
        },
        required: ["slug"],
      },
    },
    {
      name: "intent_findings",
      description: "Intent: what the user's own prompts say about them. A few plain findings (instructions they keep restating, share of time on tools vs outcomes, projects that went quiet, late-night correction rate, life areas that never came up) plus the latest weekly letter. Read-only; computed by `prevail intent refresh`.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "project_restart",
      description: "Restart a project with a newer model: the replay brief rendered as a handoff prompt (goal, success criteria, rules the user already had to give, dead ends, open questions), a short intent brief, or the raw prompts. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Project slug from list_projects." },
          format: { type: "string", enum: ["handoff", "intent", "raw"], description: "Default handoff." },
          with_prompts: { type: "boolean", description: "Append every original prompt to the handoff (large)." },
        },
        required: ["slug"],
      },
    },
    {
      name: "list_missions",
      description: "The user's projects: time-bound efforts with an outcome and a target date (a trip, learning an instrument, a remodel), each with its status (active, paused, completed, archived), owner and attached domains, milestones done, budget used and days left. Projects are not prompt groups (list_projects).",
      inputSchema: { type: "object", properties: { status: { type: "string", enum: ["active", "paused", "completed", "archived", "all"], description: "Default all." } } },
    },
    {
      name: "read_mission",
      description: "One project: its fields, domains with roles (owner, consulted, informed), apps, specialists, people, milestones, budget lines and spend, the next linked events, open tasks and the recent log. Takes mission/<slug>, a slug, or an old project/<slug> id.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "mission_context",
      description: "The context blocks a chat turn in this project carries (outcome, progress, memory, tasks, calendar, apps, people), as the app and CLI build them. Read-only.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "mission_log",
      description: "Add one dated line to a project's log (\"Lesson 3 attended\"). Writes only the project's own memory/log.md.",
      inputSchema: { type: "object", properties: { slug: { type: "string" }, text: { type: "string" } }, required: ["slug", "text"] },
    },
    {
      name: "create_mission",
      description: "Ask to start a project (a time-bound effort with an outcome and a target date). A write: it waits for the user's approval in Glyph Studio's Inbox and is done the moment they allow it.",
      inputSchema: { type: "object", properties: { name: { type: "string" }, outcome: { type: "string" }, target: { type: "string", description: "YYYY-MM-DD" }, owner: { type: "string", description: "the owner domain slug" }, consult: { type: "array", items: { type: "string" } }, inform: { type: "array", items: { type: "string" } } }, required: ["name"] },
    },
    {
      name: "set_mission_status",
      description: "Ask to pause, resume, archive or reopen a project. A write behind the user's approval in the Inbox.",
      inputSchema: { type: "object", properties: { mission: { type: "string" }, op: { type: "string", enum: ["pause", "resume", "archive", "reopen"] } }, required: ["mission", "op"] },
    },
    {
      name: "complete_mission",
      description: "Ask to complete a project with its result; the close-out files the summary, lessons, notes and money into the domains, each with Undo for 7 days. A write behind the user's approval in the Inbox.",
      inputSchema: { type: "object", properties: { mission: { type: "string" }, result: { type: "string", enum: ["met", "partly", "not-met", "changed"] }, note: { type: "string" } }, required: ["mission", "result"] },
    },
    {
      name: "read_compass",
      description: "The user's Compass, the chain in their own words: purpose, ranked values (each with an 'enough'), mission statement, vision, measurable objectives, goals and the initiatives under them, plus roles and non-negotiables. Only what the user confirmed is returned as the Compass text; format json also lists lines awaiting confirmation and the tree (every node with its parents and children, and how many are not linked per level); format tree returns only the tree. Read it before advising on plans, priorities or trade-offs.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["text", "json", "tree"], description: "text (default): the confirmed Compass. json: every line with its status, and the tree. tree: the chain as a tree." } } },
    },
    {
      name: "check_alignment",
      description: "Check a plan or action against the user's Compass before doing it: which confirmed non-negotiables it touches (checked in code against measured state where a check exists), what Compass goals and values it serves, and the open conflicts between their goals and paths, each with evidence. Read-only.",
      inputSchema: { type: "object", properties: { action: { type: "string", description: "The plan or action, in a sentence." }, domain: { type: "string", description: "The life domain it belongs to (optional)." } }, required: ["action"] },
    },
    {
      name: "read_metrics",
      description: "The user's metrics, computed from what they already do (AI tools, git, task boards, loops, decisions, prompts, trips, watch history, card statements): this week's glance against their own normal, and every metric with its honesty tier (measured, derived), coverage and the files behind it. No data entry; counts only.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["glance", "list"], description: "glance (default): this week in numbers, as text. list: every metric as JSON." } } },
    },
    {
      name: "metric_series",
      description: "One metric over time: per day or per week values (zeros included) for a metric id from read_metrics (for example m-ai-spend, m-commits, m-shipped).",
      inputSchema: { type: "object", properties: { id: { type: "string" }, per: { type: "string", enum: ["day", "week"] }, count: { type: "number", description: "How many periods back (default 26 weeks or 90 days)." } }, required: ["id"] },
    },
    {
      name: "read_today",
      description: "The user's Today card: at most three things that matter today (each with its thread to a Compass value, or 'unlinked'), one thing falling behind, the nearest open decision, and what else is due. Computed by code from task boards, commitments, decisions and the Compass.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "search_meetings",
      description: "Search the user's Glyph Jot meeting recordings (title, people, tags, summary notes and transcript; every word must match). Empty query lists the newest. Returns one line per meeting with its id, date, length and title, and where the words were found. Read-only.",
      inputSchema: { type: "object", properties: { query: { type: "string", description: "Words to find (all must match). Empty lists recent meetings." }, since: { type: "string", description: "Only meetings on or after this date (YYYY-MM-DD)." }, limit: { type: "number", description: "At most this many (default 20, max 100)." }, format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "get_meeting_transcript",
      description: "The full transcript of one Glyph Jot meeting, one line per turn as [mm:ss] Speaker: words. id comes from search_meetings. Read-only.",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "The meeting id from search_meetings (or its last part)." }, max_chars: { type: "number", description: "Cut the transcript at this many characters (default 200000)." } }, required: ["id"] },
    },
    {
      name: "get_meeting_summary",
      description: "One Glyph Jot meeting's summary, decisions and action items (with owners), as Jot wrote them in the meeting's notes. Read-only.",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "The meeting id from search_meetings (or its last part)." }, format: { type: "string", enum: ["text", "json"] } }, required: ["id"] },
    },
    {
      name: "list_meeting_actions",
      description: "Action items from the user's Glyph Jot meetings: open ones across every meeting by default, or one meeting's with id. Each line names the owner and the meeting it came from. Read-only.",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "Only this meeting." }, since: { type: "string", description: "Only meetings on or after this date (YYYY-MM-DD)." }, owner: { type: "string", description: "Only items whose owner contains this." }, include_done: { type: "boolean", description: "Also list ticked items." }, format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "tell",
      description: "Tell the user's chief of staff anything to keep: a promise, something someone owes them, a decision to make, a task (\"remind me to ...\"), a goal or value in their words, a number (\"ran 5 km\"), practice or a spend for a project, or a note. Filed by code into the right domain or project with a receipt; returns where it went and an id for Undo. Never sends anything.",
      inputSchema: { type: "object", properties: { text: { type: "string" }, domain: { type: "string" }, mission: { type: "string" } }, required: ["text"] },
    },
    {
      name: "what_am_i_forgetting",
      description: "Every open loop across the user's vault: promises due, people they are waiting on, decisions to make, what the radar sees slipping (goals, routines, initiatives, projects, relationships, deadlines), overdue tasks, and actions waiting for their yes.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "read_time",
      description: "Time against values (Today T5): this week's calendar hours by Compass value against each value's rank, meetings, focus and after-hours, next week against the user's capacity (a warning when over), protected blocks waiting for a yes and drafted declines (never sent). Says plainly when no calendar is connected.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "weekly_review",
      description: "This week's review card: what moved and drifted against the user's own normal, the metrics glance, Compass lines heard in chat awaiting a yes, metric proposals, and whether the weekly 1-5 calm check-in is done.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: ["text", "json"] } } },
    },
    {
      name: "log_checkin",
      description: "Record the user's weekly check-in: how calm was this week, 1 to 5, with an optional note. Only when the user gave the number themselves.",
      inputSchema: { type: "object", properties: { calm: { type: "number" }, note: { type: "string" } }, required: ["calm"] },
    },
    {
      name: "list_specialists",
      description: "The user's specialists (Researcher, Scout, Planner, Steward, Editor, Writer and the rest of the roster): what each returns, its ceiling (read, draft, write vault) and whether it is on.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "hand_off",
      description: "Hand a job to the user's chief of staff: it picks the owner domain, the domains to read and to tell, and a team of specialists. The job starts on its own only when every step is read, draft or a reversible vault write, it fits the user's limits, and it does not touch money, people, location or identity; otherwise it waits for the user. Returns the job record.",
      inputSchema: { type: "object", properties: { message: { type: "string" }, domain: { type: "string", description: "Where the ask comes from (default general)." } }, required: ["message"] },
    },
    {
      name: "list_jobs",
      description: "Jobs the chief of staff staffed and playbook runs, newest first, with status (proposed, running, needs-approval, done, failed, stopped). With id: one job with its steps, result and what it filed in which domain.",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    },
    {
      name: "open_decisions",
      description: "Open decisions across the user's domains (question, due date, gut call, recommendation), nearest first, plus calibration: how often their gut and the recommendations turned out right per domain.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_recommendations",
      description: "Glyph's one ranked 'what to do next' list across the whole vault: instructions to save as rules, project next steps and stuck projects to restart, connectors to sign in or sync, recurring people and places to save, better model defaults, and context gaps. Deterministic, ranked by leverage.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_surface",
      description: "Proactively surfaced questions and high-leverage next actions for a domain, inferred from its state, decisions, and memory. Use to suggest what the user should tackle next.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        required: ["domain"],
      },
    },
    {
      name: "read_memory",
      description: "Read Glyph's learned knowledge: the durable per-domain MEMORY.md when a domain is given, otherwise the vault-wide omega.md (cross-domain lessons). This is the distilled long-term context, not raw chat history.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string", description: "Optional; omit for vault-wide omega." } },
      },
    },
    {
      name: "list_tasks",
      description: "List the tasks for a domain with their status (todo | doing | review | blocked | done | icebox), due dates, and priority.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        required: ["domain"],
      },
    },
    {
      name: "add_task",
      description: "Add a task to a domain's task list. Use after a decision or council verdict to capture the concrete next step. A session scoped to one domain (PREVAIL_DOMAIN) may add to ANOTHER domain only as a handoff: the task is written \"From <your domain>: <event> | amount | date | source\". Returns whether it was added (false if a duplicate already exists).",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          text: { type: "string", description: "The task, phrased as a doable action." },
          due: { type: "string", description: "Optional due date YYYY-MM-DD." },
          priority: { type: "string", description: "Optional: high | critical." },
          amount: { type: "string", description: "Handoff only: the amount involved, e.g. $12,400." },
          date: { type: "string", description: "Handoff only: when the event happened, YYYY-MM-DD." },
          source: { type: "string", description: "Handoff only: the file in your own folder it came from, e.g. source/statement.pdf." },
        },
        required: ["domain", "text"],
      },
    },
    {
      name: "update_task",
      description: "Set the status of an existing task. Identify it by its id (from list_tasks) or, if it has none yet, by its exact text. Status is one of todo | doing | review | blocked | done | icebox.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          id: { type: "string", description: "Task id from list_tasks, or the exact task text." },
          status: { type: "string" },
        },
        required: ["domain", "id", "status"],
      },
    },
    {
      name: "log_decision",
      description: "Record a decision and its rationale to the domain's decision log, so future turns (and the user) can see what was decided and why. Use when a choice is made, not for routine answers.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          decision: { type: "string", description: "The decision reached." },
          rationale: { type: "string", description: "Why - the reasoning behind it." },
        },
        required: ["domain", "decision"],
      },
    },
    {
      name: "list_loops",
      description: "List a domain's scheduled playbooks (what used to be loops): id, name, purpose, cadence or event, autonomy level, and whether enabled.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        required: ["domain"],
      },
    },
    {
      name: "run_loop",
      description: "Run one scheduled playbook now (by its id or name from list_loops). It evaluates the domain's current state and returns proposed next actions; depending on the loop's autonomy it may file tasks or queue approvals. Returns the note + proposed actions + any tasks created.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          loop: { type: "string", description: "Loop id or name (from list_loops)." },
        },
        required: ["domain", "loop"],
      },
    },
    {
      name: "approve_loop_action",
      description: "Execute a loop action that was queued for approval, using Glyph Engine's agent tools. Pass the exact action text from run_loop. Higher-stakes than other tools - only call when the user has approved this action.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          action: { type: "string", description: "The exact action text to execute." },
        },
        required: ["domain", "action"],
      },
    },
    {
      name: "list_knowledge_sources",
      description: "List the user's knowledge sources (MCP servers, sites and feeds, folders, databases) trusted on this Mac, with what each is used for. Read-only.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_knowledge_source",
      description: "Read one knowledge source, read-only: a folder's files (path optional, confined to the folder), a site or feed (same site only), a database's tables, or one registered read tool of an MCP source (tool, arguments).",
      inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" }, url: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["source"] },
    },
    {
      name: "query_knowledge_database",
      description: "Run one read-only SELECT on a database knowledge source (at most 200 rows; anything but a single SELECT is refused).",
      inputSchema: { type: "object", properties: { source: { type: "string" }, sql: { type: "string" } }, required: ["source", "sql"] },
    },
    {
      name: "list_apps",
      description: "List the connected apps/connectors (Gmail, GitHub, bank feeds, …) with the life domains they feed and how they connect. These are the data sources Glyph pulls into the vault.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "vault_status",
      description: "Health and privacy status of the vault: passcode lock, Bunker Mode (local-only), and domain count. Check before suggesting anything that depends on network or write access.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "sync_app",
      description: "Sync one connected app NOW (by id from list_apps): runs its connector to pull fresh data into the vault. Returns whether it succeeded and how many artifacts were routed.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "App id from list_apps." } },
        required: ["id"],
      },
    },
    {
      name: "list_playbooks",
      description: "List available playbooks: multi-step routines that run skills across several apps and synthesize a result (e.g. 'net-worth' pulls every financial account + scans email, then writes a summary). Returns [{ id, name, goal }].",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "run_playbook",
      description: "Run a playbook NOW (by id from list_playbooks). It executes each step through Glyph Engine's safety gate (global pause + per-action-class policy + audit); read-only/allowed steps run, anything needing consent is recorded as 'ask' and skipped. Returns the per-step outcome and the run directory. Use for composite jobs like building a net-worth picture.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Playbook id from list_playbooks." }, domain: { type: "string", description: "The domain a built-in playbook runs in (optional)." } },
        required: ["id"],
      },
    },
    {
      name: "connect_app",
      description: "Connect a new app/data source. Glyph's Connection Agent researches the best way to connect it right now (MCP, an official API/CLI, a gateway, or a browser login), scaffolds it into the vault wired to the given domains, and returns a plan with the ONE auth step the user must complete. Higher-stakes: creates vault files and may require the user to authorize.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "The app to connect, e.g. \"GitHub\", \"Strava\"." },
          goal: { type: "string", description: "What data it should pull in." },
          domains: { type: "array", items: { type: "string" }, description: "Optional: domains this should feed (informational; the agent also infers)." },
        },
        required: ["name"],
      },
    },
    {
      name: "glyph_agents",
      description: "List the Glyph app agents (Time, Jot, Well, CRM...) and their tools, each with its JSON argument schema. Read this before glyph_agent_run. Needs GlyphCore's glyphcore-report on this machine.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "glyph_agent_run",
      description: "Run one Glyph app agent's tool on this machine, writing into the vault what that app writes (a Jot note, a Well entry, a CRM suggestion). Returns JSON cards: status done, waiting (Time requests only queue; they wait for Glyph Time on the phone, nothing is set yet) or failed.",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Agent id from glyph_agents, e.g. \"well\"." },
          tool: { type: "string", description: "Tool name from glyph_agents, e.g. \"log_entry\"." },
          args: { type: "object", description: "The tool's arguments, matching its schema from glyph_agents." },
        },
        required: ["agent", "tool", "args"],
      },
    },
  ];
}

/**
 * GlyphCore's door for the app agents (`glyphcore-report agents | run`), so the tools are defined once, in
 * GlyphCore. GLYPH_AGENTS_BIN names the binary; else ~/.local/bin/glyphcore-report, else PATH. The vault
 * goes over as GLYPH_VAULT; argv only, never a shell.
 */
export function glyphAgents(argv: string[], vaultPath: string): string {
  const local = join(process.env.HOME ?? "", ".local", "bin", "glyphcore-report");
  const bin = process.env.GLYPH_AGENTS_BIN || (existsSync(local) ? local : "glyphcore-report");
  try {
    const proc = Bun.spawnSync({ cmd: [bin, ...argv], stdout: "pipe", stderr: "pipe", env: { ...process.env, GLYPH_VAULT: vaultPath } });
    const out = (proc.stdout?.toString() ?? "").trim();
    if (out) return out;
    return JSON.stringify({ error: (proc.stderr?.toString() ?? "").trim() || `glyphcore-report exited ${proc.exitCode}` });
  } catch {
    return JSON.stringify({ error: "glyphcore-report is not installed on this machine (GlyphCore's glyph app agents)" });
  }
}

function wrapText(s: string): McpContent[] {
  return [{ type: "text", text: s }];
}

function resolveDomain(vaultPath: string, name: unknown): Domain {
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("domain (string) is required");
  }
  const domains = scanVault(vaultPath);
  const found = domains.find((d) => d.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`domain "${name}" not found in vault`);
  return found;
}

// Record an MCP prompt in the domain's intent ledger so it shows up in the
// journal + feeds the distiller. `surface` carries the true MCP-client identity
// (codex / gemini / …) so the journal labels it by where it came from, not the
// answering CLI or the domain. Best-effort, never fatal.
function logMcpIntent(domain: Domain, prompt: string, cli: string, model: string, ts: number): void {
  try {
    const rec = JSON.stringify({
      kind: "intent",
      ts,
      source: "mcp",
      surface: mcpClientSurface,
      domain: domain.name,
      cli,
      model: model || null,
      message: prompt,
      // Which machine served this MCP call (the daemon host - for a remote MCP
      // client this is where the vault lives, which is the useful attribution).
      host: hostname(),
      app: "prevail-mcp",
    });
    vappendLine(v4ContentPath(domain.path, ".system/journal.jsonl", "_intents.jsonl"), `${rec}\n`);
  } catch {
    /* intent logging is best-effort */
  }
}

async function tCouncil(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  let prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  // A mission turn: the same scope resolver as the app and CLI.
  let missionLocal = false;
  let domain: ReturnType<typeof resolveDomain>;
  if (typeof args.mission === "string" && args.mission.trim()) {
    const { resolveScope, leadText } = await import("./scope.ts");
    const sc = await resolveScope(vaultPath, { mission: args.mission, message: prompt });
    domain = sc.domain;
    missionLocal = sc.privacy.localOnly;
    const lead = leadText(sc.blocks);
    if (lead) prompt = `${lead}\n\n---\n\n${prompt}`;
  } else domain = resolveDomain(vaultPath, args.domain);
  // Log the prompt up front with its MCP-client provenance (covers both a direct
  // `council` call and an auto-council escalation from `chat`).
  logMcpIntent(domain, prompt, "council", "", Date.now());
  const clis = await detectClis();
  if (clis.length === 0) throw new Error("no CLIs detected on the daemon host");
  const panel = buildCouncilPanel(clis);
  if (panel.length === 0) throw new Error("council panel empty (check /council config)");
  const r = await runCouncilOneShot({ prompt, cwd: domain.path, panelists: panel, vaultPath });
  // Write to the vault's self-curating log so the MCP-invoked council
  // call is indistinguishable from a TUI/Telegram one when the user
  // greps their history later.
  if (r.verdict && !r.verdict.startsWith("(")) {
    writeTurnSummary({
      domainPath: domain.path,
      userPrompt: prompt,
      assistantReply: r.verdict,
      cliLabel: `Council ⚖ ${r.chairLabel} (via ${mcpClientSurface})`,
      ts: Date.now(),
      kind: "council-verdict",
    });
  }
  const panelLines = r.panel.map((p) => {
    const tag = p.model ? `${p.cli.label}·${p.model}` : p.cli.label;
    return `### ${tag}\n${p.reply}`;
  });
  // Each panelist's FULL response comes first, then the synthesized verdict, so
  // the caller sees what every council member actually said before the summary.
  // Tell the host LLM to show this in order (don't collapse the panel away).
  return [
    `# Council`,
    "",
    "_Show the user each panel response below, then the verdict - do not omit the individual answers._",
    "",
    "## What each council member said",
    "",
    ...panelLines,
    "",
    "---",
    "",
    "## Verdict",
    "",
    r.verdict,
    "",
    `chair: ${r.chairLabel}${r.degraded ? " · ⚠ degraded (single provider)" : ""}`,
  ].join("\n");
}

async function tChat(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  let prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  // A mission turn: the same scope resolver as the app and CLI.
  let missionLocal = false;
  let domain: ReturnType<typeof resolveDomain>;
  if (typeof args.mission === "string" && args.mission.trim()) {
    const { resolveScope, leadText } = await import("./scope.ts");
    const sc = await resolveScope(vaultPath, { mission: args.mission, message: prompt });
    domain = sc.domain;
    missionLocal = sc.privacy.localOnly;
    const lead = leadText(sc.blocks);
    if (lead) prompt = `${lead}\n\n---\n\n${prompt}`;
  } else domain = resolveDomain(vaultPath, args.domain);
  const clis = await detectClis();
  if (clis.length === 0) throw new Error("no CLIs detected");
  const wantKind = typeof args.cli === "string" ? args.cli : "claude";
  const cli = clis.find((c) => c.kind === wantKind) ?? clis[0]!;
  const model = typeof args.model === "string" ? args.model : "";

  // Auto-council: when the domain is set to "auto", classify the prompt the same
  // way the preview chat / TUI does. A judgment call is routed to the full
  // council (which saves its verdict), so escalation fires identically whether
  // the user typed it in Prevail or a host LLM called prevail.chat over MCP. The
  // classifier fails safe to "don't escalate", so a flaky call just chats.
  if (readAutoCouncil(domain.name) === "auto") {
    let worthy = false;
    try {
      worthy = await classifyAsCouncilWorthy({
        cwd: domain.path,
        cli,
        userPrompt: prompt,
        vault: vaultPath,
        domain: domain.name,
        availableModels: clis.length,
      });
    } catch {
      worthy = false;
    }
    if (worthy) {
      return await tCouncil({ prompt, domain: domain.name }, vaultPath);
    }
  }

  const reply = await runChatTurn({
    prompt,
    cwd: domain.path,
    cli,
    model,
    isFirst: true,
    bare: true,
    // Honor the domain's privacy.localOnly and Bunker on the MCP path too; an
    // external agent must not be able to route a local-only domain to the cloud.
    guard: { localOnly: process.env.PREVAIL_BUNKER === "1" || missionLocal },
  });
  const ts = Date.now();
  writeTurnSummary({
    domainPath: domain.path,
    userPrompt: prompt,
    assistantReply: reply,
    cliLabel: `${model ? `${cli.label}·${model}` : cli.label} (via ${mcpClientSurface})`,
    ts,
    kind: "chat",
  });
  // Append an intent so the distiller + journal pick up MCP-driven chats too,
  // tagged with the calling client (codex / gemini / …). The escalation path
  // logs via tCouncil instead, so this runs only on the direct-chat path.
  logMcpIntent(domain, prompt, cli.kind, model, ts);
  return reply;
}

function tListDomains(vaultPath: string): string {
  const domains = scanVault(vaultPath);
  if (domains.length === 0) return "no domains in vault";
  const lines = ["domain | open loops | last update", "--- | --- | ---"];
  for (const d of domains) {
    const updated = d.stateMtime ? new Date(d.stateMtime).toISOString().slice(0, 10) : "(no state)";
    lines.push(`${d.name} | ${d.openLoopCount} | ${updated}`);
  }
  return lines.join("\n");
}

function tReadState(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const f = v4ContentPath(domain.path, "memory/state.md", "state.md");
  if (!existsSync(f)) return `(no state.md for ${domain.name})`;
  return vreadFile(f);
}

function tReadLog(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const date = typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date)
    ? args.date
    : new Date().toISOString().slice(0, 10);
  const f = join(v4DirPath(domain.path, ".system/log", "_log"), `${date}.md`);
  if (!existsSync(f)) return `(no log for ${domain.name} on ${date})`;
  return vreadFile(f);
}

// ── intelligence reads (intents / decisions / recommendations / surface / memory)

function tReadIntents(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 30;
  const legacyF = runtimeFile(vaultPath, domain.name, "_intents.jsonl");
  const f = v4ContentPath(dirname(legacyF), ".system/journal.jsonl", "_intents.jsonl");
  if (!existsSync(f)) return `(no intents recorded for ${domain.name})`;
  const rows: string[] = [];
  for (const line of vreadFile(f).split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t) as Record<string, unknown>;
      if (v.kind !== "intent") continue;
      const msg = String(v.message ?? v.prompt ?? "").replace(/\n/g, " ").trim();
      if (!msg) continue;
      const when = typeof v.ts === "number" ? new Date(v.ts).toISOString().slice(0, 16).replace("T", " ") : "";
      const via = typeof v.cli === "string" ? ` · ${v.cli}` : "";
      rows.push(`- ${when}${via}: ${msg}`);
    } catch {
      /* skip malformed line */
    }
  }
  rows.reverse(); // newest first
  const shown = rows.slice(0, limit);
  return shown.length ? `# Intents - ${domain.name} (${shown.length})\n${shown.join("\n")}` : `(no intents recorded for ${domain.name})`;
}

function tReadDecisions(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 20;
  const recs = readDecisions(vaultPath, domain.name, limit);
  if (!recs.length) return `(no decisions logged for ${domain.name})`;
  const blocks = recs.map((r) => {
    const when = typeof r.ts === "number" ? new Date(r.ts).toISOString().slice(0, 10) : "";
    const what = r.verdict || r.prompt || r.type;
    const fb = r.feedback ? ` (feedback: ${r.feedback.rating})` : "";
    return `## ${when} · ${r.type}${fb}\n${what}`;
  });
  return `# Decisions - ${domain.name}\n\n${blocks.join("\n\n")}`;
}

function tReadRecommendations(vaultPath: string): string {
  const recs = buildRecommendations(vaultPath);
  if (!recs.length) return "(no recommendations right now)";
  return ["# Recommendations", "", ...recs.map((r) => `## ${r.title}  [${r.category}, ${r.metric.value} ${r.metric.unit}]\n${r.detail}${r.rows?.length ? `\n${r.rows.map((x) => `- ${x.domain}${x.suggested_label ? `: ${x.suggested_label}${x.score != null ? ` (${x.score}/10)` : ""}` : ""}`).join("\n")}` : ""}`)].join("\n");
}

async function tReadSurface(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const domain = resolveDomain(vaultPath, args.domain);
  const res = await runSurface({ vaultPath, domain: domain.name });
  const q = res.questions.length ? res.questions.map((x) => `- ${x}`).join("\n") : "(none)";
  const a = res.actions.length ? res.actions.map((x) => `- ${x}`).join("\n") : "(none)";
  return `# Surface - ${domain.name}\n\n## Open questions\n${q}\n\n## Next actions\n${a}`;
}

function tReadMemory(args: Record<string, unknown>, vaultPath: string): string {
  const name = typeof args.domain === "string" && args.domain.trim() ? args.domain : null;
  if (name) {
    const domain = resolveDomain(vaultPath, name);
    const f = v4ContentPath(domainDir(vaultPath, domain.name), "memory/memory.md", "MEMORY.md");
    if (!existsSync(f)) return `(no learned MEMORY.md for ${domain.name} yet)`;
    return vreadFile(f);
  }
  // Canonical layout keeps omega.md under build/ (build/ wins); fall back to the
  // legacy vault-root location for pre-build vaults. Mirrors findOmega in cli-bridge.
  const buildF = join(buildRoot(vaultPath), "omega.md");
  const rootF = join(vaultPath, "omega.md");
  const f = existsSync(buildF) ? buildF : rootF;
  if (!existsSync(f)) return "(no omega.md yet - vault-wide learned memory is empty)";
  return vreadFile(f);
}

// ── task management ────────────────────────────────────────────────────────────

function tListTasks(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const tasks = readTasks(domainDir(vaultPath, domain.name)).filter((t) => !t.trashed);
  if (!tasks.length) return `(no tasks for ${domain.name})`;
  const lines = tasks.map((t) => {
    const due = t.due ? ` @${t.due}` : "";
    const prio = t.priority ? ` ~${t.priority}` : "";
    return `- [${effectiveStatus(t)}] (${t.id ?? "?"}) ${t.text}${due}${prio}`;
  });
  return `# Tasks - ${domain.name} (${tasks.length})\n${lines.join("\n")}`;
}

function tAddTask(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const text = String(args.text ?? "").trim();
  if (!text) throw new Error("text is required");
  const due = typeof args.due === "string" ? args.due : undefined;
  const priority = typeof args.priority === "string" ? args.priority : undefined;
  const added = appendTask(domainDir(vaultPath, domain.name), text, { due, priority });
  const handoff = added ? parseHandoff(text) : null;
  if (handoff) logActivity(vaultPath, { type: "task_filed", domain: domain.name, title: `Handoff from ${handoff.from} to ${domain.name}`, detail: text, status: "ok", ref: "handoff" });
  return added
    ? `Added to ${domain.name}: "${text}".`
    : `Not added - a task like "${text}" already exists in ${domain.name}.`;
}

function tUpdateTask(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const ref = String(args.id ?? "").trim();
  const status = String(args.status ?? "").trim();
  if (!ref || !status) throw new Error("id and status are required");
  const dir = domainDir(vaultPath, domain.name);
  // Prefer an id match (cheap, exact). Loop/appendTask-created tasks have no id
  // until a desktop write normalizes them, so fall back to an exact-text match
  // and write (which assigns ids), so a follow-up update can use the id.
  if (setTaskStatus(dir, ref, status)) return `Task ${ref} in ${domain.name} set to "${status}".`;
  const tasks = readTasks(dir);
  const want = ref.toLowerCase();
  let found = false;
  for (const t of tasks) {
    if (!found && t.text.trim().toLowerCase() === want) {
      t.status = status;
      t.done = status === "done";
      found = true;
    }
  }
  if (found) {
    writeTasks(dir, tasks);
    return `Task "${ref}" in ${domain.name} set to "${status}".`;
  }
  return `No task matching "${ref}" (by id or text) in ${domain.name}.`;
}

function tLogDecision(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  const decision = String(args.decision ?? "").trim();
  if (!decision) throw new Error("decision is required");
  const rationale = typeof args.rationale === "string" ? args.rationale.trim() : "";
  const rec = appendDecision(vaultPath, domain.name, {
    type: "decision",
    verdict: decision,
    prompt: rationale || undefined,
    source: "mcp",
  });
  return `Logged decision ${rec.id} in ${domain.name}.`;
}

// ── loops (self-driving routines) ────────────────────────────────────────────

function loopsCfg(vaultPath: string, providerKind: string): LoopsConfig {
  return { vaultPath, intervalSec: DEFAULT_LOOPS.intervalSec, provider: providerKind || DEFAULT_LOOPS.provider, model: "" };
}

function tListLoops(args: Record<string, unknown>, vaultPath: string): string {
  const domain = resolveDomain(vaultPath, args.domain);
  // Playbooks replace loops: a scheduled playbook is listed as the loop it runs as.
  const loops = readLoops(vaultPath, existsSync(join(domain.path, "_loops.json")) ? domain.path : domainDir(vaultPath, domain.name));
  if (!loops.length) return `(nothing scheduled for ${domain.name})`;
  const lines = loops.map((l) => {
    const state = l.enabled === false ? "disabled" : (l.status ?? "active");
    return `- (${l.id}) ${l.name}  [${l.on ? `on ${l.on}` : l.cadence}, autonomy:${l.autonomy ?? "suggest"}, ${state}]\n  ${l.purpose ?? ""}`;
  });
  return `# Scheduled playbooks - ${domain.name} (${loops.length})\n${lines.join("\n")}`;
}

async function tRunLoop(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const domain = resolveDomain(vaultPath, args.domain);
  const loopRef = String(args.loop ?? "").trim();
  if (!loopRef) throw new Error("loop (id or name) is required");
  const clis = await detectClis();
  if (clis.length === 0) throw new Error("no CLIs detected");
  const r = await runOneLoop(loopsCfg(vaultPath, clis[0]!.kind), domain.name, loopRef);
  if (!r.ok) return `Loop run failed: ${r.error ?? "unknown error"}`;
  const acts = r.actions.length ? r.actions.map((a) => `- [${a.disposition}] ${a.text}`).join("\n") : "(no actions proposed)";
  const tasks = r.tasksCreated.length ? `\n\n## Tasks created\n${r.tasksCreated.map((t) => `- ${t}`).join("\n")}` : "";
  return `# Loop "${r.loop}" - ${domain.name}${r.done ? " (closed: condition met)" : ""}\n${r.note}\n\n## Proposed actions\n${acts}${tasks}`;
}

async function tApproveLoopAction(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const domain = resolveDomain(vaultPath, args.domain);
  const action = String(args.action ?? "").trim();
  if (!action) throw new Error("action is required");
  // An external agent is not the user. Route the action through the same broker
  // the loop daemon applies to its own proposals (pause -> per-class policy ->
  // global opt-in -> spend cap). Only an action the user's policy already lets
  // run unattended executes here; anything that needs a human goes to the
  // Decision Inbox. Previously this ran ANY action string with act:true on an
  // agent's say-so, bypassing every gate the desktop enforces.
  const gate = gateAction(action, { vault: vaultPath, autonomousActs: isAuto(vaultPath) });
  if (gate.decision !== "auto") {
    return `Not executed (${gate.cls}: ${gate.reason ?? "needs approval"}). This action needs the user's approval in Glyph Studio's Decision Inbox.`;
  }
  const clis = await detectClis();
  if (clis.length === 0) throw new Error("no CLIs detected");
  const result = await executeAction(loopsCfg(vaultPath, clis[0]!.kind), domain.name, action);
  return result || "(action executed)";
}

// ── apps + vault status ──────────────────────────────────────────────────────

function tListApps(vaultPath: string): string {
  // Disabled apps are inert: never present them to the agent as usable apps.
  const apps = scanApps(vaultPath).filter((a) => a.enabled !== false);
  if (!apps.length) return "(no apps connected)";
  const lines = apps.map((a) => {
    const doms = a.domains?.length ? `  ->  ${a.domains.join(", ")}` : "";
    const tag = a.community ? " [community]" : "";
    return `- (${a.id}) ${a.title}${doms}${tag}\n  ${a.description ?? ""}`;
  });
  return `# Apps (${apps.length})\n${lines.join("\n")}`;
}

function tVaultStatus(vaultPath: string): string {
  const locked = isLockSet();
  const bunker = readBunker();
  const domains = scanVault(vaultPath);
  return [
    "# Vault status",
    `path: ${vaultPath}`,
    `passcode lock: ${locked ? "set" : "none"}`,
    `bunker mode: ${bunker ? "ON (local-only, no cloud/network)" : "off"}`,
    `domains: ${domains.length}`,
  ].join("\n");
}

// Mirrored connectors (prevail apps): the cached mirror only, never the slow
// runtime listing. Empty string when there is no mirror cache yet.
export async function tReadMetrics(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const m = await import("./metrics.ts");
  const c = await m.computeMetrics(vaultPath);
  if (args.format === "list") return JSON.stringify(m.listMetrics(c, vaultPath), null, 2);
  return m.glanceMarkdown(m.glance(c, { ids: m.glanceIds(vaultPath) }));
}

export async function tMetricSeries(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const m = await import("./metrics.ts");
  const id = typeof args.id === "string" ? args.id : "";
  if (!m.CATALOG.some((x) => x.id === id)) return `Unknown metric "${id}". Known: ${m.CATALOG.map((x) => x.id).join(", ")}`;
  const per = args.per === "day" ? "day" : "week";
  const count = typeof args.count === "number" && args.count > 0 ? Math.min(400, Math.floor(args.count)) : per === "day" ? 90 : 26;
  return JSON.stringify({ id, per, points: m.series(await m.computeMetrics(vaultPath), id, per, count) });
}

export async function tReadCompass(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const c = await import("./compass.ts");
  if (args.format === "json" || args.format === "tree") {
    const tree = (await import("./compass-chain.ts")).compassTree(vaultPath);
    return JSON.stringify(args.format === "tree" ? tree : { ...c.compassJson(vaultPath), tree }, null, 2);
  }
  const block = c.compassBlock(vaultPath);
  if (block) return block;
  const n = c.compassJson(vaultPath).proposed;
  return n ? `No confirmed Compass yet: ${n} drafted lines are waiting for the user to confirm them.` : "No Compass yet.";
}

export function tListMirrorApps(vaultPath: string): string {
  let doc: MirrorDoc | null = null;
  try { doc = readMirrorCache(vaultPath); } catch { doc = null; }
  if (!doc?.apps.length) return "";
  const lines = doc.apps.map((base) => {
    const a = mergeApp(vaultPath, base);
    const doms = a.domains.length ? `  ->  ${a.domains.join(", ")}` : "";
    const recipe = a.recipe ? `recipe ${a.recipe.schedule}` : a.syncable ? "no recipe" : "mirror-only";
    return `- (${a.id}) ${a.name} [${a.runtime}, ${a.status.replace("_", " ")}, ${recipe}]${doms}`;
  });
  return `\n\n# Mirrored connectors (${doc.apps.length})\n${lines.join("\n")}`;
}

async function tSyncApp(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const id = String(args.id ?? "").trim();
  if (!id) throw new Error("id is required (see list_apps)");
  // A mirrored connector with a saved recipe syncs through its recipe; a
  // mirrored id with no recipe falls through to the classic connector sync and
  // reports the mirror's reason only when that has nothing to run either.
  let mirror: MirrorApp | null = null;
  try {
    const base = readMirrorCache(vaultPath)?.apps.find((a) => a.id === id);
    mirror = base ? mergeApp(vaultPath, base) : null;
  } catch { mirror = null; }
  const viaMirror = async () => {
    const r = await syncMirrorApp(vaultPath, id);
    if (r.ok) return `Synced ${id}: ${r.records} record(s) into ${r.files.length} domain file(s).`;
    return `Sync of ${id} failed: ${r.error ?? "unknown error"}`;
  };
  if (mirror?.recipe) return viaMirror();
  if (mirror) {
    const classic = await syncApp({ vaultPath, tickSec: 60, maxRunsPerTick: 1 }, id);
    if (classic.ok) return `Synced ${id}: ${classic.artifacts ?? 0} artifact(s) routed into the vault.`;
    if (/^no app|has no refresh config/.test(classic.error ?? "")) return viaMirror();
    return `Sync of ${id} failed: ${classic.error ?? "unknown error"}`;
  }
  const r = await syncApp({ vaultPath, tickSec: 60, maxRunsPerTick: 1 }, id);
  if (r.ok) return `Synced ${id}: ${r.artifacts ?? 0} artifact(s) routed into the vault.`;
  return `Sync of ${id} failed: ${r.error ?? "unknown error"}`;
}

async function tListPlaybooks(vaultPath: string): Promise<string> {
  const { playbookRows } = await import("./playbooks.ts");
  const list = playbookRows(vaultPath);
  if (list.length === 0) return "No playbooks available.";
  return list.map((p) => `- ${p.id} (${p.group}${p.domain ? `, ${p.domain}` : ""}): ${p.name}: ${p.goal}`).join("\n");
}

async function tRunPlaybook(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const id = String(args.id ?? "").trim();
  if (!id) throw new Error("id is required (see list_playbooks)");
  const { loadPlaybook, runPlaybook } = await import("./orchestrator.ts");
  const { isAuto } = await import("./autonomy.ts");
  const pb = loadPlaybook(vaultPath, id);
  if (!pb) throw new Error(`no playbook "${id}" (see list_playbooks)`);
  const domain = typeof args.domain === "string" && /^[a-z0-9][a-z0-9_-]{0,60}$/.test(args.domain) ? args.domain : undefined;
  const result = await runPlaybook(`mcp-${id}-${Date.now()}`, pb, { vault: vaultPath, provider: "claude", model: "", autonomousActs: isAuto(vaultPath), ...(domain ? { domain } : {}) });
  const lines = result.steps.map((s) => `  [${s.decision}] ${s.ok ? "✓" : "·"} ${s.label} — ${s.note}`);
  return `${result.ok ? "✓" : "✗"} ${pb.name}: ${result.note}\n${lines.join("\n")}\nRun dir: ${result.runDir}`;
}

async function tConnectApp(args: Record<string, unknown>, vaultPath: string): Promise<string> {
  const name = String(args.name ?? "").trim();
  if (!name) throw new Error("name is required");
  const goal = typeof args.goal === "string" ? args.goal : "";
  const res = await connectApp({ vaultPath, name, goal });
  if (!res.ok) return `Could not connect ${name}: ${res.error ?? "unknown error"}`;
  const p = res.plan ?? {};
  const integration = typeof p.integration === "string" ? p.integration : "manual";
  const why = typeof p.why === "string" ? p.why : "";
  const step = (p.auth_step && typeof p.auth_step === "object") ? (p.auth_step as Record<string, unknown>) : {};
  const stepKind = typeof step.kind === "string" ? step.kind : "none";
  const stepInstr = typeof step.instruction === "string" ? step.instruction : "";
  const lines = [
    `# Connected ${(p.title as string) || name}`,
    `method: ${integration}${why ? ` - ${why}` : ""}`,
  ];
  if (res.verified === true) lines.push(`verified: yes${res.proof ? ` (${res.proof})` : ""}`);
  else if (res.verified === false) lines.push(`verified: no${res.proof ? ` (${res.proof})` : ""}`);
  if (stepKind && stepKind !== "none" && stepInstr) {
    lines.push("", `## Action needed (${stepKind})`, stepInstr);
  } else {
    lines.push("", "No further action needed.");
  }
  return lines.join("\n");
}

// Async iterator over stdin lines. Bun + Node both support this via the
// stdin readable stream - we just split on newlines and yield each one.
async function* readStdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) yield line;
    }
  }
  if (buffer.trim()) yield buffer.trim();
}
