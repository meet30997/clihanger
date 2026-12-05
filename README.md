# CliHanger — macOS terminal workspace for coding agents

<img src="src/renderer/app-icon.png" width="64" height="64" alt="CliHanger logo" />

**One Mac window for every coding agent you run.** Keep Claude Code, Codex CLI, Antigravity, and plain shells side by side, grouped by project. See which agent is waiting on you, review exactly what it changed, and send your feedback straight back to its prompt.

[![CI](https://github.com/meet30997/clihanger/actions/workflows/ci.yml/badge.svg)](https://github.com/meet30997/clihanger/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/meet30997/clihanger)](https://github.com/meet30997/clihanger/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Product Hunt](https://img.shields.io/badge/Product%20Hunt-CliHanger-DA552F?logo=producthunt&logoColor=white)](https://www.producthunt.com/products/clihanger)

**[Download for Apple Silicon](https://github.com/meet30997/clihanger/releases/latest)** · [Product Hunt](https://www.producthunt.com/products/clihanger) · free, open source, no account, no telemetry

![CliHanger running Claude Code, Codex, Antigravity and a dev-server terminal across three projects. Antigravity waits for approval, and the Changes inspector shows Claude Code's five changed files with a review comment ready to send.](docs/images/changes-review.png)

---

## Why CliHanger?

Running three agents across two repos usually means a wall of terminal tabs. An agent stalls at an approval prompt and nobody notices for twenty minutes. Another rewrites files you never see until `git diff`. A dev server holds port 3000 and you can't tell which tab started it.

CliHanger fixes each of those:

- **Find out who needs you.** Sessions waiting for approval or a reply move to **Waiting for you** and send a macOS notification. ⇧⌘J jumps to the next one.
- **Review the agent's work, then reply.** **Changes** shows every file it touched as a line diff. Leave comments on lines and send them to the agent in one message.
- **Know what owns that port.** **Listening Ports** traces each TCP listener back to the session that started it, and can stop it after you confirm.
- **Sessions outlive the window.** Every session runs in tmux, so a reload or crash leaves your agents working. You can attach from Terminal.app at any time.

---

## What's new in 0.8

- **Changes inspector (⇧⌘D).** See uncommitted work, everything since the session started, or the whole branch against `main`, as stacked, syntax-coloured diffs.
- **Review comments to the agent.** Click **+** on any diff line, write a note, and **Send to Agent** (⌘↩). All your comments arrive as one message in its prompt.
- **`+N −M` on every session.** The sidebar shows how much each session has changed before you open it.
- **⌘T for a quick terminal.** Open a shell in your home folder without adding a project.

Changes is read-only. CliHanger never stages, reverts, or commits. See the [changelog](CHANGELOG.md) for every release.

---

## Features

- **Project terminals.** Launch an agent or shell from the **+** beside a project, or in its own Git worktree. Switch sessions in the sidebar and keep a task note with each one.
- **Attention queue.** Status dots show running, waiting, and idle. ⇧⌘J jumps to the next session that needs input. Notifications open the session when clicked.
- **Changes review.** Read line diffs for a session's folder, compare by scope, comment on lines, and send the comments to the agent.
- **Files inspector.** Browse the project or worktree beside the terminal, with syntax-highlighted source, image and video previews, and changed paths marked. Right-click to open, reveal in Finder, copy the path, or insert it into the terminal.
- **Search.** Use ⌘F to search the current terminal or ⌘P to find sessions by project, path, or terminal history.
- **Port ownership.** Inspect a listening TCP port, find its process, and confirm before stopping it.
- **Session continuity.** A renderer reload leaves the tmux session running. Quitting stops managed processes. Saved entries can be reopened, and conversation resume depends on the CLI and its available history.
- **Custom agents.** Toggle launch options in Settings (⌘,) with a live command preview, or edit `~/.hangar/agents.json` to add any CLI.
- **Mac-native terminal.** Copy on select, ⌘C/⌘V, double-click URLs and paths, OSC 52 clipboard support, and a full shortcut guide (⌘/).

![CliHanger running a local Node.js server in the Fieldnotes terminal, with server.mjs open in the Files inspector.](docs/images/workspace.png)

| Start a terminal or coding agent | Trace a local port to its session |
|---|---|
| ![First-session screen with the lavender CliHanger logo and the Fieldnotes project in the sidebar](docs/images/welcome.png) | ![Listening Ports filtered to the Node.js server owned by the Fieldnotes API terminal session](docs/images/port-attribution.png) |

Screenshots show the current source build using a local sample project.

---

## Supported Agents

CliHanger comes with pre-configured definitions for:
- [Claude Code](https://docs.anthropic.com/en/docs/agents-and-tools/claude-code) (`claude`)
- [Codex CLI](https://github.com/openai/codex) (`codex`)
- [Google Antigravity](https://antigravity.google) (`agy`)
- Standard terminal shells (`zsh`, `bash`, `fish`)

You can customize commands or add any agent CLI (such as Aider) in `~/.hangar/agents.json`. See [docs/configuration.md](docs/configuration.md) for details.

---

## Requirements

- **macOS:** 12 or later. Tested on Apple Silicon; Intel is untested and has no prebuilt download.
- **tmux ≥ 3.2:** `brew install tmux`
- For agent sessions, install and authenticate the CLI you plan to use. A plain shell session works without an agent.

Building from source also needs:

- **Node.js:** 22.12 or newer, LTS recommended (tested on 22 and 24; `node -v`). Electron 43's installer requires it.
- **Xcode Command Line Tools:** `xcode-select --install`

---

## Download (Apple Silicon)

1. Download the **arm64 ZIP** from the [latest release](https://github.com/meet30997/clihanger/releases/latest) and unzip it.
2. Move `CliHanger.app` to `/Applications`.
3. Open it. The build is ad-hoc signed, not notarized, so macOS blocks the first launch:
   - **macOS 15 or later:** open **System Settings → Privacy & Security**, scroll to the message about CliHanger, click **Open Anyway**, and confirm.
   - **macOS 12–14:** right-click `CliHanger.app` in Finder, choose **Open**, then **Open** again.

   Or clear the quarantine flag in Terminal instead: `xattr -dr com.apple.quarantine /Applications/CliHanger.app`

The release notes list the SHA-256 checksum of the zip. Run `shasum -a 256` with the downloaded ZIP as its argument and compare the result.

---

## Build from Source

```bash
# 1. Clone the repository
git clone https://github.com/meet30997/clihanger.git
cd clihanger

# 2. Install dependencies
npm ci

# 3. Rebuild native modules (node-pty)
npm run rebuild

# 4. Start in development mode
npm start
```

### Install to /Applications

To build the release package and install it to `/Applications/CliHanger.app`:

```bash
npm run install-app
```

---

## How It Works

CliHanger embeds xterm.js and connects it to tmux through node-pty. tmux runs every session detached in the background on an isolated socket (`tmux -L hangar`).

```
CliHanger App ─── PTY (node-pty) ─── tmux client ─── tmux server (-L hangar) ─── agent CLI
```

Because tmux owns the session processes:
- Your sessions are isolated from your personal `~/.tmux.conf`.
- If the Electron window is reloaded or crashes, your sessions remain running.
- **The Escape Hatch:** You can attach directly to any session from Terminal.app at any time:
  ```bash
  tmux -L hangar list-sessions
  tmux -L hangar attach -t "=SESSION_NAME"
  ```
- Quitting CliHanger cleanly terminates the managed sessions on its private socket.

---

## What CliHanger Touches on Your Machine

CliHanger runs locally with standard user privileges. Here is exactly what it touches:

- **`~/.hangar/` Directory:** Stores configuration (`agents.json`, `tmux.conf`), disposable session state (`state.json`), and the local status hook script (`hook.sh` and `hook.token` with mode `0600`). This directory also holds saved session metadata and your custom agent configuration.
- **Private tmux Socket (`hangar`):** Runs an isolated tmux server on socket `hangar`. Your personal tmux configuration and default tmux server are never touched.
- **Local Transcripts & Databases:** Reads local history files (e.g. `~/.claude/projects/`, `~/.codex/state_5.sqlite`, and `~/.gemini/antigravity-cli/`) solely to discover conversation titles and resume targets. These files are read-only and never transmitted anywhere.
- **Local Status Receiver (`127.0.0.1:47823`):** Binds strictly to `127.0.0.1` and requires the bearer token stored in `~/.hangar/hook.token`. It only updates session status dots and never executes arbitrary commands.
- **Port Inspection (`lsof`):** Periodically runs `lsof` to list listening TCP sockets. To stop a listed process, select **Stop** and confirm **Stop Process**.
- **Git Worktrees:** If you choose to start a session in a worktree, CliHanger creates `.hangar-worktrees/` inside your project and excludes it from Git tracking.
- **Git Reads for Changes:** Changes runs read-only Git commands. To compare against a session's start, it records the working tree through a private copy of the index. This leaves your index, branches, stash, and files untouched but adds unreferenced objects to `.git` that `git gc` prunes. Files over 8 MiB are skipped.
- **Quitting Ends Sessions:** Quitting CliHanger stops every session running on its private socket.
- **Zero Telemetry:** CliHanger contains no analytics, telemetry, or network calls beyond what your agent CLIs execute themselves.

---

## Non-Goals

To keep the application fast and reliable, the following features are explicitly out of scope:

- **Themes & Styling Customization:** Uses a native macOS look and your system Highlight color. Light and dark follow the macOS appearance.
- **Split Panes & Browser Tabs:** Terminal multiplexing belongs in your CLI or tmux; CliHanger provides single-pane focus.
- **Remote SSH & Cloud Sync:** CliHanger is designed specifically for local macOS workflows.
- **LLM Cost & Token Dashboards:** Token and cost accounting belong in provider portals.
- **Git GUI Tools:** Changes is for reviewing agent work. Staging, reverting, committing, and other Git writes belong in your Git client or editor.

---

## Troubleshooting

See [docs/troubleshooting.md](docs/troubleshooting.md) for solutions to common issues including `node-pty` native rebuilds, tmux PATH configuration, and macOS Gatekeeper.

---

## Status

CliHanger is an independent, open-source macOS app. See the [release notes](https://github.com/meet30997/clihanger/releases) for changes included in each download.

---

## Contributing

Contributions aligned with the project's goals are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) before opening a pull request.

---

## License & Trademarks

- Released under the [MIT License](LICENSE).
- Claude, Codex, and Antigravity are trademarks of their respective owners. CliHanger is an independent open-source tool and is not affiliated with or endorsed by Anthropic, OpenAI, or Google.
