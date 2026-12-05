<h1 align="center">Glyph Engine</h1>

<p align="center">
  <i>Formerly the Prevail CLI.</i> The command is still <code>prevail</code>.
</p>

<p align="center">
  <b>A terminal cockpit for the rest of your life.</b><br/>
  Ask Claude, Codex, Antigravity (Google's `agy`), and your local Ollama the same question in parallel. Let the council vote.
</p>

<p align="center">
  <a href="https://github.com/fru-dev3/glyph-engine/releases"><img src="https://img.shields.io/github/v/release/fru-dev3/glyph-engine?color=008000&label=release" alt="release"/></a>
  <a href="https://github.com/fru-dev3/glyph-engine/releases"><img src="https://img.shields.io/github/downloads/fru-dev3/glyph-engine/total?color=008000&label=downloads" alt="downloads"/></a>
  <a href="https://github.com/fru-dev3/glyph-engine/stargazers"><img src="https://img.shields.io/github/stars/fru-dev3/glyph-engine?color=008000&label=stars" alt="stars"/></a>
  <a href="#install"><img src="https://img.shields.io/badge/install-curl%20%7C%20bash-3CD8FF" alt="install"/></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-bun%20single%20binary-008000" alt="bun"/></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-008000" alt="GPL-3.0"/></a>
</p>

<p align="center">
  <b>Like it? <a href="https://github.com/fru-dev3/glyph-engine">Star the repo</a>.</b> It is the best way to help other people find it.
</p>

Glyph Engine is the engine of the Glyph family. It runs inside [Glyph Studio](https://glyph.fru.dev/studio), the desktop app, and on its own in your terminal. The rest of the family: Glyph Dictate, Glyph Mobile, Glyph Record and Glyph Code. More at [glyph.fru.dev/studio](https://glyph.fru.dev/studio).

<p align="center">
  <img src="./assets/demo.gif" alt="Glyph Engine cockpit: 20+ life domains, council × framework × lens × web × save × serendipity × auto" width="900"/>
  <br/>
  <sub><b>The cockpit at a glance.</b> 20+ life domains in the sidebar. The active workspace on the right (here: chief). A single ConfigBar at the bottom carries every per-turn dial: <b>Council</b> · <b>Framework</b> · <b>Lens</b> · <b>Web</b> · <b>Save</b> · <b>Serendipity</b> · <b>Auto</b>, each clickable.</sub>
</p>

---

**One question. Four engines. One verdict.** Every part of your life (wealth, health, tax, career) is a folder of markdown. Open one, ask, and Glyph Engine fans the question out to every CLI you already have logged in. A chair model reads all four replies and writes one decisive answer, with a dedicated panel surfacing the *disagreement*, which is the point. Works from your terminal or your phone (Telegram bridge). Single 95 MB binary. No Docker, no mandatory API keys; the optional Telegram bridge runs a lightweight daemon only if you turn it on.

<p align="center">
  <img src="./assets/deliberation.gif" alt="Glyph Engine: navigate to a domain, switch tabs, see the deliberation chips" width="900"/>
  <br/>
  <sub><b>Per-domain workspaces.</b> Each domain has its own <code>chat / state / quick start / prompts / skills</code> tabs. Frameworks (BLUF, SCQA, …) and lenses (FIRST PRINCIPLES, CONTRARIAN, MOM, DAD, …) override per-domain: what you set on <code>wealth</code> stays on <code>wealth</code>.</sub>
</p>

```
┌─ wealth ────────────────────────────────────────────────── Glyph Engine ─┐
│ [chat] · state · quick start · prompts · skills      ● Council ON  ◇ cfg │
├──────────────────────────────────────────────────────────────────────────┤
│ › /council should I prepay the mortgage or invest the cash?              │
│                                                                          │
│   ◆ convening · claude · codex · gemini · ollama                         │
│                                                                          │
│   ◇ Claude    At your tax rate the effective mortgage cost is ~4.1%.    │
│              A diversified index has cleared 7% long-run. Math: invest. │
│   ◇ Codex     Spread = (after-tax return − rate) × principal × years.  │
│              Positive → invest. Keep 6 months liquidity floor.          │
│   ◇ Antigravity Behavioral: a guaranteed return on a known liability vs. │
│              a probabilistic one. Pick the path you'll actually hold.   │
│   ◇ Ollama    Local-only check: same conclusion as the cloud panel.    │
│                                                                          │
│  ┌─ ▸ Where panelists disagreed ──────────────────────────────────┐    │
│  │ Liquidity floor: Codex says 6mo, Antigravity says 12mo (risk-off).  │    │
│  └────────────────────────────────────────────────────────────────┘    │
│                                                                          │
│  ┌─ ◆ Verdict · synthesized by Claude ────────────────────────────┐    │
│  │ Invest IF (a) ≥6mo liquidity, (b) you'll hold through −30%,    │    │
│  │ (c) spread > 2%. Else prepay. Liquidity is the binding test.   │    │
│  └────────────────────────────────────────────────────────────────┘    │
│                                                                          │
│  ready · 4 calls · 3k↑ 1.4k↓ · ~$0.03         ◆ Framework: BLUF  ● ON  │
└──────────────────────────────────────────────────────────────────────────┘
```

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/fru-dev3/glyph-engine/main/scripts/install.sh | bash
prevail
```

First launch runs a 30-second wizard. Pick the bundled demo vault (synthetic, safe to explore) or point at your own folder. macOS + Linux. Windows via WSL.

## Why Glyph Engine

| | |
|---|---|
| **◆ Council, not a single voice** | Four models in parallel, one chair synthesizes. Disagreement gets its own panel, that's where the value is. |
| **◇ Domain = folder** | `wealth/`, `health/`, `tax/`. Plain markdown. Edit anywhere. Sync with git, iCloud, Tailscale. No database. |
| **● Uses CLIs you already pay for** | Spawns `claude`, `codex`, `gemini`, inherits every login, MCP server, and skill. No API keys to manage. |
| **◇ Local-private when it matters** | Ollama auto-detected at `localhost:11434`. Run health or wealth on a local-only council. |
| **▸ Off-the-keyboard** | `prevail daemon --telegram` exposes the cockpit on your phone. Same engines, same council. Chat-ID allowlist enforced. |
| **◆ Scheduled briefings** | `prevail briefing add --cron "0 7 * * *" --domain wealth --prompt "what's new this week?"`. Verdict lands on your phone at 7am. |
| **◇ Self-curating vault** | Every chat writes a one-line summary to `<domain>/_log/YYYY-MM-DD.md`. The vault writes its own decision log. |
| **● Hardened by default** | Vault-shell off by default, env-scrubbed subprocess, file-locked schedules, OAuth refresh tokens chmod 0600. [Audit notes →](./CHANGELOG.md#security--adversarial-sweep) |

## The cockpit at a glance

```
┌─ Glyph Engine ────────────────────────────────────────────────────────────┐
│  domains            │  [chat] · state · quick start · prompts · skills    │
│  ───────────────    │  ───────────────────────────────────────────────    │
│  ▸ wealth      ●    │                                                     │
│    health      ·    │   council  ● ON       framework  ◆ BLUF             │
│    tax         ·    │   vault    ▸ open     ◇ configure                   │
│    career      ·    │                                                     │
│    chief       ·    │  ─ chat ──────────────────────────────────────────  │
│    vision      ·    │   you › what's new in tax this quarter?             │
│                     │   ai  › Three deltas worth pulling forward …       │
│  apps  [s]          │                                                     │
│  ───────────────    │   ▸ tools     ◆ Council ON     ◇ configure         │
│    1password   ✓    │                                                     │
│    plaid       ✓    │                                                     │
│    youtube     !    │  claude ✓   codex ✓   gemini ·   ollama ✓          │
└─────────────────────┴─────────────────────────────────────────────────────┘
```

- **Sidebar** lists every domain and every connected app. `↑ ↓` to navigate, `s` to swap focus between the two lists.
- **Tab strip** is consistent everywhere: `chat` is the default landing, `state` shows the live vault snapshot, `quick start` / `prompts` are editable markdown, `skills` toggles which skills the chair can call.
- **Council** is a single toggle on the right. `● ON` fans every question to every available CLI; `◆ OFF` uses just the active one.
- **Framework** cycles through BLUF · WIN · SCQA · SBAR · OODA · pros/cons · steelman. One click; the answer is rewritten in that structure.
- **Tools panel** (`▸ tools`) exposes the MCP server snippet, Telegram setup, briefings, calibration, benchmarks, and clickable paths to the vault + config.

## 30 seconds in

```bash
# Boot the cockpit (legacy: the terminal cockpit is gated, set PREVAIL_TUI=1)
PREVAIL_TUI=1 prevail demo      # safe synthetic vault, explore first
PREVAIL_TUI=1 prevail           # use your own vault

# Inside, type:
/council should I sell or rent? # fans to all engines, gives one verdict
/framework bluf                 # Bottom Line Up Front structure
/distill                        # turn this conversation into a reusable skill
```

## On your phone

```bash
prevail telegram setup <bot-token>     # token from @BotFather
prevail telegram add-user <chat-id>    # mandatory allowlist
prevail daemon --telegram              # poll Telegram + tick briefings
```

Now `/council`, `/domain wealth`, `/framework bluf`, from anywhere.

## Use Glyph Bot as an MCP server

The engine behind Glyph Bot (formerly Glyph Studio) is also an MCP server. It speaks JSON-RPC over stdio and announces itself as `glyph-bot`, so any MCP client (Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI) can read your vault, ask the council and file tasks and decisions. It runs on your machine against a folder of markdown; nothing is hosted.

**Install.** Either install the engine with the [curl line above](#install) (macOS and Linux; it puts the `prevail` binary in `~/.local/bin`), or install the desktop app from [glyph.fru.dev/bot](https://glyph.fru.dev/bot), which bundles it. Run `prevail` once to pick a vault, or try it on the synthetic demo vault first.

**Register it in one step** (writes each client's own config, leaves other servers alone; it registers under the name `prevail`):

```bash
prevail mcp install                  # every client found on this machine
prevail mcp install --client cursor  # or one: claude, codex, gemini, antigravity, cursor
prevail mcp status
prevail mcp uninstall
```

**Or add it by hand.** Claude Code:

```bash
claude mcp add glyph-bot -s user -- prevail mcp --unsafe-detach
```

Claude Desktop (`claude_desktop_config.json`), Cursor (`~/.cursor/mcp.json`), Gemini CLI:

```json
{
  "mcpServers": {
    "glyph-bot": {
      "command": "prevail",
      "args": ["mcp", "--unsafe-detach"]
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.glyph-bot]
command = "prevail"
args = ["mcp", "--unsafe-detach"]
```

If the client can't find `prevail` on its `PATH`, give the full path from `which prevail`.

**Options.** With no flag the server uses the vault you picked on first run, or the bundled demo vault if there is none. `--vault ~/my-vault` points it at another folder. By default it refuses to start unless its parent is a terminal or a known MCP host; `--unsafe-detach` skips that check (the installer adds it so hosts that test the server on add are not refused). `--network` requires the auth token from `~/.prevail/mcp.json` on every request after `initialize`, sent as `prevail-<token>` in `_meta.authorization`. Setting `PREVAIL_DOMAIN=<domain>` limits a session to one domain's tools.

**Tools.**

| Tool | What it does |
|---|---|
| `council` | Ask Claude, Codex, Antigravity and Ollama in parallel; returns one verdict and where they disagreed |
| `chat` | One turn against a single engine; cheaper than the council |
| `list_domains` | Life domains in the vault, with open loops and last change |
| `read_state` | A domain's `state.md` |
| `read_log` | Today's log for a domain |
| `read_intents` | What you asked in a domain, newest first |
| `read_decisions` | A domain's past decisions and council verdicts |
| `log_decision` | Record a decision and its rationale |
| `open_decisions` | Open decisions across domains, with calibration |
| `read_memory` | Durable per-domain memory, or vault-wide lessons |
| `list_tasks` | A domain's tasks with status, due date and priority |
| `add_task` | Add a task to a domain |
| `update_task` | Change a task's status |
| `tell` | File a note, promise, task, goal or number into the right domain |
| `what_am_i_forgetting` | Every open loop across the vault |
| `read_today` | Up to three things that matter today |
| `weekly_review` | This week's review card |
| `log_checkin` | Record the weekly 1 to 5 calm check-in |
| `read_compass` | Your purpose, values, goals and non-negotiables |
| `check_alignment` | Check a plan against the Compass |
| `read_metrics` | Metrics computed from what you already do |
| `metric_series` | One metric over time |
| `read_time` | Calendar hours against your values |
| `read_recommendations` | One ranked "what to do next" list |
| `read_surface` | Suggested next actions for a domain |
| `entities_search` | Search people, places, products and things |
| `entity_context` | Everything the vault knows about one entity |
| `list_projects` | Projects distilled from your prompt history |
| `read_project` | A project's replay brief |
| `project_restart` | A project's brief as a handoff prompt for a newer model |
| `intent_findings` | Findings from your own prompts |
| `list_missions` | Time-bound projects with status and milestones |
| `read_mission` | One project in full |
| `mission_context` | The context a chat turn in a project carries |
| `mission_log` | Add one dated line to a project's log |
| `create_mission` | Ask to start a project (waits for your approval) |
| `set_mission_status` | Ask to pause, resume, archive or reopen a project (waits for approval) |
| `complete_mission` | Ask to close a project out (waits for approval) |
| `search_meetings` | Search Glyph Jot meeting recordings |
| `get_meeting_transcript` | One meeting's transcript |
| `get_meeting_summary` | One meeting's summary, decisions and action items |
| `list_meeting_actions` | Open action items from meetings |
| `list_specialists` | The specialist roster and what each may do |
| `hand_off` | Hand a job to the chief of staff |
| `list_jobs` | Staffed jobs and playbook runs |
| `list_loops` | A domain's scheduled playbooks |
| `run_loop` | Run one scheduled playbook now |
| `approve_loop_action` | Run a queued action you approved |
| `list_playbooks` | Multi-step routines available |
| `run_playbook` | Run a playbook through the safety gate |
| `list_apps` | Connected apps and the domains they feed |
| `sync_app` | Pull fresh data from one connected app |
| `connect_app` | Research and scaffold a connection to a new app |
| `list_knowledge_sources` | Trusted knowledge sources |
| `read_knowledge_source` | Read one knowledge source, read-only |
| `query_knowledge_database` | One read-only `SELECT` on a database source |
| `vault_status` | Lock, local-only mode and domain count |

The tools read and write the vault folder with your own file permissions, and `council` and `chat` run the AI CLIs you have installed. Read [SECURITY.md](./SECURITY.md) before exposing the server to anything but your own machine.

## Connectors

Every app declares how it authenticates: `api`, `oauth`, `browser`, `mcp`, or `manual`. Click a connector in the sidebar to see live auth status, what's missing, and **Test Connection**. The OAuth runner handles PKCE + loopback callback + token refresh:

```bash
prevail connectors list
prevail connectors test plaid
prevail connectors oauth youtube-analytics
```

Ships with examples for each auth type: Plaid (api), LinkedIn (browser), YouTube Analytics (oauth), GitHub (http+key), Google Calendar (mcp).

## Commands

```
prevail                          boot the cockpit
prevail init                     first-run wizard
prevail demo                     use the synthetic vault
prevail doctor                   check vault + CLIs
prevail council ...              council ops from the shell
prevail briefing ...             scheduled domain briefings
prevail telegram ...             configure the Telegram bridge
prevail connectors ...           list / test / oauth
prevail daemon --telegram        headless mode (bot + ticker)
prevail agent-run --cli <h> ...  hand a task to an agent harness (Hermes/Pi/OpenCode), streamed
```

### Agent harnesses (new)

Beyond chat CLIs, Glyph Engine can now drive **agent harnesses** (`hermes`, `pi`, `opencode`, `openclaw`) as autonomous task runners. Each is invoked with its *real* headless flags (verified per-harness, not a guessed `-p`: Hermes uses `-z`, OpenCode uses `run`, …), the run is gated by the autonomy broker (safe/propose by default, `--autonomy auto` for full agency), and output streams as the same `ChatEvent` NDJSON as `chat`:

```
prevail agent-run --domain wealth --goal "summarize my open tasks" --cli hermes --json
```

Inside the TUI: `↑ ↓` between domains, `s` swap to apps, `e` edit the active markdown tab, `q` quit. `/help` lists every slash command.

## Loops that run when something changes

A loop in a space's `_loops.json` normally runs on its cadence. Give it a `watch` block and it runs only when the thing it watches changes:

```json
{ "id": "new-invoices", "watch": { "kind": "files", "target": "inbox", "every_minutes": 15 } }
```

| kind | target | fingerprint |
|---|---|---|
| `files` | a file or folder, relative to the space | every file's path, modified time and size |
| `command` | a shell line, run in the space | its output |
| `http` | a URL, fetched with GET | the response body |
| `tool` | a read-only tool's name, with `server` (MCP URL) and fixed `args` | the tool's answer |

- Every `every_minutes` (default 15, minimum 5) the engine takes a sha256 fingerprint, with no AI model involved. The loops daemon checks on each wake, so a check is never more often than the daemon's interval.
- The first observation only records the fingerprint. The loop runs when a later one differs.
- `track: ["status", "data.version"]` compares only those JSON fields (http, command, tool), so a timestamp in the answer does not count as a change.
- A watch only reads: a `tool` that is not classified as a read (send, write, money) is refused.
- An error (missing file, failing command, HTTP error) never runs the loop. It is recorded and the next check waits twice as long, up to a day.
- The fingerprint, last check, next check and last error live in the engine-managed `_loops_runtime.json`.

## Platform

Glyph Engine is bun-only. Currently builds for:

- macOS arm64 (Apple Silicon)
- macOS x86_64 (Intel)
- Linux arm64
- Linux x86_64
- Windows via WSL only (no native Windows build: bun's Windows support is preview-quality as of bun 1.3.x; we'll add Windows binaries when bun's Windows story stabilizes)

A terminal with UTF-8 + true-color is required. Tested on iTerm2, kitty, alacritty, WezTerm, Ghostty, GNOME Terminal. Should work in most modern xterm-256color terminals.

## Requirements

- One or more of: [Claude Code](https://claude.com/code) · [Codex](https://github.com/openai/codex) · [Antigravity CLI / `agy`](https://github.com/google/antigravity-cli) · [Ollama](https://ollama.com)
- Terminal with UTF-8 + true color
- macOS / Linux (Windows via WSL, see [Platform](#platform))

## Built with

[OpenTUI](https://opentui.com) (Zig core + React reconciler) on [Bun](https://bun.sh). Single binary via `bun --compile`. No runtime dependencies.

## Docs · changelog · roadmap

- [**CHANGELOG**](./CHANGELOG.md): what shipped in each tag
- [**Releases**](https://github.com/fru-dev3/glyph-engine/releases): pre-built binaries
- [**Demo vault**](./vault-demo): synthetic "Alex Rivera" persona
- [**Connector architecture**](./docs/connector-architecture.md): auth probes, OAuth runner, manual recipes
- [**Threat model**](./docs/threat-model.md): long-form threat model + worked example
- [**Data flow**](./docs/data-flow.md): how a turn moves through cockpit / vault / log / journal / benchmark
- [**Extending**](./docs/extending.md): how to add a framework, lens, CLI bridge, ConfigBar chip, slash command

## Scope

Glyph Engine is a **single-user terminal cockpit** for personal decisions. You run it on your own machine, with your own AI CLI credentials, against a folder of your own markdown.

It is **not** a SaaS, **not** multi-tenant, **not** an enterprise audit-log system, **not** a replacement for a knowledge base. If you need any of those, Glyph Engine is the wrong tool.

> **Vault sync caveat.** If you sync your vault folder via iCloud, Dropbox, Tailscale Drive, git, or any other mechanism, sync should cover `<vault>/` only and **MUST EXCLUDE `~/.prevail/`**. The latter contains secrets (Telegram bot tokens, OAuth refresh tokens) and machine-local state.

The threat model is documented in [SECURITY.md](./SECURITY.md) and [docs/threat-model.md](./docs/threat-model.md). Read those before exposing the MCP server or the Telegram bridge to anything other than your own laptop.

## License

[GPL-3.0-only](./LICENSE). © 2026 fru.dev. Free software: use, study,
share, and modify under the GNU GPL v3; redistributed forks must stay open under
the same license. The bundled demo vault contains no real personal data.
