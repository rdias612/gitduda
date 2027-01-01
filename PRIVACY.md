# Privacy Policy — Gitduda

**Effective date:** January 1, 2027  
**Last updated:** January 1, 2027  
**Public URL:** <https://gitduda.dev.br/privacy>  
**Project:** [rdias612/gitduda](https://github.com/rdias612/gitduda) (MIT License)

This Privacy Policy describes how **Gitduda** accesses, stores, processes, protects, transmits, and deletes personal and sensitive data. It applies to the Gitduda desktop application (Windows, Linux, and source builds on macOS) and the companion `@gitduda/mcp-server` bridge.

> **Version note (`v1.1.0` vs. subsequent builds):**  
> This policy reflects the current `main` branch (`v1.7.0+`). If you are running **`v1.1.0`** (the version originally submitted in `microsoft/winget-pkgs#493250`), please note four hardening improvements added after `v1.1.0`:
> - **#133** — Jira API tokens moved from plaintext `<commondir>/gitduda/jira.json` to the OS keyring (`gitduda-integrations`), with `0600` permissions on `jira.json` metadata (Unix).
> - **#134** — Added dedicated commands and UI controls to permanently delete persisted SQLite FTS5 search index files (`.db`, `-wal`, `-shm`) from disk.
> - **#135** — Embedded MCP server master token moved to the OS keyring (`gitduda-integrations`), `mcp_config.json` hardened to `0600` (Unix), and `~/.gitduda/mcp.json` automatically removed when the server stops or is disabled.
> - **#136** — SSH key generation moved in-process (`ssh-key` + `zeroize`) so passphrases are no longer passed via `ssh-keygen -N <passphrase>` process arguments (`argv`), with explicit `0700` Unix directory permissions and restricted NTFS DACLs on Windows.

---

## 1. Overview & Zero Telemetry

Gitduda is a **local-first, open-source Git desktop client**.

- **No developer-operated backend:** Gitduda does not operate any server that receives user accounts, repository contents, prompts, settings, or analytics.
- **Zero telemetry:** Gitduda includes no analytics SDKs, usage tracking, advertising identifiers, or automatic crash reporting.
- **Direct communication only:** Network requests leave your machine only to services you configure or interact with (Git remotes, forges, Jira, AI providers, external MCP servers), optional Gravatar lookups (disabled by default), and GitHub Releases update checks (disabled in Microsoft Store MSIX builds and when blocked by Offline Mode).

---

## 2. Data Persisted Locally

Gitduda stores configuration, caches, and workspace data locally on your device.

### User configuration directory (`<config_dir>/gitduda/`)
- `unified_profiles.json` — Git profiles (name, email, signing key), forge integration account metadata (provider type, instance URL, org/workspace, cached display username/avatar metadata, URL matching patterns), and repository-to-profile mappings. Enforces `0600` permissions on Unix; relies on user profile ACLs on Windows. Legacy `profiles.json` and `integration_accounts.json` files may exist as migration backups until deleted.
- `workspaces.json` — Saved workspace definitions and repository groupings.
- `security_settings.json` — Mirror of Offline Mode and Remote Allowlist settings so backend network guards enforce them immediately at startup.
- `ai_config.json` — Active AI provider, non-secret provider settings (endpoint, model, effort level, context tier, executable path, billing mode), per-task routing, and custom commit prompt. API keys are **not** serialized to this file.
- `mcp_config.json` — Embedded MCP server settings (`enabled`, `port`, `allowedOrigins`). Written atomically with `0600` permissions on Unix. The master bearer token is stored in the OS keyring when available and falls back to this file (with `0600` permissions on Unix) only if no OS keyring is available.
- `mcp-clients.json` — Named MCP client metadata (`id`, `name`, `createdAt`, `lastUsedAt`) and **SHA-256 hashes** of per-client bearer tokens (never plaintext client tokens).
- `mcp-write.json` — MCP write-tool enablement toggle and saved per-repository/branch-glob consent policies.
- `mcp-external-servers.json` — User-configured external MCP servers (name, transport URL/command/args, context tool settings). Bearer tokens are stored in the OS keyring.

### User data directory (`<data_dir>/gitduda/`)
- `bookmarks.json` — Bookmarked repositories and up to 50 recent repository paths.
- `search-indexes/<sha256(canonical_repo_path)>.db` (plus `-wal` / `-shm`) — Persistent SQLite FTS5 full-text search index for commits (up to 100,000 commits per repository). Stores commit OID, summary, body, author name, author email, author date, parent count, and up to 100 changed file paths per commit. Full file contents/blobs are **not** stored in the search index.

### Temporary local MCP bridge file (`~/.gitduda/mcp.json`)
- When the embedded MCP server is **enabled**, Gitduda atomically writes `{ "url": "http://127.0.0.1:<port>/mcp", "token": "<master_token>" }` to `~/.gitduda/mcp.json` (`0600` inside a `0700` directory on Unix; user profile ACLs on Windows) so local stdio bridges (`gitduda --mcp-stdio` and `@gitduda/mcp-server`) can authenticate.
- This file is **automatically removed** when the embedded MCP server is stopped or disabled *(builds after `v1.1.0`, #135)*.

### Per-repository Git directory (`<commondir>/gitduda/` and `.claude/`)
- `jira.json` — Non-secret Jira settings (`baseUrl`, `email`, `projectKey`). Enforces `0600` permissions on Unix; API token is stored in the OS keyring *(builds after `v1.1.0`, #133)*.
- `custom_actions.json`, `branch_rules.json`, `commit_rules.json`, `recompose.json`, and Gitflow branch configuration files.
- `agent-checkpoint.sh` and `turn-<sid>` state files when agent hooks are installed. Installing Claude Code hooks also updates repo-local `.claude/settings.local.json` and excludes it via `.git/info/exclude`.

### Inside Git repository refs and config
- **Checkpoints / snapshots:** stored as Git commits under `refs/gitduda/checkpoints/<id>`.
- **Agent attribution notes:** stored under `refs/notes/gitduda/agents`.
- **Stacked branches & undo/redo:** stored in repository Git config (`branch.<name>.gitduda-parent`, `gitduda.redotarget`, `gitduda.redohead`, `gitduda.redoref`) and the standard Git reflog.

### WebView storage & window state
- `localStorage` stores UI preferences (including Offline Mode, Remote Allowlist, `showAvatars`, confirmation flags, auto-fetch interval, layout sizes, hidden branches, search presets, recent commands, commit message history, active workspace ID, and keyboard shortcuts).
- Window size, position, and maximized state are persisted by `tauri-plugin-window-state`.

### In-memory only (not persisted to disk)
- **AI Privacy & Activity Ledger:** bounded ring buffer of the last 50 calls with truncated previews (`prompt_preview` up to 300 chars; `prompt_text`/`response_text` up to 4,096 chars) and automatic redaction of common token patterns (`Bearer`, `sk-`, `gh[pousr]_`, `AIza`, `AKIA`).
- **Hook execution logs:** last 50 runs (max 16 KiB output per entry).
- **Git HTTPS credential cache:** in-memory cache with a 30-minute TTL.

### Application logs & temporary files
- Gitduda does **not** write application log files to disk; diagnostic output (`tracing`) and panic backtraces go to stdout/stderr only.
- Short-lived temp files are created in the OS temp directory (e.g., line-staging patch files `gitduda_stage_lines_<pid>.patch`, merge temp directories, and atomic config write temp files) and cleaned up after use or replaced atomically.

---

## 3. External Recipients & Purposes

Gitduda transmits data externally **only** to the following recipients, solely to perform the requested feature:

| Recipient | Endpoints | Purpose |
| :--- | :--- | :--- |
| **Git remotes** (user-configured) | Any HTTPS, SSH, or Git remote URL | Clone, fetch, pull, push, tags, submodules, and LFS operations via `libgit2`, `git`, `ssh`, or `git-lfs`. |
| **GitHub** | `api.github.com`, `github.com/login/*` (and enterprise host via `gh` CLI) | OAuth/Device Flow sign-in, PRs, issues, CI status/logs, SSH key registration, and system `gh` account actions. |
| **GitLab** (Cloud or self-hosted) | `gitlab.com` or user-configured instance URL | OAuth sign-in, merge requests, pipelines, and repository metadata. |
| **Azure DevOps / Microsoft Entra** | `dev.azure.com`, `vssps.dev.azure.com`, `app.vssps.visualstudio.com`, `login.microsoftonline.com` | OAuth sign-in, pull requests, builds, work items, and repository metadata. |
| **Bitbucket** | `api.bitbucket.org/2.0`, `bitbucket.org/site/oauth2/*` | OAuth sign-in, pull requests, and repository metadata. |
| **Jira** (user-configured) | `<baseUrl>/rest/api/3/*` | Fetching/transitioning Jira issues linked to the repository. |
| **OIDC providers** (user-configured) | Configured issuer discovery/token URLs | Optional OIDC authentication flows. |
| **AI providers** (local or cloud) | Local by default: Ollama (`localhost:11434`), LM Studio (`localhost:1234/v1`). Cloud: OpenAI (`api.openai.com`), Anthropic (`api.anthropic.com`), GitHub Copilot CLI (`api.githubcopilot.com` via external `copilot` binary / ACP), Google Gemini (`generativelanguage.googleapis.com`), DeepSeek (`api.deepseek.com`), Z.AI (`api.z.ai`). Custom endpoints allowed. | Generating commit messages, PR descriptions, changelogs, diff/branch reviews, conflict explanations/resolutions, commit/hunk splits, branch/stash names, reflog lookups, and CI failure explanations. |
| **External MCP servers** (user-configured) | Configured HTTP URL or stdio command | Fetching optional external context for AI prompts (up to 4,000 characters) when explicitly configured. |
| **Gravatar** *(opt-in, OFF by default)* | `www.gravatar.com/avatar/<md5(email)>` | Displaying commit author avatars when `showAvatars` is enabled by the user. Sends the MD5 hash of the lowercased email address and your IP address. |
| **GitHub Releases / API** *(non-MSIX updater)* | `github.com/rdias612/gitduda/releases/latest/download/latest.json`, `api.github.com/repos/rdias612/gitduda/releases/tags/v*` (and referenced `api.github.com/repos/<owner>/<repo>/issues/<n>`) | Checking for app updates every 24 hours (starting 30 seconds after launch) and loading release notes. Downloads/installs **only after explicit user confirmation**. Disabled in Microsoft Store (`msix-store`) builds and skipped when blocked by Offline Mode or Remote Allowlist. |

Each third-party service processes data under its own privacy policy and terms. Gitduda sends `User-Agent: Gitduda/1.0` on shared HTTP clients, blocks `https` → `http` downgrades, and revalidates every redirect hop against the active network policy.

---

## 4. AI Prompts, Context & Results

When you explicitly invoke an AI action (or call the MCP `explain_commit` insight tool), Gitduda sends only the context needed for that action to your selected provider. Depending on the command, this may include:
- Staged, unstaged, or branch diffs
- Commit messages, commit metadata, and history
- Merge-conflict file contents
- Reflog entries or CI failure logs
- Your custom commit prompt template
- Optional output from a user-configured external MCP context tool (capped at 4,000 characters)

**Retention:** Gitduda does **not** persist AI chat history, prompts, or responses to disk. Only the last 50 calls are kept in the in-memory AI Privacy & Activity Ledger (truncated and redacted).

If you choose a **local** provider on loopback (`localhost`, `127.0.0.1`, `[::1]`), such as Ollama or LM Studio, prompt data stays on your machine. If you choose a **cloud** provider, prompt data is sent directly from your machine to that provider.

---

## 5. Credential, Token & SSH Key Protection

- **OS keyring storage:**
  - `gitduda-integrations` — GitHub, GitLab, Azure DevOps, Bitbucket OAuth/PAT tokens, OIDC companion blobs, GitHub App config, external MCP bearer tokens, Jira API tokens *(after `v1.1.0`, #133)*, and the embedded MCP server master token *(after `v1.1.0`, #135)*.
  - `gitduda-git` — Git HTTPS host credentials.
  - `gitduda-ai` — AI provider API keys.
  - Platform backends: **Windows Credential Manager** (`windows-native`), **Linux Secret Service** (`linux-native-sync-persistent` via `keyutils`), and **macOS Keychain** via the `security` CLI (secrets passed over stdin rather than `argv`).
  - Large secrets (such as Entra JWTs) are transparently chunked to respect Windows Credential Manager entry size limits.
- **No silent plaintext fallback for Git/Forge/AI/Jira tokens:** If writing to the OS keyring fails, Gitduda does not write those tokens to disk in plaintext (Git HTTPS credentials remain only in the 30-minute in-memory session cache; legacy `ai_config.json` and `jira.json` files are left untouched rather than silently wiped).
- **MCP token exceptions & protections:**
  - Per-client MCP tokens in `mcp-clients.json` are stored only as **SHA-256 hashes**.
  - The embedded MCP server master token falls back to `mcp_config.json` (`0600` on Unix) **only if no OS keyring is available**.
  - While the embedded MCP server is enabled, `~/.gitduda/mcp.json` holds the local URL and master token (`0600` inside a `0700` directory on Unix; user profile ACLs on Windows) so local stdio bridges can authenticate, and is removed when stopped or disabled *(after `v1.1.0`, #135)*.
- **SSH keys:**
  - Gitduda reads public metadata, fingerprints, and `.pub` contents from `~/.ssh/` — it never displays private key contents in the UI.
  - In builds after `v1.1.0` (#136), new Ed25519, RSA-4096, and ECDSA P-256 keys are generated **in-process** with `ssh-key` and `zeroize::Zeroizing`, never passing passphrases through process `argv`.
  - Gitduda enforces `0700` on `~/.ssh` on Unix and restricted NTFS DACLs (SYSTEM, Administrators, and current user without inheritance) on Windows for newly generated private keys.
  - Connection testing supports strict anti-MITM host key checking (`StrictHostKeyChecking=yes` when enabled).
- **Log & ledger redaction:** URL userinfo is stripped before logging, and the in-memory AI ledger redacts common API token prefixes.

---

## 6. Logs, Indexes, Checkpoints & Retention / Deletion

| Data Category | Storage Location | Retention | How to Delete |
| :--- | :--- | :--- | :--- |
| **Application logs** | stdout/stderr only (no disk file) | Process lifetime | Close app / discard terminal output |
| **AI Privacy Ledger** | In-memory ring buffer (max 50 entries) | Current session | Clear in **AI Routing & Ledger** UI or restart app |
| **Hook execution logs** | In-memory buffer (max 50 entries) | Current session | Clear in **Hooks** dialog or restart app |
| **Git HTTPS session cache** | In-memory | 30 minutes (or until cleared/exit) | Remove via Git credentials controls or restart app |
| **SQLite FTS5 search indexes** | `<data_dir>/gitduda/search-indexes/<sha256>.db` (`-wal`, `-shm`) | Until deleted | Use **Settings** / Command Palette controls to delete one repo index or all indexes *(after `v1.1.0`, #134)*, or manually delete the `search-indexes/` folder |
| **Checkpoints** | `refs/gitduda/checkpoints/<id>` in repo | Until deleted | Delete in **Checkpoints** dialog |
| **Agent attribution notes** | `refs/notes/gitduda/agents` in repo | Until deleted | Remove ref via Git (`git update-ref -d refs/notes/gitduda/agents`) |
| **Claude Code hooks** | `<commondir>/gitduda/agent-checkpoint.sh`, `.claude/settings.local.json` | Until uninstalled | Uninstall in **Agent Hooks** dialog |
| **Account/profile metadata & tokens** | `unified_profiles.json` + OS keyring | Until disconnected/deleted | Remove account/profile in **Profile Manager** (removes metadata and keyring token) |
| **Jira config & token** | `<commondir>/gitduda/jira.json` + OS keyring *(after `v1.1.0`)* | Until deleted | Delete in **Jira** dialog (deletes file and keyring entry) |
| **UI settings & commit history** | WebView `localStorage` | Until reset/cleared | Reset settings in **Settings** dialog; clear commit history in commit panel |
| **Full app removal** | All dirs listed in Section 2 + OS keyring entries | Until removed manually | Uninstall app and delete `<config_dir>/gitduda/`, `<data_dir>/gitduda/`, `~/.gitduda/`, per-repo `<commondir>/gitduda/`, and keyring services `gitduda-integrations`, `gitduda-git`, `gitduda-ai` |

---

## 7. User Controls, Account Removal & Offline Mode

- **Account & token removal:** You can disconnect/remove forge accounts, unified profiles, migration backups, Jira configurations, GitHub App configurations, Git HTTPS credentials (both Gitduda keyring and system Git credential helpers), and AI API keys directly in the UI.
- **MCP security controls:** The embedded MCP server binds only to loopback (`127.0.0.1:<port>`), requires Bearer authentication on every request, and supports revocable per-client tokens and master-token regeneration. All **16 MCP write tools are disabled by default** and require explicit per-call consent or a saved repository/branch policy.
- **Avatars:** Gravatar lookups are **disabled by default** (`showAvatars: false`).
- **Offline Mode & Remote Allowlist:** Enforced in both the UI and backend (`security_settings.json` persists policy across startup before the UI mounts).
  - **Blocked by Offline Mode:** Git remote fetch/pull/push/clone/tags/submodules/auto-fetch, SSH connection probes, credential testing (`git credential fill`), all forge/Jira/OIDC HTTP calls, OAuth flows, `gh` CLI remote calls, non-loopback AI provider requests/probes, external MCP servers (both HTTP and stdio), auto-updater checks/downloads, and Gravatar loads.
  - **Permitted on loopback / local filesystem:** local filesystem Git remotes and loopback AI endpoints (`localhost`, `127.0.0.1`, `[::1]`).
  - **Not blocked by Offline Mode:** the integrated terminal (PTY), user-defined custom actions, repository Git hooks, external diff/merge tools, opening URLs in your OS browser, `git credential reject` (`erase_credentials`), and outbound calls made internally by the external `copilot` CLI binary if you manually configure a loopback override endpoint.

---

## 8. Security Limitations

Users should be aware of the following limitations:

- **Your devices, accounts, and third parties:** Gitduda cannot protect credentials, SSH keys, or repository data against malware, compromised user accounts, or security incidents on the device itself or on third-party services (forges, Jira, AI providers, external MCP servers) that you choose to connect.
- **Windows file permissions:** On Unix-like systems, Gitduda explicitly enforces `0600`/`0700` on sensitive config and SSH paths. On Windows, JSON configuration files (and `~/.gitduda/mcp.json` while MCP is enabled) rely on your Windows user profile ACLs.
- **No single "delete all data" button:** Removing every local file and OS keyring entry currently requires deleting individual items via the UI or manually removing the directories and keyring services listed in Section 6.
- **MCP master-token fallback:** If no OS keyring service is available on the system (for example, Linux without an unlocked Secret Service provider), the embedded MCP server master token falls back to `mcp_config.json` (`0600` on Unix).
- **SSH connection testing default:** `test_ssh_connection` defaults to `StrictHostKeyChecking=accept-new` unless strict host-key verification is enabled.
- **macOS debug builds:** Debug builds compiled from source on macOS pass `-A` to the `security` CLI when adding Keychain entries; release builds omit `-A` for per-app ACL isolation.
- **In-memory caches:** Git HTTPS credentials remain cached in memory for up to 30 minutes per session; the AI ledger holds up to 50 redacted, truncated entries in memory.
- **No warranty:** Gitduda is provided "as is" under the [MIT License](LICENSE).

---

## 9. Policy Updates & Contact

Updates to this policy are tracked in the Git history of [`PRIVACY.md`](https://github.com/rdias612/gitduda/blob/main/PRIVACY.md) and published at <https://gitduda.dev.br/privacy>.

For privacy questions, security reports, or requests, open an issue at <https://github.com/rdias612/gitduda/issues>.
