import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWatch, nextRun, watchEveryMs, type LoopWatch } from "./daemon-loops.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-watch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MIN = 60_000;
const loopOf = (watch: LoopWatch) => ({ enabled: true, status: "active" as const, watch });

// A tiny in-process HTTP server whose answer the test changes.
let body = JSON.stringify({ version: 1, fetchedAt: "a" });
let status = 200;
const server = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) });
afterAll(() => server.stop(true));
const url = `http://127.0.0.1:${server.port}/status`;

test("every_minutes defaults to 15 and never goes under 5", () => {
  expect(watchEveryMs({ kind: "files", target: "x" })).toBe(15 * MIN);
  expect(watchEveryMs({ kind: "files", target: "x", every_minutes: 1 })).toBe(5 * MIN);
  expect(watchEveryMs({ kind: "files", target: "x", every_minutes: 30 })).toBe(30 * MIN);
});

test("a watch loop never runs on its clock", () => {
  expect(nextRun({ enabled: true, status: "active", cadence: "daily", lastRunTs: null, watch: { kind: "files", target: "x" } })).toBeNull();
});

test("files: first observation records, unchanged stays quiet, a change fires", async () => {
  const d = join(dir, "inbox");
  require("node:fs").mkdirSync(d);
  writeFileSync(join(d, "a.txt"), "one");
  const loop = loopOf({ kind: "files", target: "inbox" });
  const entry: { watch?: any } = {};
  let t = 1_000_000;
  expect(await checkWatch(loop, entry, dir, t)).toBe(false);
  expect(entry.watch.fp).toBeTruthy();
  // Not due yet: no check at all.
  expect(await checkWatch(loop, entry, dir, t + MIN)).toBe(false);
  expect(entry.watch.lastCheck).toBe(t);
  t += 15 * MIN;
  expect(await checkWatch(loop, entry, dir, t)).toBe(false);
  writeFileSync(join(d, "b.txt"), "two");
  t += 15 * MIN;
  expect(await checkWatch(loop, entry, dir, t)).toBe(true);
  expect(entry.watch.changedTs).toBe(t);
  // An edit that changes size and mtime fires again.
  writeFileSync(join(d, "a.txt"), "one more");
  utimesSync(join(d, "a.txt"), new Date(), new Date(Date.now() + 5000));
  t += 15 * MIN;
  expect(await checkWatch(loop, entry, dir, t)).toBe(true);
});

test("command: refused by default without PREVAIL_ALLOW_VAULT_SHELL=1", async () => {
  const prev = process.env.PREVAIL_ALLOW_VAULT_SHELL;
  delete process.env.PREVAIL_ALLOW_VAULT_SHELL;
  try {
    const entry: { watch?: any } = {};
    expect(await checkWatch(loopOf({ kind: "command", target: "echo hi" }), entry, dir, 0)).toBe(false);
    expect(entry.watch.error).toContain("PREVAIL_ALLOW_VAULT_SHELL=1");
  } finally {
    if (prev !== undefined) process.env.PREVAIL_ALLOW_VAULT_SHELL = prev;
  }
});

test("command: stdout is the fingerprint (when opted in)", async () => {
  const prev = process.env.PREVAIL_ALLOW_VAULT_SHELL;
  process.env.PREVAIL_ALLOW_VAULT_SHELL = "1";
  try {
    writeFileSync(join(dir, "count.txt"), "3");
    const loop = loopOf({ kind: "command", target: "cat count.txt" });
    const entry: { watch?: any } = {};
    expect(await checkWatch(loop, entry, dir, 0)).toBe(false);
    expect(await checkWatch(loop, entry, dir, 15 * MIN)).toBe(false);
    writeFileSync(join(dir, "count.txt"), "4");
    expect(await checkWatch(loop, entry, dir, 30 * MIN)).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.PREVAIL_ALLOW_VAULT_SHELL;
    else process.env.PREVAIL_ALLOW_VAULT_SHELL = prev;
  }
});

test("http: unsafe metadata/loopback URLs are blocked by SSRF guard by default", async () => {
  const entry: { watch?: any } = {};
  expect(await checkWatch(loopOf({ kind: "http", target: "http://169.254.169.254/latest/meta-data/" }), entry, dir, 0)).toBe(false);
  expect(entry.watch.error).toContain("SSRF guard");
});

