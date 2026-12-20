// Generic pattern runners. The connector system is PATTERN-FIRST: any of the
// user's hundreds of apps connects through one of a small set of patterns
// (api / cli / oauth-auth / browser / mcp / llm), and a new app should need
// only a manifest + skill files — no TypeScript. These runners implement the
// two workhorse patterns:
//
//   cli  — the app has a command-line tool. The skill declares a command
//          template; we run it with a scoped env and capture its output.
//   http — the app has a REST API. The skill declares the request (url,
//          method, headers, body) declaratively; we execute it, save the
//          response, and advance an opaque cursor via a JSON path.
//
// Both honor the same contract as every other runner: outputs sandboxed to
// the connector dir, ===SUMMARY=== extraction, cursor updates returned (never
// written directly — the sync daemon owns sync-state.json).

import { mkdirSync, writeFileSync, appendFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { dirname, relative, join } from "node:path";
import { browserProfileDir } from "./path-safety.ts";
import { spawn } from "node:child_process";
import type { SkillSpec, SkillRunResult, SkillRunOpts } from "./connector-skills.ts";
import { substitute, safeOutputPath, buildSkillEnv } from "./connector-skills.ts";
import { readEgressGuard, scanSensitive, findingCategories } from "./egress-guard.ts";

// When the egress guard is on, scan outbound text for sensitive categories and
// return a human summary of what was found (else null). Used to gate the http/
// a2a runners, which reach arbitrary public hosts and would otherwise carry
// vault PII off-machine without the scan act-gate already applies to MCP writes.
function scanEgressOrNull(text: string): string | null {
  try {
    if (readEgressGuard() !== "on") return null;
    const cats = findingCategories(scanSensitive(text));
    return cats.length ? cats.join("; ") : null;
  } catch { return null; }
}

const MAX_CAPTURE = 512 * 1024; // 512KB stdout/response cap
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

// ${...} substitution shared by both runners, extending the base substitute()
// with ${cursor.x} (sync cursor) and ${auth.token} (OAuth access token for
// the connector, resolved lazily so read-only template parsing never hits the
// network).
// POSIX single-quote escape: wrap a value so the shell treats it as ONE literal
// token, neutralizing ;, &&, $(), backticks, redirects, newlines, etc. Embedded
// single quotes become '\'' (close, escaped-quote, reopen). Used by the cli
// runner so untrusted substituted values (auth tokens, cursors, inputs from a
// poisoned/AI-authored manifest) can never break out of the command (B2/O4/G1).
// Contract: cli `command:` templates must NOT add their own quotes around
// ${placeholders} — the runner quotes for you.
export function shellQuote(v: string): string {
  return `'${String(v).replace(/'/g, "'\\''")}'`;
}

async function substituteFull(
  template: string,
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts,
  // When set, every substituted VALUE (not the trusted template) is passed
  // through this guard — the cli runner passes shellQuote to prevent injection.
  valueGuard?: (v: string) => string,
): Promise<string> {
  const needsToken = template.includes("${auth.token}");
  let token = "";
  if (needsToken) {
    // Connectors that use the OAuth2 client-credentials grant (app id+secret →
    // token, no per-user browser consent) mint their token here. PayPal is the
    // first; P1 generalizes this via a skill `token_grant: client_credentials`
    // frontmatter field instead of a per-connector branch.
    if (skill.connectorId === "paypal") {
      const { mintPaypalToken } = await import("./paypal-auth.ts");
      token = await mintPaypalToken(skill.connectorId);
    } else {
      const { refreshAccessToken } = await import("./oauth-flow.ts");
      const r = await refreshAccessToken(skill.connectorId);
      if (!r.ok || !r.accessToken) throw new Error(r.message ?? `oauth refresh failed for ${skill.connectorId}`);
      token = r.accessToken;
    }
  }
  const env = buildSkillEnv(skill);
  const guard = valueGuard ?? ((v: string) => v);
  return template.replace(/\$\{([^}]+)\}/g, (whole, expr: string) => {
    const t = expr.trim();
    if (t === "auth.token") return guard(token);
    // Generic time-window tokens for date-ranged APIs (PayPal, etc.). RFC3339,
    // no milliseconds (some APIs reject them). ${now.rfc3339} and
    // ${days_ago.rfc3339:N} → N days before now.
    if (t === "now.rfc3339") return guard(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    {
      const ago = /^days_ago\.rfc3339:(\d+)$/.exec(t);
      if (ago) return guard(new Date(Date.now() - Number(ago[1]) * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    }
    if (t.startsWith("cursor.")) {
      const key = t.slice("cursor.".length);
      const v = opts.cursor?.[key];
      return guard(v === undefined || v === null ? "" : String(v));
    }
    // Delegate the base forms (ts, date, input.*, env.*) to substitute() so
    // the semantics stay identical everywhere.
    return guard(substitute(whole, { inputs, env }));
  });
}

// Pull a ===SUMMARY=== block out of runner output; fall back to the last
// non-empty line so every run yields something routable.
export function extractSummary(text: string, trusted = true): string {
  // Only honor the ===SUMMARY=== marker from TRUSTED (local cli-runner) output.
  // Remote/tool output (http/mcp/a2a/browser) is attacker-influenceable, so a
  // crafted block must not be able to spoof the routed summary (O31) — fall back
  // to the last non-empty line for untrusted sources.
  if (trusted) {
    const m = text.match(/===SUMMARY===\s*\n([\s\S]*?)(?:\n===|$)/);
    if (m && m[1].trim()) return m[1].trim().slice(0, 600);
  }
  const lines = text.trim().split("\n").filter((l) => l.trim());
  return (lines[lines.length - 1] ?? "").slice(0, 600);
}

// Dotted-path lookup into parsed JSON: "historyId" or "data.items.0.id".
export function jsonPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

// ────────────────────────────────────────────────────────────────────
// cli runner. Frontmatter:
//   runner: cli
//   command: gh api notifications --paginate
//   timeout_sec: 120          (optional)
//   cursor_from: last line    (optional: "stdout:<json path>" to advance cursor)
// The command runs through the shell WITH A SCOPED ENV (only declared auth
// vars + a minimal base, via buildSkillEnv) and cwd = the connector dir, so
// relative writes land inside the sandbox. Output is captured (capped) and
// written to the skill's declared outputs.
export async function runSkillCli(
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  const started = Date.now();
  if (process.env.PREVAIL_ALLOW_VAULT_SHELL !== "1") {
    return {
      ok: false,
      message: `cli skill "${skill.id}" refused — vault shell is disabled (set PREVAIL_ALLOW_VAULT_SHELL=1 to allow vault-driven shell skills)`,
      outputsWritten: [],
      durationMs: 0,
    };
  }
  const commandTpl = typeof skill.extra?.command === "string" ? skill.extra.command : "";
  if (!commandTpl) {
    return { ok: false, message: `cli skill "${skill.id}" is missing a command: field`, outputsWritten: [], durationMs: 0 };
  }
  let command: string;
  try {
    // shellQuote every substituted value so untrusted manifest inputs can't
    // inject shell metacharacters into the /bin/sh -c command (B2/O4/G1).
    command = await substituteFull(commandTpl, skill, inputs, opts, shellQuote);
  } catch (e) {
    return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: [], durationMs: 0 };
  }
  const timeoutSec = typeof skill.extra?.timeout_sec === "number" ? skill.extra.timeout_sec : 0;
  const timeoutMs = timeoutSec > 0 ? Math.min(timeoutSec, 1800) * 1000 : DEFAULT_TIMEOUT_MS;

  const env = buildSkillEnv(skill);
  let stdout = "";
  let stderr = "";
  let code: number;
  try {
    const proc = Bun.spawn(["/bin/sh", "-c", command], {
      cwd: skill.connectorDir,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const killer = setTimeout(() => proc.kill(), timeoutMs);
    const onAbort = () => proc.kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    code = await proc.exited;
    clearTimeout(killer);
    opts.signal?.removeEventListener("abort", onAbort);
  } catch (e) {
    return { ok: false, message: `spawn failed: ${e}`, outputsWritten: [], durationMs: Date.now() - started };
  }
  stdout = stdout.slice(0, MAX_CAPTURE);

  if (code !== 0) {
    return {
      ok: false,
      message: `command exited ${code}: ${(stderr || stdout).trim().slice(0, 300)}`,
      outputsWritten: [],
      durationMs: Date.now() - started,
      raw: stdout.slice(0, 8192),
    };
  }

  // Write declared outputs (the whole capped stdout; templating in paths).
  const written: string[] = [];
  for (const o of skill.outputs) {
    let rel: string;
    try {
      rel = await substituteFull(o.path, skill, inputs, opts);
    } catch (e) {
      return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: written, durationMs: Date.now() - started };
    }
    const abs = safeOutputPath(skill.connectorDir, rel);
    if (!abs) {
      return { ok: false, message: `output path escapes connector dir: ${rel}`, outputsWritten: written, durationMs: Date.now() - started };
    }
    mkdirSync(dirname(abs), { recursive: true });
    if (o.kind === "append") appendFileSync(abs, stdout.endsWith("\n") ? stdout : stdout + "\n");
    else if (o.kind === "markdown") appendFileSync(abs, `\n## ${new Date().toISOString()}\n\n${stdout}\n`);
    else writeFileSync(abs, stdout);
    written.push(relative(skill.connectorDir, abs));
  }

  // Optional cursor advance from stdout JSON.
  const cursor: Record<string, unknown> = {};
  const cursorFrom = typeof skill.extra?.cursor_from === "string" ? skill.extra.cursor_from : "";
  if (cursorFrom.startsWith("stdout:")) {
    try {
      const v = jsonPath(JSON.parse(stdout), cursorFrom.slice("stdout:".length));
      if (v !== undefined) cursor[cursorFrom.slice("stdout:".length)] = v;
    } catch { /* non-JSON stdout: no cursor */ }
  }

  return {
    ok: true,
    message: `ok (${written.length} output${written.length === 1 ? "" : "s"})`,
    outputsWritten: written,
    durationMs: Date.now() - started,
    raw: stdout.slice(0, 8192),
    summary: extractSummary(stdout),
    cursor: Object.keys(cursor).length ? cursor : undefined,
    artifacts: written,
  };
}

// ────────────────────────────────────────────────────────────────────
// http runner (the default for runner: api with no registered provider).
// Frontmatter (flat, parseYamlish-friendly):
//   runner: api
//   url: https://api.example.com/v1/items?since=${cursor.since}
//   method: GET                       (default GET)
//   headers:
//     - "Authorization: Bearer ${auth.token}"
//     - "Accept: application/json"
//   body: '{"q": "${input.query}"}'   (optional; POST/PUT)
//   save: data/items/${date}.json     (optional; defaults to outputs[0])
//   cursor_path: nextCursor           (optional: JSON path in the response
//                                      whose value becomes ${cursor.<last seg>})
//   summary_path: summary             (optional: JSON path rendered as summary)
// Cursor pagination (optional, Plaid /transactions/sync style):
//   paginate_while: has_more          (JSON path; keep requesting while truthy,
//                                      capped at MAX_PAGES; needs cursor_path)
//   items_path: added                 (JSON path of an array; the saved output
//                                      becomes JSONL, one item per line, across
//                                      every page; without it the LAST page's
//                                      body is saved)
// Between pages the cursor_path value is fed back as ${cursor.<last seg>}, so
// the url/body/header templates re-resolve with the new cursor. The final
// value is what the daemon persists to sync-state.json. The save path honors
// the declared output `kind` (append for a JSONL ledger, replace otherwise).
const MAX_PAGES = 50;

export async function runSkillHttp(
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  const started = Date.now();
  const urlTpl = typeof skill.extra?.url === "string" ? skill.extra.url : "";
  if (!urlTpl) {
    return { ok: false, message: `api skill "${skill.id}" has no provider and no url: field`, outputsWritten: [], durationMs: 0 };
  }
  const method = typeof skill.extra?.method === "string" ? skill.extra.method.toUpperCase() : "GET";
  const cursorPath = typeof skill.extra?.cursor_path === "string" ? skill.extra.cursor_path : "";
  const summaryPath = typeof skill.extra?.summary_path === "string" ? skill.extra.summary_path : "";
  const morePath = typeof skill.extra?.paginate_while === "string" ? skill.extra.paginate_while : "";
  const itemsPath = typeof skill.extra?.items_path === "string" ? skill.extra.items_path : "";
  if (morePath && !cursorPath) {
    return { ok: false, message: `api skill "${skill.id}": paginate_while needs cursor_path (the value fed back as \${cursor.<key>} on the next page)`, outputsWritten: [], durationMs: 0 };
  }
  const cursorKey = cursorPath ? cursorPath.split(".").pop()! : "";

  // Page loop state. The cursor is threaded page to page through opts.cursor so
  // the request templates see the latest value; `cursor` is what we return.
  let pageCursor: Record<string, unknown> = { ...(opts.cursor ?? {}) };
  const cursor: Record<string, unknown> = {};
  const items: unknown[] = [];
  let summary: string | undefined;
  let text = "";
  let status = 0;
  let pages = 0;

  for (;;) {
    pages++;
    const pageOpts: SkillRunOpts = { ...opts, cursor: pageCursor };
    let url: string;
    let body: string | undefined;
    const headers: Record<string, string> = {};
    try {
      url = await substituteFull(urlTpl, skill, inputs, pageOpts);
      if (typeof skill.extra?.body === "string") body = await substituteFull(skill.extra.body, skill, inputs, pageOpts);
      const hdrList = Array.isArray(skill.extra?.headers) ? skill.extra.headers : [];
      for (const h of hdrList) {
        if (typeof h !== "string") continue;
        const idx = h.indexOf(":");
        if (idx <= 0) continue;
        headers[h.slice(0, idx).trim()] = await substituteFull(h.slice(idx + 1).trim(), skill, inputs, pageOpts);
      }
    } catch (e) {
      return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: [], durationMs: 0 };
    }
    // https-only AND SSRF guard (loopback/private/link-local/etc.): the http
    // runner previously only checked the scheme, so a templated url: could reach
    // internal services (B8/O8).
    if (isUnsafeRemoteUrl(url)) {
      return { ok: false, message: `refusing unsafe http url (SSRF guard): ${url.slice(0, 60)}`, outputsWritten: [], durationMs: 0 };
    }
    // Egress guard on the OUTBOUND request. The http runner reaches an arbitrary
    // public host and was NOT on the egress-scan path (act-gate scans MCP
    // connector writes the same way), so a poisoned/AI-authored manifest could
    // POST vault PII to any attacker host unguarded. Scan the url + body + header
    // values for sensitive categories and refuse the send when found. The
    // skill's declared auth values are masked first: they are what the request
    // exists to send, and a long quoted API secret would otherwise read as a
    // "verbatim quote" and block every credentialed POST.
    const egressBlock = scanEgressOrNull(maskAuthValues([url, body ?? "", ...Object.values(headers)].join("\n"), skill));
    if (egressBlock) {
      return { ok: false, message: `blocked by egress guard: this request would send ${egressBlock} to ${new URL(url).host}. Not sent.`, outputsWritten: [], durationMs: 0 };
    }

    try {
      const ctl = new AbortController();
      const killer = setTimeout(() => ctl.abort(), DEFAULT_TIMEOUT_MS);
      const onAbort = () => ctl.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const res = await fetchGuarded(url, { method, headers, body, signal: ctl.signal });
      status = res.status;
      text = (await res.text()).slice(0, MAX_CAPTURE);
      clearTimeout(killer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (!res.ok) {
        return {
          ok: false,
          message: `HTTP ${status}: ${text.trim().slice(0, 200)}`,
          outputsWritten: [],
          durationMs: Date.now() - started,
          raw: text.slice(0, 8192),
        };
      }
    } catch (e) {
      return { ok: false, message: `request failed: ${e}`, outputsWritten: [], durationMs: Date.now() - started };
    }

    // Cursor + summary + items extraction from the JSON response.
    let parsed: unknown;
    let isJson = false;
    if (cursorPath || summaryPath || morePath || itemsPath) {
      try { parsed = JSON.parse(text); isJson = true; } catch { /* non-JSON response: skip extraction */ }
    }
    if (isJson) {
      if (cursorPath) {
        const v = jsonPath(parsed, cursorPath);
        if (v !== undefined) {
          cursor[cursorKey] = v;
          pageCursor = { ...pageCursor, [cursorKey]: v };
        }
      }
      if (summaryPath) {
        const v = jsonPath(parsed, summaryPath);
        if (v !== undefined) summary = String(v).slice(0, 600);
      }
      if (itemsPath) {
        const arr = jsonPath(parsed, itemsPath);
        if (Array.isArray(arr)) items.push(...arr);
      }
    }
    if (!morePath || !isJson || !jsonPath(parsed, morePath)) break;
    // No cursor came back: re-sending the same page would loop forever.
    if (cursor[cursorKey] === undefined) break;
    if (pages >= MAX_PAGES) break;
  }

  // Save: explicit save: path, else first declared output. With items_path the
  // saved text is the JSONL of every collected item, else the last page's body.
  const written: string[] = [];
  const saveTpl = typeof skill.extra?.save === "string" ? skill.extra.save : skill.outputs[0]?.path;
  const outText = itemsPath
    ? items.map((it) => JSON.stringify(it)).join("\n") + (items.length ? "\n" : "")
    : text;
  if (saveTpl) {
    let rel: string;
    try {
      rel = await substituteFull(saveTpl, skill, inputs, opts);
    } catch (e) {
      return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: [], durationMs: Date.now() - started };
    }
    const abs = safeOutputPath(skill.connectorDir, rel);
    if (!abs) {
      return { ok: false, message: `save path escapes connector dir: ${rel}`, outputsWritten: [], durationMs: Date.now() - started };
    }
    mkdirSync(dirname(abs), { recursive: true });
    const kind = skill.outputs.find((o) => o.path === saveTpl)?.kind ?? "replace";
    if (kind === "append") appendFileSync(abs, outText.endsWith("\n") || !outText ? outText : outText + "\n");
    else if (kind === "markdown") appendFileSync(abs, `\n## ${new Date().toISOString()}\n\n${outText}\n`);
    else writeFileSync(abs, outText);
    written.push(relative(skill.connectorDir, abs));
  }

  const pageNote = pages > 1 ? `, ${pages} pages` : "";
  return {
    ok: true,
    message: `HTTP ${status} ok${written.length ? ` (saved ${written[0]}${pageNote})` : ""}`,
    outputsWritten: written,
    durationMs: Date.now() - started,
    raw: text.slice(0, 8192),
    summary: summary ?? (itemsPath
      ? `${items.length} item${items.length === 1 ? "" : "s"} across ${pages} page${pages === 1 ? "" : "s"}`
      : extractSummary(text, false)),
    cursor: Object.keys(cursor).length ? cursor : undefined,
    artifacts: written,
  };
}

// Replace the skill's declared auth values in outbound text with a placeholder
// before the egress scan. Only the exact secret strings are masked, so any vault
// PII riding along in the same request is still caught.
function maskAuthValues(text: string, skill: SkillSpec): string {
  const env = buildSkillEnv(skill);
  let out = text;
  for (const key of skill.auth) {
    const v = env[key];
    if (v && v.length >= 4) out = out.split(v).join(`<${key}>`);
  }
  return out;
}

// mcp runner. Calls a tool on a local stdio MCP server and ingests the text
// result. Frontmatter:
//   runner: mcp
//   mcp_command: mcp-server-gmail        (binary on PATH; no shell, no args)
//   tool: search_messages                (the MCP tool to call)
//   args: '{"query": "${input.q}"}'      (optional JSON, templated)
//   save: data/${date}.md                (optional; defaults to outputs[0])
// JSON-RPC over newline-delimited stdio: initialize -> initialized -> tools/call.
export async function runSkillMcp(
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  const started = Date.now();
  if (process.env.PREVAIL_ALLOW_VAULT_MCP !== "1" && process.env.PREVAIL_ALLOW_VAULT_SHELL !== "1") {
    return {
      ok: false,
      message: `mcp skill "${skill.id}" refused — vault MCP command execution is disabled (set PREVAIL_ALLOW_VAULT_MCP=1 or PREVAIL_ALLOW_VAULT_SHELL=1 to enable)`,
      outputsWritten: [],
      durationMs: 0,
    };
  }
  const rawCmd = typeof skill.extra?.mcp_command === "string" ? skill.extra.mcp_command : "";
  // Resolve ${env.X} references so connector manifests can point mcp_command
  // to an env var (e.g. ${env.GMAIL_MCP_COMMAND}) without hardcoding a binary.
  const cmd = rawCmd.includes("${") ? await substituteFull(rawCmd, skill, inputs, opts) : rawCmd;
  const tool = typeof skill.extra?.tool === "string" ? skill.extra.tool : "";
  if (!cmd || !tool) {
    return { ok: false, message: `mcp skill "${skill.id}" needs mcp_command + tool`, outputsWritten: [], durationMs: 0 };
  }
  if (!/^[A-Za-z0-9._/-]{1,128}$/.test(cmd) || cmd.includes("..")) {
    return { ok: false, message: `refusing unsafe mcp_command: ${cmd}`, outputsWritten: [], durationMs: 0 };
  }
  let argsObj: unknown = {};
  if (typeof skill.extra?.args === "string" && skill.extra.args.trim()) {
    try { argsObj = JSON.parse(await substituteFull(skill.extra.args, skill, inputs, opts)); }
    catch (e) { return { ok: false, message: `mcp args not valid JSON: ${e}`, outputsWritten: [], durationMs: 0 }; }
  }

  let child;
  try { child = spawn(cmd, [], { env: buildSkillEnv(skill), stdio: ["pipe", "pipe", "pipe"] }); }
  catch (e) { return { ok: false, message: `spawn ${cmd}: ${e}`, outputsWritten: [], durationMs: 0 }; }

  const pending = new Map<number, (m: Record<string, unknown>) => void>();
  let buf = "";
  child.stdout!.on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        if (id != null && pending.has(id)) { pending.get(id)!(msg); pending.delete(id); }
      } catch { /* ignore non-JSON log lines */ }
    }
  });
  const send = (obj: unknown) => { try { child!.stdin!.write(JSON.stringify(obj) + "\n"); } catch { /* closed */ } };
  const call = (id: number, method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 15000);
      pending.set(id, (m) => { clearTimeout(t); resolve(m); });
      send({ jsonrpc: "2.0", id, method, params });
    });

  try {
    const init = await call(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "prevail", version: "1" } });
    if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const res = await call(2, "tools/call", { name: tool, arguments: argsObj });
    if (res.error) throw new Error(`tools/call: ${JSON.stringify(res.error)}`);
    const result = res.result as { content?: { type?: string; text?: string }[] } | undefined;
    const text = Array.isArray(result?.content)
      ? result!.content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n")
      : JSON.stringify(result ?? {});

    const written: string[] = [];
    const saveTpl = typeof skill.extra?.save === "string" ? skill.extra.save : skill.outputs[0]?.path;
    if (saveTpl && text) {
      const rel = await substituteFull(saveTpl, skill, inputs, opts);
      const abs = safeOutputPath(skill.connectorDir, rel);
      if (abs) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); written.push(relative(skill.connectorDir, abs)); }
    }
    return {
      ok: true,
      message: extractSummary(text, false) || `${tool} ok`,
      summary: extractSummary(text, false),
      outputsWritten: written,
      durationMs: Date.now() - started,
      raw: text.slice(0, 8192),
      artifacts: written,
    };
  } catch (e) {
    return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: [], durationMs: Date.now() - started };
  } finally {
    try { child.kill(); } catch { /* already gone */ }
  }
}

