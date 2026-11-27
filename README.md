# Argali

**English** · [简体中文](README.zh-CN.md)

A lightweight, zero-intrusion GUI shell for coding agents running on [`herdr-core`](https://github.com/herdrdev/herdr-core) — built for mobile-first H5 / PWA and desktop browsers.

Argali keeps your native CLIs untouched: **no vendor SDKs, no ACP wrappers, no invasive hooks, and no forced workflows.** It observes native coding agents hosted inside `herdr-core` (currently **Claude Code**, **Codex CLI**, **Pi**, and **Antigravity CLI (`agy`)**), surfacing a clean Markdown conversation stream, tap-to-approve prompt cards, and an always-accessible live terminal escape hatch.

---

## Key Features

* **Direct `herdr-core` integration (`observe: true`)**: Connects over `herdr-core`'s framed Unix socket protocol to stream raw VT bytes, OSC 7501 status updates, and foreground process tracking — never pushing browser dimensions back to disturb remote PTY layouts.
* **Hybrid VT + Read-Only JSONL Parsing (server parses, client renders)**:
  * **Read-only JSONL transcripts**: Reads native session logs from Claude Code (`~/.claude/projects`), Codex CLI (`~/.codex/sessions`), Pi (`~/.pi/agent/sessions`), and Antigravity CLI (`~/.gemini/antigravity-cli/presence` + `brain`) strictly read-only. Renders Markdown replies, normalized tool steps (`read` / `edit` / `run` / `search` / `web` / `agent`), on-demand step `Detail` (including colored diffs), and structured `Ask` prompts.
  * **Live VT grid extraction**: Maintains a host-side `@xterm/headless` cell grid to extract real-time bottom-window interactions (`choice` / `confirm` / `text_input` / `fallback`) with optimistic-lock `snapshotHash` verification before injecting keys.
* **Allowlist Gate & Live Terminal Escape Hatch**: Foreground processes outside the supported parser allowlist (e.g. `zsh`, `vim`) cleanly stay in `terminal_only` mode with zero false cards. A full live `xterm.js` terminal and virtual keybar remain one tap away at all times.
* **Agent Status & Unread Tracking**: Combines `herdr-core`'s `status`, `turn`, and `status_ms` signals to display `blocked`, `working`, `done`, `idle`, and `error` states, with per-device unread dots and mobile menu badges for background completions.
* **Mobile-First H5 / PWA**: Single-row header, slide-over session drawer, floating card composer, interactive folder picker (`GET /api/folders`), and side-channel read-only Git diff viewer.
* **Host Isolation by Default**: Starts against an isolated in-memory Mock Core unless `HC_SOCKET` is explicitly provided, so it never touches your running `herdr-core` session by accident.

---

## Repository Structure

```text
.
├── packages/
│   ├── protocol/                 # @argali/protocol: shared TypeScript protocol types
│   ├── parsers/                  # @argali/parsers: zero-IO VT adapters & JSONL transcript parsers
│   ├── server/                   # @argali/server: herdr-core framed client, VT/JSONL services, HTTP/WS, mock core
│   ├── web/                      # @argali/web: mobile-first H5 / PWA frontend
│   └── mobile/                   # @argali/mobile: React Native frontend for iOS and Android
└── .github/workflows/ci.yml      # Unit, E2E, and isolated real Claude Code / Pi CI suites
```

---

## Quick Start

```sh
# Install dependencies and build the server and H5 frontend
npm install
npm run build

# Run wire protocol, parser, transcript, folder browser, and Unix socket E2E tests
npm test

# Run isolated real Claude Code / Pi parser integration tests (zero API cost, temp HOME)
npm run test:claude-ci
npm run test:pi-ci
```

Start the server (runs in isolated Mock mode by default, serving HTTP API, WebSocket, and H5 on `http://0.0.0.0:4318` for desktop and LAN / Tailscale phones):

```sh
npm start
```

For the React Native client, see the [mobile setup guide](packages/mobile/README.md).

Connect to a real `herdr-core` instance in read-only observe mode:

```sh
HC_SOCKET=/path/to/your.sock npm start
```
