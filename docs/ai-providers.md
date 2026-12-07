# AI Providers

Gitduda supports 8 pluggable AI providers for commit message generation, 3-way merge conflict suggestions, commit explanations, and changelog generation:

- **Local providers**: **Ollama** (`ollama`, `http://localhost:11434`), **LM Studio** (`lm_studio`, `http://localhost:1234/v1`)
- **Cloud providers**: **OpenAI** (`open_ai`, `https://api.openai.com/v1`), **Anthropic Claude** (`anthropic`, `https://api.anthropic.com`), **GitHub Copilot CLI** (`github_copilot`, see the [GitHub Copilot CLI guide](github-copilot-cli.md)), **Google Gemini** (`google_gemini`, `https://generativelanguage.googleapis.com`), **DeepSeek** (`deepseek`, `https://api.deepseek.com`), and **Z.AI** (`zai`, `https://api.z.ai/api/paas/v4` or `https://api.z.ai/api/coding/paas/v4`)

Open **Settings → AI Features** to configure API keys, select models, test provider connectivity, and customize per-task routing.

---

## DeepSeek

Gitduda connects to DeepSeek through its OpenAI-compatible API (`deepseek` / `AiProviderType::Deepseek`).

### 1. Create an API key

1. Sign in to [platform.deepseek.com](https://platform.deepseek.com).
2. Open **API Keys** and create a new secret key.
3. In Gitduda, open **Settings → AI Features**, paste the key into **DeepSeek API Key**, and click **Save**.

### 2. Endpoint and models

| Setting | Value |
| :--- | :--- |
| Default endpoint | `https://api.deepseek.com` |
| Default model | `deepseek-flash` |
| Suggested presets | `deepseek-flash`, `deepseek-v4-pro` |
| Keyring account | `api-key:deepseek` (service `gitduda-ai`) |

- Click **Test** to verify the key and fetch the live model list from `/models` (results prioritize `deepseek-flash` and `deepseek-v4-pro`).
- Under **DeepSeek Model**, choose a model from the dropdown or enter any model ID manually in the custom model input and click **Save**. Leaving the dropdown on **Default** uses `deepseek-flash`.

---

## Z.AI

Gitduda connects to Z.AI through its OpenAI-compatible API (`zai` / `AiProviderType::Zai`) and supports two distinct billing modes (`ZaiBillingMode`).

### 1. Billing modes (`Standard` vs `Coding Plan`)

Z.AI issues separate keys and endpoints depending on your plan. Choose the matching option in **Settings → AI Features → Z.AI Billing Mode**:

| UI Label | `ZaiBillingMode` | Default Endpoint | Key Type | Keyring Account |
| :--- | :--- | :--- | :--- | :--- |
| **Pay-per-token** (default) | `standard` (`Standard`) | `https://api.z.ai/api/paas/v4` | Standard API Key | `api-key:zai:standard` |
| **Coding Plan** | `coding_plan` (`CodingPlan`) | `https://api.z.ai/api/coding/paas/v4` | Personal or Team Coding Plan Key | `api-key:zai:coding_plan` |

> [!IMPORTANT]
> **Compatible keys**: If you use a third-party or compatible key, select the **Z.AI Billing Mode** that matches the endpoint your key is authorized for (`Pay-per-token` for `/api/paas/v4` or `Coding Plan` for `/api/coding/paas/v4`). Using a key with the wrong mode fails authentication with HTTP 401/403 (`invalid API key or key incompatible with the selected Z.AI billing mode (Standard vs Coding Plan)`).

### 2. Create an API key and isolate keys per mode

1. Sign in to [z.ai](https://z.ai) and open **API Key Management**.
2. Create either a **Standard API Key** (pay-per-token) or a **Coding Plan Key** (Personal/Team Coding Plan), depending on your subscription.
3. In Gitduda, open **Settings → AI Features**, select the corresponding **Z.AI Billing Mode** (**Pay-per-token** or **Coding Plan**), paste the key into **Z.AI API Key**, and click **Save**.

Gitduda stores keys for `Standard` (`api-key:zai:standard`) and `CodingPlan` (`api-key:zai:coding_plan`) in **separate OS keyring accounts**. Switching **Z.AI Billing Mode**:

- Updates the active endpoint between `https://api.z.ai/api/paas/v4` and `https://api.z.ai/api/coding/paas/v4` (unless a custom non-default endpoint is configured).
- Clears any unsaved API key text in the Settings input field.
- Reloads only the key stored for the newly selected mode — it never reuses the key from the other mode.

### 3. Models

- **Default model**: `glm-4.5` (`glm-` models are prioritized when listing `/models`, and `glm-4.5` is offered as a suggested preset before probing).
- Under **Z.AI Model**, pick a fetched/suggested model from the dropdown or enter a custom model ID manually and click **Save**.

---

## Security & Network Guardrails

### OS keyring storage (never plaintext config)

- All provider API keys are stored in your operating system's keyring under the `gitduda-ai` service and are **never** written to `ai_config.json`.
- Click **Remove** next to any configured provider key in **Settings → AI Features** to delete that key from the OS keyring (for Z.AI, this deletes only the key for the currently selected billing mode).
- HTTP errors (such as `401`/`403` authentication failures, `402` insufficient balance/billing issues, or `429` quota/rate limits) are sanitized so API keys and `Bearer` tokens are replaced with `[REDACTED]` before reaching the UI or logs.

### Offline Mode and Remote Allowlist

DeepSeek and Z.AI are cloud providers (`is_local = false`), so both respect Gitduda's network guardrails in **Settings → Security**:

- **Offline Mode**: Blocks all outbound reachability probes and AI requests to cloud providers (including DeepSeek and Z.AI) in both the frontend gate and the Rust backend. Local providers (**Ollama** and **LM Studio**) keep working.
- **Remote Allowlist**: When populated, outbound AI requests are blocked unless the provider's host is explicitly listed. Add `api.deepseek.com` to allow DeepSeek and `api.z.ai` to allow Z.AI (both `Pay-per-token` and `Coding Plan` endpoints share the `api.z.ai` host).