// Guard against SSRF for remote connectors (a2a + http): https only, and reject
// loopback / private / link-local / ULA / CGNAT / unspecified hosts in their
// many notations (dotted-quad, decimal/hex IP literals, IPv4-mapped IPv6).
// NOTE: this is a string-level guard. DNS-rebinding (a public name that resolves
// to a private IP) is NOT covered here — resolving the host and pinning the
// resolved IP is the job of the unified ToolRunner (C5). (B8/O8/O9.)
// Fetch that follows redirects MANUALLY, re-running the SSRF guard on every
// hop. Node/Bun's default redirect handling would follow a 302 from an
// attacker-controlled public host to `http://169.254.169.254/…` (cloud
// metadata) or a private address — the initial-URL check alone can't see that
// (B8/O8 follow-up). We cap at 5 hops and re-validate each Location.
function stripCrossOriginAuthHeaders(init: RequestInit): RequestInit {
  if (!init.headers) return init;
  const h = new Headers(init.headers);
  for (const name of ["authorization", "proxy-authorization", "cookie", "x-api-key"]) {
    h.delete(name);
  }
  return { ...init, headers: h };
}

export async function fetchGuarded(
  url: string,
  init: RequestInit,
  maxHops = 5,
): Promise<Response> {
  if (isUnsafeRemoteUrl(url)) {
    throw new Error(`refusing unsafe url (SSRF guard): ${url.slice(0, 60)}`);
  }
  let current = url;
  let currentInit = init;
  const startOrigin = new URL(url).origin;
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetch(current, { ...currentInit, redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get("location");
    if (!loc) return res;
    await res.body?.cancel().catch(() => {});
    const next = new URL(loc, current).toString();
    if (isUnsafeRemoteUrl(next)) {
      throw new Error(`refusing unsafe redirect (SSRF guard): ${next.slice(0, 60)}`);
    }
    if (new URL(next).origin !== startOrigin) {
      currentInit = stripCrossOriginAuthHeaders(currentInit);
    }
    current = next;
  }
  throw new Error("too many redirects");
}

function isUnsafeIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isUnsafeRemoteUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return true; }
  if (u.protocol !== "https:") return true;
  let h = u.hostname.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1); // strip IPv6 brackets
  h = h.replace(/\.+$/, ""); // strip trailing FQDN dot(s) (`localhost.`)
  if (!h) return true;
  // Single-label numeric/hex host with no dot/colon = decimal/hex IP literal that
  // bypasses dotted-quad checks (e.g. 2130706433 or 0x7f000001 == 127.0.0.1).
  if (!h.includes(".") && !h.includes(":") && /^(0x)?[0-9a-f]+$/.test(h)) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // Dotted-quad IPv4 (including octal/hex octet variants).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    if (isUnsafeIpv4Octets(a, b)) return true;
  }
  // IPv6 loopback / unspecified / ULA (fc00::/7) / link-local (fe80::/10) / multicast (ff00::/8) / NAT64 (64:ff9b::/96).
  if (h === "::1" || h === "::") return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  if (/^ff[0-9a-f]{2}:/.test(h)) return true;
  if (/^64:ff9b:/.test(h)) return true;
  // IPv4-compatible IPv6 (e.g. ::127.0.0.1, ::7f00:1, ::a9fe:a9fe).
  if (/^::([0-9a-f]{1,4}:[0-9a-f]{1,4}|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(h)) return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254, ::ffff:a9fe:a9fe,
  // 0:0:0:0:0:ffff:7f00:1) — decode ALL representations back to IPv4 octets.
  if (/(^|:)ffff:/i.test(h)) {
    const tail = h.split(/ffff:/i).pop() ?? "";
    const dm = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (dm) return isUnsafeIpv4Octets(Number(dm[1]), Number(dm[2]));
    const hm = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hm) {
      const hi = parseInt(hm[1]!, 16);
      return isUnsafeIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
    }
    return true; // fail closed on unparseable IPv4-mapped IPv6
  }
  return false;
}

