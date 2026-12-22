// Vault files over the hub: list, read, search, write, edit, append.
//
// For agents that would otherwise open the vault as a folder. One process does
// every write, so two agents cannot half-overwrite each other: replacing or
// editing a file needs the hash the agent read, and a file that changed since
// is refused. The version being replaced is kept, and there is no delete tool.
// Every call leaves one line in build/_log/vault-access.<host>.jsonl: who, what,
// which file, and how it went. Never the content.
//
// Also here: the routes Glyph Jot on the phone saves through (the last section),
// so a phone's writes meet the same path rules, archive and log.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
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

/** Where a vault-relative path really lands, links followed, and never outside the vault. */
function realInVault(root: string, path: string): { abs: string; rel: string; asked: string } {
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
  return { abs, rel: relative(root, abs), asked };
}

/** The real path for a vault-relative one, links followed, or an error an agent can act on. */
export function vaultFile(vault: string, path: unknown, write = false): { abs: string; rel: string } {
  if (typeof path !== "string" || path.includes("\0") || path.length > 1000) throw new Error("path is required");
  const root = realpathSync(vault);
  const { abs, rel, asked } = realInVault(root, path);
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

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex").slice(0, 16);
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
function archivePath(vault: string, rel: string, content: string | Buffer): string {
  const now = new Date().toISOString();
  const to = join(runtimePath(vault, "_archive"), "vault-mcp", now.slice(0, 10), `${rel}.${now.slice(11, 23).replace(/[:.]/g, "")}-${sha(content)}`);
  mkdirSync(dirname(to), { recursive: true });
  return to;
}
const keep = (vault: string, rel: string, content: string) => vwriteFile(archivePath(vault, rel, content), content);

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
  // A memo is named by its time, which reads as a card number to the redactor.
  const path = l.path && /^data\/[\w/-]+\/\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.\w{2,4}$/.test(l.path) && !/\d{7}/.test(l.path) ? l.path : short(l.path);
  appendLedger(shardPathFor(accessLog(vault)), JSON.stringify({ ...l, path, domain: short(l.domain), query: short(l.query), error: short(l.error) }), l.ts);
}

export function readAccess(vault: string, o: { agent?: string; writes?: boolean; last?: number } = {}): AccessLine[] {
  return shardPaths(accessLog(vault)).flatMap((p) => readLedgerAll<AccessLine>(p))
    .filter((l) => (!o.agent || l.agent === o.agent) && (!o.writes || l.access === "write"))
    .sort((a, b) => a.ts - b.ts).slice(-(o.last ?? 50));
}

// ── Glyph Jot on the phone ───────────────────────────────────────────────
//
// Plain HTTP under /agents/<name>/ for an agent added with --app jot: the same
// requests, answers and files as the phone inbox the app used before, so its
// client and everything that reads the vault stay as they are. Such an agent
// has these routes and nothing else. Every write is safe to send again: a memo
// is named by its own time, a recording already there is kept, and success is
// answered only once the bytes are on disk.
//
//   GET  health, memos, memos/<file>, words, crm/names, jot/insights, jot/insights/themes, filing/<stem>
//   PUT  memo/<stem>, memos/<stem>.m4a, words-iphone, filing/<stem>.json|.pdf      POST tags

const STEM = /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}$/;
const MEMO_FILE = /^(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})\.(md|jpg|m4a)$/;
const FILING_STEM = /^[0-9A-Za-z][0-9A-Za-z -]{0,63}$/;
const FILING_HINTS = ["source", "from", "sender", "domain", "entity", "type", "device", "subject"];
const MB = 1024 * 1024;
export const AUDIO_MAX = 200 * MB;
const COPY_MARK = "original: notes/source/jot/";
const AUDIO_DIR = "data/apps/jot/audio";

/** An answer that is not success, with its HTTP status. */
export class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const jsonReply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const saved = () => new Response(null, { status: 204 });

