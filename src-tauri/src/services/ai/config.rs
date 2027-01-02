//! AI provider configuration management

use super::AiProviderType;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

const CONFIG_FILE: &str = "ai_config.json";

/// OS keyring service under which provider API keys are stored.
pub const AI_KEYRING_SERVICE: &str = "gitduda-ai";

/// Secret storage for provider API keys. The production implementation is the
/// OS keyring; tests substitute an in-memory store.
pub trait SecretStore: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// [`SecretStore`] backed by the same OS keyring helpers as integration tokens.
pub struct KeyringSecretStore;

impl SecretStore for KeyringSecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        crate::commands::credentials::read_keyring_token(AI_KEYRING_SERVICE, account)
            .map_err(|e| e.to_string())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        crate::commands::credentials::write_keyring_token(AI_KEYRING_SERVICE, account, secret)
            .map_err(|e| e.to_string())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        crate::commands::credentials::remove_keyring_token(AI_KEYRING_SERVICE, account)
            .map_err(|e| e.to_string())
    }
}

/// Z.AI API billing mode determining default endpoint and keyring account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZaiBillingMode {
    #[default]
    Standard,
    CodingPlan,
}

impl ZaiBillingMode {
    /// Default API base URL for this Z.AI billing mode.
    pub fn endpoint(&self) -> &'static str {
        match self {
            Self::Standard => "https://api.z.ai/api/paas/v4",
            Self::CodingPlan => "https://api.z.ai/api/coding/paas/v4",
        }
    }

    /// Keyring account suffix distinguishing API keys across Z.AI billing modes.
    pub fn keyring_suffix(&self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::CodingPlan => "coding_plan",
        }
    }
}

/// Keyring account name holding the API key of `provider`.
pub fn api_key_account(provider: AiProviderType) -> String {
    api_key_account_for(provider, None)
}

/// Keyring account name holding the API key of `provider` for an optional
/// Z.AI billing mode.
pub fn api_key_account_for(
    provider: AiProviderType,
    billing_mode: Option<ZaiBillingMode>,
) -> String {
    let name = serde_json::to_value(provider)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    match provider {
        AiProviderType::Zai => format!(
            "api-key:{name}:{}",
            billing_mode.unwrap_or_default().keyring_suffix()
        ),
        _ => format!("api-key:{name}"),
    }
}

/// Why loading the configuration failed. A secret failure carries the parsed
/// configuration so callers can retain non-secret settings; saving remains
/// blocked so a legacy plaintext key cannot be destroyed.
#[derive(Debug)]
pub enum ConfigLoadError {
    Parse(String),
    Secret {
        message: String,
        config: Box<AiConfig>,
    },
}

impl std::fmt::Display for ConfigLoadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Parse(m) => f.write_str(m),
            Self::Secret { message, .. } => f.write_str(message),
        }
    }
}

/// Reasoning effort level for AI providers that support configurable thinking budgets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

/// Settings for a single provider
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSettings {
    /// Whether this provider is enabled
    #[serde(default)]
    pub enabled: bool,

    /// Custom endpoint URL (if not using default)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,

    /// Selected model for this provider
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    /// Reasoning effort level for this provider
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<AiReasoningEffort>,

    /// Context window tier for this provider (GitHub Copilot CLI only)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tier: Option<String>,

    /// Optional custom Copilot CLI executable path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,

    /// Billing mode for Z.AI (`standard` vs `coding_plan`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<ZaiBillingMode>,

    /// API key for this provider. Held in memory only: it is persisted in the
    /// OS keyring, never serialized. It is still deserialized so that keys
    /// written to `ai_config.json` by older versions can be migrated.
    #[serde(default, skip_serializing)]
    pub api_key: Option<String>,
}

/// Task tiers for per-feature AI model routing
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTaskTier {
    /// Commit messages, branch naming, reflog matching
    FastText,
    /// Staged analysis (vibe check), conflict explanation, PR descriptions, changelogs
    CodeReview,
    /// Conflict resolution, commit splitting, history recomposition
    ReasoningMerge,
}