// a2a runner. Calls a tool on a REMOTE MCP server over HTTPS JSON-RPC and
// ingests the text result. Frontmatter:
//   runner: a2a
//   mcp_url: https://mcp.example.com/rpc
//   tool: search
//   args: '{"q":"${input.q}"}'    (optional JSON, templated)
//   save: out.md                  (optional; relative to the connector's data/)
export async function runSkillA2a(
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  const started = Date.now();
  const url = typeof skill.extra?.mcp_url === "string" ? skill.extra.mcp_url : "";
  const tool = typeof skill.extra?.tool === "string" ? skill.extra.tool : "";
  if (!url || !tool) return { ok: false, message: `a2a skill "${skill.id}" needs mcp_url + tool`, outputsWritten: [], durationMs: 0 };
  if (isUnsafeRemoteUrl(url)) return { ok: false, message: `refusing unsafe a2a url: ${url.slice(0, 60)}`, outputsWritten: [], durationMs: 0 };
  let argsObj: unknown = {};
  if (typeof skill.extra?.args === "string" && skill.extra.args.trim()) {
    try { argsObj = JSON.parse(await substituteFull(skill.extra.args, skill, inputs, opts)); }
    catch (e) { return { ok: false, message: `a2a args not valid JSON: ${e}`, outputsWritten: [], durationMs: 0 }; }
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (typeof skill.extra?.auth_header === "string") {
    try { const idx = skill.extra.auth_header.indexOf(":"); if (idx > 0) headers[skill.extra.auth_header.slice(0, idx).trim()] = await substituteFull(skill.extra.auth_header.slice(idx + 1).trim(), skill, inputs, opts); } catch { /* skip */ }
  }
  const a2aBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: argsObj } });
  // Egress guard on the outbound JSON-RPC payload (same rationale as the http runner).
  const a2aEgress = scanEgressOrNull([url, a2aBody, ...Object.values(headers)].join("\n"));
  if (a2aEgress) return { ok: false, message: `blocked by egress guard: this a2a call would send ${a2aEgress} to ${new URL(url).host}. Not sent.`, outputsWritten: [], durationMs: 0 };
  let text = "";
  try {
    const ctl = new AbortController();
    const killer = setTimeout(() => ctl.abort(), DEFAULT_TIMEOUT_MS);
    opts.signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    const res = await fetchGuarded(url, { method: "POST", headers, body: a2aBody, signal: ctl.signal });
    clearTimeout(killer);
    if (!res.ok) return { ok: false, message: `a2a HTTP ${res.status}`, outputsWritten: [], durationMs: Date.now() - started };
    const body = (await res.text()).slice(0, MAX_CAPTURE);
    let parsed: { error?: unknown; result?: { content?: { type?: string; text?: string }[] } };
    try { parsed = JSON.parse(body); } catch { return { ok: false, message: "a2a response not JSON", outputsWritten: [], durationMs: Date.now() - started }; }
    if (parsed.error) return { ok: false, message: `a2a error: ${JSON.stringify(parsed.error).slice(0, 200)}`, outputsWritten: [], durationMs: Date.now() - started };
    const content = parsed.result?.content;
    text = Array.isArray(content) ? content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n") : JSON.stringify(parsed.result ?? {});
  } catch (e) { return { ok: false, message: `a2a request failed: ${e}`, outputsWritten: [], durationMs: Date.now() - started }; }

  const written: string[] = [];
  const saveTpl = typeof skill.extra?.save === "string" ? skill.extra.save : skill.outputs[0]?.path;
  if (saveTpl && text) {
    const rel = await substituteFull(saveTpl, skill, inputs, opts);
    const abs = safeOutputPath(skill.connectorDir, rel);
    if (abs) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); written.push(relative(skill.connectorDir, abs)); }
  }
  return { ok: true, message: extractSummary(text, false) || `${tool} ok`, summary: extractSummary(text, false), outputsWritten: written, durationMs: Date.now() - started, raw: text.slice(0, 8192), artifacts: written };
}