// The white space the files were always written with (JavaScript's \s adds U+FEFF and lacks a few controls).
const WS = "[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+";
const words = (s: string) => s.split(new RegExp(WS)).filter(Boolean);
const strip = (s: string) => s.replace(new RegExp(`^${WS}|${WS}$`, "g"), "");
/** One line, at most n characters (whole ones, never half an emoji). */
const line = (v: unknown, n: number) => [...words(String(v ?? "")).join(" ")].slice(0, n).join("");
const unquote = (s: string) => s.replace(/^"+|"+$/g, "");
const slugOf = (s: string) => [...s].map((c) => (/[\p{L}\p{N}]/u.test(c) ? c.toLowerCase() : "-")).join("").split("-").filter(Boolean).join("-");
const nowZ = () => `${new Date().toISOString().slice(0, 19)}Z`;
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const names = (p: string) => (isDir(p) ? readdirSync(p).sort() : []);

/** Tag folders live in data/tags; `old` only while a vault has not moved yet. */
const movedDir = (root: string, old: string) =>
  isDir(join(root, "data/tags")) || !(isDir(join(root, "data/domains")) || isDir(join(root, old))) ? "data/tags" : old;
const domainsDir = (root: string) => movedDir(root, "data/domains");
const registerDir = (root: string) => movedDir(root, "data/entities/tags");
const domainNames = (root: string) => names(join(root, domainsDir(root))).filter((d) => !/^[_.]/.test(d) && isDir(join(root, domainsDir(root), d)));
const jotDir = (root: string, domain = "notes") => `${domainsDir(root)}/${domain}/source/jot`;

/** Whole file or nothing, on disk before it returns. */
function putFile(abs: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.jot-${randomBytes(6).toString("hex")}`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, abs);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** putFile, keeping the version it replaces. The same bytes again change nothing. */
function putKept(root: string, rel: string, data: string | Buffer): void {
  const f = realInVault(root, rel);
  if (existsSync(f.abs)) {
    const old = readFileSync(f.abs);
    if (old.equals(Buffer.from(data as Buffer))) return;
    copyFileSync(f.abs, archivePath(root, f.rel, old));
  }
  putFile(f.abs, data);
}

/** Front matter lines and values, left as written. */
function front(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s.startsWith("---\n")) return out;
  for (const l of s.slice(4, s.indexOf("\n---", 3)).split("\n")) {
    const i = l.indexOf(":");
    out[strip(i < 0 ? l : l.slice(0, i))] = i < 0 ? "" : strip(l.slice(i + 1));
  }
  return out;
}
const listOf = (v: string) => strip(v).replace(/^[[\]]+|[[\]]+$/g, "").split(",").map((x) => strip(x).replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "")).filter(Boolean);
function aliasesOf(v = ""): string[] {
  if (v.startsWith("[")) { try { return (JSON.parse(v) as unknown[]).map(String).filter((a) => strip(a)); } catch { /* a plain list */ } }
  return listOf(v);
}

type Tag = { slug: string; front: Record<string, string>; text: string };
function tagPages(root: string): Tag[] {
  const dir = registerDir(root);
  return names(join(root, dir)).flatMap((slug) => {
    try {
      const text = readFileSync(realInVault(root, `${dir}/${slug}/entity.md`).abs, "utf8");
      return [{ slug, front: front(text), text }];
    } catch { return []; }
  });
}
const archived = (f: Record<string, string>) => unquote(f.archived ?? "").toLowerCase() === "true";

/** A tag used for the first time joins the register. Creates, never overwrites. */
function ensureTags(root: string, tags: string[]): void {
  for (const name of tags) {
    const slug = slugOf(name);
    if (!slug) continue;
    const { abs } = realInVault(root, `${registerDir(root)}/${slug}/entity.md`);
    if (existsSync(abs)) continue;
    const now = nowZ();
    putFile(abs, `---\nname: ${JSON.stringify(name)}\nkind: tag\naliases: []\nsaved: false\ncreated: ${now}\nupdated: ${now}\nmention_count: 0\nid: tags/${slug}\n---\n\n## Your notes\n\n\n## Conversations\n`, 0o644);
  }
}

