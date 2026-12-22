import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type HubAgent, LockStore, agentToken, hubHandler, initHub, readHubConfig, setAgent } from "./hub.ts";
import { readAccess } from "./vault-files.ts";

mkdirSync(join(homedir(), ".prevail-test-tmp"), { recursive: true });
const ROOT = mkdtempSync(join(homedir(), ".prevail-test-tmp", "vault-files-"));
const V = join(ROOT, "vault");
const saved = process.env.PREVAIL_CONFIG_DIR;
process.env.PREVAIL_CONFIG_DIR = join(ROOT, "cfg");
afterAll(() => {
  if (saved === undefined) delete process.env.PREVAIL_CONFIG_DIR; else process.env.PREVAIL_CONFIG_DIR = saved;
  rmSync(ROOT, { recursive: true, force: true });
});
// data/domains is a link to data/tags, as in a migrated vault.
mkdirSync(join(V, "data/tags/orchard/memory/threads"), { recursive: true });
mkdirSync(join(V, "data/apps/shop/auth"), { recursive: true });
mkdirSync(join(V, "build/_log"), { recursive: true });
symlinkSync(join(V, "data/tags"), join(V, "data/domains"));
symlinkSync(ROOT, join(V, "data/tags/orchard/out"));
writeFileSync(join(ROOT, "outside.md"), "outside");
writeFileSync(join(V, "VAULT.md"), "# map\n");
writeFileSync(join(V, "data/apps/shop/auth/token.json"), "sesame");
writeFileSync(join(V, "data/tags/orchard/memory/memory.md"), "apples ripen in fall\n", { mode: 0o640 });