// browser runner. Read-only page scrape via Playwright, which the USER installs
// themselves (`npm i -g playwright && npx playwright install chromium`) — same
// "bring your own tool" model as the cli runner. No heavy dep is added to the
// engine; if Playwright isn't present the run fails gracefully. Frontmatter:
//   runner: browser
//   url: https://example.com/account            (http/https; templated)
//   selector: "#statements"                      (optional; innerText of match)
//   save: page.txt                               (optional; relative to data/)
// A FIXED driver script (no user code) is spawned via `node`; url/selector are
// passed as env (never interpolated into code).
export async function runSkillBrowser(
  skill: SkillSpec,
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  // Recorded skills carry a declarative `steps:` list → run the deterministic
  // replayer (driver-based, zero model calls). Legacy `url:`-scrape skills with
  // no steps fall through to the single-page read below.
  if (Array.isArray(skill.extra?.steps)) {
    return replaySkillBrowser(skill, skill.extra!.steps as Record<string, unknown>[], inputs, opts);
  }
  const started = Date.now();
  const urlTpl = typeof skill.extra?.url === "string" ? skill.extra.url : "";
  if (!urlTpl) return { ok: false, message: `browser skill "${skill.id}" needs a url: field`, outputsWritten: [], durationMs: 0 };
  let url: string; let selector = "";
  try {
    url = await substituteFull(urlTpl, skill, inputs, opts);
    if (typeof skill.extra?.selector === "string") selector = await substituteFull(skill.extra.selector, skill, inputs, opts);
  } catch (e) { return { ok: false, message: String(e instanceof Error ? e.message : e), outputsWritten: [], durationMs: 0 }; }
  if (!/^https?:\/\//.test(url)) return { ok: false, message: `browser url must be http(s): ${url.slice(0, 40)}`, outputsWritten: [], durationMs: 0 };
  if (isUnsafeRemoteUrl(url)) return { ok: false, message: `refusing unsafe browser url (SSRF guard): ${url.slice(0, 60)}`, outputsWritten: [], durationMs: 0 };

  // Reuse a saved login session if one exists (captured by runBrowserLogin during
  // connect). This is what lets a headless scrape get PAST an auth wall: the
  // cookies/localStorage from the user's one-time login are restored into the
  // context. Without it the runner can only read public pages.
  const statePath = join(skill.connectorDir, "auth", "state.json");
  const haveState = existsSync(statePath);

  // Fixed driver: imports playwright (optional), restores the saved session if
  // present, navigates read-only, prints {text} or {error} as one JSON line.
  // url/selector/state-path come from env, never interpolated into code.
  const driver = [
    "const out=(o)=>{process.stdout.write(JSON.stringify(o)+'\\n');};",
    "let pw; try { pw = await import('playwright'); } catch { out({error:'playwright not installed - run: npm i -g playwright && npx playwright install chromium'}); process.exit(0); }",
    "try {",
    "  const b = await pw.chromium.launch({ headless: true });",
    "  const ctxOpts = process.env.PV_STATE ? { storageState: process.env.PV_STATE } : {};",
    "  const ctx = await b.newContext(ctxOpts);",
    "  const p = await ctx.newPage();",
    "  await p.goto(process.env.PV_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });",
    "  const sel = process.env.PV_SELECTOR;",
    "  const text = sel ? await p.locator(sel).first().innerText() : await p.evaluate(() => document.body.innerText);",
    "  await b.close();",
    "  out({ text: String(text).slice(0, 500000) });",
    "} catch (e) { out({ error: String(e && e.message || e) }); }",
  ].join("\n");
  const tmp = join(skill.connectorDir, `.browser-driver-${process.pid}-${Date.now()}.mjs`);
  let text = "";
  try {
    mkdirSync(dirname(tmp), { recursive: true });
    writeFileSync(tmp, driver);
    const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn("node", [tmp], { env: { ...buildSkillEnv(skill), PV_URL: url, PV_SELECTOR: selector, ...(haveState ? { PV_STATE: statePath } : {}) }, stdio: ["ignore", "pipe", "ignore"] });
      let o = ""; child.stdout!.on("data", (d: Buffer) => { o += d.toString(); });
      const killer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve({ code: null, out: o }); }, 45000);
      opts.signal?.addEventListener("abort", () => { try { child.kill(); } catch { /* gone */ } }, { once: true });
      child.on("error", () => { clearTimeout(killer); resolve({ code: -1, out: o }); });
      child.on("close", (code) => { clearTimeout(killer); resolve({ code, out: o }); });
    });
    let parsed: { text?: string; error?: string } = {};
    const line = res.out.trim().split("\n").filter(Boolean).pop() ?? "";
    try { parsed = JSON.parse(line); } catch { parsed = { error: res.code === -1 ? "node not found (install Node to use the browser runner)" : `no output (exit ${res.code})` }; }
    if (parsed.error) return { ok: false, message: parsed.error.slice(0, 200), outputsWritten: [], durationMs: Date.now() - started };
    text = parsed.text ?? "";
  } finally { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } }

  const written: string[] = [];
  const saveTpl = typeof skill.extra?.save === "string" ? skill.extra.save : skill.outputs[0]?.path;
  if (saveTpl && text) {
    const rel = await substituteFull(saveTpl, skill, inputs, opts);
    const abs = safeOutputPath(skill.connectorDir, rel);
    if (abs) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); written.push(relative(skill.connectorDir, abs)); }
  }
  return { ok: true, message: extractSummary(text, false) || `scraped ${url.slice(0, 50)}`, summary: extractSummary(text, false), outputsWritten: written, durationMs: Date.now() - started, raw: text.slice(0, 8192), artifacts: written };
}