test("http: body changes fire; track ignores fields not listed", async () => {
  const whole = loopOf({ kind: "http", target: url });
  const only = loopOf({ kind: "http", target: url, track: ["version"] });
  const a: { watch?: any } = {}, b: { watch?: any } = {};
  expect(await checkWatch(whole, a, dir, 0, { fetch })).toBe(false);
  expect(await checkWatch(only, b, dir, 0, { fetch })).toBe(false);
  body = JSON.stringify({ version: 1, fetchedAt: "b" }); // only an untracked field moves
  expect(await checkWatch(whole, a, dir, 15 * MIN, { fetch })).toBe(true);
  expect(await checkWatch(only, b, dir, 15 * MIN, { fetch })).toBe(false);
  body = JSON.stringify({ version: 2, fetchedAt: "c" });
  expect(await checkWatch(only, b, dir, 30 * MIN, { fetch })).toBe(true);
});

test("tool: a read tool is called with its fixed arguments", async () => {
  let answer = "3 open";
  const calls: unknown[] = [];
  const callTool = async (u: string, t: string, a: Record<string, unknown>) => { calls.push([u, t, a]); return answer; };
  const loop = loopOf({ kind: "tool", target: "list_issues", server: "https://acme-api.example.com/mcp", args: { state: "open" } });
  const entry: { watch?: any } = {};
  expect(await checkWatch(loop, entry, dir, 0, { callTool })).toBe(false);
  answer = "4 open";
  expect(await checkWatch(loop, entry, dir, 15 * MIN, { callTool })).toBe(true);
  expect(calls[0]).toEqual(["https://acme-api.example.com/mcp", "list_issues", { state: "open" }]);
});

test("tool: a write tool is refused and never called", async () => {
  let called = false;
  const callTool = async () => { called = true; return "x"; };
  for (const name of ["send_message", "create_issue", "delete_file"]) {
    const entry: { watch?: any } = {};
    expect(await checkWatch(loopOf({ kind: "tool", target: name, server: "https://acme-api.example.com/mcp" }), entry, dir, 0, { callTool })).toBe(false);
    expect(entry.watch.error).toContain("refused");
  }
  expect(called).toBe(false);
});

test("errors never fire, are recorded, and back off; recovery keeps the old fingerprint", async () => {
  const prev = process.env.PREVAIL_ALLOW_VAULT_SHELL;
  process.env.PREVAIL_ALLOW_VAULT_SHELL = "1";
  try {
    body = "ok"; status = 200;
    const loop = loopOf({ kind: "http", target: url, every_minutes: 5 });
    const entry: { watch?: any } = {};
    expect(await checkWatch(loop, entry, dir, 0, { fetch })).toBe(false);
    const fp = entry.watch.fp;
    status = 500;
    expect(await checkWatch(loop, entry, dir, 5 * MIN, { fetch })).toBe(false);
    expect(entry.watch.error).toBe("HTTP 500");
    expect(entry.watch.failures).toBe(1);
    expect(entry.watch.nextCheck).toBe(5 * MIN + 10 * MIN);
    expect(entry.watch.fp).toBe(fp);
    expect(await checkWatch(loop, entry, dir, 15 * MIN, { fetch })).toBe(false);
    expect(entry.watch.failures).toBe(2);
    expect(entry.watch.nextCheck).toBe(15 * MIN + 20 * MIN);
    status = 200; // back, unchanged: no fire, error cleared
    expect(await checkWatch(loop, entry, dir, 35 * MIN, { fetch })).toBe(false);
    expect(entry.watch.error).toBeUndefined();
    expect(entry.watch.failures).toBeUndefined();
    // A missing file and a failing command are errors too, not changes.
    const e2: { watch?: any } = {};
    expect(await checkWatch(loopOf({ kind: "files", target: "nope" }), e2, dir, 0)).toBe(false);
    expect(e2.watch.error).toContain("no such file");
    const e3: { watch?: any } = {};
    expect(await checkWatch(loopOf({ kind: "command", target: "exit 3" }), e3, dir, 0)).toBe(false);
    expect(e3.watch.error).toContain("exited 3");
  } finally {
    if (prev === undefined) delete process.env.PREVAIL_ALLOW_VAULT_SHELL;
    else process.env.PREVAIL_ALLOW_VAULT_SHELL = prev;
  }
});

test("paused or event loops are not checked", async () => {
  const entry: { watch?: any } = {};
  expect(await checkWatch({ enabled: false, status: "active", watch: { kind: "files", target: "." } }, entry, dir, 0)).toBe(false);
  expect(entry.watch).toBeUndefined();
});
