# AI Providers

Gitduda supports 8 pluggable AI providers for commit message generation, 3-way merge conflict suggestions, commit explanations, and changelog generation.

## Overview

| Provider | ID | Type | Default endpoint | Default model | API key (keyring account) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [Ollama](#ollama) | `ollama` | Local | `http://localhost:11434` | `llama3.2` | Not required |
| [LM Studio](#lm-studio) | `lm_studio` | Local | `http://localhost:1234/v1` | `local-model` | Not required |
| [OpenAI](#openai) | `open_ai` | Cloud | `https://api.openai.com/v1` | `gpt-6-luna` | `api-key:open_ai` |
| [Anthropic Claude](#anthropic-claude) | `anthropic` | Cloud | `https://api.anthropic.com` | `claude-haiku-5-5` | `api-key:anthropic` |
| [GitHub Copilot CLI](#github-copilot-cli) | `github_copilot` | Cloud (ACP) | `https://api.githubcopilot.com` | `auto` | Not required (Copilot CLI login) |
| [Google Gemini](#google-gemini) | `google_gemini` | Cloud | `https://generativelanguage.googleapis.com` | `gemini-4-hydrogen` | `api-key:google_gemini` |
| [DeepSeek](#deepseek) | `deepseek` | Cloud | `https://api.deepseek.com` | `deepseek-flash` | `api-key:deepseek` |
| [Z.AI](#zai) | `zai` | Cloud | See [billing modes](#billing-modes) | `glm-5.3-flash` | See [billing modes](#billing-modes) |

All keys are stored in the OS keyring under the service `gitduda-ai`, never in `ai_config.json`.

## Common setup

Configure every provider in **Settings → AI Features**, which is split into three sub-tabs:

| Sub-tab | Purpose |
| :--- | :--- |
| **Providers** | Exclusive accordion grouped into **CLI & Cloud Providers** and **Local Runtimes** (with **Refresh** probe). Sets the active provider, API keys, models, Z.AI billing mode, **Reasoning Effort**, and Copilot CLI **Context Window**. |
| **Routing & Tasks** | **Per-Task Model Routing** (`fast_text`, `code_review`, `reasoning_merge`) and the **Privacy Guarantee & Routing Summary** ratio bar (`100% Local` vs. `Cloud Routing`). |
| **Prompt & Logs** | Custom **Commit Message Prompt** (`commit_prompt`) and the **AI Privacy & Activity Ledger**. |

In **Providers**:

1. Select the provider as active, or route it per task in **Routing & Tasks**.
2. If the provider requires a key, paste it and click **Save**.
3. Choose a model from the dropdown or enter a custom model ID, then click **Save**. Leaving the dropdown on **Default** uses the default model.
4. Optional: select a **Reasoning Effort** level (or **Context Window** tier for GitHub Copilot CLI).
5. Click **Test** to check connectivity. Where supported, it also fetches the provider's model list (and Copilot CLI model capabilities).
6. Click **Remove** next to a saved key to delete it from the OS keyring.

## Reasoning Effort and Context Window

Providers that support configurable thinking budgets expose **Reasoning Effort** (`AiReasoningEffort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Leaving it on **Default** omits the override and lets the provider/model decide.

| Provider | Presets in UI |
| :--- | :--- |
| **OpenAI** (`open_ai`) | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| **Anthropic Claude** (`anthropic`) | `low`, `medium`, `high`, `xhigh`, `max` |
| **Google Gemini** (`google_gemini`) | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| **DeepSeek** (`deepseek`) | `none`, `low`, `high`, `max` |
| **Z.AI** (`zai`) | `low`, `high`, `max` |
| **LM Studio** (`lm_studio`) | `low`, `medium`, `high` |
| **Ollama** (`ollama`) | Not exposed |
| **GitHub Copilot CLI** (`github_copilot`) | Discovered dynamically per model via ACP after clicking **Test** (`effortLevels`) |

For **GitHub Copilot CLI**, clicking **Test** also queries ACP `configOptions` for the selected model and enables **Context Window** (`contextTier` / `selectedContextTier`) when the model exposes `contextTiers`. Changing to a Copilot model that does not support the previously chosen effort or context tier clears the incompatible override automatically.

## Per-Task Model Routing

Under **Settings → AI Features → Routing & Tasks**, you can assign a dedicated provider, model, **Reasoning Effort**, and (for Copilot CLI) **Context Window** per task tier (`AiTaskTier`), or leave any tier on **Default** to use the active provider:

| Tier (`AiTaskTier`) | UI label | Features covered |
| :--- | :--- | :--- |
| `fast_text` | **Commit & Naming (Fast Text)** | Commit messages, PR descriptions, changelogs, branch naming, reflog matching |
| `code_review` | **Review & Explain (Code Review)** | Pre-commit Vibe Check, staged change analysis, conflict explanations |
| `reasoning_merge` | **Conflict & History Recompose (Reasoning)** | Three-way merge conflict resolution, commit splitting, multi-commit history recomposition |

When a tier override is set, clicking **Options** expands per-tier model, effort, and context-window controls; **Reset** / **Reset all** clears overrides back to the active provider. The **Privacy Guarantee & Routing Summary** card tracks configured local vs. cloud route distribution alongside live session totals (**Total Calls**, **Local Calls**, **Cloud Calls**, **Est. Tokens**).

## Custom Commit Prompt and AI Privacy & Activity Ledger

Under **Settings → AI Features → Prompt & Logs**:

- **Commit Message Prompt** (`commit_prompt` in `ai_config.json`): Edit the instructions appended when generating commit messages and click **Save**. **Reset to Default** (or saving blank / unmodified default text) restores built-in instructions (`None`).
- **AI Privacy & Activity Ledger** (`AiLedger`): An in-memory ring buffer retaining the **200** most recent AI calls (`MAX_LEDGER_ENTRIES = 200`), ordered newest first. Each row logs timestamp, feature, `taskTier`, provider/model, locality (`Local` vs. `Cloud`), estimated tokens (`(prompt_bytes + response_bytes) / 4`), and latency (`durationMs`).
  - Expand any row with **Inspect** to view or copy the **Prompt** and **Response** payloads (stored up to `32,000` chars; `300`-char preview).
  - Secrets are automatically redacted before storage in the ledger (`Bearer [REDACTED]`, `sk-...` / `AIza...` → `[REDACTED_KEY]`, `gh[pousr]_...` → `[REDACTED_TOKEN]`, `AKIA...` → `[REDACTED_AWS_KEY]`).
  - Use **Refresh** or **Clear Ledger** to reload or wipe session entries.

---

## Providers

Each provider section has the same layout: a settings table, setup steps, and notes.

### Ollama

Local provider. Models run on your machine.

| Setting | Value |
| :--- | :--- |
| Type | Local |
| Default endpoint | `http://localhost:11434` |
| Default model | `llama3.2` |
| API key | Not required |

**Setup**

1. Install [Ollama](https://ollama.com) and pull a model, for example `ollama pull llama3.2`.
2. Make sure the Ollama server is running on the endpoint above.
3. Select **Ollama** in **Settings → AI Features** and click **Test**.

**Notes**

- Counts as local only when the endpoint points to a loopback address (`localhost`, `127.0.0.1`, or `[::1]`). Any other host is treated as a remote provider and is subject to [Offline Mode and the Remote Allowlist](#offline-mode-and-remote-allowlist).

---

### LM Studio

Local provider. Models run on your machine through the LM Studio local server.

| Setting | Value |
| :--- | :--- |
| Type | Local |
| Default endpoint | `http://localhost:1234/v1` |
| Default model | `local-model` |
| API key | Not required |

**Setup**

1. Install [LM Studio](https://lmstudio.ai), download a model, and load it.
2. Start the LM Studio local server on port 1234.
3. Select **LM Studio** in **Settings → AI Features** and click **Test**.

**Notes**

- `local-model` is a placeholder. If requests fail, set the model to the ID of the model loaded in LM Studio.
- Same loopback rule as [Ollama](#ollama).

---

### OpenAI

| Setting | Value |
| :--- | :--- |
| Type | Cloud |
| Default endpoint | `https://api.openai.com/v1` |
| Default model | `gpt-6-luna` |
| API key | Required |
| Keyring account | `api-key:open_ai` |

**Setup**

1. Create an API key at [platform.openai.com](https://platform.openai.com).
2. In **Settings → AI Features**, paste the key into the OpenAI API key field and click **Save**.
3. Click **Test**.

**Notes**

- Host for the [Remote Allowlist](#offline-mode-and-remote-allowlist): `api.openai.com`.

---

### Anthropic Claude

| Setting | Value |
| :--- | :--- |
| Type | Cloud |
| Default endpoint | `https://api.anthropic.com` |
| Default model | `claude-haiku-5-5` |
| API key | Required |
| Keyring account | `api-key:anthropic` |

**Setup**

1. Create an API key at [console.anthropic.com](https://console.anthropic.com).
2. In **Settings → AI Features**, paste the key into the Anthropic API key field and click **Save**.
3. Click **Test**.

**Notes**

- Uses the Anthropic API directly, not an OpenAI-compatible endpoint.
- Host for the [Remote Allowlist](#offline-mode-and-remote-allowlist): `api.anthropic.com`.

---

### GitHub Copilot CLI

Uses GitHub Copilot CLI as an AI provider through the Agent Client Protocol (ACP). Gitduda does not manage an API key for this provider.

| Setting | Value |
| :--- | :--- |
| Type | Cloud (ACP) |
| Default endpoint | `https://api.githubcopilot.com` |
| Default model | `auto` (shown as **Default (Copilot CLI)**) |
| API key | Not required (Copilot CLI login) |
| Keyring account | None |

**Install**

- Windows: `winget install GitHub.Copilot`, or for an npm-managed installation, `npm install -g @github/copilot`.
- macOS and Linux: install the GitHub Copilot CLI package for your platform, then make sure `copilot` is on `PATH`.

**Authenticate**

```shell
copilot login
```

Gitduda does not copy, display, or store Copilot CLI or `gh` tokens. It uses the session managed by the Copilot CLI installation on the operating system.

**Configure**

1. Select **GitHub Copilot CLI** in **Settings → AI Features**. The executable is detected automatically from `PATH` and common Windows WinGet/npm locations.
2. Optional: set an executable path in the provider section. Use `copilot (PATH)` only when the CLI is installed outside the detected locations.
3. Optional: choose a model under **Copilot CLI Model**. Leaving it on **Default (Copilot CLI)** lets Copilot CLI choose.

**Notes**

- Gitduda starts Copilot CLI in ACP stdio mode with an empty tool list, no MCP servers, and automatic denial of permission requests. Text generation never receives file-write, shell, network, or MCP tools.
- Copilot Pro usage consumes the account's Copilot subscription and quota. Available models and limits can vary by account, subscription, organization policy, and GitHub rollout.
- Organization administrators may disable Copilot features or impose policies. Gitduda follows them through the Copilot CLI session but cannot override them.
- Blocked by [Offline Mode and the Remote Allowlist](#offline-mode-and-remote-allowlist) through `api.githubcopilot.com`. When blocked, Gitduda does not start ACP or send prompts.

---

### Google Gemini

| Setting | Value |
| :--- | :--- |
| Type | Cloud |
| Default endpoint | `https://generativelanguage.googleapis.com` |
| Default model | `gemini-4-hydrogen` |
| API key | Required |
| Keyring account | `api-key:google_gemini` |

**Setup**

1. Create an API key in [Google AI Studio](https://aistudio.google.com).
2. In **Settings → AI Features**, paste the key into the Google Gemini API key field and click **Save**.
3. Click **Test**.

**Notes**

- Uses the Gemini API directly.
- Host for the [Remote Allowlist](#offline-mode-and-remote-allowlist): `generativelanguage.googleapis.com`.

---

### DeepSeek

Connects through DeepSeek's OpenAI-compatible API.

| Setting | Value |
| :--- | :--- |
| Type | Cloud |
| Default endpoint | `https://api.deepseek.com` |
| Default model | `deepseek-flash` |
| Suggested presets | `deepseek-flash`, `deepseek-v4-pro` |
| API key | Required |
| Keyring account | `api-key:deepseek` |

**Setup**

1. Sign in to [platform.deepseek.com](https://platform.deepseek.com), open **API Keys**, and create a secret key.
2. In **Settings → AI Features**, paste the key into the DeepSeek API key field and click **Save**.
3. Click **Test**. It verifies the key and fetches the live model list from `/models`, prioritizing `deepseek-flash` and `deepseek-v4-pro`.

**Notes**

- Choose a model from the dropdown or enter any model ID in the custom model input and click **Save**. Leaving the dropdown on **Default** uses `deepseek-flash`.
- Host for the [Remote Allowlist](#offline-mode-and-remote-allowlist): `api.deepseek.com`.

---

### Z.AI

Connects through Z.AI's OpenAI-compatible API. Z.AI has two billing modes (`ZaiBillingMode`) with separate endpoints and keys.

| Setting | Value |
| :--- | :--- |
| Type | Cloud |
| Default endpoint | Depends on [billing mode](#billing-modes) |
| Default model | `glm-5.3-flash` |
| API key | Required |
| Keyring account | Depends on [billing mode](#billing-modes) |

#### Billing modes

Select the matching option in **Settings → AI Features → Z.AI Billing Mode**:

| UI label | `ZaiBillingMode` | Default endpoint | Key type | Keyring account |
| :--- | :--- | :--- | :--- | :--- |
| **Pay-per-token** (default) | `standard` (`Standard`) | `https://api.z.ai/api/paas/v4` | Standard API key | `api-key:zai:standard` |
| **Coding Plan** | `coding_plan` (`CodingPlan`) | `https://api.z.ai/api/coding/paas/v4` | Personal or Team Coding Plan key | `api-key:zai:coding_plan` |

**Setup**

1. Sign in to [z.ai](https://z.ai) and open **API Key Management**.
2. Create a **Standard API Key** (pay-per-token) or a **Coding Plan Key**, depending on your subscription.
3. In **Settings → AI Features**, select the matching **Z.AI Billing Mode**, paste the key into the Z.AI API key field, click **Save**, then click **Test**.

**Notes**

- Keys are stored separately for each billing mode. Switching the billing mode updates the endpoint (unless a custom endpoint is set), clears unsaved key text, and loads only the key for the newly selected mode.
- A key used with the wrong billing mode fails with HTTP 401/403 (`invalid API key or key incompatible with the selected Z.AI billing mode (Standard vs Coding Plan)`). Select the mode your key is authorized for.
- **Remove** deletes only the key for the currently selected billing mode.
- `/models` listing prioritizes `glm-` models, and `glm-5.3-flash` is offered as a suggested preset.
- Host for the [Remote Allowlist](#offline-mode-and-remote-allowlist): `api.z.ai` (both billing modes).

---

## Security and network guardrails

### OS keyring storage

- All provider API keys are stored in the operating system's keyring under the `gitduda-ai` service, never in `ai_config.json`.
- Click **Remove** next to a configured key in **Settings → AI Features** to delete it from the keyring.
- HTTP errors (`401`/`403` authentication, `402` insufficient balance or billing, `429` quota or rate limits) are sanitized: API keys and `Bearer` tokens are replaced with `[REDACTED]` before reaching the UI or logs.

### Offline Mode and Remote Allowlist

Cloud providers respect the policies in **Settings → Security**. Local providers (Ollama and LM Studio on a loopback address) are not affected by them, except that if a local endpoint answers with a redirect, the redirect target is judged by the same rules with no loopback exemption (Ollama and LM Studio do not redirect).

- **Offline Mode** blocks outbound reachability probes and AI requests to cloud providers, in both the frontend gate and the Rust backend.
- **Remote Allowlist**: when it is not empty, outbound AI requests are blocked unless the provider's host is listed.
- **Validated Redirects**: every redirect followed by a provider, sign-in (OAuth), or AI request is checked again against the policies above before it is followed, and a redirect from `https` to `http` is always refused.

Hosts to allowlist (custom endpoints use their own host):

| Provider | Host |
| :--- | :--- |
| Ollama / LM Studio | Only if the endpoint is not loopback |
| OpenAI | `api.openai.com` |
| Anthropic Claude | `api.anthropic.com` |
| GitHub Copilot CLI | `api.githubcopilot.com` |
| Google Gemini | `generativelanguage.googleapis.com` |
| DeepSeek | `api.deepseek.com` |
| Z.AI | `api.z.ai` (both billing modes) |