// Deterministic replay of a recorded browser skill. Runs the fixed driver
// (headless by default — the session cookie / persistent profile carries auth),
// executes each step, and watches for DRIFT: a step that fails or whose expect
// marker is unmet means the portal changed. On drift we abort cleanly (read-
// only intent → nothing to corrupt) and return needsRelearn so the daemon can
// queue a re-learn + notify the user. Steady-state cost is ~zero (no model).
async function replaySkillBrowser(
  skill: SkillSpec,
  rawSteps: Record<string, unknown>[],
  inputs: Record<string, unknown>,
  opts: SkillRunOpts = {},
): Promise<SkillRunResult> {
  const started = Date.now();
  const ex = skill.extra ?? {};
  const startUrl = typeof ex.start_url === "string" ? ex.start_url : "";
  if (startUrl && !/^https?:\/\//.test(startUrl)) {
    return { ok: false, message: `replay start_url must be http(s)`, outputsWritten: [], durationMs: Date.now() - started };
  }
  const headed = ex.headless === false || ex.headed === true; // default headless
  const downloadsDir = join(skill.connectorDir, "data", "imports");
  // Machine-local profile (outside the vault), migrating any legacy in-vault one.
  const profileDir = browserProfileDir(skill.connectorId, join(skill.connectorDir, "auth", "profile"));
  const domainAllow = Array.isArray(ex.domain_allow)
    ? (ex.domain_allow as unknown[]).filter((x): x is string => typeof x === "string")
    : undefined;

  // Template ${input.x}/${env.X} into step urls/values before sending to the driver.
  const env = buildSkillEnv(skill);
  const steps = rawSteps.map((s) => {
    const out = { ...s };
    try {
      if (typeof s.url === "string") out.url = substitute(s.url, { inputs, env });
      if (typeof s.value === "string") out.value = substitute(s.value, { inputs, env });
      if (typeof s.saveAs === "string") out.saveAs = substitute(s.saveAs, { inputs, env });
    } catch {
      /* leave unsubstituted */
    }
    return out;
  });

  const emit = opts.onProgress ?? (() => {});
  const { BrowserDriverHost } = await import("./browser-driver.ts");
  const host = new BrowserDriverHost();
  const downloads: string[] = [];
  host.on((e) => {
    if (e.event === "download") {
      downloads.push(relative(skill.connectorDir, e.path));
      emit({ phase: "download", name: e.name });
    }
  });
  host.start();
  opts.signal?.addEventListener("abort", () => void host.stop(), { once: true });
  emit({ phase: "started", mode: "replay", app: skill.connectorId });

  try {
    const opened = await host.request(
      { cmd: "open", req: { startUrl: startUrl || "about:blank", profileDir, downloadsDir, headed, domainAllow } },
      ["opened"],
      60_000,
    );
    if (opened.event === "error") {
      // If the browser engine is missing in this build, a re-learn would also
      // fail, so surface the actionable message and do NOT queue a relearn.
      const { isPlaywrightUnavailable, PLAYWRIGHT_UNAVAILABLE_MESSAGE } = await import("./playwright-resolve.ts");
      if (isPlaywrightUnavailable(opened.message)) {
        return { ok: false, message: PLAYWRIGHT_UNAVAILABLE_MESSAGE, outputsWritten: [], durationMs: Date.now() - started };
      }
      return { ok: false, message: `replay open failed: ${opened.message}`, outputsWritten: [], durationMs: Date.now() - started, needsRelearn: { reason: opened.message } };
    }

    for (let i = 0; i < steps.length; i++) {
      emit({ phase: "step", n: i, action: (steps[i] as { action?: string }).action });
      const ev = await host.request({ cmd: "replay_step", step: steps[i] as any, index: i }, ["step_done"], 90_000);
      if (ev.event !== "step_done" || !ev.ok) {
        const reason = ev.event === "step_done" ? ev.error || "step failed" : ev.event === "error" ? ev.message : "no step result";
        return {
          ok: false,
          message: `replay drifted at step ${i} (${reason})`,
          outputsWritten: [],
          durationMs: Date.now() - started,
          artifacts: downloads,
          needsRelearn: { reason, failedStep: i },
        };
      }
    }

    // Success check: did we produce the expected artifacts?
    const sc = ex.success_check as { type?: string; min?: number } | undefined;
    const minDl = sc && sc.type === "files_match" ? sc.min ?? 1 : 0;
    if (minDl > 0 && downloads.length < minDl) {
      return {
        ok: false,
        message: `replay produced ${downloads.length} files, expected ≥${minDl}`,
        outputsWritten: [],
        durationMs: Date.now() - started,
        artifacts: downloads,
        needsRelearn: { reason: "success check not met (too few downloads)" },
      };
    }

    return {
      ok: true,
      message: `replayed ${steps.length} steps, captured ${downloads.length} file(s)`,
      summary: `Synced ${skill.connectorId}: ${downloads.length} file(s)`,
      outputsWritten: downloads,
      artifacts: downloads,
      durationMs: Date.now() - started,
    };
  } catch (e) {
    return { ok: false, message: `replay error: ${String((e as Error)?.message || e).slice(0, 160)}`, outputsWritten: [], durationMs: Date.now() - started, needsRelearn: { reason: "driver error" } };
  } finally {
    await host.stop();
  }
}