/** Make a tag, or change, archive or restore one. Never deletes or moves a page. */
function postTag(root: string, b: Record<string, unknown>): Response {
  const now = nowZ();
  const set: Record<string, string | null> = {};
  if ("covers" in b) { const c = line(b.covers, 200); set.covers = c ? JSON.stringify(c) : null; }
  if ("color" in b) {
    const c = String(b.color ?? "");
    if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) throw new Refused(400, "bad color");
    set.color = c ? JSON.stringify(c.toLowerCase()) : null;
  }
  if ("apps" in b) {
    if (!Array.isArray(b.apps) || !b.apps.every((a) => typeof a === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(a))) throw new Refused(400, "bad apps");
    set.apps = `[${[...new Set(b.apps as string[])].map((a) => JSON.stringify(a)).join(", ")}]`;
  }
  const pages = tagPages(root);
  if ("slug" in b) {
    const page = pages.find((p) => p.slug === b.slug);
    if (!page) return jsonReply({ error: "no such tag" }, 404);
    if ("archived" in b) { set.archived = b.archived === true ? "true" : null; set.archived_at = b.archived === true ? now : null; }
    set.updated = now;
    const end = page.text.startsWith("---\n") ? page.text.indexOf("\n---", 3) : -1;
    if (end >= 0) {
      const done = new Set<string>();
      const lines = page.text.slice(4, end).split("\n").flatMap((l) => {
        const k = strip(l.split(":", 1)[0]!);
        if (!Object.hasOwn(set, k)) return [l];
        done.add(k);
        return set[k] === null ? [] : [`${k}: ${set[k]}`];
      });
      for (const [k, v] of Object.entries(set)) if (!done.has(k) && v !== null) lines.push(`${k}: ${v}`);
      putKept(root, `${registerDir(root)}/${page.slug}/entity.md`, `---\n${lines.join("\n")}${page.text.slice(end)}`);
    }
    return jsonReply({ slug: page.slug });
  }
  const name = line(b.name, 60);
  const slug = slugOf(name);
  if (!slug) throw new Refused(400, "bad name");
  const taken = pages.find((p) => [p.slug, unquote(p.front.name ?? ""), ...aliasesOf(p.front.aliases)].some((k) => slugOf(k) === slug));
  if (taken) return jsonReply({ existing: taken.slug, name: unquote(taken.front.name ?? "") || taken.slug, archived: archived(taken.front) }, 409);
  const { abs } = realInVault(root, `${registerDir(root)}/${slug}/entity.md`);
  if (existsSync(abs)) return jsonReply({ existing: slug, name, archived: false }, 409);
  const head = [`name: ${JSON.stringify(name)}`, "kind: tag", "aliases: []", ...["covers", "color", "apps"].flatMap((k) => (set[k] ? [`${k}: ${set[k]}`] : [])), `id: tags/${slug}`, `created: ${now}`, `updated: ${now}`];
  putFile(abs, `---\n${head.join("\n")}\n---\n\n## Your notes\n\n\n## Conversations\n`, 0o644);
  return jsonReply({ made: slug });
}

/** Every entity page's id, name, kind and aliases: what the phone reads names and tags from. */
function entityNames(root: string, withArchived: boolean): unknown[] {
  const out: unknown[] = [];
  for (const [d, prefix] of [["people", "person"], ["places", "place"], ["orgs", "org"], ["things", "thing"], ["tags", "tag"]] as const) {
    const base = d === "tags" ? registerDir(root) : `data/entities/${d}`;
    for (const slug of names(join(root, base)).filter((n) => !/^[_.]/.test(n) && isDir(join(root, base, n)))) {
      let s = "";
      try { s = readFileSync(realInVault(root, `${base}/${slug}/entity.md`).abs, "utf8"); } catch { /* no page */ }
      if (d === "tags" && !s) continue;
      const f = front(s);
      const gone = prefix === "tag" && archived(f);
      if (gone && !withArchived) continue;
      let apps: string[] | undefined;
      if (f.apps?.startsWith("[")) { try { apps = (JSON.parse(f.apps) as unknown[]).map(String).filter((a) => strip(a)); } catch { /* not a list */ } }
      out.push({
        id: f.id || `${prefix}/${slug}`, name: unquote(f.name ?? "") || slug, kind: prefix, aliases: aliasesOf(f.aliases), path: `data/entities/${d}/${slug}/entity.md`,
        ...(f.covers ? { covers: unquote(f.covers) } : {}), ...(f.color ? { color: unquote(f.color) } : {}), ...(apps ? { apps } : {}), ...(gone ? { archived: true } : {}),
      });
    }
  }
  return out;
}

