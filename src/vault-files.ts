// Vault files over the hub: list, read, search, write, edit, append.
//
// For agents that would otherwise open the vault as a folder. One process does
// every write, so two agents cannot half-overwrite each other: replacing or
// editing a file needs the hash the agent read, and a file that changed since
// is refused. The version being replaced is kept, and there is no delete tool.
// Every call leaves one line in build/_log/vault-access.<host>.jsonl: who, what,
// which file, and how it went. Never the content.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import { appendLedger, readLedgerAll } from "./ledger.ts";
import { shardPathFor, shardPaths } from "./ledger-shard.ts";
import { runtimePath } from "./path-safety.ts";
import { redact } from "./privacy.ts";
import { isVaultSessionEncrypted, vappendLine, vreadFile, vreadTail, vwriteFile, vwriteFileAtomic } from "./vault-session.ts";
import type { McpTool } from "./mcp-server.ts";

const MAX_FILE = 5_000_000;
const PAGE = 200_000;
const MAX_LIST = 500;
const SEARCH_MS = 20_000;
const SEARCH_OUT = 2_000_000;
const TEXT_EXT = ["md", "txt", "json", "jsonl", "csv", "yaml", "yml", "html"];

const file = { type: "string", description: "Path from the vault root, such as data/domains/health/memory/memory.md" };
const hash = { type: "string", description: "The hash vault_read, vault_write or vault_edit returned for this file" };
export const FILE_TOOLS: (McpTool & { write?: true })[] = [
  { name: "vault_list", description: "List a vault folder. Start with an empty path. VAULT.md at the root explains the layout.", inputSchema: { type: "object", properties: { path: { type: "string", description: "Folder, from the vault root" } } } },
  { name: "vault_read", description: "Read a text file in the vault. Returns its hash, needed to change it, then the text. Long files come in pages: pass the offset it gives.", inputSchema: { type: "object", properties: { path: file, offset: { type: "number", description: "Character to start from" } }, required: ["path"] } },
  { name: "vault_search", description: "Find plain text in the vault's text files, ignoring case. Name a folder: the whole vault is slow.", inputSchema: { type: "object", properties: { query: { type: "string" }, path: { type: "string", description: "Folder to search, such as data/domains/health" } }, required: ["query", "path"] } },
  { name: "vault_write", write: true, description: "Create a file, or replace one whole. Replacing needs the file's current hash. Prefer vault_edit for a small change.", inputSchema: { type: "object", properties: { path: file, content: { type: "string" }, hash }, required: ["path", "content"] } },
  { name: "vault_edit", write: true, description: "Replace one exact piece of text in a file. old_text must occur exactly once.", inputSchema: { type: "object", properties: { path: file, old_text: { type: "string" }, new_text: { type: "string" }, hash }, required: ["path", "old_text", "new_text", "hash"] } },
  { name: "vault_append", write: true, description: "Add lines to the end of a file, or start it. The safe way to add to a log or a .jsonl ledger.", inputSchema: { type: "object", properties: { path: file, content: { type: "string" } }, required: ["path", "content"] } },
];

/** The engine's own tools a named agent may also call. Nothing here runs a model, a playbook or an approval. */
const READ_TOOLS = new Set([
  "list_domains", "read_state", "read_log", "read_intents", "read_decisions", "entities_search", "entity_context",
  "list_projects", "read_project", "list_missions", "read_mission", "mission_context", "read_compass", "read_metrics",
  "metric_series", "read_today", "search_meetings", "get_meeting_transcript", "get_meeting_summary", "list_meeting_actions",
  "read_time", "open_decisions", "read_recommendations", "read_memory", "list_tasks", "list_apps", "list_loops",
  "list_playbooks", "list_specialists", "vault_status",
]);
const WRITE_TOOLS = new Set(["add_task", "update_task", "log_decision", "log_checkin", "mission_log"]);

export function agentTools(engine: McpTool[], canWrite: boolean): McpTool[] {
  return [
    ...FILE_TOOLS.filter((t) => canWrite || !t.write).map(({ write: _w, ...t }) => t),
    ...engine.filter((t) => READ_TOOLS.has(t.name) || (canWrite && WRITE_TOOLS.has(t.name))),
  ];
}
export const isWriteTool = (name: string) => WRITE_TOOLS.has(name) || !!FILE_TOOLS.find((t) => t.name === name)?.write;

// ── Paths ────────────────────────────────────────────────────────────────

// Compared in lower case: the Mac's file system opens AUTH/ as auth/.
const hidden = (parts: string[]) => parts.some((p) => p.startsWith("."));
const secret = (parts: string[]) => parts.some((p) => p === "auth" || p === "keys" || p === "secrets") || /\.(key|pem|p8|p12|env)$/.test(parts.at(-1) ?? "");
const managed = (parts: string[]) =>
  parts.some((p) => p === "_scope" || p === "_threads" || p === "_log" || p === "_meta") ||
  parts.join("/").includes("memory/threads") ||
  ["_loops_runtime.json", "_surface.json"].includes(parts.at(-1) ?? "");