impl AiTaskTier {
    pub fn all() -> Vec<AiTaskTier> {
        vec![
            AiTaskTier::FastText,
            AiTaskTier::CodeReview,
            AiTaskTier::ReasoningMerge,
        ]
    }
}

/// Provider and optional model override for a specific task tier
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTaskRoute {
    pub provider: AiProviderType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<AiReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tier: Option<String>,
}

/// Policy applied to secrets detected in prompts sent to non-local AI providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiSecretGuardMode {
    #[default]
    Redact,
    Block,
    Off,
}

/// Stable identifiers for all configurable AI system prompts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiPromptKey {
    CommitMessage,
    StashMessage,
    BranchName,
    CommitSplit,
    Recompose,
    HunkSplit,
    FixupTarget,
    VibeCheck,
    BranchReview,
    CommentResolution,
    PrDescription,
    Changelog,
    ConflictResolution,
    ConflictExplain,
    CiFailureExplain,
    ReflogMatch,
    Explain,
    McpExplainCommit,
}

impl AiPromptKey {
    /// All 18 prompt keys in display order.
    pub const ALL: [AiPromptKey; 18] = [
        AiPromptKey::CommitMessage,
        AiPromptKey::StashMessage,
        AiPromptKey::BranchName,
        AiPromptKey::CommitSplit,
        AiPromptKey::Recompose,
        AiPromptKey::HunkSplit,
        AiPromptKey::FixupTarget,
        AiPromptKey::VibeCheck,
        AiPromptKey::BranchReview,
        AiPromptKey::CommentResolution,
        AiPromptKey::PrDescription,
        AiPromptKey::Changelog,
        AiPromptKey::ConflictResolution,
        AiPromptKey::ConflictExplain,
        AiPromptKey::CiFailureExplain,
        AiPromptKey::ReflogMatch,
        AiPromptKey::Explain,
        AiPromptKey::McpExplainCommit,
    ];
}

/// Logical category grouping for configurable AI prompts in Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiPromptCategory {
    CommitsStaging,
    ReviewPrRelease,
    ConflictsDiagnosticsExplain,
}

/// Complete AI configuration
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    /// Currently active provider
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_provider: Option<AiProviderType>,

    /// Per-provider settings
    #[serde(default)]
    pub providers: HashMap<AiProviderType, ProviderSettings>,

    /// Per-task tier routing overrides
    #[serde(default)]
    pub task_routes: HashMap<AiTaskTier, AiTaskRoute>,

    /// Optional user-defined instructions appended when generating commit messages
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_prompt: Option<String>,

    /// Per-feature customized prompt instructions
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub prompts: HashMap<AiPromptKey, String>,

    /// DLP policy applied to prompts sent to non-local AI providers.
    #[serde(default)]
    pub secret_guard_mode: AiSecretGuardMode,

    /// Provider-specific keyring read failures. This is runtime state only;
    /// non-secret AI settings remain usable when one provider's key is unreadable.
    #[serde(skip)]
    pub key_errors: HashMap<AiProviderType, String>,
}

impl AiConfig {
    /// Load configuration from disk, with API keys resolved from the OS keyring
    pub fn load(config_dir: &Path) -> Result<Self, String> {
        Self::load_with(config_dir, &KeyringSecretStore).map_err(|e| e.to_string())
    }

