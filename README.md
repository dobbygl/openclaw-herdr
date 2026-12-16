<div align="center">
  <img src="assets/logo.png" width="160" alt="openclaw-herdr logo: a goat kid and a lobster fist-bumping">

  # openclaw-herdr
  *Drive the coding agents in your Herdr panes from OpenClaw chat*

  [![CI](https://img.shields.io/github/actions/workflow/status/dobbygl/openclaw-herdr/ci.yml?style=flat-square)](https://github.com/dobbygl/openclaw-herdr/actions)
  [![Node.js](https://img.shields.io/badge/Node.js->=24.16-3c873a?style=flat-square)](https://nodejs.org)
  [![OpenClaw plugin](https://img.shields.io/badge/OpenClaw-plugin-orange?style=flat-square)](https://docs.openclaw.ai/cli/plugins)
  [![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

  [Features](#features) • [Installation](#installation) • [Usage](#usage) • [Remote machines](#remote-machines) • [How it works](#how-it-works) • [Configuration](#configuration)
</div>

<p align="center"><img src="assets/hero.png" width="800" alt="A goat kid herds a row of terminal-window sheep while a lobster waves from a chat bubble"></p>

`openclaw-herdr` is an [OpenClaw](https://openclaw.ai) plugin that lets you talk to Claude Code, Codex, or any other coding agent already running inside [Herdr](https://herdr.dev) panes. Send a prompt from Telegram or the OpenClaw web chat, keep the terminal visible for yourself, and get pinged when the agent finishes or stops to ask a question.

It replaces screen scraping with Herdr's own agent lifecycle API, so it does not care which version of Herdr, Claude Code or Codex you run today.

> [!NOTE]
> Status: prototype under live testing. `/herdr list`, `/herdr status`, `/herdr read` and `/herdr <pane>: <prompt>` are verified from Telegram against a real Gateway (milestone M1.5); two delivery mechanisms were disproved live (a bare heartbeat wake, then `chat.send`, which the Gateway reserves for official plugins), so notifications now run a heartbeat turn in the originating session, verified live. Remote machines (milestone M2.5 — discovery, the `selector@server` grammar, the SSH stdio transport, `remote.allowSend`) are implemented but not yet exercised live against a saved machine. See [docs/PLAN.md](docs/PLAN.md).

## Features

- **Send from chat** — `/herdr w6:p1: run the tests` submits a prompt to one pane, respecting bracketed paste.
- **Get woken up** — one event subscription per watched pane; you receive a message when the agent goes idle, finishes, blocks on a question, or exits. No polling.
- **Never guess** — targets must resolve to exactly one live agent. Ambiguity and Herdr's `unknown` state are reported, not papered over.
- **Blocked-aware** — if the agent is waiting at an approval, a trust dialog or a question, the plugin shows you the prompt instead of typing over it, and you answer it with key presses from chat (see [Answering a blocked agent](#answering-a-blocked-agent)).
- **Agent tools too** — `herdr_list`, `herdr_send`, `herdr_read`, `herdr_watch`, `herdr_status` and `herdr_rename` let the OpenClaw agent orchestrate panes on its own.
- **Survives restarts** — watches live in a small JSON file and are re-subscribed when the Gateway comes back.
- **Zero runtime dependencies** beyond `typebox`; talks to the local Herdr over its Unix socket, and to remote Herdr machines over SSH stdio (see [Remote machines](#remote-machines)).

`herdr_rename` takes `target`, `name` and an optional `syncTab`. It changes the live agent's name without restarting it and respects `remote.allowSend`; the new name is the one `herdr_list` shows first. Names must match `[a-z][a-z0-9_-]{0,31}` and are refused, before anything is written, when they equal another live agent's name, tab label, terminal id or kind, since that would make a selector point somewhere else. The tab header follows by default only on a single-pane tab whose header is the tab number or mirrored the old name; an operator label such as `sample#reviewer` is kept and the reply says so. `syncTab=true` makes the header mandatory (refused up front when Herdr cannot list tabs, the tab is shared or its pane count is unknown) and replaces an operator label; `syncTab=false` never touches it. Every write is read back. If the header fails after the agent was renamed, the reply says the agent already carries the new name; if the connection drops mid-rename, the plugin asks Herdr again and reports applied, not applied or uncertain. Active watches on the pane switch to the new name. Renaming a mailbox identity does not rename Herdr automatically: the coordinator must call this tool and record the verified mapping.

## Installation

Requirements: OpenClaw `2026.9.2+` (tested against `2026.12.10`), Herdr `0.9.x` running locally (`herdr status server`), Node.js `24.16+` (required by OpenClaw itself), and a coding agent started inside a Herdr pane.

```bash
git clone https://github.com/dobbygl/openclaw-herdr.git
cd openclaw-herdr
npm install
npm run build
openclaw plugins install --link --accept-capabilities "$PWD"
openclaw gateway restart
```

`--link` keeps OpenClaw pointed at your checkout, so `npm run build` followed by a Gateway restart is enough to pick up changes. Drop it to copy the plugin into OpenClaw instead. The plugin registers under the id `herdr`, so it appears as `plugins.entries.herdr` in `openclaw.json`.

Check that the plugin can see Herdr before using it from chat:

```bash
npm run smoke
```

> [!IMPORTANT]
> OpenClaw warns that a local path is outside ClawHub review. That is expected until the plugin is published; review the source before accepting.

## Usage

From any OpenClaw chat surface:

```text
/herdr list                      agents Herdr currently sees
/herdr w6:p1: fix the failing test and explain the cause
/herdr fix the failing test      same, when exactly one agent is running
/herdr status w6:p1              state plus the last lines of output
/herdr read w6:p1 60             more output (1–400 lines)
/herdr watch w6:p1               wake me when the current task settles
/herdr unwatch w6:p1
/herdr start cuento codex ~/app  open a new pane in ~/app and start Codex there as "cuento"
/herdr start cuento claude w7:p2 start Claude in the idle shell pane w7:p2
```

`start` takes the name, an optional kind (default `claude`) and either an idle shell pane id or a directory for a new pane, in any order. With neither it reuses an idle shell pane already labelled with the name, otherwise it opens a new tab in the focused workspace. The `herdr_start` tool additionally accepts a startup timeout and native agent arguments, like `herdr agent start … -- <args>`. From then on the name is the target: `/herdr cuento: write the tests`. On a remote machine it needs `remote.allowSend`, like any other input.

A target is resolved in strict order: Herdr pane id (`w6:p1`), terminal id, Herdr agent name (`reviewer`), tab label (`sample#reviewer`), then agent kind (`claude`, `codex`). A level is only consulted when every earlier level matched nothing. More than one match at a level is refused with the candidates listed; the plugin never guesses.

**Tab labels.** Operators often name a tab instead of the agent (`herdr tab rename w1:t1 sample#reviewer`). `agent.list` does not carry that label, so the plugin also asks Herdr's `tab.list` and joins the two by tab id — native API only, never the terminal screen, and never the terminal title (which the agent sets, usually to its current task). In `/herdr list` and `/herdr status` the operator-facing name leads and the pane id follows as the unambiguous reference:

```text
○ **sample#reviewer** claude · w1:p1 · idle
○ **sample#builder** codex · w1:p2 · idle
```

- Name precedence for display: Herdr agent name, then tab label, then just the pane id. A tab Herdr reports with its default label (its own number) counts as unlabelled.
- A tab label is refused as a target when its tab runs more than one agent, or when the same label (case-insensitively) is on more than one tab — even if only one of them runs an agent. The refusal lists the candidate pane ids to use instead.
- Labels are typed as selectors: letters (any script) and digits, plus `_`, `.`, `-`, `:` and `#`, so `7`, `sample.review` and `revisión` all work. A label with spaces or `@` (which introduces a machine) is still shown, but can only be reached through its pane id.
- `/herdr <target>: <prompt>` never degrades to "send to the only agent" when the target names a machine: a malformed `something@machine:` is refused with nothing sent.
- `unwatch` follows the same rules: an ambiguous label is refused with the candidate pane ids and removes nothing. Only an explicit pane id is still accepted after its pane is gone (or while Herdr is unreachable).
- A Herdr without `tab.list` (it answers "unknown variant") simply shows pane ids and names as before. Any other failure of `tab.list` — a refusal or a broken connection — is reported, not hidden behind an unlabelled list.

When a watched agent settles, the originating chat gets a short message like:

```text
Herdr: w6:p1 (claude) finished.
> fix the failing test and explain the cause
```
followed by the tail of the pane. A `needs your input` variant appears when Herdr detects an approval or question UI.

Pane output is compacted for phones before it reaches the chat: trailing whitespace, 120-column divider rules, the empty composer and the agent's footer hints are stripped; blocks are capped at 3000 characters and 400 characters per line, and triple backticks in agent output are neutralized so they cannot close the code block. This is presentation only; agent state always comes from Herdr.

> [!TIP]
> Agents started with `claude` or `codex --yolo` in bypass mode will run whatever you send. Keep the `/herdr` command restricted to authorized senders (the default) and prefer normal permission modes for anything that touches production.

## Answering a blocked agent

When Herdr reports an agent as `blocked` (a tool approval, a question, or Claude Code's "Do you trust this folder?" dialog when it starts in a new folder), a normal prompt is refused and the plugin shows you the prompt instead. Answer it by sending the keys to press:

```
/herdr reviewer: enter          confirm the option marked with ❯
/herdr reviewer: down enter     move to the next option, then confirm
/herdr reviewer: 2              pick option 2 in a numbered menu
/herdr reviewer: esc            cancel
```

Accepted keys: a single letter or digit, `enter`, `esc`, `tab`, `shift+tab`, `space`, `backspace`, `up`, `down`, `left`, `right` and `ctrl+<letter>`, up to 8 per answer. Anything else while the agent is blocked (prose, a long prompt) is never turned into keystrokes.

Check which option the `❯` marks before pressing `enter`: the default differs between dialogs (Claude's trust dialog preselects "No, exit" in some folders). Before typing, the plugin asks Herdr again that the same terminal is still blocked; afterwards it waits briefly for Herdr's state. If the agent is still blocked (the cursor moved, or a second question came up), the reply shows the new screen. If it is ready, the reply says so. If it went back to work, it is watched as usual. Remote machines need `remote.allowSend`, as for prompts.

## Remote machines

Herdr itself can reach agents on a machine other than the one running
OpenClaw. This plugin does not configure those machines — it discovers
whatever Herdr already knows about and speaks to them directly.

**Link a machine, once, in Herdr:**

```bash
herdr machine add <user>@<host> --label buildbox
```

That first run is interactive. After that the plugin picks the machine up
automatically from `herdr machine list` — nothing is duplicated in
`openclaw.json`.

Two things must hold for the plugin to reach it without a prompt:

- The SSH user (`<user>` above) must own the remote Herdr socket, or at least
  be able to read it — it is mode `0600`. `herdr machine add` requires the
  same user, so if that worked, this will too.
- An SSH key for that user must already be loaded (`ssh-add`) before the
  Gateway starts. The plugin's SSH options are fixed and non-negotiable:
  `BatchMode=yes` means it can never wait on a password prompt, and
  `StrictHostKeyChecking=yes` means the host key must already be trusted
  (which the interactive `herdr machine add` above takes care of). The
  remote host also needs `socat` installed, which is what carries the Herdr
  socket protocol over the SSH session.

**Targeting a machine** — add `@<label>` (or the machine's id) to any
selector:

```text
/herdr list                            local agents, then one group per machine
/herdr status w1:p1@buildbox           state of a pane on "buildbox"
/herdr w1:p1@buildbox: run the tests   send a prompt to that pane
```

No suffix means the local host. `@buildbox` must match a machine label
(case-sensitive) or id exactly; an unknown one is refused with the list of
machines the plugin actually knows about.

Remote machines are **read-only by default**: `list`, `status`, `read` and
`watch` all work, but a prompt to a remote pane is refused —
`I did not send anything to **w1:p1@buildbox**: buildbox is read-only.` —
until its label or id is added to `remote.allowSend` in the plugin config.

A machine that cannot be reached (asleep, SSH down, key not loaded) shows as
`down` in `/herdr list` with a short reason instead of stalling the whole
list:

```text
Machine lab: down — ssh authentication failed
```

Remote watches behave exactly like local ones: one event subscription per
watched pane, reconciled through `agent.get`. An SSH drop is just a closed
subscription — the plugin reconnects with backoff and reconciles rather than
guessing what happened while it was gone.

## How it works

```text
Telegram / WebChat ──► OpenClaw Gateway ──(in-process)──► openclaw-herdr ──JSON lines──► herdr.sock ──► Herdr ──► Claude Code / Codex pane
```

1. `/herdr …` is parsed into a small command; the target is resolved against a fresh `agent.list`, joined with `tab.list` for tab labels.
2. Prompts go through `agent.prompt`. Herdr refuses with `agent_blocked` if the agent is at a prompt, before any input is sent. Answers to a blocked agent go through `agent.send_keys` instead (see [Answering a blocked agent](#answering-a-blocked-agent)).
3. A watch record is stored and a `pane.agent_status_changed` subscription is opened for that pane.
4. On `idle | done | blocked` the plugin confirms with `agent.get` (same occupant, `state_change_seq` advanced), reads the last lines, stores a pending delivery, wakes the originating session with one `runtime.system.enqueueSessionEvent` carrying the message (OpenClaw 2026.12+), which relays it to the session's channel. Hosts older than 2026.12 still get the previous path: durable context through `enqueueNextTurnInjection` plus one `runHeartbeatOnce` turn. A refused or skipped delivery is retried until the watch deadline.
5. Several chats may watch the same pane; each gets its own notification and `unwatch` only removes the caller's watch.
6. A `@server` target talks to that machine's socket the same way, except the JSON lines travel over `ssh <target> socat - UNIX-CONNECT:<sock>` instead of the local socket. SSH's own `ControlMaster` multiplexing keeps one authenticated session per machine warm, so only the first call pays for a fresh handshake — measured ≈0.6 s per request there afterwards, against 6–12 s through Herdr's own `herdr --machine`.

Herdr classifies agents with detection rules it updates by itself; this plugin never parses terminal text to decide anything. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/HERDR_API.md](docs/HERDR_API.md).

The watcher service publishes its runtime through the SDK's shared runtime store
only after startup succeeds. Commands and tools resolve that runtime at execution
time: a discovery-only plugin registration must not create a second, inactive
watcher for tool calls. Service shutdown clears only the runtime it owns.
Missing session context and an inactive watcher are reported separately.

Release validation: create a watch through `herdr_watch`, settle a disposable
test agent, and verify a single notification in the originating conversation.
Repeat with a Gateway restart while the watch is pending. Unit tests do not
replace this live delivery check.

## Configuration

Optional keys under `plugins.entries.herdr.config` in `openclaw.json`:

| Key | Default | Purpose |
| --- | --- | --- |
| `language` | `en` | Language of the plugin's replies and watch notifications: `en` or `es` (see below) |
| `socketPath` | `$HERDR_SOCKET_PATH` or `~/.config/herdr/herdr.sock` | Local Herdr server socket |
| `requestTimeoutMs` | `5000` | Timeout per **local** Herdr request; remote requests use their own, larger fixed budget |
| `watchTimeoutMinutes` | `720` | Ceiling for a watch that never settles; undelivered notifications are retried until then |
| `readLines` | `40` | Lines of pane output included in notifications and `/herdr read` |
| `herdrBin` | `herdr` on `PATH` | `herdr` executable used to list saved machines (`herdr machine list --json`) and resolve their sockets |
| `sshBin` | `ssh` on `PATH` | `ssh` executable used to reach remote machines |
| `remote.enabled` | `true` | Whether remote machines are discovered at all; `false` leaves only the local host |
| `remote.allowSend` | `[]` | Machine labels or ids allowed to receive prompts and key presses; every other machine stays read-only |

### Reply language

The plugin answers in English unless `language` is set to `"es"`. OpenClaw gives plugins no trusted language for a conversation or user, so the plugin does not guess: there is no `auto` mode, and it never reads conversation history or terminal output to decide. The manifest accepts exactly `en` or `es`. OpenClaw validates plugin config against the manifest before loading the plugin, so any other value (including region tags like `es-ES`) is rejected by the host: the Gateway skips the plugin and `openclaw doctor` reports it. If an unsupported value reaches the plugin anyway, it replies in English and logs a warning.

- Localized: `/herdr` replies, `herdr_*` tool results, usage errors and help, and watch notifications.
- Never translated: pane ids, agent names, tab labels, machine labels, paths, your prompt, and the agent's output; command syntax (`/herdr read <target> [lines 1-400]` is typed the same in every language); agent states (`idle`, `working`, …) as Herdr reports them; Herdr's own error messages; and transport reasons such as `ssh authentication failed`.
- A watch keeps the language of the reply that started it, so its notification matches even if the setting changes or the Gateway restarts in between. Watches created before this setting existed notify in English.
- Tool descriptions and the assistant's instructions stay English; they are read by the model, not by you.

The reasoning, and the host metadata that was checked and rejected, is in [ADR 0005](docs/adr/0005-explicit-reply-language.md).

## Development

```bash
npm install
npm run typecheck
npm test
npm run smoke      # read-only check against your local Herdr
npm run check      # typecheck + tests + build
```

Design decisions are recorded in [docs/adr](docs/adr). The roadmap and the incident that motivated this project are in [docs/PLAN.md](docs/PLAN.md).