/** The real path for a vault-relative one, links followed, or an error an agent can act on. */
export function vaultFile(vault: string, path: unknown, write = false): { abs: string; rel: string } {
  if (typeof path !== "string" || path.includes("\0") || path.length > 1000) throw new Error("path is required");
  const root = realpathSync(vault);
  const asked = resolve(root, normalize(path || "."));
  // Follow links on the part that exists; the rest is about to be created.
  let base = asked;
  const rest: string[] = [];
  for (;;) {
    try { lstatSync(base); break; } catch { /* not there yet */ }
    if (base === dirname(base)) break;
    rest.unshift(basename(base));
    base = dirname(base);
  }
  let abs: string;
  try { abs = join(realpathSync(base), ...rest); } catch { throw new Error("that path is a broken link"); }
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error("that path is outside the vault");
  const rel = relative(root, abs);
  // Both the name asked for and where it really lands have to be allowed.
  for (const p of [rel, relative(root, asked)]) {
    const parts = p.toLowerCase().split(sep).filter(Boolean);
    if (hidden(parts) || secret(parts)) throw new Error("hidden files and secrets are not served");
    if (write && (parts[0] !== "data" || parts.length < 3)) throw new Error("agents write inside data/ folders only");
    if (write && managed(parts)) throw new Error("that file belongs to the engine; read it, do not write it");
  }
  return { abs, rel };
}

// ── Tools ────────────────────────────────────────────────────────────────

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const text = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new Error(`${name} is required`);
  return v;
};

function readText(abs: string): string {
  const st = statSync(abs);
  if (!st.isFile()) throw new Error("that is a folder; use vault_list");
  if (st.size > MAX_FILE) throw new Error(`too large to read here (${st.size} bytes)`);
  const s = vreadFile(abs);
  if (s.includes("\0")) throw new Error(`not a text file (${st.size} bytes)`);
  return s;
}

/** Keep what is about to be replaced: build/_archive/vault-mcp/<day>/<path>.<time>. */
function keep(vault: string, rel: string, content: string): void {
  const now = new Date().toISOString();
  const to = join(runtimePath(vault, "_archive"), "vault-mcp", now.slice(0, 10), `${rel}.${now.slice(11, 23).replace(/[:.]/g, "")}-${sha(content)}`);
  mkdirSync(dirname(to), { recursive: true });
  vwriteFile(to, content);
}

function replace(vault: string, f: { abs: string; rel: string }, next: string, given: unknown): string {
  const old = readText(f.abs);
  if (given !== sha(old)) throw new Error(given ? "the file changed since you read it; read it again and redo the change" : "the file exists; read it and pass its hash, or use vault_append");
  if (old === next) return sha(old);
  const mode = statSync(f.abs).mode & 0o777;
  keep(vault, f.rel, old);
  vwriteFileAtomic(f.abs, next);
  chmodSync(f.abs, mode);
  return sha(next);
}

async function search(root: string, dir: string, query: string, rel: string): Promise<string> {
  if (isVaultSessionEncrypted()) throw new Error("search does not work on an encrypted vault");
  const p = Bun.spawn(["/usr/bin/grep", "-rIniF", "-m", "5", ...TEXT_EXT.map((e) => `--include=*.${e}`), "--exclude-dir=.?*", "-e", query, "--", dir], { stdout: "pipe", stderr: "ignore" });
  let late = false;
  const timer = setTimeout(() => { late = true; p.kill(); }, SEARCH_MS);
  let out = "";
  const dec = new TextDecoder();
  for await (const chunk of p.stdout) {
    out += dec.decode(chunk, { stream: true });
    if (out.length > SEARCH_OUT) { p.kill(); break; }
  }
  clearTimeout(timer);
  const hits: string[] = [];
  for (const line of out.split("\n")) {
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    const r = relative(root, m[1]!);
    try { vaultFile(root, r); } catch { continue; }
    hits.push(`${r}:${m[2]}: ${m[3]!.trim().slice(0, 240)}`);
    if (hits.length >= 100) break;
  }
  const part = late ? "\n(stopped after 20 seconds; search a smaller folder for the rest)" : hits.length >= 100 || out.length > SEARCH_OUT ? "\n(more matches not shown; narrow the search)" : "";
  return (hits.length ? hits.join("\n") : `Nothing found in ${rel || "the vault"}.`) + part;
}

