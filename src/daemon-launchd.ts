// launchd agent installer for the headless daemons. Writes LaunchAgent plists
// that run at login and stay alive, so Prevail keeps WORKING with the desktop
// app closed: self-learning (--learn), domain loops (--loops), and app sync
// (--sync). One agent per daemon (each is a single forever-loop), all toggled
// together by the desktop's "keep working when closed" switch.

import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import { readMachineRole } from "./config.ts";
import { CLIENT_ROLE_MESSAGE } from "./machine-role.ts";

// The learn agent keeps its original label so existing status checks + the
// in-app distiller's "defer when installed" guard keep working unchanged.
const LABEL = "sh.prevail.learn";
type AgentDef = { label: string; flag: string; env?: Record<string, string>; runAtLoad?: boolean };
const AGENTS: AgentDef[] = [
  { label: LABEL, flag: "--learn", env: { PREVAIL_HEADLESS_LEARN: "1" } },
  // The loops daemon starts at login like the others. It used to wait for a
  // manual start (consequential autonomy as opt-in), but then every restart
  // silently stopped all routines until someone noticed. Installing the agents
  // on a hub is the opt-in now; each playbook's autonomy and the egress guard
  // still decide what a routine may do on its own.
  { label: "sh.prevail.loops", flag: "--loops" },
  { label: "sh.prevail.sync", flag: "--sync" },
];

function plistPathFor(label: string): string {
  return join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

// Resolve the absolute path to this engine binary so the agent can launch it
// after the installing process exits. Prefer the running executable.
function enginePath(): string {
  // Bun/Node: process.execPath is the runtime; for a packaged single-file
  // `prevail` binary that IS the engine. argv[1] is the script when run via a
  // runtime. Prefer execPath when it looks like a prevail binary, else argv.
  const exec = process.execPath;
  // The binary is glyph-bot since the rename; matching only "prevail" wrote a bare
  // `prevail` into the plist and launchd could not start it (exit 78).
  if (exec && /prevail|glyph/i.test(exec)) return exec;
  // Fall back to `prevail` on PATH (the desktop passes an absolute path in).
  return process.env.PREVAIL_BIN || "prevail";
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildPlist(label: string, program: string, flag: string, vault: string, logOut: string, env?: Record<string, string>, runAtLoad = true): string {
  // launchd starts agents with a bare PATH, so the loops found no claude or codex
  // ("no CLI available to run loops"). Carry the installing shell's PATH.
  env = { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...env };
  const envXml = Object.keys(env).length
    ? `\n  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env).map(([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`).join("\n")}\n  </dict>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(program)}</string>
    <string>daemon</string>
    <string>${xmlEscape(flag)}</string>
    <string>--vault</string>
    <string>${xmlEscape(vault)}</string>
  </array>
  <key>RunAtLoad</key><${runAtLoad}/>
  <key>KeepAlive</key><${runAtLoad}/>
  <key>StandardOutPath</key><string>${xmlEscape(logOut)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logOut)}</string>${envXml}
</dict>
</plist>
`;
}

export async function installLaunchAgent(vault: string, bin?: string): Promise<void> {
  // Machine role gate: a client never runs the processing daemons for a shared
  // vault. On a client we refuse learn/loops/sync and install ONLY the capture
  // agent (transcripts exist only on the machine that created them). On a hub
  // this whole branch is skipped and every agent installs as before.
  if (readMachineRole() === "client") {
    console.log(CLIENT_ROLE_MESSAGE);
    const { installAgent } = await import("./capture-install.ts");
    const r = installAgent();
    if (r.installed) {
      console.log(`installed: sh.prevail.capture (client role: capture only) -> ${r.plist}`);
    } else if (r.unsupported) {
      console.log("capture agent not installed: launchd is macOS-only");
    } else {
      console.log(`capture agent not installed: ${r.error ?? "unknown error"}`);
    }
    return;
  }
  const dir = join(homedir(), "Library", "LaunchAgents");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const program = bin || enginePath();
  const uid = process.getuid?.() ?? 501;
  for (const a of AGENTS) {
    const logOut = join(homedir(), "Library", "Logs", `prevail-${a.flag.replace(/^--/, "")}.log`);
    const path = plistPathFor(a.label);
    writeFileSync(path, buildPlist(a.label, program, a.flag, vault, logOut, a.env, a.runAtLoad ?? true));
    // (Re)load it. bootout first so a re-install picks up changes; ignore errors.
    await run(["launchctl", "bootout", `gui/${uid}/${a.label}`]).catch(() => {});
    const r = await run(["launchctl", "bootstrap", `gui/${uid}`, path]);
    if (r.ok) console.log(`installed: ${a.label} runs 'prevail daemon ${a.flag}' at login`);
    else { await run(["launchctl", "load", path]).catch(() => {}); console.log(`installed: ${a.label} (plist written; ${r.err || "loaded"})`); }
  }
}

export async function uninstallLaunchAgent(): Promise<void> {
  const uid = process.getuid?.() ?? 501;
  for (const a of AGENTS) {
    const path = plistPathFor(a.label);
    await run(["launchctl", "bootout", `gui/${uid}/${a.label}`]).catch(() => {});
    await run(["launchctl", "unload", path]).catch(() => {});
    if (existsSync(path)) rmSync(path);
    console.log(`uninstalled: ${a.label} removed`);
  }
}

async function run(argv: string[]): Promise<{ ok: boolean; err?: string }> {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
    const code = await proc.exited;
    if (code === 0) return { ok: true };
    const err = (await new Response(proc.stderr).text()).trim();
    return { ok: false, err };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
}
