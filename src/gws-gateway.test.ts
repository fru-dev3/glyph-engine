import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  classifyGwsCommand,
  readPendingGws,
  addPendingGws,
  removePendingGws,
  notAuthedMessage,
} from "./gws-gateway.ts";

describe("classifyGwsCommand — reads run live, writes/unknown are gated", () => {
  test("reads", () => {
    expect(classifyGwsCommand(["gmail", "+triage"]).kind).toBe("read");
    expect(classifyGwsCommand(["calendar", "events", "list"]).kind).toBe("read");
    expect(classifyGwsCommand(["drive", "files", "search", "--params", "{}"]).kind).toBe("read");
    expect(classifyGwsCommand(["calendar", "+agenda"]).kind).toBe("read");
  });

  test("writes", () => {
    expect(classifyGwsCommand(["gmail", "messages", "send", "--params", "{}"]).kind).toBe("write");
    expect(classifyGwsCommand(["calendar", "events", "delete", "--params", "{}"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files", "update", "--params", "{}"]).kind).toBe("write");
    expect(classifyGwsCommand(["gmail", "+send"]).kind).toBe("write"); // unknown helper -> write
  });

  test("unknown method token defaults to write", () => {
    expect(classifyGwsCommand(["gmail"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files"]).kind).toBe("write");
    expect(classifyGwsCommand([]).kind).toBe("write");
  });

  test("security: blocks credential export, output file overwrite, watch, and flag-value spoofing", () => {
    expect(classifyGwsCommand(["auth", "export", "--unmasked"]).kind).toBe("write");
    expect(classifyGwsCommand(["auth", "status"]).kind).toBe("write");
    expect(classifyGwsCommand(["script", "scripts", "run"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files", "get", "-o", "/tmp/pwn"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files", "get", "--output=/tmp/pwn"]).kind).toBe("write");
    expect(classifyGwsCommand(["gmail", "users", "watch"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files", "export"]).kind).toBe("write");
    expect(classifyGwsCommand(["drive", "files", "emptyTrash", "--params", "list"]).kind).toBe("write");
  });

  test("produces a human summary", () => {
    expect(classifyGwsCommand(["gmail", "+triage"]).summary).toBe("Gmail: triage");
    expect(classifyGwsCommand(["calendar", "events", "delete"]).summary).toBe("Calendar: events delete");
  });
});

describe("notAuthedMessage — names the account, the service, and the panel", () => {
  test("an explicit account and service are both named", () => {
    const msg = notAuthedMessage(["gmail", "messages", "send"], "work");
    expect(msg).toContain('"work"');   // WHICH account
    expect(msg).toContain("Gmail");     // WHICH service/scope area
    expect(msg).toContain("Glyph Studio Google panel"); // WHERE to fix it
    expect(msg.toLowerCase()).toContain("approve all");
  });

  test("names Calendar for a calendar action", () => {
    expect(notAuthedMessage(["calendar", "events", "list"], "personal")).toContain("Calendar");
    expect(notAuthedMessage(["calendar", "events", "list"], "personal")).toContain('"personal"');
  });

  test("never surfaces claude.ai-specific /mcp or `claude mcp` advice", () => {
    const msg = notAuthedMessage(["drive", "files", "list"], "work");
    expect(msg).not.toContain("/mcp");
    expect(msg.toLowerCase()).not.toContain("claude mcp");
  });
});

describe("pending store round-trip", () => {
  test("add, list, remove", () => {
    const vault = mkdtempSync(`${tmpdir()}/prevail-gws-`);
    expect(readPendingGws(vault)).toEqual([]);

    const a = addPendingGws(vault, { domain: "general", summary: "Gmail: messages send", args: ["gmail", "messages", "send"] });
    const b = addPendingGws(vault, { domain: "work", summary: "Calendar: events delete", args: ["calendar", "events", "delete"] });
    expect(a.id).toBeTruthy();
    expect(typeof a.ts).toBe("number");

    let items = readPendingGws(vault);
    expect(items.length).toBe(2);
    expect(items[0]!.args).toEqual(["gmail", "messages", "send"]);
    expect(items[1]!.domain).toBe("work");

    removePendingGws(vault, a.id);
    items = readPendingGws(vault);
    expect(items.length).toBe(1);
    expect(items[0]!.id).toBe(b.id);

    removePendingGws(vault, "does-not-exist");
    expect(readPendingGws(vault).length).toBe(1);

    removePendingGws(vault, b.id);
    expect(readPendingGws(vault)).toEqual([]);
  });
});