const S = "s".repeat(64);
const agents: Record<string, HubAgent> = { bot: { id: "1", write: true, added: "" }, reader: { id: "2", write: false, added: "" } };
const handle = hubHandler({ vault: V, secret: S, locks: new LockStore(null), agents: () => agents });
const post = (who: string, key: string, body: unknown) => handle(new Request(`http://hub/agents/${who}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));
async function run(name: string, args: Record<string, unknown> = {}, who = "bot"): Promise<string> {
  const r = (await (await post(who, agentToken(S, who, agents[who]!), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as { result?: { content: { text: string }[] }; error?: { message: string } };
  return r.error ? `ERR ${r.error.message}` : r.result!.content[0]!.text;
}
const hashOf = (s: string) => /hash: (\w+)/.exec(s)![1]!;
const MEM = "data/domains/orchard/memory/memory.md";

test("a key opens only its own agent, and removal ends it", async () => {
  const key = agentToken(S, "bot", agents.bot!);
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  expect((await post("bot", key, ping)).status).toBe(200);
  expect((await post("reader", key, ping)).status).toBe(401);
  expect((await post("nobody", key, ping)).status).toBe(401);
  expect((await post("constructor", key, ping)).status).toBe(401);
  const bot = agents.bot!;
  delete agents.bot;
  expect((await post("bot", key, ping)).status).toBe(401);
  agents.bot = { ...bot, id: "new" };
  expect((await post("bot", key, ping)).status).toBe(401);
  agents.bot = bot;
});

test("agents survive hub init, and adding one again after removal changes its key", () => {
  initHub({ port: 7998 });
  const c = setAgent("codex", true);
  const k = agentToken(c.secret, "codex", c.agents!.codex!);
  initHub({ port: 7997 });
  const again = setAgent("codex", false);
  expect(readHubConfig()!.agents!.codex!.write).toBe(false);
  expect(agentToken(again.secret, "codex", again.agents!.codex!)).toBe(k);
  setAgent("codex", null);
  const fresh = setAgent("codex", true);
  expect(agentToken(fresh.secret, "codex", fresh.agents!.codex!)).not.toBe(k);
  expect(() => setAgent("../x", true)).toThrow();
});

test("a read-only agent neither sees nor runs a write; nobody gets the powerful tools", async () => {
  const list = async (who: string) => ((await (await post(who, agentToken(S, who, agents[who]!), { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  expect(await list("reader")).toContain("vault_read");
  expect(await list("reader")).not.toContain("vault_write");
  expect(await list("reader")).not.toContain("add_task");
  expect(await list("bot")).toContain("add_task");
  for (const t of ["approve_loop_action", "run_playbook", "connect_app", "run_loop", "council"]) {
    expect(await list("bot")).not.toContain(t);
    expect(await run(t)).toContain("not open to bot");
  }
  expect(await run("vault_append", { path: "data/tags/orchard/n.md", content: "x" }, "reader")).toContain("not open to reader");
  expect(existsSync(join(V, "data/tags/orchard/n.md"))).toBe(false);
});

test("paths stay in the vault, off secrets, and writes stay in data/", async () => {
  expect(await run("vault_read", { path: "VAULT.md" })).toContain("# map");
  for (const p of ["../outside.md", "/etc/hosts", "data/tags/orchard/out/outside.md", "data/apps/shop/auth/token.json", "data/apps/shop/AUTH/token.json", ".git/config"]) {
    expect(await run("vault_read", { path: p })).toStartWith("ERR");
  }
  expect(await run("vault_list", { path: "data/apps/shop" })).not.toContain("auth");
  for (const p of ["VAULT.md", "build/.ai/x.sh", "build/_log/x.jsonl", "data/loose.md", "data/tags/orchard/out/new.md", "data/domains/orchard/memory/threads/t.md", "data/apps/shop/_scope/x.md", "data/tags/orchard/_Log/x.md"]) {
    expect(await run("vault_write", { path: p, content: "x" })).toStartWith("ERR");
  }
  expect(existsSync(join(ROOT, "new.md"))).toBe(false);
});

test("replacing needs the current hash, keeps the old version and the file's mode", async () => {
  const h = hashOf(await run("vault_read", { path: MEM }));
  expect(await run("vault_write", { path: MEM, content: "gone" })).toContain("pass its hash");
  // Two agents read the same version; the second to write is refused.
  const both = await Promise.all([run("vault_edit", { path: MEM, old_text: "fall", new_text: "autumn", hash: h }), run("vault_edit", { path: MEM, old_text: "apples", new_text: "pears", hash: h })]);
  expect(both.filter((b) => b.includes("changed since you read it")).length).toBe(1);
  const real = join(V, "data/tags/orchard/memory/memory.md");
  expect(statSync(real).mode & 0o777).toBe(0o640);
  const day = readdirSync(join(V, "build/_archive/vault-mcp"))[0]!;
  const kept = join(V, "build/_archive/vault-mcp", day, "data/tags/orchard/memory");
  expect(readFileSync(join(kept, readdirSync(kept)[0]!), "utf8")).toBe("apples ripen in fall\n");
  expect(await run("vault_edit", { path: MEM, old_text: "zzz", new_text: "", hash: hashOf(await run("vault_read", { path: MEM })) })).toContain("occurs 0 times");
});

test("a ledger only grows, by whole JSON lines", async () => {
  const p = "data/apps/shop/log.jsonl";
  writeFileSync(join(V, p), '{"n":1}');
  expect(await run("vault_append", { path: p, content: '{"n":2}\n{"n":3}' })).toContain("Added");
  expect(await run("vault_append", { path: p, content: "not json" })).toContain("valid JSON");
  expect(await run("vault_write", { path: p, content: "", hash: "x" })).toContain("only grows");
  expect(readFileSync(join(V, p), "utf8")).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
});

test("search finds text and never shows a secret", async () => {
  writeFileSync(join(V, "data/tags/orchard/plan.md"), "Buy SESAME seeds\n--flag\n");
  const got = await run("vault_search", { path: "data", query: "sesame" });
  expect(got).toContain("data/tags/orchard/plan.md:1: Buy SESAME seeds");
  expect(got).not.toContain("token.json");
  expect(await run("vault_search", { path: "data/domains/orchard", query: "--flag" })).toContain("plan.md:2");
});

test("every call is logged with who and which file, refused ones too, never the content", async () => {
  await run("vault_write", { path: "data/tags/orchard/secretplan.md", content: "do not log this body" });
  await run("vault_read", { path: "../outside.md" }, "reader");
  const log = readAccess(V, { last: 2 });
  expect(log.map((l) => [l.agent, l.tool, l.access, l.ok])).toEqual([["bot", "vault_write", "write", true], ["reader", "vault_read", "read", false]]);
  expect(log[0]!.path).toBe("data/tags/orchard/secretplan.md");
  expect(JSON.stringify(readAccess(V, { last: 1000 }))).not.toContain("do not log this body");
  expect(readAccess(V, { agent: "reader", last: 1000 }).every((l) => l.agent === "reader")).toBe(true);
});

// ── Glyph Jot on the phone ──

const PHONE: HubAgent = { id: "3", write: true, added: "", app: "jot" };
agents.phone = PHONE;
agents.viewer = { ...PHONE, id: "4", write: false };
const jot = (method: string, path: string, body?: string | Uint8Array, o: { who?: string; key?: string; size?: number; auth?: string } = {}) => {
  const who = o.who ?? "phone";
  const headers: Record<string, string> = { authorization: o.auth ?? `Bearer ${o.key ?? agentToken(S, who, agents[who]!)}` };
  if (body !== undefined) headers["content-length"] = String(o.size ?? Buffer.byteLength(body));
  return handle(new Request(`http://hub/agents/${who}/${path}`, { method, headers, body: body as string }));
};
const NOTES = join(V, "data/tags/notes/source/jot");
const at = (time: string) => `2026-03-04 ${time}`;

test("a jot is a note, a copy per domain and one task line, and sending it again changes nothing", async () => {
  mkdirSync(join(V, "data/tags/notes"), { recursive: true });
  const memo = (b: unknown) => jot("PUT", `memo/${encodeURIComponent(at("08-00-00"))}`, JSON.stringify(b));
  const one = { tags: ["Task", "Real  Estate"], domains: ["orchard", "nowhere"], kind: "voice", text: " Prune the trees\nsoon ", device: "iPhone 15 Pro", place: 'The "Barn"', lat: 1.5, lon: -2 };
  expect((await memo(one)).status).toBe(204);
  const head = '---\ndate: 2026-03-04T08:00:00\ntags: ["Task", "Real Estate"]\nkind: voice\ndevice: iPhone 15 Pro\nplace: "The \\"Barn\\""\nlat: 1.500000\nlon: -2.000000\nsource: jot\n';
  const copy = join(V, "data/tags/orchard/source/jot", `${at("08-00-00")}.md`);
  expect(readFileSync(join(NOTES, `${at("08-00-00")}.md`), "utf8")).toBe(`${head}---\n\nPrune the trees\nsoon\n`);
  expect(readFileSync(copy, "utf8")).toBe(`${head}original: notes/source/jot/${at("08-00-00")}.md\n---\n\nPrune the trees\nsoon\n`);
  expect((await memo(one)).status).toBe(204);
  expect(readFileSync(join(V, "data/tags/orchard/memory/tasks.md"), "utf8")).toBe(`# Tasks\n- [ ] Prune the trees +2026-03-04 [src jot ${at("08-00-00")}]\n`);
  expect(readFileSync(join(V, "data/tags/real-estate/entity.md"), "utf8")).toContain('name: "Real Estate"\nkind: tag\n');
  // Untagged and edited: the copy goes, the device it was made on stays, the old words are kept.
  expect((await memo({ tags: [], domains: [], kind: "voice", text: "Edited" })).status).toBe(204);
  expect(existsSync(copy)).toBe(false);
  expect(readFileSync(join(NOTES, `${at("08-00-00")}.md`), "utf8")).toContain("device: iPhone 15 Pro\nsource: jot\n---\n\nEdited\n");
  const day = readdirSync(join(V, "build/_archive/vault-mcp"))[0]!;
  expect(readdirSync(join(V, "build/_archive/vault-mcp", day, "data/tags/orchard/source/jot")).length).toBe(1);
});

test("a recording arrives whole or not at all, once, and is served back", async () => {
  const name = `memos/${encodeURIComponent(at("09-00-00"))}.m4a`;
  const audio = Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from("ftypM4A "), Buffer.alloc(100_000, 7)]);
  const dir = join(V, "data/apps/jot/audio");
  expect((await jot("PUT", name, audio.subarray(0, 50_000), { size: audio.length })).status).toBe(400);
  expect((await jot("PUT", name, "words, not sound")).status).toBe(400);
  expect((await jot("PUT", name, "x", { size: 201 * 1024 * 1024 })).status).toBe(413);
  expect(readdirSync(dir)).toEqual([]);
  expect((await jot("PUT", name, audio)).status).toBe(204);
  expect((await jot("PUT", name, Buffer.concat([audio, audio]))).status).toBe(204);
  expect(readdirSync(dir)).toEqual([`${at("09-00-00")}.m4a`]);
  expect(Buffer.from(await (await jot("GET", name)).arrayBuffer()).equals(audio)).toBe(true);
  const list = (await (await jot("GET", "memos")).json()) as { memos: { stem: string; files: { size: number }[] }[] };
  expect(list.memos.find((m) => m.stem === at("09-00-00"))!.files[0]!.size).toBe(audio.length);
});