export async function callFileTool(vault: string, name: string, a: Record<string, unknown>): Promise<string> {
  const root = realpathSync(vault);
  if (name === "vault_list") {
    const f = vaultFile(root, a.path ?? "");
    if (!statSync(f.abs).isDirectory()) throw new Error("that is a file; use vault_read");
    const rows: string[] = [];
    for (const n of readdirSync(f.abs).sort()) {
      try {
        const st = statSync(vaultFile(root, join(f.rel, n)).abs);
        rows.push(st.isDirectory() ? `${n}/` : `${n}  ${st.size} bytes  ${st.mtime.toISOString().slice(0, 16)}`);
      } catch { /* not served */ }
    }
    return rows.length ? rows.slice(0, MAX_LIST).join("\n") + (rows.length > MAX_LIST ? `\n(${rows.length - MAX_LIST} more)` : "") : "Empty.";
  }
  if (name === "vault_search") {
    const q = text(a.query, "query").trim();
    if (q.length < 2 || q.includes("\n")) throw new Error("query needs at least two characters, on one line");
    const f = vaultFile(root, a.path);
    return search(root, f.abs, q, f.rel);
  }
  const f = vaultFile(root, a.path, name !== "vault_read");
  const there = existsSync(f.abs);
  if (name === "vault_read") {
    if (!there) throw new Error("no such file");
    const s = readText(f.abs);
    const from = Math.max(0, Math.floor(Number(a.offset) || 0));
    const end = Math.min(s.length, from + PAGE);
    return `hash: ${sha(s)}\n${end < s.length ? `next offset: ${end} of ${s.length}\n` : ""}\n${s.slice(from, end)}`;
  }
  if (name === "vault_write") {
    const content = text(a.content, "content");
    if (there) {
      if (f.rel.toLowerCase().endsWith(".jsonl")) throw new Error("a .jsonl ledger only grows; use vault_append");
      return `Replaced ${f.rel}. hash: ${replace(root, f, content, a.hash)}`;
    }
    mkdirSync(dirname(f.abs), { recursive: true });
    vwriteFileAtomic(f.abs, content);
    chmodSync(f.abs, 0o600);
    return `Created ${f.rel}. hash: ${sha(content)}`;
  }
  if (name === "vault_edit") {
    if (!there) throw new Error("no such file");
    if (f.rel.toLowerCase().endsWith(".jsonl")) throw new Error("a .jsonl ledger only grows; use vault_append");
    const old = text(a.old_text, "old_text");
    const s = readText(f.abs);
    const n = old ? s.split(old).length - 1 : 0;
    if (n !== 1) throw new Error(`old_text occurs ${n} times; it must occur exactly once`);
    const i = s.indexOf(old);
    return `Edited ${f.rel}. hash: ${replace(root, f, s.slice(0, i) + text(a.new_text, "new_text") + s.slice(i + old.length), a.hash)}`;
  }
  if (name === "vault_append") {
    const content = text(a.content, "content").replace(/\n*$/, "\n");
    if (f.rel.toLowerCase().endsWith(".jsonl")) {
      for (const l of content.split("\n")) if (l.trim()) { try { JSON.parse(l); } catch { throw new Error("every line added to a .jsonl file must be valid JSON"); } }
    }
    const size = there ? statSync(f.abs).size : 0;
    if (there && !statSync(f.abs).isFile()) throw new Error("that is a folder");
    if (!there) mkdirSync(dirname(f.abs), { recursive: true });
    // Only the last byte: a ledger can be far larger than vault_read allows.
    const open = size > 0 && !isVaultSessionEncrypted() && vreadTail(f.abs, size - 1).slice !== "\n";
    vappendLine(f.abs, (open ? "\n" : "") + content);
    if (!there) chmodSync(f.abs, 0o600);
    return `Added to ${f.rel}.`;
  }
  throw new Error(`unknown tool: ${name}`);
}

// ── The log ──────────────────────────────────────────────────────────────

export interface AccessLine { ts: number; agent: string; tool: string; access: "read" | "write"; ok: boolean; path?: string; domain?: string; query?: string; error?: string; ms: number }

const accessLog = (vault: string) => join(runtimePath(vault, "_log"), "vault-access.jsonl");

/** Throws when it cannot write, so the caller hears about it: an unlogged call is never a quiet one. */
export function logAccess(vault: string, l: AccessLine): void {
  mkdirSync(dirname(accessLog(vault)), { recursive: true });
  const short = (s: string | undefined) => (s === undefined ? undefined : redact(s).slice(0, 300));
  appendLedger(shardPathFor(accessLog(vault)), JSON.stringify({ ...l, path: short(l.path), domain: short(l.domain), query: short(l.query), error: short(l.error) }), l.ts);
}

export function readAccess(vault: string, o: { agent?: string; writes?: boolean; last?: number } = {}): AccessLine[] {
  return shardPaths(accessLog(vault)).flatMap((p) => readLedgerAll<AccessLine>(p))
    .filter((l) => (!o.agent || l.agent === o.agent) && (!o.writes || l.access === "write"))
    .sort((a, b) => a.ts - b.ts).slice(-(o.last ?? 50));
}