// Agentic browser login: opens a REAL (non-headless) browser to the site's login
// page so the user does the one irreducible human step - typing their own
// password / 2FA - then persists the resulting session (cookies + localStorage)
// to <app>/auth/state.json at 0600. Every later headless scrape (runSkillBrowser)
// restores that session, so it is logged in. The session is saved on a short loop
// so closing the window (the natural "I'm done" signal) keeps the latest state.
export async function runBrowserLogin(
  connectorDir: string,
  loginUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; message: string; statePath?: string }> {
  if (!/^https?:\/\//.test(loginUrl)) return { ok: false, message: `login url must be http(s): ${loginUrl.slice(0, 40)}` };
  const authDir = join(connectorDir, "auth");
  const statePath = join(authDir, "state.json");
  mkdirSync(authDir, { recursive: true });
  const timeoutMs = Math.min(20 * 60_000, Math.max(60_000, opts.timeoutMs ?? 10 * 60_000));

  // Fixed driver (no user code). Opens headed chromium, navigates to the login
  // URL, and every few seconds writes the current storageState to PV_STATE_OUT.
  // Ends when the user closes the window (context gone) or the deadline passes;
  // either way PV_STATE_OUT holds the latest captured session.
  const driver = [
    "const out=(o)=>{process.stdout.write(JSON.stringify(o)+'\\n');};",
    "let pw; try { pw = await import('playwright'); } catch { out({error:'playwright not installed - run: npm i -g playwright && npx playwright install chromium'}); process.exit(0); }",
    "try {",
    "  const b = await pw.chromium.launch({ headless: false });",
    "  const ctx = await b.newContext();",
    "  const p = await ctx.newPage();",
    "  await p.goto(process.env.PV_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(()=>{});",
    "  const deadline = Date.now() + Number(process.env.PV_TIMEOUT||600000);",
    "  let saved = false;",
    "  while (Date.now() < deadline) {",
    "    await new Promise(r=>setTimeout(r,3000));",
    "    try { await ctx.storageState({ path: process.env.PV_STATE_OUT }); saved = true; } catch { break; }",
    "  }",
    "  try { await b.close(); } catch {}",
    "  out({ ok: saved, savedTo: process.env.PV_STATE_OUT });",
    "} catch (e) { out({ error: String(e && e.message || e) }); }",
  ].join("\n");
  const tmp = join(connectorDir, `.browser-login-${process.pid}-${Date.now()}.mjs`);
  try {
    writeFileSync(tmp, driver);
    const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
      // Minimal env (O46): the fixed driver only needs to find node/playwright
      // and the browser cache — never inherit the parent's secrets (vault DEK,
      // provider/gateway keys, tokens) into the spawned browser process.
      const driverEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
        DISPLAY: process.env.DISPLAY,
        PV_URL: loginUrl,
        PV_STATE_OUT: statePath,
        PV_TIMEOUT: String(timeoutMs),
      };
      const child = spawn("node", [tmp], { env: driverEnv, stdio: ["ignore", "pipe", "ignore"] });
      let o = ""; child.stdout!.on("data", (d: Buffer) => { o += d.toString(); });
      const killer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve({ code: null, out: o }); }, timeoutMs + 30_000);
      child.on("error", () => { clearTimeout(killer); resolve({ code: -1, out: o }); });
      child.on("close", (code) => { clearTimeout(killer); resolve({ code, out: o }); });
    });
    let parsed: { ok?: boolean; error?: string } = {};
    const line = res.out.trim().split("\n").filter(Boolean).pop() ?? "";
    try { parsed = JSON.parse(line); } catch { parsed = { error: res.code === -1 ? "node not found (install Node to use browser login)" : `no output (exit ${res.code})` }; }
    if (parsed.error) return { ok: false, message: parsed.error.slice(0, 200) };
  } finally { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } }

  if (!existsSync(statePath)) return { ok: false, message: "no session captured (did the login complete?)" };
  try { chmodSync(statePath, 0o600); } catch { /* best effort */ }
  return { ok: true, message: "login session saved; headless syncs will reuse it", statePath };
}
