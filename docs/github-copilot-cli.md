# GitHub Copilot CLI

Gitduda can use GitHub Copilot CLI as an AI provider through the Agent Client Protocol (ACP).

## Install

### Windows

```powershell
winget install GitHub.Copilot
```

For an npm-managed installation:

```powershell
npm install -g @github/copilot
```

### macOS and Linux

Install the GitHub Copilot CLI package for your platform, then make sure `copilot` is available on `PATH`.

## Authenticate

Run:

```shell
copilot login
```

Gitduda does not copy, display, or store Copilot CLI or `gh` tokens. It uses the session managed by the Copilot CLI installation on the operating system.

## Configure Gitduda

Open **Settings > AI Features** and select **GitHub Copilot CLI**. The executable is detected automatically from `PATH` and common Windows WinGet/npm locations.

An optional executable path can be set in the provider section. Use `copilot (PATH)` only when the CLI is installed outside the detected locations.

You can also choose which LLM model Copilot CLI uses for AI requests under **Copilot CLI Model** in **Settings > AI Features** (leaving it on **Default (Copilot CLI)** lets Copilot CLI choose automatically).

## Security and network behavior

Gitduda starts Copilot CLI with:

- ACP stdio mode
- an empty available-tools list
- no MCP servers
- automatic denial of permission requests

This keeps text generation calls from receiving file-write, shell, network, or MCP tools. The provider endpoint is `https://api.githubcopilot.com`.

**Offline Mode** and the **Remote Allowlist** block requests to this endpoint. Gitduda does not start ACP or send prompts when the active security policy disallows the provider.

## Subscription, quotas, and organizations

Copilot Pro usage consumes the account's Copilot subscription and quota. Available models and usage limits can vary by account, subscription, organization policy, and GitHub rollout.

Organization administrators may disable Copilot features or impose content and usage policies. Gitduda follows those restrictions through the Copilot CLI session but cannot override an organization or account policy.