/** One memo: the note, its photo, a copy in each domain its tags go to, a line on a task list. */
function saveMemo(root: string, stem: string, b: Record<string, unknown>): void {
  if (b.tags !== undefined && !Array.isArray(b.tags)) throw new Refused(400, "bad tags");
  if (b.domains !== undefined && !Array.isArray(b.domains)) throw new Refused(400, "bad domains");
  if ((b.text ?? "") !== "" && typeof b.text !== "string") throw new Refused(400, "bad text");
  if (b.photo && typeof b.photo !== "string") throw new Refused(400, "bad photo");
  const tags = [...new Set(((b.tags as unknown[]) ?? []).slice(0, 20).map((t) => line(t, 60)))].filter(Boolean);
  const kind = ["voice", "typed", "photo"].includes(b.kind as string) ? (b.kind as string) : "voice";
  const said = strip((b.text as string) ?? "");
  const place = line(b.place, 120);
  const [lat, lon] = [b.lat, b.lon].map((v) => (v === undefined || v === null || v === "" ? Number.NaN : Number(v))) as [number, number];
  const where = (place ? `place: ${JSON.stringify(place)}\n` : "") + (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? `lat: ${lat.toFixed(6)}\nlon: ${lon.toFixed(6)}\n` : "");
  const photo = b.photo ? Buffer.from(b.photo as string, "base64") : null;
  const all = domainNames(root);
  const routed = all.filter((d) => d !== "notes" && (b.domains as unknown[] | undefined)?.includes(d));
  const home = jotDir(root);
  // Every target is resolved before anything is written, so a link out of the vault stops the whole save.
  for (const d of ["notes", ...routed]) realInVault(root, `${jotDir(root, d)}/${stem}.md`);
  // Memos once sat in folders; lift this one up so there is no twin (never out of an archive).
  for (const sub of names(join(root, home)).filter((n) => !n.startsWith("archived-") && isDir(join(root, home, n)))) {
    for (const ext of [".md", ".jpg"]) if (existsSync(join(root, home, sub, stem + ext))) renameSync(join(root, home, sub, stem + ext), join(root, home, stem + ext));
  }
  let device = [...String(b.device ?? "").replace(/[^\p{L}\p{N}_ ,.()+-]/gu, "")].slice(0, 60).join("");
  if (!device) { try { device = strip(/^device: (.+)$/m.exec(readFileSync(join(root, home, `${stem}.md`), "utf8"))?.[1] ?? ""); } catch { /* new */ } }
  const md = (copy: boolean) => `---\ndate: ${stem.slice(0, 10)}T${stem.slice(11).replaceAll("-", ":")}\ntags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]\nkind: ${kind}\ndevice: ${device || "unknown"}\n${where}source: jot\n${copy ? `${COPY_MARK}${stem}.md\n` : ""}---\n\n${said}\n`;

  putKept(root, `${home}/${stem}.md`, md(false));
  if (photo) putKept(root, `${home}/${stem}.jpg`, photo);
  ensureTags(root, tags);
  for (const d of all) {
    if (d === "notes") continue;
    const to = `${jotDir(root, d)}/${stem}`;
    if (routed.includes(d)) {
      putKept(root, `${to}.md`, md(true));
      if (photo) putKept(root, `${to}.jpg`, photo);
    } else if (existsSync(join(root, `${to}.md`)) && readFileSync(join(root, `${to}.md`), "utf8").includes(COPY_MARK)) {
      // Untagged: only Jot's own copy goes, and the archive keeps it. The note itself stays.
      for (const ext of [".md", ".jpg"]) {
        const f = realInVault(root, to + ext);
        if (!existsSync(f.abs)) continue;
        renameSync(f.abs, archivePath(root, f.rel, readFileSync(f.abs)));
      }
    }
  }
  const first = line(said.split(/[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/, 1)[0], 240);
  if (first && tags.some((t) => t.toLowerCase() === "task")) {
    const rel = `${domainsDir(root)}/${routed[0] ?? "notes"}/memory/tasks.md`;
    const f = realInVault(root, rel);
    const old = existsSync(f.abs) ? readFileSync(f.abs, "utf8") : "# Tasks\n";
    const mark = `[src jot ${stem}]`;
    if (!old.includes(mark)) putKept(root, rel, `${old.replace(/\n+$/, "")}\n- [ ] ${first} +${stem.slice(0, 10)} ${mark}\n`);
  }
  // The title, picture and words behind a link or a screenshot are fetched after the answer, by the
  // command in GLYPH_JOT_ENRICH. Without one the memo stays as it was sent.
  const cmd = process.env.GLYPH_JOT_ENRICH;
  if (cmd && (photo || /https?:\/\//.test(said))) background([cmd, "--enrich", stem, "--vault", root]);
}

function background(cmd: string[], done?: () => void): void {
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "inherit", timeout: 30 * 60_000 });
    void p.exited.then((c) => { if (c) console.error(`[hub] ${basename(cmd[0]!)} exited ${c}`); done?.(); });
  } catch (e) { console.error(`[hub] ${basename(cmd[0]!)}: ${(e as Error).message}`); done?.(); }
}

