<div align="center">

<img src="site/assets/icon-256.png" alt="Gitduda logo" width="96" height="96" />

# Gitduda

**Fast, local-first Git desktop client with pluggable AI, on-device semantic search, and a built-in MCP server.**

Native Tauri 2.0 speed. Zero telemetry. No accounts or subscriptions.

[![Build & Release](https://github.com/rdias612/gitduda/actions/workflows/build.yml/badge.svg)](https://github.com/rdias612/gitduda/actions/workflows/build.yml)
[![CI](https://github.com/rdias612/gitduda/actions/workflows/ci.yml/badge.svg)](https://github.com/rdias612/gitduda/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/rdias612/gitduda)](https://github.com/rdias612/gitduda/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey)](https://github.com/rdias612/gitduda/releases)

[Website](https://gitduda.dev.br) · [Releases](https://github.com/rdias612/gitduda/releases) · [Why Gitduda](#why-gitduda) · [MCP Server](#mcp-server) · [Installation](#installation) · [Build & Dev](#build--development)

</div>

<p align="center">
  <img src="docs/screenshots/main-window.png" alt="Gitduda workspace showing the interactive commit graph, branch sidebar, commit details inspector, and forge status bar" width="100%" />
  <br />
  <em>Interactive commit graph with branch lanes and minimap, multi-repository tabs, commit diff &amp; details inspector, AI commit explainer, and forge controls.</em>
</p>

---

## Why Gitduda

### Native Speed & Lightweight Footprint

- **Native desktop stack** — Built with **Tauri 2.0**, **Rust (`libgit2`)**, **Lit 3**, and **TypeScript** for instant startup and minimal memory overhead.
- **Virtualized at scale** — Commit graph rendering and syntax-highlighted diffs are virtualized to stay fluid across large repositories and deep branch histories.
- **Lean distribution** — Ships as a compact desktop binary with no heavy embedded LLM runtimes bundled inside the installer.

### Everyday Git Ergonomics

- **Precision staging & commit flow** — Hunk- and line-level staging, explicit **Stage All / Unstage All** controls, multi-file selection context menus, and default commit messages pre-filled from staged changes.
- **Keyboard-first navigation** — **Command Palette** (`Cmd/Ctrl+P`), instant jump to your external editor (`Ctrl+Shift+A` / `Cmd+Shift+A` on macOS) with automatic editor detection, one-click branch creation from tags, and seamless workspace switching from the repository selector.
- **Complete power-user toolkit** — Interactive rebase, cherry-pick, visual reflog undo/redo, Git worktrees, submodules, Git LFS, a **4-mode image diff viewer** (*side-by-side*, *onion-skin*, *swipe*, *difference*), a **3-way merge conflict editor**, an integrated `@xterm/xterm` terminal, and configurable commit graph columns (**Show Hash Column**, Author, Date, and Minimap in **Settings → Graph**).

### Local-First Privacy & Security

- **Zero telemetry by design** — No user accounts, no subscriptions, and no tracking. Your code, diffs, and history stay strictly on your machine.
- **Strict network guardrails** — Built-in **Offline Mode**, configurable **Remote Allowlist** (including post-expansion `~/.ssh/config` `HostName` and `ProxyJump` checks), pre-push **secret-detection guardrails**, fail-closed SSH anti-MITM verification, and explicit per-profile/per-repository SSH/HTTPS transport policies (see the [SSH & Transport Policy Guide](docs/ssh-and-transport.md)).
- **Hardened local state** — Chunked **OS keyring** credential storage, isolated configuration namespaces and `gitduda://` deep links, **GPG commit signing** and SSH key management, **explicit confirmation** before downloading or installing updates, and **Show Avatars** strictly opt-in (off by default).

### Pluggable AI & On-Device Semantic Search

- **100% on-device semantic search** — Pure-Rust **Candle** + **`sqlite-vec`** semantic commit search with automatic CPU fallback (and Metal GPU acceleration on Apple Silicon source builds).
- **8 pluggable AI providers** — Generate commit messages, 3-way conflict suggestions, commit explanations, and changelogs using local models (**Ollama**, **LM Studio**) or cloud providers (**OpenAI**, **Anthropic**, **GitHub Copilot CLI** via ACP, **Google Gemini**, **DeepSeek**, **Z.AI**), with **Per-Task Model Routing** (`fast_text`, `code_review`, `reasoning_merge`), **Reasoning Effort** / Copilot **Context Window** controls, custom commit prompts, and a 200-entry **AI Privacy & Activity Ledger** (with automatic secret redaction). See the [AI Providers guide](docs/ai-providers.md) for setup and security details.

### Built-in MCP Server & Forge Integrations

- **36-tool embedded MCP server** — Exposes **15 Read** and **5 Insight** tools out of the box, plus **16 Write** tools disabled by default behind per-call interactive consent previews or saved repository/branch policies.
- **Dual-transport parity** — Connect over direct **HTTP** (`Authorization: Bearer <token>`) or **stdio** (`npx -y @gitduda/mcp-server` or `gitduda --mcp-stdio`) with an identical tool catalog.
- **Forges, issue tracking & localization** — Native **GitHub**, **GitLab**, **Azure DevOps**, **Bitbucket** (with URL-based profile auto-switching), and **Jira** integrations, plus runtime UI localization across **4 locales** (`en`, `es`, `fr`, `pt-BR`), defaulting to your system language.

---

## MCP Server

Enable the embedded Model Context Protocol server in **Settings → MCP Server** to let AI coding assistants inspect repositories, explain commits, run semantic history searches, and propose consent-gated Git actions.

<details>
<summary><strong>Quick-connect your AI coding assistant (Claude Code, Cursor, VS Code &amp; more)</strong></summary>

1. Open **Settings → MCP Server** and turn the server on.
2. Add a named client to issue its own revocable Bearer token and copy a ready-made setup — **Settings** includes built-in presets for **Claude Code**, **Codex**, **Cursor**, **VS Code**, **ZCode**, **Windsurf**, and **OpenCode**.
3. Paste the configuration for your client:

```bash
# Claude Code (HTTP transport)
claude mcp add --transport http gitduda http://127.0.0.1:<port>/mcp \
  --header 'Authorization: Bearer <token>'
```

```json
// Cursor (.cursor/mcp.json)
{
  "mcpServers": {
    "gitduda": {
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

```json
// VS Code (.vscode/mcp.json)
{
  "servers": {
    "gitduda": {
      "type": "http",
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

For **stdio** clients, run `npx -y @gitduda/mcp-server` (check installation with `npx -y @gitduda/mcp-server --check`) or `gitduda --mcp-stdio`. Both bridges read `GITDUDA_MCP_TOKEN` and `GITDUDA_MCP_URL` independently, falling back to `~/.gitduda/mcp.json`.

> [!IMPORTANT]
> Write tools (staging, commits, branches, tags, stashes, worktrees, file writes, reset, and revert) are **off by default** and require explicit per-call consent in Gitduda or a saved repository/branch policy.

See [docs/mcp-server.md](docs/mcp-server.md) for the complete 36-tool catalog, permission model, and JSON-RPC call examples.

</details>

---

## Installation

| Platform | Requirements | Packages ([Releases](https://github.com/rdias612/gitduda/releases)) | Package Manager |
| :--- | :--- | :--- | :--- |
| **Windows** | Windows 10+ (x64) | `.msi`, `.exe` | `winget` / Scoop |
| **Linux** | x64, GTK 3.24+ | `.deb`, `.AppImage`, `.rpm` | Direct download |
| **macOS** | Apple Silicon / Intel | Source build only | Build from source |

### Windows

```powershell
# Install via winget
winget install rdias612.Gitduda

# Or install via Scoop
scoop install https://raw.githubusercontent.com/rdias612/gitduda/main/packaging/scoop/gitduda.json
```

Prefer standalone installers? Download the latest `.msi` or `.exe` directly from [GitHub Releases](https://github.com/rdias612/gitduda/releases).

### Linux

Download the latest `.deb`, `.AppImage`, or `.rpm` package from [GitHub Releases](https://github.com/rdias612/gitduda/releases).

> [!NOTE]
> **Linux Keyring Requirement:** Gitduda stores credentials via `keyutils` backed by the freedesktop Secret Service API. Make sure an unlocked keyring provider (such as **GNOME Keyring** or **KWallet**) is running before saving forge tokens or credentials.

### macOS

> [!NOTE]
> **macOS Support:** Prebuilt macOS releases are not currently published. You can build and run Gitduda from source using Xcode Command Line Tools (`xcode-select --install`) — see [Build & Development](#build--development) below.

### First Launch in 3 Steps

1. **Open or Clone** — Press `Cmd/Ctrl+O` to open or clone a repository, or switch workspaces directly from the repository selector.
2. **Stage & Commit** — Stage hunks, lines, or use **Stage All / Unstage All**, run any action from the Command Palette (`Cmd/Ctrl+P`), review the pre-filled or AI-generated commit message, and press `Cmd/Ctrl+Enter`.
3. **Jump Straight to Code** — Press `Ctrl+Shift+A` (`Cmd+Shift+A` on macOS) anytime to open the active repository in your configured external editor (press `?` to view all shortcuts).

---

## Build & Development

Gitduda builds on **Node.js 24+**, **Rust 1.95+**, and **Git 2.20+** with Tauri 2.0, Lit 3, TypeScript, Vite, Zustand, Shiki, `@xterm/xterm`, Candle, and `sqlite-vec`.

<details>
<summary><strong>Prerequisites, dev scripts, verification suite &amp; technical documentation</strong></summary>

### Prerequisites

- **Core toolchains**: **Node.js 24+**, **Rust 1.95+**, and **Git 2.20+**
- **Windows**: [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (*Desktop development with C++*), **NASM**, and **LLVM** — [`run-dev.ps1`](run-dev.ps1) detects and locates them automatically
- **Linux (Debian/Ubuntu)**:
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev \
    libayatana-appindicator3-dev \
    librsvg2-dev \
    libssl-dev \
    libgtk-3-dev \
    libglib2.0-dev \
    libdbus-1-dev
  ```
- **macOS** *(source builds only)*:
  ```bash
  xcode-select --install
  ```

### Running Locally

```bash
git clone https://github.com/rdias612/gitduda.git
cd gitduda
npm install
npm run tauri:dev
```

Git hooks are configured automatically during `npm install`. See [CONTRIBUTING.md](CONTRIBUTING.md) for hook setup and verification workflow.

On **Windows**, [`run-dev.ps1`](run-dev.ps1) (and [`run-dev.bat`](run-dev.bat) from Command Prompt with identical flags) bootstraps dependencies and launches a disk-saving compact dev profile by default:

```powershell
.\run-dev.ps1              # Install dependencies if needed and launch compact tauri:dev
.\run-dev.ps1 -FullDebug   # Launch with standard Cargo dev debug symbols & incremental builds
.\run-dev.ps1 -Check       # Run typecheck and lint before launching
.\run-dev.ps1 -Release     # Build and run the release binary (--no-bundle)
.\run-dev.ps1 -Install     # Force a fresh npm install before launching
```

To reclaim disk space from dev builds after stopping the app:

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target --profile dev
```

### Verification Suite

```bash
npm run typecheck          # TypeScript checks (app + E2E)
npm run lint               # ESLint (src + e2e)
npm test                   # Contract tests, infra tests, and Web Test Runner unit suite
npm run test:e2e           # Playwright E2E suite
cd src-tauri && cargo fmt --check && cargo clippy && cargo test
npm run lint:backend:fix  # Apply rustfmt and automatic Clippy fixes
npm run lint:backend      # Same rustfmt/Clippy checks used in backend CI
```

### Technical Guides & Documentation

- [Contributing Guide](CONTRIBUTING.md) — Repository hooks and verification workflow
- [MCP Server Reference](docs/mcp-server.md) — 36-tool catalog, consent events, HTTP & stdio setup
- [AI Providers](docs/ai-providers.md) — Setup, keys, endpoints, and security policies for every provider, including GitHub Copilot CLI (ACP)
- [SSH & Transport Policy Guide](docs/ssh-and-transport.md) — OpenSSH config parsing, transport policies, fail-closed anti-MITM, and local diagnostics
- [Packaging & Release Automation](docs/packaging.md) — winget, Scoop, Homebrew, and CI release pipelines
- [Microsoft Store Web Installer](docs/microsoft-store-web-installer.md) — MSIX packaging and Partner Center distribution
- [OAuth Setup Guide](docs/oauth-setup.md) — Forge OAuth apps and `gitduda://` callbacks
- [Localisation Guide](docs/localisation.md) — Runtime `@lit/localize` workflow (`en`, `es`, `fr`, `pt-BR`)
- [Website Maintenance](docs/website.md) — Deploying and updating [gitduda.dev.br](https://gitduda.dev.br)
- [Contributor & Architecture Guide](.github/copilot-instructions.md) — Repository layout, coding conventions, and test patterns

</details>

---

## Contributing, License & Acknowledgments

Contributions are welcome! Fork the repository, create a branch (`feat/your-feature`), verify your changes with `npm run typecheck`, `npm run lint`, and `npm test` (see [`.github/copilot-instructions.md`](.github/copilot-instructions.md)), and open a Pull Request against `main`.

- **License**: [MIT License](LICENSE) (`Copyright (c) 2025 Ben Hegarty`, `Copyright (c) 2026 Rian Dias`).
- **Acknowledgments**: Originally forked from [Gitnado](https://github.com/hegsie/gitnado) by Ben Hegarty, and built on [Tauri](https://tauri.app/), [libgit2](https://libgit2.org/), [Lit](https://lit.dev/), [Shiki](https://shiki.style/), [Candle](https://github.com/huggingface/candle), and `sqlite-vec`.