    /// Load configuration, migrating legacy plaintext API keys into `store`.
    ///
    /// The file is rewritten without keys only after every legacy key has been
    /// stored. A read failure is recorded per provider so unrelated settings
    /// remain available; a failed migration still leaves the file untouched.
    pub fn load_with(config_dir: &Path, store: &dyn SecretStore) -> Result<Self, ConfigLoadError> {
        let config_path = config_dir.join(CONFIG_FILE);

        if !config_path.exists() {
            return Ok(Self::default());
        }

        let contents = std::fs::read_to_string(&config_path)
            .map_err(|e| ConfigLoadError::Parse(format!("Failed to read AI config: {}", e)))?;

        let mut config: Self = serde_json::from_str(&contents)
            .map_err(|e| ConfigLoadError::Parse(format!("Failed to parse AI config: {}", e)))?;

        config.sync_legacy_commit_prompt();

        let mut migrated = false;
        let mut migration_error = None;
        for (provider, settings) in config.providers.iter_mut() {
            if !provider.requires_api_key() {
                if settings.api_key.take().is_some() {
                    // This provider cannot use API keys. Drop any legacy value
                    // and scrub it from the file without requiring a keyring.
                    migrated = true;
                }
                continue;
            }

            let account = api_key_account_for(*provider, settings.billing_mode);
            match settings.api_key.take().filter(|k| !k.is_empty()) {
                Some(legacy) => {
                    if let Err(e) = store.set(&account, &legacy) {
                        settings.api_key = Some(legacy);
                        migration_error = Some(format!(
                            "Failed to move the {} API key into the OS keyring: {}. \
                             ai_config.json was left unchanged.",
                            account, e
                        ));
                        break;
                    }
                    settings.api_key = Some(legacy);
                    migrated = true;
                }
                None => match store.get(&account) {
                    Ok(api_key) => settings.api_key = api_key,
                    Err(e) => {
                        config.key_errors.insert(
                            *provider,
                            format!(
                                "Failed to read the {} API key from the OS keyring: {}",
                                account, e
                            ),
                        );
                        settings.api_key = None;
                    }
                },
            }
        }

        if let Some(message) = migration_error {
            return Err(ConfigLoadError::Secret {
                message,
                config: Box::new(config),
            });
        }

        if migrated {
            if let Err(message) = config.save(config_dir) {
                return Err(ConfigLoadError::Secret {
                    message,
                    config: Box::new(config),
                });
            }
        }

        Ok(config)
    }