/** A memo's own file, really in its folder, or null. */
function memoFile(root: string, name: string): string | null {
  const m = MEMO_FILE.exec(name);
  if (!m) return null;
  try {
    const dir = realInVault(root, m[2] === "m4a" ? AUDIO_DIR : jotDir(root)).abs;
    const abs = realpathSync(join(dir, name));
    return dirname(abs) === dir && isFile(abs) ? abs : null;
  } catch { return null; }
}

function listMemos(root: string): unknown {
  const memos = new Map<string, unknown[]>();
  for (const dir of [jotDir(root), AUDIO_DIR]) {
    for (const name of names(join(root, dir))) {
      const m = MEMO_FILE.exec(name);
      const abs = m && (m[2] === "m4a") === (dir === AUDIO_DIR) ? memoFile(root, name) : null;
      if (!abs) continue;
      const st = statSync(abs, { bigint: true });
      // Seconds and nanoseconds added in this order: the exact number the phone has remembered for each file.
      const mtime = Number(st.mtimeNs / 1_000_000_000n) + 1e-9 * Number(st.mtimeNs % 1_000_000_000n);
      const files = memos.get(m![1]!) ?? [];
      files.push({ name, size: Number(st.size), mtime });
      memos.set(m![1]!, files);
    }
  }
  return { memos: [...memos].sort(([a], [b]) => (a < b ? -1 : 1)).map(([stem, files]) => ({ stem, files })) };
}

