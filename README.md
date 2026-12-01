# CliHanger — macOS terminal workspace for coding agents

<img src="src/renderer/app-icon.png" width="64" height="64" alt="CliHanger logo" />

Run Claude Code, Codex CLI, Antigravity, and shell sessions in one macOS window. CliHanger groups terminals by project, shows which coding agent needs input, and traces listening TCP ports back to the session that started the server.

[![CI](https://github.com/meet30997/clihanger/actions/workflows/ci.yml/badge.svg)](https://github.com/meet30997/clihanger/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![CliHanger running a local Node.js server in the Fieldnotes terminal, with server.mjs open in the Files inspector.](docs/images/workspace.png)

---

## Why CliHanger?

A long-running agent can stop at an approval prompt while you’re working in another repository. Open **Waiting for you** to find sessions that need a response. When a development server leaves a port occupied, search for its number in **Listening Ports** to see the process and its owning session when CliHanger can trace it.

---

## Features

- **Project terminals.** Launch an agent or shell from the **+** beside a project. Switch sessions in the sidebar and keep a task note with each one.
- **Attention queue.** Jump to the next session waiting for input with ⇧⌘J.
- **Terminal search.** Use ⌘F to search the current terminal or ⌘P to find sessions by project, path, or terminal history.
- **Port ownership.** Inspect a listening TCP port, find its process, and confirm before stopping it.
- **Session continuity.** A renderer reload leaves the tmux session running. Quitting stops managed processes. Saved entries can be reopened, and conversation resume depends on the CLI and its available history.
- **Custom agents.** Configure CLI commands in Settings or edit `~/.hangar/agents.json`.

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
- **Quitting Ends Sessions:** Quitting CliHanger stops every session running on its private socket.
- **Zero Telemetry:** CliHanger contains no analytics, telemetry, or network calls beyond what your agent CLIs execute themselves.

---

## Non-Goals

To keep the application fast and reliable, the following features are explicitly out of scope:

- **Themes & Styling Customization:** Uses a native macOS look and your system Highlight color. Light and dark follow the macOS appearance.
- **Split Panes & Browser Tabs:** Terminal multiplexing belongs in your CLI or tmux; CliHanger provides single-pane focus.
- **Remote SSH & Cloud Sync:** CliHanger is designed specifically for local macOS workflows.
- **LLM Cost & Token Dashboards:** Token and cost accounting belong in provider portals.
- **Git GUI Tools & Diff Review:** Dedicated Git clients and editor extensions handle this better.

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