test("a phone key opens Jot's routes only, and those routes stay in their folders", async () => {
  expect((await jot("GET", "health", undefined, { key: agentToken(S, "bot", agents.bot!) })).status).toBe(401);
  const none = await jot("GET", "health", undefined, { auth: "" });
  expect([none.status, none.headers.get("www-authenticate")]).toEqual([401, 'Basic realm="glyph"']);
  expect((await jot("GET", "health", undefined, { auth: `Basic ${btoa(`glyph:${agentToken(S, "phone", PHONE)}`)}` })).status).toBe(200);
  expect((await post("phone", agentToken(S, "phone", PHONE), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
  expect((await jot("GET", "health", undefined, { who: "bot" })).status).toBe(404);
  expect((await jot("PUT", `memo/${encodeURIComponent(at("10-00-00"))}`, "{}", { who: "viewer" })).status).toBe(403);
  for (const p of ["memo/..%2F..%2Fx", "memos/..%2F..%2Fmemory%2Fmemory.md", "filing/..%2Fx.json", "memos/x.m4a"]) {
    expect((await jot("PUT", p, "{}")).status).toBeGreaterThanOrEqual(400);
    expect((await jot("GET", p)).status).toBeGreaterThanOrEqual(400);
  }
  symlinkSync(join(ROOT, "outside.md"), join(NOTES, `${at("11-00-00")}.md`));
  expect((await jot("GET", `memos/${encodeURIComponent(at("11-00-00"))}.md`)).status).toBe(404);
  expect((await jot("PUT", `memo/${encodeURIComponent(at("11-00-00"))}`, '{"text":"x"}')).status).toBe(500);
  expect(readFileSync(join(ROOT, "outside.md"), "utf8")).toBe("outside");
});

test("phone calls are logged by memo, never by what was said", async () => {
  await jot("PUT", `memo/${encodeURIComponent(at("12-00-00"))}`, '{"text":"a private thought"}');
  const last = readAccess(V, { agent: "phone", last: 1 })[0]!;
  expect([last.tool, last.access, last.ok, last.path]).toEqual(["jot/memo", "write", true, `data/tags/notes/source/jot/${at("12-00-00")}.md`]);
  expect(JSON.stringify(readAccess(V, { last: 1000 }))).not.toContain("private thought");
});