/** The declared size of a body, within a limit. A body of unknown size is refused. */
function bodySize(req: Request, max: number): number {
  const n = Number(req.headers.get("content-length") ?? Number.NaN);
  if (!Number.isInteger(n) || n < 0) throw new Refused(411, "content-length is required");
  if (n > max) throw new Refused(413, `too large (at most ${max} bytes)`);
  if (n === 0) throw new Refused(400, "empty body");
  return n;
}
async function bodyBytes(req: Request, max: number): Promise<Buffer> {
  const n = bodySize(req, max);
  const b = Buffer.from(await req.arrayBuffer());
  if (b.length !== n) throw new Refused(400, "the upload stopped early");
  return b;
}
async function bodyJson(req: Request, max: number): Promise<Record<string, unknown>> {
  let v: unknown;
  const b = await bodyBytes(req, max);
  try { v = JSON.parse(b.toString("utf8")); } catch { throw new Refused(400, "not JSON"); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Refused(400, "expected a JSON object");
  return v as Record<string, unknown>;
}

/** A recording, streamed to a temporary file and renamed in whole. One already there is kept. */
async function saveAudio(root: string, name: string, req: Request): Promise<void> {
  if (!MEMO_FILE.test(name) || !name.endsWith(".m4a")) throw new Refused(400, "bad name");
  const size = bodySize(req, AUDIO_MAX);
  const { abs } = realInVault(root, `${AUDIO_DIR}/${name}`);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.jot-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    let got = 0;
    let head = Buffer.alloc(0);
    try {
      for await (const chunk of req.body ?? []) {
        const b = Buffer.from(chunk as Uint8Array);
        if (head.length < 8) head = Buffer.concat([head, b.subarray(0, 8)]);
        for (let at = 0; at < b.length;) at += writeSync(fd, b, at);
        got += b.length;
        if (got > size) break;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (got !== size) throw new Refused(400, "the upload stopped early");
    if (head.toString("latin1", 4, 8) !== "ftyp") throw new Refused(400, "not an MPEG-4 recording");
    if (!existsSync(abs)) renameSync(tmp, abs);
  } finally { rmSync(tmp, { force: true }); }
}

/** The phone's words: strings only, bounded. */
function cleanWords(b: Record<string, unknown>): unknown {
  const items = (key: string, fields: string[]) => {
    const raw = b[key] || [];
    if (!Array.isArray(raw)) throw new Refused(400, `bad ${key}`);
    return raw.slice(0, 2000).filter((i) => i && typeof i === "object" && !Array.isArray(i)).map((i) => Object.fromEntries(fields.map((f) => [f, [...String(i[f] || "")].slice(0, 2000).join("")])));
  };
  const uses = b.uses || {};
  if (typeof uses !== "object" || Array.isArray(uses)) throw new Refused(400, "bad uses");
  return {
    dictionary: items("dictionary", ["write", "heard"]), snippets: items("snippets", ["say", "write"]),
    ...("uses" in b ? { uses: Object.fromEntries(Object.entries(uses).slice(0, 2000).filter(([, v]) => typeof v === "number").map(([k, v]) => [[...k].slice(0, 2000).join(""), Math.max(0, Math.trunc(v as number))])) } : {}),
  };
}

// A scanned document: transport only. Reading, naming and filing are the filer's.
const INBOX = "data/apps/filing/inbox";
let filing = false;
let fileAgain = false;
function runFiler(root: string): void {
  if (filing) { fileAgain = true; return; }
  filing = true;
  fileAgain = false;
  background([process.env.GLYPH_FILER || join(homedir(), ".local/bin/glyphcore-report"), "file", "--inbox", "--json", "--vault", root], () => {
    filing = false;
    if (fileAgain) runFiler(root);
  });
}
async function saveDocument(root: string, name: string, req: Request): Promise<void> {
  const m = /^(.+)\.(pdf|json)$/.exec(name);
  if (!m || !FILING_STEM.test(m[1]!)) throw new Refused(400, "bad name");
  const { abs } = realInVault(root, `${INBOX}/${name}`);
  if (m[2] === "pdf") {
    const pdf = await bodyBytes(req, 60 * MB);
    if (pdf.toString("latin1", 0, 4) !== "%PDF") throw new Refused(400, "not a PDF");
    putFile(abs, pdf);
    return runFiler(root);
  }
  const b = await bodyJson(req, 64 * 1024);
  const out = FILING_HINTS.flatMap((k) => (typeof b[k] === "string" && strip(b[k]) ? [[k, line(b[k], 300)]] : []));
  if (typeof b.fields === "string" && strip(b.fields)) {
    let ok = b.fields.length <= 16 * 1024;
    try { const f = JSON.parse(b.fields); ok &&= !!f && typeof f === "object" && !Array.isArray(f); } catch { ok = false; }
    if (!ok) throw new Refused(400, "bad fields");
    out.push(["fields", b.fields]);
  }
  putFile(abs, `{${out.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}`);
}
function documentAnswer(root: string, stem: string): Response {
  if (!FILING_STEM.test(stem)) throw new Refused(400, "bad name");
  const inbox = realInVault(root, INBOX).abs;
  const done = join(inbox, ".filed", `${stem}.result.json`);
  if (isFile(done)) return new Response(readFileSync(done), { headers: { "content-type": "application/json" } });
  if (!existsSync(join(inbox, `${stem}.pdf`))) throw new Refused(404, "no such document");
  runFiler(root); // a run that missed it picks it up now
  return jsonReply({ status: "waiting" }, 202);
}

/** A recording's seconds from its movie header, seeking past everything else; null without one. */
const lengths = new Map<string, number | null>();
function m4aSeconds(abs: string): number | null {
  const st = statSync(abs);
  const key = `${abs}:${st.mtimeMs}:${st.size}`;
  const known = lengths.get(key);
  if (known !== undefined) return known;
  const fd = openSync(abs, "r");
  const at = (pos: number, n: number) => { const b = Buffer.alloc(n); return readSync(fd, b, 0, n, pos) === n ? b : null; };
  const walk = (from: number, stop: number): number | null => {
    for (let pos = from; pos + 8 <= stop;) {
      const h = at(pos, 8);
      if (!h) return null;
      let size = h.readUInt32BE(0);
      let head = 8;
      if (size === 1) { const big = at(pos + 8, 8); if (!big) return null; size = Number(big.readBigUInt64BE(0)); head = 16; }
      else if (size === 0) size = stop - pos;
      if (size < head) return null;
      const kind = h.toString("latin1", 4);
      if (kind === "moov") return walk(pos + head, pos + size);
      if (kind === "mvhd") {
        const v = at(pos + head, 1)?.[0];
        const b = v === 1 ? at(pos + head + 20, 12) : at(pos + head + 12, 8);
        const scale = b?.readUInt32BE(0);
        return b && scale ? (v === 1 ? Number(b.readBigUInt64BE(4)) : b.readUInt32BE(4)) / scale : null;
      }
      pos += size;
    }
    return null;
  };
  try { const got = walk(0, st.size); lengths.set(key, got); return got; } finally { closeSync(fd); }
}

const RENAMED: Record<string, string> = { Jot: "Glyph Jot", "Glyph Studio": "Glyph Bot", Prevail: "Glyph Bot" };
/** One row per local day, from the dictation logs, the memos and the recordings' lengths. */
function insights(root: string, tz: string | null): unknown {
  let clock = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  try { if (tz) clock = new Intl.DateTimeFormat("en-CA", { ...clock.resolvedOptions(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", timeZone: tz } as Intl.DateTimeFormatOptions); } catch { /* unknown zone: this machine's */ }
  const make = (day: string) => ({ day, dictations: 0, words: 0, timedWords: 0, seconds: 0, cleaned: 0, fixes: null as number | null, hours: Array<number>(24).fill(0), apps: {} as Record<string, number>, memos: 0, typed: 0, voice: 0, photo: 0, audio: 0, voiceSeconds: 0, tags: {} as Record<string, number> });
  const days = new Map<string, ReturnType<typeof make>>();
  const row = (day: string) => { const r = days.get(day) ?? make(day); days.set(day, r); return r; };
  const add = (o: Record<string, number>, k: string) => { o[k] = (Object.hasOwn(o, k) ? o[k]! : 0) + 1; };

  const dir = join(root, "data/apps/jot/dictations");
  for (const name of names(dir).filter((n) => n.endsWith(".jsonl"))) {
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      let e: Record<string, unknown>;
      try { e = JSON.parse(raw); } catch { continue; }
      const at = new Date(String(e?.at ?? ""));
      if (Number.isNaN(at.getTime())) continue;
      const p = Object.fromEntries(clock.formatToParts(at).map((x) => [x.type, x.value]));
      const r = row(`${p.year}-${p.month}-${p.day}`);
      const text = String(e.text ?? "");
      const n = words(text).length;
      const seconds = Number(e.seconds) || 0;
      r.dictations++;
      r.words += n;
      if (seconds > 0) { r.timedWords += n; r.seconds += seconds; }
      if (e.mode !== "command" && e.mode !== "ask" && e.heard !== undefined && e.heard !== null && e.heard !== text) r.cleaned++;
      if (Number.isInteger(e.fixes)) r.fixes = (r.fixes ?? 0) + (e.fixes as number);
      r.hours[Number(p.hour)]!++;
      const app = String(e.app ?? "");
      if (app) add(r.apps, RENAMED[app] ?? app);
    }
  }
  for (const name of names(join(root, jotDir(root)))) {
    const m = MEMO_FILE.exec(name);
    if (m?.[2] !== "md" || lstatSync(join(root, jotDir(root), name)).isSymbolicLink()) continue;
    const f = front(readFileSync(join(root, jotDir(root), name), "utf8"));
    const date = unquote(f.date ?? "");
    const r = row(/^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : m[1]!.slice(0, 10));
    r.memos++;
    const kind = unquote(f.kind ?? "");
    if (kind === "typed" || kind === "voice" || kind === "photo") r[kind]++;
    for (const t of listOf(f.tags ?? "")) add(r.tags, t);
  }
  for (const name of names(join(root, AUDIO_DIR))) {
    const abs = name.endsWith(".m4a") ? memoFile(root, name) : null;
    const seconds = abs ? m4aSeconds(abs) : null;
    if (seconds === null) continue;
    const r = row(name.slice(0, 10));
    r.audio++;
    r.voiceSeconds += seconds;
  }
  const one = (n: number) => Number(n.toFixed(1));
  return { days: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((r) => ({ ...r, seconds: one(r.seconds), voiceSeconds: one(r.voiceSeconds) })) };
}

/** A JSON file of the vault as it is, or `none` when it is missing or broken. */
function rawJson(root: string, rel: string, none: string): Response {
  let body = none;
  try { const s = readFileSync(realInVault(root, rel).abs, "utf8"); JSON.parse(s); body = s; } catch { /* none yet */ }
  return new Response(body, { headers: { "content-type": "application/json" } });
}

/** The vault file a Jot request is about, for the access log. */
export function jotTarget(vault: string, path: string): string | undefined {
  const [head = "", name = ""] = path.split("/");
  if (head === "memo") return `${jotDir(vault)}/${name}.md`;
  if (head === "memos" && name) return `${name.endsWith(".m4a") ? AUDIO_DIR : jotDir(vault)}/${name}`;
  if (head === "words" || head === "words-iphone") return `data/apps/jot/${head}.json`;
  return head === "filing" ? `${INBOX}/${name}` : undefined;
}

/** One request from Glyph Jot on the phone. `path` is decoded, without the /agents/<name>/ in front. */
export async function jotRoute(vault: string, path: string, req: Request): Promise<Response> {
  if (isVaultSessionEncrypted()) throw new Refused(501, "the phone routes do not work on an encrypted vault yet");
  const root = realpathSync(vault);
  const [head, ...rest] = path.split("/");
  const name = rest.join("/");
  const q = new URL(req.url).searchParams;
  switch (`${req.method} ${head}`) {
    case "GET health": return jsonReply({ ok: true, root: join(root, jotDir(root)), domains: domainNames(root), vault: root });
    case "PUT memo": {
      if (!STEM.test(name)) throw new Refused(400, "bad name");
      saveMemo(root, name, await bodyJson(req, 40 * MB));
      return saved();
    }
    case "GET memos": {
      if (!name) return jsonReply(listMemos(root));
      const abs = memoFile(root, name);
      if (!abs) throw new Refused(404, "no such memo file");
      const type = name.endsWith(".jpg") ? "image/jpeg" : name.endsWith(".m4a") ? "audio/mp4" : "text/markdown; charset=utf-8";
      return new Response(Bun.file(abs), { headers: { "content-type": type } });
    }
    case "PUT memos": await saveAudio(root, name, req); return saved();
    case "GET words": return rawJson(root, "data/apps/jot/words.json", '{"dictionary": [], "snippets": []}');
    case "PUT words-iphone": putKept(root, "data/apps/jot/words-iphone.json", JSON.stringify(cleanWords(await bodyJson(req, MB)), null, 2)); return saved();
    case "GET crm": if (name === "names") return jsonReply(entityNames(root, q.get("archived") === "1")); break;
    case "POST tags": if (!name) return postTag(root, await bodyJson(req, 16 * 1024)); break;
    case "GET jot":
      if (name === "insights") return jsonReply(insights(root, q.get("tz")));
      if (name === "insights/themes") return rawJson(root, "data/apps/jot/insights/themes.json", '{"empty": true}');
      break;
    case "PUT filing": await saveDocument(root, name, req); return saved();
    case "GET filing": return documentAnswer(root, name);
  }
  throw new Refused(404, "not found");
}