    /// Mirror legacy `commit_prompt` into `prompts[CommitMessage]` when unset.
    pub fn sync_legacy_commit_prompt(&mut self) {
        if !self.prompts.contains_key(&AiPromptKey::CommitMessage) {
            if let Some(legacy) = self
                .commit_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                self.prompts
                    .insert(AiPromptKey::CommitMessage, legacy.to_string());
            }
        }
    }

    /// Save configuration to disk. API keys are never written.
    pub fn save(&self, config_dir: &Path) -> Result<(), String> {
        // Ensure config directory exists
        std::fs::create_dir_all(config_dir)
            .map_err(|e| format!("Failed to create config dir: {}", e))?;

        let config_path = config_dir.join(CONFIG_FILE);

        let contents = serde_json::to_string_pretty(self)
            .map_err(|e| format!("Failed to serialize AI config: {}", e))?;

        // Write-then-rename so a crash cannot leave a truncated config.
        let tmp_path = config_dir.join(format!("{}.tmp", CONFIG_FILE));
        std::fs::write(&tmp_path, contents)
            .map_err(|e| format!("Failed to write AI config: {}", e))?;
        std::fs::rename(&tmp_path, &config_path)
            .map_err(|e| format!("Failed to write AI config: {}", e))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_config_save_and_load() {
        let temp_dir = TempDir::new().unwrap();
        let config_dir = temp_dir.path();

        let mut config = AiConfig {
            active_provider: Some(AiProviderType::Ollama),
            ..Default::default()
        };
        config.providers.insert(
            AiProviderType::Ollama,
            ProviderSettings {
                enabled: true,
                model: Some("llama3.2".to_string()),
                ..Default::default()
            },
        );

        // Save
        config.save(config_dir).unwrap();

        // Load
        let loaded = AiConfig::load(config_dir).unwrap();

        assert_eq!(loaded.active_provider, Some(AiProviderType::Ollama));
        assert!(loaded.providers.contains_key(&AiProviderType::Ollama));
    }

    #[test]
    fn test_config_load_nonexistent() {
        let temp_dir = TempDir::new().unwrap();
        let config = AiConfig::load(temp_dir.path()).unwrap();
        assert!(config.active_provider.is_none());
        assert!(config.task_routes.is_empty());
        assert_eq!(config.secret_guard_mode, AiSecretGuardMode::Redact);
    }

    #[test]
    fn test_secret_guard_mode_default_and_round_trip() {
        let temp_dir = TempDir::new().unwrap();
        let config_dir = temp_dir.path();

        // Legacy ai_config.json without secretGuardMode defaults to Redact
        std::fs::write(
            config_dir.join(CONFIG_FILE),
            r#"{"activeProvider":"ollama"}"#,
        )
        .unwrap();
        let legacy = AiConfig::load(config_dir).unwrap();
        assert_eq!(legacy.secret_guard_mode, AiSecretGuardMode::Redact);

        for (mode, expected_json) in [
            (AiSecretGuardMode::Redact, "\"redact\""),
            (AiSecretGuardMode::Block, "\"block\""),
            (AiSecretGuardMode::Off, "\"off\""),
        ] {
            assert_eq!(serde_json::to_string(&mode).unwrap(), expected_json);
            let config = AiConfig {
                secret_guard_mode: mode,
                ..Default::default()
            };
            config.save(config_dir).unwrap();
            let loaded = AiConfig::load(config_dir).unwrap();
            assert_eq!(loaded.secret_guard_mode, mode);
        }
    }

    #[test]
    fn test_task_tier_serialization_and_task_routes_persistence() {
        let temp_dir = TempDir::new().unwrap();
        let config_dir = temp_dir.path();

        assert_eq!(
            serde_json::to_string(&AiTaskTier::FastText).unwrap(),
            "\"fast_text\""
        );
        assert_eq!(
            serde_json::to_string(&AiTaskTier::CodeReview).unwrap(),
            "\"code_review\""
        );
        assert_eq!(
            serde_json::to_string(&AiTaskTier::ReasoningMerge).unwrap(),
            "\"reasoning_merge\""
        );

        let mut config = AiConfig::default();
        config.task_routes.insert(
            AiTaskTier::FastText,
            AiTaskRoute {
                provider: AiProviderType::Ollama,
                model: None,
                reasoning_effort: None,
                context_tier: None,
            },
        );
        config.task_routes.insert(
            AiTaskTier::ReasoningMerge,
            AiTaskRoute {
                provider: AiProviderType::Anthropic,
                model: Some("claude-sonnet-4-5".to_string()),
                reasoning_effort: None,
                context_tier: None,
            },
        );

        config.save(config_dir).unwrap();
        let loaded = AiConfig::load(config_dir).unwrap();
        assert_eq!(loaded.task_routes.len(), 2);
        assert_eq!(
            loaded.task_routes.get(&AiTaskTier::FastText),
            Some(&AiTaskRoute {
                provider: AiProviderType::Ollama,
                model: None,
                reasoning_effort: None,
                context_tier: None,
            })
        );
        assert_eq!(
            loaded.task_routes.get(&AiTaskTier::ReasoningMerge),
            Some(&AiTaskRoute {
                provider: AiProviderType::Anthropic,
                model: Some("claude-sonnet-4-5".to_string()),
                reasoning_effort: None,
                context_tier: None,
            })
        );

        // Backwards compatibility with older config files missing `taskRoutes`
        let legacy_json = r#"{"activeProvider":"ollama","providers":{}}"#;
        let legacy: AiConfig = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(legacy.active_provider, Some(AiProviderType::Ollama));
        assert!(legacy.task_routes.is_empty());
    }

    #[test]
    fn test_reasoning_effort_and_context_tier_backwards_compat_and_roundtrip() {
        let variants = [
            (AiReasoningEffort::None, "\"none\""),
            (AiReasoningEffort::Minimal, "\"minimal\""),
            (AiReasoningEffort::Low, "\"low\""),
            (AiReasoningEffort::Medium, "\"medium\""),
            (AiReasoningEffort::High, "\"high\""),
            (AiReasoningEffort::Xhigh, "\"xhigh\""),
            (AiReasoningEffort::Max, "\"max\""),
        ];
        for (variant, expected_json) in variants {
            assert_eq!(serde_json::to_string(&variant).unwrap(), expected_json);
            let parsed: AiReasoningEffort = serde_json::from_str(expected_json).unwrap();
            assert_eq!(parsed, variant);
        }

        // Legacy JSON without reasoningEffort or contextTier deserializes cleanly
        let legacy_json = r#"{
            "activeProvider": "github_copilot",
            "providers": {
                "github_copilot": { "enabled": true, "model": "gpt-5" }
            },
            "taskRoutes": {
                "code_review": { "provider": "github_copilot", "model": "claude-sonnet-4.6" }
            }
        }"#;
        let legacy: AiConfig = serde_json::from_str(legacy_json).unwrap();
        let copilot = &legacy.providers[&AiProviderType::GithubCopilot];
        assert_eq!(copilot.reasoning_effort, None);
        assert_eq!(copilot.context_tier, None);
        let route = &legacy.task_routes[&AiTaskTier::CodeReview];
        assert_eq!(route.reasoning_effort, None);
        assert_eq!(route.context_tier, None);

        // Round-trip serialization omits None fields and preserves populated ones
        let temp_dir = TempDir::new().unwrap();
        let mut config = AiConfig::default();
        config.providers.insert(
            AiProviderType::GithubCopilot,
            ProviderSettings {
                enabled: true,
                model: Some("gpt-5".to_string()),
                reasoning_effort: Some(AiReasoningEffort::Xhigh),
                context_tier: Some("1m".to_string()),
                ..Default::default()
            },
        );
        config.task_routes.insert(
            AiTaskTier::ReasoningMerge,
            AiTaskRoute {
                provider: AiProviderType::GithubCopilot,
                model: None,
                reasoning_effort: Some(AiReasoningEffort::High),
                context_tier: Some("200k".to_string()),
            },
        );
        config.task_routes.insert(
            AiTaskTier::FastText,
            AiTaskRoute {
                provider: AiProviderType::Ollama,
                model: Some("llama3.2".to_string()),
                reasoning_effort: None,
                context_tier: None,
            },
        );
        config.save(temp_dir.path()).unwrap();

        let raw = std::fs::read_to_string(temp_dir.path().join(CONFIG_FILE)).unwrap();
        assert!(raw.contains("\"reasoningEffort\": \"xhigh\""));
        assert!(raw.contains("\"contextTier\": \"1m\""));

        let loaded = AiConfig::load(temp_dir.path()).unwrap();
        let loaded_copilot = &loaded.providers[&AiProviderType::GithubCopilot];
        assert_eq!(
            loaded_copilot.reasoning_effort,
            Some(AiReasoningEffort::Xhigh)
        );
        assert_eq!(loaded_copilot.context_tier.as_deref(), Some("1m"));
        assert_eq!(
            loaded.task_routes.get(&AiTaskTier::ReasoningMerge),
            Some(&AiTaskRoute {
                provider: AiProviderType::GithubCopilot,
                model: None,
                reasoning_effort: Some(AiReasoningEffort::High),
                context_tier: Some("200k".to_string()),
            })
        );
    }

    use std::sync::Mutex;

    #[derive(Default)]
    pub(crate) struct MemorySecretStore {
        pub secrets: Mutex<HashMap<String, String>>,
        pub fail: std::sync::atomic::AtomicBool,
    }

    impl MemorySecretStore {
        fn check(&self) -> Result<(), String> {
            if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
                Err("keyring unavailable".to_string())
            } else {
                Ok(())
            }
        }
    }

    impl SecretStore for MemorySecretStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            self.check()?;
            Ok(self.secrets.lock().unwrap().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            self.check()?;
            self.secrets
                .lock()
                .unwrap()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.check()?;
            self.secrets.lock().unwrap().remove(account);
            Ok(())
        }
    }

    const LEGACY_JSON: &str = r#"{"activeProvider":"open_ai","providers":{"open_ai":{"enabled":true,"model":"gpt","apiKey":"sk-legacy"}}}"#;

    #[test]
    fn test_save_never_serializes_api_key() {
        let dir = TempDir::new().unwrap();
        let mut config = AiConfig::default();
        config.providers.insert(
            AiProviderType::OpenAi,
            ProviderSettings {
                enabled: true,
                api_key: Some("sk-secret".to_string()),
                ..Default::default()
            },
        );
        config.save(dir.path()).unwrap();
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("sk-secret"));
        assert!(!raw.to_lowercase().contains("apikey"));
    }

    #[test]
    fn test_legacy_key_migrates_to_store_and_is_scrubbed_from_disk() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join(CONFIG_FILE), LEGACY_JSON).unwrap();
        let store = MemorySecretStore::default();

        let loaded = AiConfig::load_with(dir.path(), &store).unwrap();

        let settings = &loaded.providers[&AiProviderType::OpenAi];
        assert_eq!(settings.api_key.as_deref(), Some("sk-legacy"));
        assert_eq!(settings.model.as_deref(), Some("gpt"));
        assert_eq!(
            store
                .secrets
                .lock()
                .unwrap()
                .get("api-key:open_ai")
                .map(String::as_str),
            Some("sk-legacy")
        );
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("sk-legacy"));

        // A second load reads the key back from the store.
        let again = AiConfig::load_with(dir.path(), &store).unwrap();
        assert_eq!(
            again.providers[&AiProviderType::OpenAi].api_key.as_deref(),
            Some("sk-legacy")
        );
    }

    #[test]
    fn test_failed_migration_errors_and_keeps_legacy_file() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join(CONFIG_FILE), LEGACY_JSON).unwrap();
        let store = MemorySecretStore::default();
        store.fail.store(true, std::sync::atomic::Ordering::SeqCst);

        let err = AiConfig::load_with(dir.path(), &store).unwrap_err();

        assert!(matches!(err, ConfigLoadError::Secret { .. }));
        assert!(err.to_string().contains("keyring unavailable"));
        let ConfigLoadError::Secret { config, .. } = err else {
            unreachable!();
        };
        assert_eq!(
            config.active_provider,
            Some(AiProviderType::OpenAi),
            "the loaded provider selection remains available"
        );
        assert_eq!(
            config.providers[&AiProviderType::OpenAi].api_key.as_deref(),
            Some("sk-legacy")
        );
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(raw.contains("sk-legacy"));
    }

    #[test]
    fn test_keyring_read_failure_is_recorded_per_provider() {
        let dir = TempDir::new().unwrap();
        std::fs::write(
            dir.path().join(CONFIG_FILE),
            r#"{"activeProvider":"ollama","providers":{"ollama":{"enabled":true,"model":"llama3.2"},"open_ai":{"enabled":false}}}"#,
        )
        .unwrap();
        let store = MemorySecretStore::default();
        store.fail.store(true, std::sync::atomic::Ordering::SeqCst);

        let config = AiConfig::load_with(dir.path(), &store).unwrap();
        assert_eq!(config.active_provider, Some(AiProviderType::Ollama));
        assert_eq!(
            config.providers[&AiProviderType::Ollama].model.as_deref(),
            Some("llama3.2")
        );
        assert!(config.providers[&AiProviderType::OpenAi].api_key.is_none());
        assert!(config
            .key_errors
            .get(&AiProviderType::OpenAi)
            .unwrap()
            .contains("keyring unavailable"));
        assert!(!config.key_errors.contains_key(&AiProviderType::Ollama));
    }

    #[test]
    fn keyless_provider_drops_legacy_key_without_using_keyring() {
        let dir = TempDir::new().unwrap();
        std::fs::write(
            dir.path().join(CONFIG_FILE),
            r#"{"activeProvider":"ollama","providers":{"ollama":{"enabled":true,"model":"llama3.2","apiKey":"unused"}}}"#,
        )
        .unwrap();
        let store = MemorySecretStore::default();
        store.fail.store(true, std::sync::atomic::Ordering::SeqCst);

        let config = AiConfig::load_with(dir.path(), &store).unwrap();

        assert_eq!(config.active_provider, Some(AiProviderType::Ollama));
        assert_eq!(
            config.providers[&AiProviderType::Ollama].model.as_deref(),
            Some("llama3.2")
        );
        assert!(config.providers[&AiProviderType::Ollama].api_key.is_none());
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("unused"));
        assert!(!raw.to_lowercase().contains("apikey"));
    }

    #[test]
    fn github_copilot_drops_legacy_key_without_using_keyring() {
        let dir = TempDir::new().unwrap();
        std::fs::write(
            dir.path().join(CONFIG_FILE),
            r#"{"activeProvider":"github_copilot","providers":{"github_copilot":{"enabled":true,"apiKey":"legacy-copilot-token"}}}"#,
        )
        .unwrap();
        let store = MemorySecretStore::default();
        store.fail.store(true, std::sync::atomic::Ordering::SeqCst);

        let config = AiConfig::load_with(dir.path(), &store).unwrap();

        assert_eq!(config.active_provider, Some(AiProviderType::GithubCopilot));
        assert!(config.providers[&AiProviderType::GithubCopilot]
            .api_key
            .is_none());
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("legacy-copilot-token"));
        assert!(!raw.to_lowercase().contains("apikey"));
    }

    #[test]
    fn test_parse_error_is_not_a_secret_error() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join(CONFIG_FILE), "{not json").unwrap();
        let err = AiConfig::load_with(dir.path(), &MemorySecretStore::default()).unwrap_err();
        assert!(matches!(err, ConfigLoadError::Parse(_)));
    }

    #[test]
    fn test_zai_billing_mode_endpoints_and_keyring_accounts() {
        assert_eq!(ZaiBillingMode::default(), ZaiBillingMode::Standard);
        assert_eq!(
            ZaiBillingMode::Standard.endpoint(),
            "https://api.z.ai/api/paas/v4"
        );
        assert_eq!(
            ZaiBillingMode::CodingPlan.endpoint(),
            "https://api.z.ai/api/coding/paas/v4"
        );
        assert_eq!(
            serde_json::to_string(&ZaiBillingMode::Standard).unwrap(),
            "\"standard\""
        );
        assert_eq!(
            serde_json::to_string(&ZaiBillingMode::CodingPlan).unwrap(),
            "\"coding_plan\""
        );

        assert_eq!(
            api_key_account_for(AiProviderType::Deepseek, None),
            "api-key:deepseek"
        );
        assert_eq!(
            api_key_account_for(AiProviderType::Zai, None),
            "api-key:zai:standard"
        );
        assert_eq!(
            api_key_account_for(AiProviderType::Zai, Some(ZaiBillingMode::Standard)),
            "api-key:zai:standard"
        );
        assert_eq!(
            api_key_account_for(AiProviderType::Zai, Some(ZaiBillingMode::CodingPlan)),
            "api-key:zai:coding_plan"
        );
    }

    #[test]
    fn test_deepseek_and_zai_save_never_serializes_api_key() {
        let dir = TempDir::new().unwrap();
        let mut config = AiConfig::default();
        config.providers.insert(
            AiProviderType::Deepseek,
            ProviderSettings {
                enabled: true,
                model: Some("deepseek-flash".to_string()),
                api_key: Some("sk-deepseek-secret".to_string()),
                ..Default::default()
            },
        );
        config.providers.insert(
            AiProviderType::Zai,
            ProviderSettings {
                enabled: false,
                model: Some("glm-5.3-flash".to_string()),
                billing_mode: Some(ZaiBillingMode::CodingPlan),
                api_key: Some("zai-coding-secret".to_string()),
                ..Default::default()
            },
        );

        config.save(dir.path()).unwrap();
        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(raw.contains("\"deepseek\""));
        assert!(raw.contains("\"zai\""));
        assert!(raw.contains("\"coding_plan\""));
        assert!(!raw.contains("sk-deepseek-secret"));
        assert!(!raw.contains("zai-coding-secret"));
        assert!(!raw.to_lowercase().contains("apikey"));
    }

    #[test]
    fn test_zai_billing_mode_keyring_isolation_and_migration() {
        let dir = TempDir::new().unwrap();
        let store = MemorySecretStore::default();
        store
            .set("api-key:zai:standard", "sk-zai-standard")
            .unwrap();

        let legacy_coding_json = r#"{"activeProvider":"zai","providers":{"zai":{"enabled":true,"billingMode":"coding_plan","apiKey":"sk-zai-coding-legacy"}}}"#;
        std::fs::write(dir.path().join(CONFIG_FILE), legacy_coding_json).unwrap();

        let loaded = AiConfig::load_with(dir.path(), &store).unwrap();
        let settings = &loaded.providers[&AiProviderType::Zai];
        assert_eq!(settings.billing_mode, Some(ZaiBillingMode::CodingPlan));
        assert_eq!(settings.api_key.as_deref(), Some("sk-zai-coding-legacy"));
        assert_eq!(
            store.get("api-key:zai:coding_plan").unwrap().as_deref(),
            Some("sk-zai-coding-legacy")
        );
        assert_eq!(
            store.get("api-key:zai:standard").unwrap().as_deref(),
            Some("sk-zai-standard")
        );

        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("sk-zai-coding-legacy"));
        assert!(!raw.to_lowercase().contains("apikey"));

        // Switching to standard reads the standard key without mixing keys.
        let standard_json = r#"{"activeProvider":"zai","providers":{"zai":{"enabled":true,"billingMode":"standard"}}}"#;
        std::fs::write(dir.path().join(CONFIG_FILE), standard_json).unwrap();
        let reloaded = AiConfig::load_with(dir.path(), &store).unwrap();
        assert_eq!(
            reloaded.providers[&AiProviderType::Zai].api_key.as_deref(),
            Some("sk-zai-standard")
        );
    }

    #[test]
    fn test_legacy_commit_prompt_mirrored_into_prompts_on_load() {
        let dir = TempDir::new().unwrap();
        let store = MemorySecretStore::default();
        let json = r#"{"commitPrompt":"  Always mention ticket ID  "}"#;
        std::fs::write(dir.path().join(CONFIG_FILE), json).unwrap();

        let loaded = AiConfig::load_with(dir.path(), &store).unwrap();
        assert_eq!(
            loaded
                .prompts
                .get(&AiPromptKey::CommitMessage)
                .map(String::as_str),
            Some("Always mention ticket ID")
        );
        assert_eq!(
            loaded.commit_prompt.as_deref(),
            Some("  Always mention ticket ID  ")
        );
    }

    #[test]
    fn test_prompts_map_takes_precedence_over_legacy_commit_prompt() {
        let dir = TempDir::new().unwrap();
        let store = MemorySecretStore::default();
        let json = r#"{"commitPrompt":"Legacy prompt","prompts":{"commit_message":"New prompt","changelog":"Short notes"}}"#;
        std::fs::write(dir.path().join(CONFIG_FILE), json).unwrap();

        let loaded = AiConfig::load_with(dir.path(), &store).unwrap();
        assert_eq!(
            loaded
                .prompts
                .get(&AiPromptKey::CommitMessage)
                .map(String::as_str),
            Some("New prompt")
        );
        assert_eq!(
            loaded
                .prompts
                .get(&AiPromptKey::Changelog)
                .map(String::as_str),
            Some("Short notes")
        );
    }

    #[test]
    fn test_empty_prompts_map_is_omitted_when_serialized() {
        let dir = TempDir::new().unwrap();
        let config = AiConfig::default();
        config.save(dir.path()).unwrap();

        let raw = std::fs::read_to_string(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(!raw.contains("\"prompts\""));
    }

    #[test]
    fn test_all_18_prompt_keys_serialize_as_snake_case() {
        let expected = [
            "commit_message",
            "stash_message",
            "branch_name",
            "commit_split",
            "recompose",
            "hunk_split",
            "fixup_target",
            "vibe_check",
            "branch_review",
            "comment_resolution",
            "pr_description",
            "changelog",
            "conflict_resolution",
            "conflict_explain",
            "ci_failure_explain",
            "reflog_match",
            "explain",
            "mcp_explain_commit",
        ];
        assert_eq!(AiPromptKey::ALL.len(), 18);
        for (key, name) in AiPromptKey::ALL.iter().zip(expected.iter()) {
            let serialized = serde_json::to_string(key).unwrap();
            assert_eq!(serialized, format!("\"{name}\""));
            let roundtrip: AiPromptKey = serde_json::from_str(&serialized).unwrap();
            assert_eq!(&roundtrip, key);
        }
    }
}
