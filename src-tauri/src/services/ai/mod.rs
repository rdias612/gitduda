//! AI Provider System for commit message generation
//!
//! This module provides a flexible, provider-based AI system that supports
//! multiple backends including local (Ollama, LM Studio) and cloud
//! (OpenAI, Anthropic) providers.

pub mod config;
pub mod ledger;
pub mod mcp;
pub mod mcp_client;
pub mod prompts;
pub mod providers;

use crate::services::cancellation::CancellationToken;
use crate::services::secret_redactor::{self, RedactionProfile, RedactionReport};
use async_trait::async_trait;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{mpsc, RwLock};

use config::{api_key_account_for, ConfigLoadError, KeyringSecretStore, SecretStore};
pub use config::{
    AiConfig, AiPromptCategory, AiPromptKey, AiReasoningEffort, AiSecretGuardMode, AiTaskRoute,
    AiTaskTier, ProviderSettings, ZaiBillingMode,
};
pub use ledger::{AiLedger, AiLedgerEntry, AiPrivacySummary, NewAiLedgerEntry};
pub use prompts::{
    compose_explain_prompt, compose_system_prompt, normalize_custom_prompt, prompt_spec,
    AiPromptInfo, DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS,
};
pub use providers::{
    AnthropicProvider, GeminiProvider, GithubCopilotProvider, OllamaProvider,
    OpenAiCompatibleProvider,
};

/// AI provider types supported by the system
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderType {
    Ollama,
    LmStudio,
    OpenAi,
    Anthropic,
    GithubCopilot,
    GoogleGemini,
    Deepseek,
    Zai,
}

impl AiProviderType {
    pub fn display_name(&self) -> &'static str {
        match self {
            AiProviderType::Ollama => "Ollama",
            AiProviderType::LmStudio => "LM Studio",
            AiProviderType::OpenAi => "OpenAI",
            AiProviderType::Anthropic => "Anthropic Claude",
            AiProviderType::GithubCopilot => "GitHub Copilot CLI",
            AiProviderType::GoogleGemini => "Google Gemini",
            AiProviderType::Deepseek => "DeepSeek",
            AiProviderType::Zai => "Z.AI",
        }
    }

    pub fn default_endpoint(&self) -> &'static str {
        match self {
            AiProviderType::Ollama => "http://localhost:11434",
            AiProviderType::LmStudio => "http://localhost:1234/v1",
            AiProviderType::OpenAi => "https://api.openai.com/v1",
            AiProviderType::Anthropic => "https://api.anthropic.com",
            AiProviderType::GithubCopilot => "https://api.githubcopilot.com",
            AiProviderType::GoogleGemini => "https://generativelanguage.googleapis.com",
            AiProviderType::Deepseek => "https://api.deepseek.com",
            AiProviderType::Zai => "https://api.z.ai/api/paas/v4",
        }
    }

    pub fn requires_api_key(&self) -> bool {
        match self {
            AiProviderType::Ollama | AiProviderType::LmStudio | AiProviderType::GithubCopilot => {
                false
            }
            AiProviderType::OpenAi
            | AiProviderType::Anthropic
            | AiProviderType::GoogleGemini
            | AiProviderType::Deepseek
            | AiProviderType::Zai => true,
        }
    }

    pub fn default_model(&self) -> &'static str {
        match self {
            AiProviderType::Ollama => "llama3.2",
            AiProviderType::LmStudio => "local-model",
            AiProviderType::OpenAi => "gpt-6-luna",
            AiProviderType::Anthropic => "claude-haiku-5-5",
            AiProviderType::GithubCopilot => "auto",
            AiProviderType::GoogleGemini => "gemini-4-hydrogen",
            AiProviderType::Deepseek => "deepseek-flash",
            AiProviderType::Zai => "glm-5.3-flash",
        }
    }

    pub fn all() -> Vec<AiProviderType> {
        vec![
            AiProviderType::Ollama,
            AiProviderType::LmStudio,
            AiProviderType::OpenAi,
            AiProviderType::Anthropic,
            AiProviderType::GithubCopilot,
            AiProviderType::GoogleGemini,
            AiProviderType::Deepseek,
            AiProviderType::Zai,
        ]
    }
}

/// Generated commit message result
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCommitMessage {
    pub summary: String,
    pub body: Option<String>,
}

/// AI-generated conflict resolution suggestion
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictResolutionSuggestion {
    pub resolved_content: String,
    pub explanation: String,
}

/// A selectable option value exposed by an ACP provider capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Model-specific capabilities reported by an ACP provider.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelCapabilities {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_levels: Vec<AcpConfigChoice>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub context_tiers: Vec<AcpConfigChoice>,
}

/// Snapshot of ACP capabilities discovered during probing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCapabilitiesSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_capabilities: HashMap<String, AcpModelCapabilities>,
}

/// Per-request execution options passed to [`AiProvider`] methods.
#[derive(Debug, Clone, Copy, Default)]
pub struct AiRequestOptions<'a> {
    pub model: Option<&'a str>,
    pub reasoning_effort: Option<AiReasoningEffort>,
    pub context_tier: Option<&'a str>,
    pub max_tokens: Option<u32>,
    pub cwd: Option<&'a std::path::Path>,
}

/// Information about an AI provider
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderInfo {
    pub provider_type: AiProviderType,
    pub name: String,
    pub available: bool,
    /// Whether `available` is an answer or a guess.
    ///
    /// Listing the providers must not itself be a network request: for an
    /// OpenAI-compatible cloud provider the reachability probe is an outbound
    /// models-list call, and Settings has to be able to enumerate providers in
    /// order to turn the cloud one OFF. So with offline mode on (or the host
    /// outside the allowlist) the probe is skipped and this is `false`,
    /// meaning "not probed" rather than "unavailable".
    pub probed: bool,
    pub requires_api_key: bool,
    pub has_api_key: bool,
    /// Set when API keys could not be read from or migrated to the OS keyring,
    /// so Settings can explain why a key is missing instead of showing nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_error: Option<String>,
    pub endpoint: String,
    pub models: Vec<String>,
    pub selected_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_reasoning_effort: Option<AiReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_context_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_capabilities: HashMap<String, AcpModelCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_status: Option<CliProviderStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<ZaiBillingMode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliAvailabilityState {
    NotInstalled,
    Unchecked,
    NeedsAuth,
    Authenticated,
    OfflineBlocked,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProviderStatus {
    pub state: CliAvailabilityState,
    pub resolved_path: Option<String>,
    pub account_label: Option<String>,
    pub message: Option<String>,
}

/// Why AI is unavailable, for the surfaces that have to explain it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUnavailable {
    /// Human-readable reason, naming the provider when one is at fault.
    pub reason: String,
    /// True when a provider is chosen in Settings but unreachable, rather than
    /// no provider being configured at all. A surface that hides its AI
    /// affordances when AI was never set up still shows them, disabled, here —
    /// they worked before and the user needs to know why they stopped.
    pub provider_selected: bool,
}

/// Privacy & routing badge metadata for displaying whether an AI feature runs
/// 100% locally or via a cloud provider.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPrivacyBadgeInfo {
    pub provider_type: AiProviderType,
    pub provider_name: String,
    pub model: String,
    pub is_local: bool,
    pub tier: Option<AiTaskTier>,
}

/// Trait for AI providers
#[async_trait]
pub trait AiProvider: Send + Sync {
    /// Get the provider type
    fn provider_type(&self) -> AiProviderType;

    /// Get the display name
    fn name(&self) -> &str;

    /// Check if the provider is available (e.g., service is running)
    async fn is_available(&self) -> bool;

    /// Test provider connectivity, returning a detailed error when the check fails.
    async fn test_connection(&self) -> Result<bool, String> {
        Ok(self.is_available().await)
    }

    /// List available models from the provider
    async fn list_models(&self) -> Result<Vec<String>, String>;

    /// Probe availability and available models in a single pass.
    async fn probe(&self) -> (bool, Vec<String>) {
        if self.is_available().await {
            (true, self.list_models().await.unwrap_or_default())
        } else {
            (false, Vec::new())
        }
    }

    /// Return cached or zero-I/O probe results without opening sockets or spawning processes.
    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        None
    }

    /// Return cached ACP capabilities without opening sockets or spawning processes.
    async fn cached_capabilities(&self) -> Option<AcpCapabilitiesSnapshot> {
        None
    }

    /// Return Copilot CLI availability metadata without requiring an API key.
    async fn cli_status(&self) -> Option<CliProviderStatus> {
        None
    }

    /// Clear short-lived provider probes.
    async fn invalidate_cache(&self) {}

    /// Generate a commit message from a diff
    async fn generate_commit_message(
        &self,
        diff: &str,
        model: Option<&str>,
    ) -> Result<GeneratedCommitMessage, String>;

    /// Generate free-form text from a system prompt and user prompt
    async fn generate_text(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
    ) -> Result<String, String>;

    /// Generate a commit message in the active repository directory.
    async fn generate_commit_message_in_dir(
        &self,
        diff: &str,
        model: Option<&str>,
        _cwd: Option<&std::path::Path>,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message(diff, model).await
    }

    /// Generate text in the active repository directory.
    async fn generate_text_in_dir(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
        _cwd: Option<&std::path::Path>,
    ) -> Result<String, String> {
        self.generate_text(system_prompt, user_prompt, model, max_tokens)
            .await
    }

    /// Generate a commit message with full request options.
    async fn generate_commit_message_with_options(
        &self,
        diff: &str,
        options: AiRequestOptions<'_>,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message_in_dir(diff, options.model, options.cwd)
            .await
    }

    /// Generate free-form text with full request options.
    async fn generate_text_with_options(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        options: AiRequestOptions<'_>,
    ) -> Result<String, String> {
        self.generate_text_in_dir(
            system_prompt,
            user_prompt,
            options.model,
            options.max_tokens,
            options.cwd,
        )
        .await
    }

    /// Generate free-form text as a stream of incremental text chunks with full
    /// request options and cooperative cancellation.
    ///
    /// The default implementation falls back to `generate_text_with_options`,
    /// racing it against `cancel_token.cancelled()` and emitting the complete
    /// response as a single chunk upon completion.
    async fn generate_text_stream_with_options(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        options: AiRequestOptions<'_>,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        if cancel_token.is_cancelled() {
            return Err(AI_CANCELLED_ERROR.to_string());
        }
        let result = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => {
                return Err(AI_CANCELLED_ERROR.to_string());
            }
            res = self.generate_text_with_options(system_prompt, user_prompt, options) => res,
        };
        match result {
            Ok(text) => {
                if !text.is_empty() {
                    let _ = chunk_tx.send(text.clone()).await;
                }
                Ok(text)
            }
            Err(err) => Err(err),
        }
    }
}

/// Standardized error message returned when an AI streaming operation is
/// cancelled by the user.
pub const AI_CANCELLED_ERROR: &str = "Cancelled by user";

/// The commit message generation prompt
pub const COMMIT_MESSAGE_PROMPT: &str = r#"Generate a concise git commit message for the following diff.
Use conventional commit format: type(scope): description
Types: feat, fix, docs, style, refactor, test, chore

Rules:
- Summary line should be 50 characters or less
- Use imperative mood ("add" not "added")
- Do not end summary with a period
- If the change is simple, just provide the summary
- Only add a body if the change needs explanation

Diff:
"#;

/// Commit message prompt configuration exposed to Settings UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCommitPromptInfo {
    pub prompt: String,
    pub default_prompt: String,
    pub is_custom: bool,
}

/// Maximum diff size, in BYTES, to send to the AI provider.
pub const MAX_DIFF_BYTES: usize = 12000;

/// Maximum conflict context size, in BYTES, to send to the AI provider.
pub const MAX_CONFLICT_CONTEXT_BYTES: usize = 16000;

/// Maximum commit text size, in BYTES, to send for changelog generation.
pub const MAX_CHANGELOG_BYTES: usize = 24000;

/// Generated changelog result
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedChangelog {
    pub content: String,
}

/// System prompt for AI-powered changelog generation
pub const CHANGELOG_PROMPT: &str = r#"Analyze the following git commits and generate structured release notes in Markdown.

Group changes into these sections (omit empty sections):
## Features
## Bug Fixes
## Performance
## Documentation
## Internal

Rules:
- Write from a user's perspective (what changed for them)
- Use past tense ("Added", "Fixed", "Improved")
- One bullet per logical change (merge related commits into a single bullet)
- Skip merge commits and trivial dependency bumps unless significant
- Include commit short hash in parentheses at end of each bullet, e.g. (abc1234)
- Keep each bullet to one concise sentence
- Do NOT include a title or version header — just the sections

Commits:
"#;

// ========================================================================
// Phase 3: "Local Bouncer" types and prompts
// ========================================================================

/// Risk level for staged changes analysis
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
}

/// Category of an analysis finding
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FindingCategory {
    Secret,
    Complexity,
    Quality,
}

/// Severity of an analysis finding
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Info,
    Warning,
    Error,
}

/// A single finding from staged changes analysis
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisFinding {
    pub category: FindingCategory,
    pub severity: Severity,
    pub message: String,
    pub file_path: Option<String>,
}

/// Result of analyzing staged changes
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedAnalysis {
    pub findings: Vec<AnalysisFinding>,
    pub summary: String,
    pub risk_level: RiskLevel,
    /// Whether the AI half of the check actually ran and parsed.
    ///
    /// `serde(default)`: this same struct is what the MODEL's JSON is parsed
    /// into, and the model does not report on its own liveness. Without the
    /// default a missing field would fail the parse and take the AI pass down
    /// with it — the very failure this field exists to report.
    ///
    /// The regex secret scan always runs; the AI pass can fail (provider
    /// stopped after the availability check, model missing, network down,
    /// unparseable response). Both failures used to be discarded, so a check
    /// that had done nothing but grep for secrets still reported "No issues
    /// found" — false assurance that a review had happened.
    #[serde(default)]
    pub ai_analysis_ran: bool,
    /// Why the AI pass did not run, when it did not.
    #[serde(default)]
    pub ai_error: Option<String>,
}

/// Generated PR description result
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedPrDescription {
    #[serde(default)]
    pub title: String,
    pub body: String,
}

/// A group of files that should be committed together
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitGroup {
    pub label: String,
    pub files: Vec<String>,
    pub suggested_message: String,
}

/// Suggestion for splitting staged changes into multiple commits
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSplitSuggestion {
    pub should_split: bool,
    pub groups: Vec<CommitGroup>,
    pub explanation: String,
}

/// System prompt for the Commit Composer: regroup a set of changes into a
/// clean series of commits.
pub const RECOMPOSE_PROMPT: &str = r#"You are reorganising a set of code changes into a clean series of git commits. The input lists every changed file and then the diff. Group the files into logically separate commits, ordered so that each commit builds on the previous ones (foundations first, then features that use them, then tests and docs). Return ONLY a JSON object (no markdown fences) with this structure:
{"shouldSplit": true, "groups": [{"label": "short description", "files": ["path1", "path2"], "suggestedMessage": "conventional commit message"}], "explanation": "one sentence on how the changes were grouped"}

Rules:
- Every listed file must appear in exactly one group; use the paths exactly as listed
- Use as few commits as make sense; a single cohesive change is one group
- suggestedMessage: a conventional commit subject line (type(scope): summary), under 72 characters
"#;

/// System prompt for pre-commit "vibe check"
pub const VIBE_CHECK_PROMPT: &str = r#"Analyze the following git diff for potential issues. Return ONLY a JSON object (no markdown fences) with this structure:
{"findings": [{"category": "secret|complexity|quality", "severity": "info|warning|error", "message": "description", "filePath": "path/to/file or null"}], "summary": "one-line summary", "riskLevel": "low|medium|high"}

Check for:
1. **Secrets**: Hardcoded API keys, tokens, passwords, connection strings, private keys
2. **Complexity**: Functions that grew very large, deeply nested logic, high cyclomatic complexity
3. **Quality**: Missing error handling, TODO/FIXME comments added, console.log/println left in

Rules:
- Be concise — one sentence per finding
- Only flag genuine issues, not false positives
- If no issues found, return empty findings array with riskLevel "low"
- filePath should be the file path from the diff header (a/path or b/path)

Diff:
"#;

/// System prompt for PR description generation
pub const PR_DESCRIPTION_PROMPT: &str = r#"Generate a pull request title and description based on the following commits and diff statistics. Return ONLY a JSON object (no markdown fences) with this structure:
{"title": "...", "body": "..."}

Field rules:
- title: Concise pull request title (maximum 72 characters, present tense, summarizing the overall purpose of the PR). If the provided PR Title is already specific (non-empty and not "Untitled PR" or "Untitled MR"), refine it or keep it coherent; if it is empty, "Untitled PR", or "Untitled MR", generate an appropriate title.
- body: Markdown description following this exact structure:
## Summary
2-3 sentences describing what this PR does and why.

## Changes
- Bulleted list of changes grouped by area (frontend, backend, tests, config)
- One bullet per logical change

## Test Plan
- What should be tested
- Any areas of risk

Rules for body:
- Focus on "what" and "why", not "how"
- Keep it concise — no more than 15 bullets total
- Use present tense ("Adds", "Fixes", "Updates")

PR Title: {title}

Commits and stats:
"#;

/// System prompt for tangled commit detection
pub const COMMIT_SPLIT_PROMPT: &str = r#"Analyze the following staged diff and determine if it contains multiple logically separate concerns that should be split into separate commits.

Return ONLY a JSON object (no markdown fences):
{"shouldSplit": true|false, "groups": [{"label": "short description", "files": ["path1", "path2"], "suggestedMessage": "conventional commit message"}], "explanation": "why splitting is recommended or why changes are cohesive"}

Rules:
- Only suggest splitting if there are genuinely separate concerns (e.g., a bug fix mixed with a refactor, or a feature addition mixed with test updates for unrelated code)
- Touching multiple files does NOT mean it should be split — related changes across files are normal
- If changes are cohesive, set shouldSplit to false with an empty groups array
- Each group's suggestedMessage should follow conventional commit format (feat:, fix:, refactor:, test:, docs:, chore:)
- File paths should match the paths in the diff headers

Diff:
"#;

/// System prompt for AI-powered conflict resolution
pub const CONFLICT_RESOLUTION_PROMPT: &str = r#"You are a merge conflict resolution assistant. You will be given the "ours" (current branch) and "theirs" (incoming branch) versions of a conflicting code section, optionally with a common ancestor "base" version and surrounding context.

Your task is to produce a single, correct, merged version that:
1. Preserves the intent of both changes when possible
2. Resolves any contradictions intelligently based on code context
3. Maintains correct syntax, indentation, and style consistent with the file

Respond with ONLY a JSON object (no markdown code fences) in this format:
{"resolvedContent": "the merged code here", "explanation": "brief explanation of how you resolved the conflict"}

Do NOT include conflict markers (<<<<<<, =======, >>>>>>>) in the resolved content."#;

// ========================================================================
// Phase 4: "Rebase Pilot" types and prompts
// ========================================================================

/// AI-generated conflict explanation
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictExplanation {
    pub explanation: String,
    pub ours_summary: String,
    pub theirs_summary: String,
}

/// Result of a predictive rebase preview
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebasePreview {
    pub total_commits: usize,
    pub clean_commits: usize,
    pub conflicting_commits: usize,
    pub conflicts: Vec<PredictedConflict>,
}

/// A predicted conflict from a ghost rebase
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PredictedConflict {
    pub file_path: String,
    pub commit_summary: String,
}

/// Result of matching a natural language query to a reflog entry
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogMatch {
    pub index: usize,
    pub description: String,
}

/// System prompt for conflict explanation
pub const CONFLICT_EXPLAIN_PROMPT: &str = r#"You are a git merge conflict analyst. Explain why this conflict occurred in plain language.

Return ONLY a JSON object (no markdown fences):
{"explanation": "plain language explanation of why the conflict exists", "oursSummary": "what the current branch changed", "theirsSummary": "what the incoming branch changed"}

Rules:
- Be concise — 1-2 sentences each
- Focus on the semantic intent, not line-by-line differences
- Use the branch names if provided
- Mention if the changes are compatible (can coexist) or contradictory

"#;

/// System prompt for reflog entry matching
pub const REFLOG_MATCH_PROMPT: &str = r#"Given the following git reflog entries and a user's natural language request, identify which reflog entry best matches their intent.

Return ONLY a JSON object (no markdown fences):
{"index": <reflog_index_number>, "description": "human-readable description of what resetting to this state will do"}

Rules:
- Match the user's intent to the closest reflog entry
- For time-based queries ("10 minutes ago"), match by timestamp
- For action-based queries ("before the rebase"), find the entry just before that action
- For count-based queries ("undo last 3 commits"), count back from HEAD
- The description should explain what will change in plain language

User request: {query}

Reflog:
"#;

/// Resolved provider, model, and execution options for a task tier.
struct ResolvedAiRoute<'a> {
    provider: &'a dyn AiProvider,
    provider_type: AiProviderType,
    model: Option<String>,
    reasoning_effort: Option<AiReasoningEffort>,
    context_tier: Option<String>,
}

/// Owned probe task for evaluating a provider without holding [`AiService`] locks.
pub(crate) struct ProviderProbeTask {
    provider_type: AiProviderType,
    provider: Arc<dyn AiProvider>,
    name: String,
    network_allowed: bool,
    should_live_probe: bool,
    requires_api_key: bool,
    has_api_key: bool,
    key_error: Option<String>,
    endpoint: String,
    selected_model: Option<String>,
    selected_reasoning_effort: Option<AiReasoningEffort>,
    selected_context_tier: Option<String>,
    executable_path: Option<String>,
    billing_mode: Option<ZaiBillingMode>,
}

impl ProviderProbeTask {
    async fn execute(self, allow_live_probe: bool) -> AiProviderInfo {
        let (probed, available, models) = if !self.network_allowed {
            (false, false, Vec::new())
        } else if allow_live_probe && self.should_live_probe {
            let (available, models) = self.provider.probe().await;
            (true, available, models)
        } else {
            match self.provider.cached_probe().await {
                Some((available, models)) => (true, available, models),
                None => (false, false, Vec::new()),
            }
        };

        let (default_model, model_capabilities) = if probed {
            match self.provider.cached_capabilities().await {
                Some(snapshot) => (snapshot.default_model, snapshot.model_capabilities),
                None => (None, HashMap::new()),
            }
        } else {
            (None, HashMap::new())
        };

        let cli_status = if self.provider_type == AiProviderType::GithubCopilot {
            let mut status = self.provider.cli_status().await;
            if !self.network_allowed {
                if let Some(status_value) = status.as_mut() {
                    if status_value.resolved_path.is_some() {
                        status_value.state = CliAvailabilityState::OfflineBlocked;
                        status_value.message = Some(
                            "Copilot CLI is installed, but offline mode or the remote allowlist blocks ACP."
                                .to_string(),
                        );
                    }
                }
            }
            status
        } else {
            None
        };

        AiProviderInfo {
            provider_type: self.provider_type,
            name: self.name,
            available,
            probed,
            requires_api_key: self.requires_api_key,
            has_api_key: self.has_api_key,
            key_error: self.key_error,
            endpoint: self.endpoint,
            models,
            selected_model: self.selected_model,
            selected_reasoning_effort: self.selected_reasoning_effort,
            selected_context_tier: self.selected_context_tier,
            default_model,
            model_capabilities,
            executable_path: self.executable_path,
            cli_status,
            billing_mode: self.billing_mode,
        }
    }
}

fn normalize_optional_string(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// AI Service managing providers and configuration
pub struct AiService {
    config_dir: PathBuf,
    config: AiConfig,
    /// OS keyring (or a test double) holding provider API keys
    secrets: std::sync::Arc<dyn SecretStore>,
    /// Set when API keys could not be loaded or migrated; saving is refused so
    /// a legacy plaintext key still on disk is not overwritten and lost. The
    /// parsed non-secret settings remain in `config` for the UI.
    secret_error: Option<String>,
    providers: HashMap<AiProviderType, Arc<dyn AiProvider>>,
    /// Bounded ring-buffer ledger of AI activity for privacy transparency
    ledger: std::sync::Mutex<AiLedger>,
}

impl AiService {
    /// Create a new AI service
    pub fn new(config_dir: PathBuf) -> Self {
        Self::new_with_store(config_dir, std::sync::Arc::new(KeyringSecretStore))
    }

    /// Create a new AI service with an explicit secret store
    pub fn new_with_store(config_dir: PathBuf, secrets: std::sync::Arc<dyn SecretStore>) -> Self {
        let (config, secret_error) = match AiConfig::load_with(&config_dir, secrets.as_ref()) {
            Ok(config) => (config, None),
            Err(ConfigLoadError::Secret { message, config }) => {
                tracing::error!("AI API keys unavailable: {}", message);
                (*config, Some(message))
            }
            Err(ConfigLoadError::Parse(_)) => (AiConfig::default(), None),
        };

        let mut service = Self {
            config_dir,
            config,
            secrets,
            secret_error,
            providers: HashMap::new(),
            ledger: std::sync::Mutex::new(AiLedger::new()),
        };

        // Initialize providers
        service.init_providers();

        service
    }

    /// Build a single provider instance from current settings.
    fn build_provider(&self, provider_type: AiProviderType) -> Arc<dyn AiProvider> {
        let settings = self
            .config
            .providers
            .get(&provider_type)
            .cloned()
            .unwrap_or_default();
        let endpoint = self.endpoint_for(provider_type);

        match provider_type {
            AiProviderType::Ollama => Arc::new(OllamaProvider::new(endpoint)),
            AiProviderType::LmStudio => Arc::new(OpenAiCompatibleProvider::new(
                AiProviderType::LmStudio,
                "LM Studio".to_string(),
                endpoint,
                None, // No API key for local
            )),
            AiProviderType::OpenAi => Arc::new(OpenAiCompatibleProvider::new(
                AiProviderType::OpenAi,
                "OpenAI".to_string(),
                endpoint,
                settings.api_key,
            )),
            AiProviderType::Anthropic => {
                Arc::new(AnthropicProvider::new(endpoint, settings.api_key))
            }
            AiProviderType::GithubCopilot => Arc::new(
                GithubCopilotProvider::new(endpoint, settings.api_key)
                    .with_executable_path(settings.executable_path),
            ),
            AiProviderType::GoogleGemini => {
                Arc::new(GeminiProvider::new(endpoint, settings.api_key))
            }
            AiProviderType::Deepseek => Arc::new(OpenAiCompatibleProvider::new(
                AiProviderType::Deepseek,
                "DeepSeek".to_string(),
                endpoint,
                settings.api_key,
            )),
            AiProviderType::Zai => Arc::new(OpenAiCompatibleProvider::new(
                AiProviderType::Zai,
                "Z.AI".to_string(),
                endpoint,
                settings.api_key,
            )),
        }
    }

    /// Rebuild a single provider without discarding caches on unrelated providers.
    fn reinit_provider(&mut self, provider_type: AiProviderType) {
        let provider = self.build_provider(provider_type);
        self.providers.insert(provider_type, provider);
    }

    /// Initialize all providers
    fn init_providers(&mut self) {
        for provider_type in AiProviderType::all() {
            self.reinit_provider(provider_type);
        }
    }

    /// Clone a shared provider handle for async work outside the service lock.
    pub(crate) fn provider(&self, provider_type: AiProviderType) -> Option<Arc<dyn AiProvider>> {
        self.providers.get(&provider_type).cloned()
    }

    /// Get the current configuration
    pub fn get_config(&self) -> &AiConfig {
        &self.config
    }

    /// The endpoint a provider would be contacted on.
    pub fn endpoint_for(&self, provider_type: AiProviderType) -> String {
        let settings = self.config.providers.get(&provider_type);
        if let Some(custom) = settings.and_then(|s| s.endpoint.clone()) {
            return custom;
        }
        if provider_type == AiProviderType::Zai {
            return settings
                .and_then(|s| s.billing_mode)
                .unwrap_or_default()
                .endpoint()
                .to_string();
        }
        provider_type.default_endpoint().to_string()
    }

    /// Whether a request to `provider_type` is permitted by the security
    /// settings. A provider on loopback (Ollama, LM Studio) never leaves the
    /// machine and stays usable with offline mode on — that is the whole point
    /// of running one.
    pub fn provider_network_allowed(&self, provider_type: AiProviderType) -> bool {
        crate::services::security::endpoint_allowed(&self.endpoint_for(provider_type))
    }

    /// The endpoint of the provider chosen in Settings, or `None` when nothing
    /// is chosen and a request would fall back to whatever is reachable.
    pub fn active_provider_endpoint(&self) -> Option<String> {
        self.config.active_provider.map(|pt| self.endpoint_for(pt))
    }

    /// True if `provider_type` executes on this machine (`Ollama`/`LmStudio`
    /// configured on a loopback address).
    pub fn is_local_provider(&self, provider_type: AiProviderType) -> bool {
        match provider_type {
            AiProviderType::Ollama | AiProviderType::LmStudio => {
                crate::services::security::is_loopback_endpoint(&self.endpoint_for(provider_type))
            }
            AiProviderType::OpenAi
            | AiProviderType::Anthropic
            | AiProviderType::GithubCopilot
            | AiProviderType::GoogleGemini
            | AiProviderType::Deepseek
            | AiProviderType::Zai => false,
        }
    }

    fn apply_secret_guard_pair(
        &self,
        is_local: bool,
        system: &str,
        user: &str,
    ) -> SecretGuardDecision {
        if is_local || self.config.secret_guard_mode == AiSecretGuardMode::Off {
            return SecretGuardDecision::Proceed {
                system: system.to_string(),
                user: user.to_string(),
                redacted_count: 0,
            };
        }

        let (redacted_system, redacted_user, report) =
            secret_redactor::scan_and_redact_pair(system, user, RedactionProfile::CodeDiff);

        match self.config.secret_guard_mode {
            AiSecretGuardMode::Off => unreachable!("handled above"),
            AiSecretGuardMode::Redact => SecretGuardDecision::Proceed {
                system: redacted_system,
                user: redacted_user,
                redacted_count: report.count,
            },
            AiSecretGuardMode::Block => {
                if report.is_clean() {
                    SecretGuardDecision::Proceed {
                        system: system.to_string(),
                        user: user.to_string(),
                        redacted_count: 0,
                    }
                } else {
                    SecretGuardDecision::Blocked {
                        error: format_secret_guard_block_error(&report),
                        redacted_system,
                        redacted_user,
                        redacted_count: report.count,
                    }
                }
            }
        }
    }

    /// Get per-task routing overrides.
    pub fn get_task_routes(&self) -> HashMap<AiTaskTier, AiTaskRoute> {
        self.config.task_routes.clone()
    }

    /// Set or clear a per-task routing override for `tier`.
    pub fn set_task_route(
        &mut self,
        tier: AiTaskTier,
        route: Option<AiTaskRoute>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        match route {
            Some(mut r) => {
                r.model = normalize_optional_string(r.model);
                r.context_tier = normalize_optional_string(r.context_tier);
                if r.context_tier.is_some() && r.provider != AiProviderType::GithubCopilot {
                    return Err(format!(
                        "Context tier is only supported for GitHub Copilot CLI, not {}",
                        r.provider.display_name()
                    ));
                }
                self.config.task_routes.insert(tier, r);
            }
            None => {
                self.config.task_routes.remove(&tier);
            }
        }
        self.save_config()
    }

    /// Return all recorded AI activity ledger entries (newest first).
    pub fn get_ledger(&self) -> Vec<AiLedgerEntry> {
        self.ledger.lock().unwrap_or_else(|e| e.into_inner()).list()
    }

    /// Clear the AI activity ledger.
    pub fn clear_ledger(&self) {
        self.ledger
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    /// Return aggregated local vs cloud call & token statistics.
    pub fn get_privacy_summary(&self) -> AiPrivacySummary {
        self.ledger
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .summary()
    }

    /// Append a new entry to the AI activity ledger.
    pub fn record_ledger_entry(&self, entry: NewAiLedgerEntry) -> AiLedgerEntry {
        self.ledger
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record(entry)
    }

    /// Return an instant snapshot of all providers using only in-memory config
    /// and cached probe results (no sockets opened, no subprocesses spawned).
    pub async fn get_providers_snapshot(&self) -> Vec<AiProviderInfo> {
        let tasks = self.prepare_provider_probes(false);
        join_all(tasks.into_iter().map(|task| task.execute(false))).await
    }

    /// Collect owned probe tasks so callers can drop the service lock before awaiting I/O.
    pub(crate) fn prepare_provider_probes(
        &self,
        include_inactive_copilot: bool,
    ) -> Vec<ProviderProbeTask> {
        let copilot_routed = self.config.active_provider == Some(AiProviderType::GithubCopilot)
            || self
                .config
                .task_routes
                .values()
                .any(|route| route.provider == AiProviderType::GithubCopilot);

        let mut tasks = Vec::new();
        for provider_type in AiProviderType::all() {
            let Some(provider) = self.providers.get(&provider_type) else {
                continue;
            };
            let settings = self.config.providers.get(&provider_type);
            // Probing is itself a network request for a cloud provider, and
            // this list is what Settings renders — including the switch the
            // user needs in order to turn that provider off. So when the
            // security settings forbid reaching it, report it unprobed
            // instead of reaching out or hiding it.
            let network_allowed = self.provider_network_allowed(provider_type);
            let should_live_probe = network_allowed
                && (provider_type != AiProviderType::GithubCopilot
                    || include_inactive_copilot
                    || copilot_routed);

            tasks.push(ProviderProbeTask {
                provider_type,
                provider: Arc::clone(provider),
                name: provider.name().to_string(),
                network_allowed,
                should_live_probe,
                requires_api_key: provider_type.requires_api_key(),
                has_api_key: settings.and_then(|s| s.api_key.as_ref()).is_some(),
                key_error: if provider_type.requires_api_key() {
                    self.secret_error
                        .clone()
                        .or_else(|| self.config.key_errors.get(&provider_type).cloned())
                } else {
                    None
                },
                endpoint: self.endpoint_for(provider_type),
                selected_model: settings.and_then(|s| s.model.clone()),
                selected_reasoning_effort: settings.and_then(|s| s.reasoning_effort),
                selected_context_tier: settings.and_then(|s| s.context_tier.clone()),
                executable_path: settings.and_then(|s| s.executable_path.clone()),
                billing_mode: if provider_type == AiProviderType::Zai {
                    Some(settings.and_then(|s| s.billing_mode).unwrap_or_default())
                } else {
                    None
                },
            });
        }
        tasks
    }

    /// Execute prepared provider probes concurrently without holding [`AiService`].
    pub(crate) async fn run_provider_probes(tasks: Vec<ProviderProbeTask>) -> Vec<AiProviderInfo> {
        join_all(tasks.into_iter().map(|task| task.execute(true))).await
    }

    /// Get information about all providers
    pub async fn get_providers_info(&self) -> Vec<AiProviderInfo> {
        Self::run_provider_probes(self.prepare_provider_probes(false)).await
    }

    /// Set the active provider
    pub fn set_active_provider(&mut self, provider_type: AiProviderType) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        self.config.active_provider = Some(provider_type);
        self.save_config()
    }

    /// Set API key for a provider
    pub fn set_api_key(
        &mut self,
        provider_type: AiProviderType,
        api_key: Option<String>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;

        // An empty key means "clear"; an empty keychain item reads back as an error.
        let api_key = api_key.filter(|k| !k.trim().is_empty());
        let has_key = api_key.is_some();

        // Keyring first: if it fails, nothing changes and the error is surfaced.
        let current_billing_mode = self
            .config
            .providers
            .get(&provider_type)
            .and_then(|s| s.billing_mode);
        let account = api_key_account_for(provider_type, current_billing_mode);
        match &api_key {
            Some(key) => self.secrets.set(&account, key),
            None => self.secrets.delete(&account),
        }
        .map_err(|e| format!("Failed to update the API key in the OS keyring: {}", e))?;

        self.config.key_errors.remove(&provider_type);
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.api_key = api_key;

        // Auto-select this provider if none is active and a key was provided
        if has_key && self.config.active_provider.is_none() {
            self.config.active_provider = Some(provider_type);
        }

        // Rebuild only the edited provider to preserve unrelated provider caches
        self.reinit_provider(provider_type);
        self.save_config()
    }

    /// Set billing mode for Z.AI, switching endpoints and isolating keyring accounts per mode.
    pub fn set_billing_mode(
        &mut self,
        provider_type: AiProviderType,
        billing_mode: ZaiBillingMode,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        if provider_type != AiProviderType::Zai {
            return Err(format!(
                "Billing mode is only supported for Z.AI, not {}",
                provider_type.display_name()
            ));
        }

        let account = api_key_account_for(AiProviderType::Zai, Some(billing_mode));
        let reloaded_key = match self.secrets.get(&account) {
            Ok(key) => {
                self.config.key_errors.remove(&AiProviderType::Zai);
                key.filter(|k| !k.trim().is_empty())
            }
            Err(err) => {
                self.config.key_errors.insert(
                    AiProviderType::Zai,
                    format!(
                        "Failed to read the {} API key from the OS keyring: {}",
                        account, err
                    ),
                );
                None
            }
        };

        let settings = self
            .config
            .providers
            .entry(AiProviderType::Zai)
            .or_default();
        settings.billing_mode = Some(billing_mode);
        if let Some(ep) = settings.endpoint.as_deref() {
            let trimmed = ep.trim_end_matches('/');
            if trimmed == ZaiBillingMode::Standard.endpoint()
                || trimmed == ZaiBillingMode::CodingPlan.endpoint()
            {
                settings.endpoint = None;
            }
        }
        // Never reuse the previous billing mode's in-memory API key.
        settings.api_key = reloaded_key;

        self.reinit_provider(AiProviderType::Zai);
        self.save_config()
    }

    /// Set the model for a provider
    pub fn set_model(
        &mut self,
        provider_type: AiProviderType,
        model: Option<String>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let model = normalize_optional_string(model);
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.model = model;
        self.save_config()
    }

    /// Set or clear the reasoning effort level for a provider.
    pub fn set_reasoning_effort(
        &mut self,
        provider_type: AiProviderType,
        effort: Option<AiReasoningEffort>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.reasoning_effort = effort;
        self.save_config()
    }

    /// Set or clear the context window tier for a provider (GitHub Copilot CLI only).
    pub fn set_context_tier(
        &mut self,
        provider_type: AiProviderType,
        context_tier: Option<String>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let context_tier = normalize_optional_string(context_tier);
        if context_tier.is_some() && provider_type != AiProviderType::GithubCopilot {
            return Err(format!(
                "Context tier is only supported for GitHub Copilot CLI, not {}",
                provider_type.display_name()
            ));
        }
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.context_tier = context_tier;
        self.save_config()
    }

    /// Set or clear the optional executable path for a provider.
    pub fn set_executable_path(
        &mut self,
        provider_type: AiProviderType,
        executable_path: Option<String>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let executable_path = executable_path
            .map(|path| path.trim().to_string())
            .filter(|path| !path.is_empty());
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.executable_path = executable_path;
        self.reinit_provider(provider_type);
        self.save_config()
    }

    /// Set custom endpoint for a provider
    pub fn set_endpoint(
        &mut self,
        provider_type: AiProviderType,
        endpoint: Option<String>,
    ) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let settings = self.config.providers.entry(provider_type).or_default();
        settings.endpoint = endpoint;

        // Rebuild only the edited provider to use new endpoint
        self.reinit_provider(provider_type);
        self.save_config()
    }

    /// Return metadata and current instructions for all 18 configurable prompts.
    pub fn get_prompts_info(&self) -> Vec<AiPromptInfo> {
        prompts::ALL_PROMPT_SPECS
            .iter()
            .map(|spec| {
                let custom = self.get_custom_prompt(spec.key);
                AiPromptInfo {
                    key: spec.key,
                    category: spec.category,
                    label: spec.label.to_string(),
                    description: spec.description.to_string(),
                    prompt: custom
                        .map(str::to_string)
                        .unwrap_or_else(|| spec.default_instructions.to_string()),
                    default_prompt: spec.default_instructions.to_string(),
                    is_custom: custom.is_some(),
                    protected_output_contract: spec.protected_output_contract.map(str::to_string),
                }
            })
            .collect()
    }

    /// Get optional custom user instructions for a prompt key.
    ///
    /// For `CommitMessage`, falls back to the legacy `commit_prompt` field when
    /// `prompts` does not contain an entry for that key.
    pub fn get_custom_prompt(&self, key: AiPromptKey) -> Option<&str> {
        self.config
            .prompts
            .get(&key)
            .map(String::as_str)
            .or_else(|| {
                if key == AiPromptKey::CommitMessage {
                    self.config.commit_prompt.as_deref()
                } else {
                    None
                }
            })
            .map(str::trim)
            .filter(|value| !value.is_empty())
    }

    /// Save or reset custom instructions for a single prompt key.
    ///
    /// Empty, whitespace-only, or default-equivalent instructions clear the override.
    pub fn set_prompt(&mut self, key: AiPromptKey, prompt: Option<String>) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        let normalized = normalize_custom_prompt(key, prompt.as_deref());
        match normalized {
            Some(value) => {
                self.config.prompts.insert(key, value.clone());
                if key == AiPromptKey::CommitMessage {
                    self.config.commit_prompt = Some(value);
                }
            }
            None => {
                self.config.prompts.remove(&key);
                if key == AiPromptKey::CommitMessage {
                    self.config.commit_prompt = None;
                }
            }
        }
        self.save_config()
    }

    /// Reset all customized prompts, including the legacy `commit_prompt` field.
    pub fn reset_all_prompts(&mut self) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        self.config.prompts.clear();
        self.config.commit_prompt = None;
        self.save_config()
    }

    /// Resolve the final system prompt for `key` (instructions + protected contract).
    pub fn resolve_prompt(&self, key: AiPromptKey) -> String {
        compose_system_prompt(key, self.get_custom_prompt(key))
    }

    /// Resolve the final system prompt for `explain`, selecting JSON or streaming Markdown contract.
    pub fn resolve_explain_prompt(&self, is_stream: bool) -> String {
        compose_explain_prompt(self.get_custom_prompt(AiPromptKey::Explain), is_stream)
    }

    /// Get commit message prompt info for Settings (pre-filled with default if custom is unset).
    pub fn get_commit_prompt_info(&self) -> AiCommitPromptInfo {
        let spec = prompt_spec(AiPromptKey::CommitMessage);
        let custom = self.get_custom_prompt(AiPromptKey::CommitMessage);
        AiCommitPromptInfo {
            prompt: custom
                .map(str::to_string)
                .unwrap_or_else(|| spec.default_instructions.to_string()),
            default_prompt: spec.default_instructions.to_string(),
            is_custom: custom.is_some(),
        }
    }

    /// Get optional user-defined instructions for commit message generation.
    pub fn get_commit_prompt(&self) -> Option<String> {
        self.get_custom_prompt(AiPromptKey::CommitMessage)
            .map(str::to_string)
    }

    /// Set or reset user-defined instructions for commit message generation.
    pub fn set_commit_prompt(&mut self, prompt: Option<String>) -> Result<(), String> {
        self.set_prompt(AiPromptKey::CommitMessage, prompt)
    }

    /// Why an AI request would fail right now, or `None` if it would succeed.
    pub async fn unavailable_reason(&self) -> Option<String> {
        self.resolve_provider().await.err()
    }

    /// Whether an AI request would succeed right now.
    pub async fn has_available_provider(&self) -> bool {
        self.unavailable_reason().await.is_none()
    }

    /// Resolve the provider that will serve a request.
    ///
    /// A choice made in Settings is honoured exactly: when the chosen provider
    /// is unavailable the request fails naming it instead of quietly going
    /// somewhere else, so a diff never reaches a provider the user did not
    /// pick. The scan across every other provider applies only when nothing
    /// has been chosen.
    pub async fn resolve_provider(&self) -> Result<(&dyn AiProvider, AiProviderType), String> {
        if let Some(pt) = self.config.active_provider {
            // A provider the security settings forbid reaching is not probed
            // and not used, whatever its state.
            if self.provider_network_allowed(pt) {
                if let Some(provider) = self.providers.get(&pt) {
                    if provider.is_available().await {
                        return Ok((provider.as_ref(), pt));
                    }
                }
            } else {
                return Err(format!(
                    "{} is at {}, which your security settings do not allow reaching. \
                     Turn off offline mode or allowlist its host in Settings > Security, \
                     or select a local provider.",
                    pt.display_name(),
                    self.endpoint_for(pt)
                ));
            }

            let hint = if pt.requires_api_key() {
                "Please check its API key in Settings, or select a different provider."
            } else if pt == AiProviderType::GithubCopilot {
                "Install GitHub Copilot CLI and run `copilot login`, or select a different provider in Settings."
            } else {
                "Please make sure it is running, or select a different provider in Settings."
            };
            return Err(format!("{} is not available. {}", pt.display_name(), hint));
        }

        // Nothing chosen — fall back to any available provider, in a
        // deterministic order. Iterating `self.providers` (a HashMap) directly
        // would pick an unpredictable provider across runs when several have
        // keys configured.
        for pt in AiProviderType::all() {
            // Skipped rather than probed: the scan runs on every availability
            // check, so probing a forbidden host here would leak a request per
            // check even with offline mode on.
            if !self.provider_network_allowed(pt) {
                continue;
            }
            if let Some(provider) = self.providers.get(&pt) {
                if provider.is_available().await {
                    return Ok((provider.as_ref(), pt));
                }
            }
        }

        Err("No AI provider available. Please configure a provider in Settings.".to_string())
    }

    /// Find the provider that will serve a request, if any.
    ///
    /// Thin wrapper over [`AiService::resolve_provider`] for callers that only
    /// need to know whether AI is usable: availability has to answer for the
    /// same provider a request would actually use.
    pub async fn find_available_provider(&self) -> Option<(&dyn AiProvider, AiProviderType)> {
        self.resolve_provider().await.ok()
    }

    async fn resolve_route_for_tier(
        &self,
        tier: AiTaskTier,
    ) -> Result<ResolvedAiRoute<'_>, String> {
        if let Some(route) = self.config.task_routes.get(&tier) {
            let pt = route.provider;
            if crate::services::security::guard_endpoint(&self.endpoint_for(pt)).is_ok() {
                if let Some(provider) = self.providers.get(&pt) {
                    if provider.is_available().await {
                        let provider_settings = self.config.providers.get(&pt);
                        let model = route
                            .model
                            .clone()
                            .filter(|m| !m.trim().is_empty())
                            .or_else(|| {
                                provider_settings
                                    .and_then(|s| s.model.clone())
                                    .filter(|m| !m.trim().is_empty())
                            });
                        let reasoning_effort = route
                            .reasoning_effort
                            .or_else(|| provider_settings.and_then(|s| s.reasoning_effort));
                        let context_tier = route
                            .context_tier
                            .clone()
                            .filter(|c| !c.trim().is_empty())
                            .or_else(|| {
                                provider_settings
                                    .and_then(|s| s.context_tier.clone())
                                    .filter(|c| !c.trim().is_empty())
                            });
                        return Ok(ResolvedAiRoute {
                            provider: provider.as_ref(),
                            provider_type: pt,
                            model,
                            reasoning_effort,
                            context_tier,
                        });
                    }
                }
            }
        }

        let (provider, pt) = self.resolve_provider().await?;
        let provider_settings = self.config.providers.get(&pt);
        Ok(ResolvedAiRoute {
            provider,
            provider_type: pt,
            model: provider_settings
                .and_then(|s| s.model.clone())
                .filter(|m| !m.trim().is_empty()),
            reasoning_effort: provider_settings.and_then(|s| s.reasoning_effort),
            context_tier: provider_settings
                .and_then(|s| s.context_tier.clone())
                .filter(|c| !c.trim().is_empty()),
        })
    }

    /// Resolve the provider and model for a specific [`AiTaskTier`].
    ///
    /// Checks if `config.task_routes` has an override for `tier` whose provider
    /// is available and permitted by `security::guard_endpoint`, otherwise falls
    /// back to [`AiService::resolve_provider`].
    pub async fn resolve_provider_for_tier(
        &self,
        tier: AiTaskTier,
    ) -> Result<(&dyn AiProvider, AiProviderType, Option<String>), String> {
        let resolved = self.resolve_route_for_tier(tier).await?;
        Ok((resolved.provider, resolved.provider_type, resolved.model))
    }

    /// Return privacy & routing badge information for the active route (or for
    /// a specific task tier if `tier` is provided).
    pub async fn active_route_info(&self, tier: Option<AiTaskTier>) -> Option<AiPrivacyBadgeInfo> {
        let (pt, model_opt) = match tier {
            Some(t) => {
                let (_provider, pt, model) = self.resolve_provider_for_tier(t).await.ok()?;
                (pt, model)
            }
            None => {
                let (_provider, pt) = self.resolve_provider().await.ok()?;
                let model = self.config.providers.get(&pt).and_then(|s| s.model.clone());
                (pt, model)
            }
        };

        let model = model_opt.unwrap_or_else(|| pt.default_model().to_string());

        Some(AiPrivacyBadgeInfo {
            provider_type: pt,
            provider_name: pt.display_name().to_string(),
            model,
            is_local: self.is_local_provider(pt),
            tier,
        })
    }

    /// Save configuration to disk
    fn save_config(&self) -> Result<(), String> {
        self.ensure_config_save_allowed()?;
        self.config.save(&self.config_dir)
    }

    fn ensure_config_save_allowed(&self) -> Result<(), String> {
        if let Some(msg) = &self.secret_error {
            return Err(msg.clone());
        }
        Ok(())
    }

    /// Test if a provider is available
    pub async fn test_provider(&self, provider_type: AiProviderType) -> Result<bool, String> {
        let provider = self
            .providers
            .get(&provider_type)
            .ok_or_else(|| format!("Provider {:?} not found", provider_type))?;

        provider.invalidate_cache().await;
        provider.test_connection().await
    }

    /// Generate a commit message using the active (or `FastText` tier) provider
    pub async fn generate_commit_message(
        &self,
        diff: String,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message_in_dir(diff, None).await
    }

    /// Generate a commit message in the active repository directory.
    pub async fn generate_commit_message_in_dir(
        &self,
        diff: String,
        cwd: Option<&std::path::Path>,
    ) -> Result<GeneratedCommitMessage, String> {
        let resolved = self.resolve_route_for_tier(AiTaskTier::FastText).await?;
        let provider = resolved.provider;
        let provider_type = resolved.provider_type;
        let model_override = resolved.model;

        let custom_prompt = self
            .config
            .commit_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let model_name = model_override
            .clone()
            .unwrap_or_else(|| provider_type.default_model().to_string());
        let is_local = self.is_local_provider(provider_type);
        let (full_prompt, redacted_secrets_count, result) = if let Some(custom) = custom_prompt {
            const CUSTOM_SYSTEM_PROMPT: &str =
                "You are a helpful assistant that generates concise git commit messages.";
            // Apply DLP BEFORE truncating so multi-line secrets (e.g. PEM blocks)
            // are redacted in full and never sliced open at MAX_DIFF_BYTES.
            let raw_user_prompt = format!("{custom}\n\nDiff:\n{diff}");
            let (sent_system, redacted_user, redacted_count) = match self.apply_secret_guard_pair(
                is_local,
                CUSTOM_SYSTEM_PROMPT,
                &raw_user_prompt,
            ) {
                SecretGuardDecision::Proceed {
                    system,
                    user,
                    redacted_count,
                } => (system, user, redacted_count),
                SecretGuardDecision::Blocked {
                    error,
                    redacted_user,
                    redacted_count,
                    ..
                } => {
                    let prompt = truncate_diff_for_prompt(redacted_user);
                    let prompt_bytes = prompt.len();
                    self.record_ledger_entry(NewAiLedgerEntry {
                        feature: "commit_message".to_string(),
                        task_tier: AiTaskTier::FastText,
                        provider_type,
                        model: model_name,
                        is_local,
                        prompt_bytes,
                        response_bytes: 0,
                        duration_ms: 0,
                        success: false,
                        error_message: Some(error.clone()),
                        prompt,
                        response: None,
                        redacted_secrets_count: redacted_count,
                    });
                    return Err(error);
                }
            };
            let user_prompt = truncate_diff_for_prompt(redacted_user);
            let start = std::time::Instant::now();
            let raw_result = provider
                .generate_text_with_options(
                    &sent_system,
                    &user_prompt,
                    AiRequestOptions {
                        model: model_override.as_deref(),
                        reasoning_effort: resolved.reasoning_effort,
                        context_tier: resolved.context_tier.as_deref(),
                        max_tokens: Some(1000),
                        cwd,
                    },
                )
                .await
                .and_then(|text| parse_commit_message_text(&text));
            (
                user_prompt,
                redacted_count,
                (raw_result, start.elapsed().as_millis() as u64),
            )
        } else {
            // Apply DLP BEFORE truncating so multi-line secrets (e.g. PEM blocks)
            // are redacted in full and never sliced open at MAX_DIFF_BYTES.
            let (diff_to_send, redacted_count) =
                match self.apply_secret_guard_pair(is_local, "", &diff) {
                    SecretGuardDecision::Proceed {
                        user,
                        redacted_count,
                        ..
                    } => (user, redacted_count),
                    SecretGuardDecision::Blocked {
                        error,
                        redacted_user,
                        redacted_count,
                        ..
                    } => {
                        let truncated_redacted = truncate_diff_for_prompt(redacted_user);
                        let full_prompt = format!("{COMMIT_MESSAGE_PROMPT}{truncated_redacted}");
                        let prompt_bytes = full_prompt.len();
                        self.record_ledger_entry(NewAiLedgerEntry {
                            feature: "commit_message".to_string(),
                            task_tier: AiTaskTier::FastText,
                            provider_type,
                            model: model_name,
                            is_local,
                            prompt_bytes,
                            response_bytes: 0,
                            duration_ms: 0,
                            success: false,
                            error_message: Some(error.clone()),
                            prompt: full_prompt,
                            response: None,
                            redacted_secrets_count: redacted_count,
                        });
                        return Err(error);
                    }
                };
            let truncated_diff = truncate_diff_for_prompt(diff_to_send);
            let full_prompt = format!("{COMMIT_MESSAGE_PROMPT}{truncated_diff}");
            let start = std::time::Instant::now();
            let msg_result = provider
                .generate_commit_message_with_options(
                    &truncated_diff,
                    AiRequestOptions {
                        model: model_override.as_deref(),
                        reasoning_effort: resolved.reasoning_effort,
                        context_tier: resolved.context_tier.as_deref(),
                        max_tokens: None,
                        cwd,
                    },
                )
                .await;
            (
                full_prompt,
                redacted_count,
                (msg_result, start.elapsed().as_millis() as u64),
            )
        };

        let prompt_bytes = full_prompt.len();
        let (result, duration_ms) = result;
        match &result {
            Ok(msg) => {
                let response_text = match &msg.body {
                    Some(body) if !body.trim().is_empty() => {
                        format!("{}\n\n{}", msg.summary, body)
                    }
                    _ => msg.summary.clone(),
                };
                let response_bytes =
                    msg.summary.len() + msg.body.as_ref().map(|b| b.len()).unwrap_or(0);
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: "commit_message".to_string(),
                    task_tier: AiTaskTier::FastText,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes,
                    duration_ms,
                    success: true,
                    error_message: None,
                    prompt: full_prompt,
                    response: Some(response_text),
                    redacted_secrets_count,
                });
            }
            Err(err) => {
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: "commit_message".to_string(),
                    task_tier: AiTaskTier::FastText,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes: 0,
                    duration_ms,
                    success: false,
                    error_message: Some(err.clone()),
                    prompt: full_prompt,
                    response: None,
                    redacted_secrets_count,
                });
            }
        }

        result
    }

    /// Generate free-form text for a specific feature and [`AiTaskTier`],
    /// recording the execution in the AI Privacy & Activity Ledger.
    pub async fn generate_text_for_feature(
        &self,
        feature: &str,
        tier: AiTaskTier,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: Option<u32>,
    ) -> Result<String, String> {
        self.generate_text_for_feature_in_dir(
            feature,
            tier,
            system_prompt,
            user_prompt,
            max_tokens,
            None,
        )
        .await
    }

    /// Generate free-form text for a feature in the active repository directory.
    pub async fn generate_text_for_feature_in_dir(
        &self,
        feature: &str,
        tier: AiTaskTier,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: Option<u32>,
        cwd: Option<&std::path::Path>,
    ) -> Result<String, String> {
        let resolved = self.resolve_route_for_tier(tier).await?;
        let provider = resolved.provider;
        let provider_type = resolved.provider_type;
        let model_override = resolved.model;

        let model_name = model_override
            .clone()
            .unwrap_or_else(|| provider_type.default_model().to_string());
        let is_local = self.is_local_provider(provider_type);
        let (sent_system, sent_user, redacted_secrets_count) =
            match self.apply_secret_guard_pair(is_local, system_prompt, user_prompt) {
                SecretGuardDecision::Proceed {
                    system,
                    user,
                    redacted_count,
                } => (system, user, redacted_count),
                SecretGuardDecision::Blocked {
                    error,
                    redacted_system,
                    redacted_user,
                    redacted_count,
                } => {
                    let prompt_bytes = redacted_system.len() + redacted_user.len();
                    let full_prompt = format_ledger_prompt(&redacted_system, &redacted_user);
                    self.record_ledger_entry(NewAiLedgerEntry {
                        feature: feature.to_string(),
                        task_tier: tier,
                        provider_type,
                        model: model_name,
                        is_local,
                        prompt_bytes,
                        response_bytes: 0,
                        duration_ms: 0,
                        success: false,
                        error_message: Some(error.clone()),
                        prompt: full_prompt,
                        response: None,
                        redacted_secrets_count: redacted_count,
                    });
                    return Err(error);
                }
            };
        let prompt_bytes = sent_system.len() + sent_user.len();
        let full_prompt = format_ledger_prompt(&sent_system, &sent_user);
        let start = std::time::Instant::now();

        let result = provider
            .generate_text_with_options(
                &sent_system,
                &sent_user,
                AiRequestOptions {
                    model: model_override.as_deref(),
                    reasoning_effort: resolved.reasoning_effort,
                    context_tier: resolved.context_tier.as_deref(),
                    max_tokens,
                    cwd,
                },
            )
            .await;

        let duration_ms = start.elapsed().as_millis() as u64;
        match &result {
            Ok(response) => {
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: feature.to_string(),
                    task_tier: tier,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes: response.len(),
                    duration_ms,
                    success: true,
                    error_message: None,
                    prompt: full_prompt,
                    response: Some(response.clone()),
                    redacted_secrets_count,
                });
            }
            Err(err) => {
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: feature.to_string(),
                    task_tier: tier,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes: 0,
                    duration_ms,
                    success: false,
                    error_message: Some(err.clone()),
                    prompt: full_prompt,
                    response: None,
                    redacted_secrets_count,
                });
            }
        }

        result
    }

    /// Generate free-form text as a stream for a feature in the active repository
    /// directory, recording completion, partial failures, and cancellations in
    /// the AI Privacy & Activity Ledger.
    #[allow(clippy::too_many_arguments)]
    pub async fn generate_text_stream_for_feature_in_dir(
        &self,
        feature: &str,
        tier: AiTaskTier,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: Option<u32>,
        cwd: Option<&std::path::Path>,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        let resolved = self.resolve_route_for_tier(tier).await?;
        let provider = resolved.provider;
        let provider_type = resolved.provider_type;
        let model_override = resolved.model;

        let model_name = model_override
            .clone()
            .unwrap_or_else(|| provider_type.default_model().to_string());
        let is_local = self.is_local_provider(provider_type);
        let (sent_system, sent_user, redacted_secrets_count) =
            match self.apply_secret_guard_pair(is_local, system_prompt, user_prompt) {
                SecretGuardDecision::Proceed {
                    system,
                    user,
                    redacted_count,
                } => (system, user, redacted_count),
                SecretGuardDecision::Blocked {
                    error,
                    redacted_system,
                    redacted_user,
                    redacted_count,
                } => {
                    let prompt_bytes = redacted_system.len() + redacted_user.len();
                    let full_prompt = format_ledger_prompt(&redacted_system, &redacted_user);
                    self.record_ledger_entry(NewAiLedgerEntry {
                        feature: feature.to_string(),
                        task_tier: tier,
                        provider_type,
                        model: model_name,
                        is_local,
                        prompt_bytes,
                        response_bytes: 0,
                        duration_ms: 0,
                        success: false,
                        error_message: Some(error.clone()),
                        prompt: full_prompt,
                        response: None,
                        redacted_secrets_count: redacted_count,
                    });
                    return Err(error);
                }
            };
        let prompt_bytes = sent_system.len() + sent_user.len();
        let full_prompt = format_ledger_prompt(&sent_system, &sent_user);
        let start = std::time::Instant::now();

        let (inner_tx, mut inner_rx) = mpsc::channel::<String>(128);
        let provider_cancel = cancel_token.clone();

        let provider_fut = provider.generate_text_stream_with_options(
            &sent_system,
            &sent_user,
            AiRequestOptions {
                model: model_override.as_deref(),
                reasoning_effort: resolved.reasoning_effort,
                context_tier: resolved.context_tier.as_deref(),
                max_tokens,
                cwd,
            },
            inner_tx,
            provider_cancel,
        );

        let forward_fut = async move {
            let mut accumulated = String::new();
            while let Some(chunk) = inner_rx.recv().await {
                accumulated.push_str(&chunk);
                let _ = chunk_tx.send(chunk).await;
            }
            accumulated
        };

        let (result, accumulated) = tokio::join!(provider_fut, forward_fut);
        let duration_ms = start.elapsed().as_millis() as u64;

        match result {
            Ok(response) => {
                let final_text = if response.is_empty() && !accumulated.is_empty() {
                    accumulated
                } else {
                    response
                };
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: feature.to_string(),
                    task_tier: tier,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes: final_text.len(),
                    duration_ms,
                    success: true,
                    error_message: None,
                    prompt: full_prompt,
                    response: Some(final_text.clone()),
                    redacted_secrets_count,
                });
                Ok(final_text)
            }
            Err(err) => {
                let error_message = if cancel_token.is_cancelled() {
                    AI_CANCELLED_ERROR.to_string()
                } else {
                    err
                };
                let response_bytes = accumulated.len();
                let partial_response = if accumulated.is_empty() {
                    None
                } else {
                    Some(accumulated)
                };
                self.record_ledger_entry(NewAiLedgerEntry {
                    feature: feature.to_string(),
                    task_tier: tier,
                    provider_type,
                    model: model_name,
                    is_local,
                    prompt_bytes,
                    response_bytes,
                    duration_ms,
                    success: false,
                    error_message: Some(error_message.clone()),
                    prompt: full_prompt,
                    response: partial_response,
                    redacted_secrets_count,
                });
                Err(error_message)
            }
        }
    }

    /// Generate free-form text using the active provider
    pub async fn generate_text(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: Option<u32>,
    ) -> Result<String, String> {
        self.generate_text_for_feature(
            "general",
            AiTaskTier::CodeReview,
            system_prompt,
            user_prompt,
            max_tokens,
        )
        .await
    }

    /// Collect permitted local providers to probe for auto-detection.
    pub(crate) fn prepare_auto_detect_providers(
        &self,
    ) -> Vec<(AiProviderType, Arc<dyn AiProvider>)> {
        [AiProviderType::Ollama, AiProviderType::LmStudio]
            .into_iter()
            // Normally loopback and therefore always probeable, but either can
            // be pointed at a remote host in Settings.
            .filter(|provider_type| self.provider_network_allowed(*provider_type))
            .filter_map(|provider_type| {
                self.providers
                    .get(&provider_type)
                    .cloned()
                    .map(|provider| (provider_type, provider))
            })
            .collect()
    }

    /// Run auto-detection probes in parallel without holding [`AiService`].
    pub(crate) async fn run_auto_detect_providers(
        candidates: Vec<(AiProviderType, Arc<dyn AiProvider>)>,
    ) -> Vec<AiProviderType> {
        let checks = candidates
            .into_iter()
            .map(|(provider_type, provider)| async move {
                if provider.is_available().await {
                    Some(provider_type)
                } else {
                    None
                }
            });
        join_all(checks).await.into_iter().flatten().collect()
    }

    /// Auto-detect available local providers
    pub async fn auto_detect_providers(&self) -> Vec<AiProviderType> {
        Self::run_auto_detect_providers(self.prepare_auto_detect_providers()).await
    }
}

/// Global AI service state
pub type AiState = Arc<RwLock<AiService>>;

/// Truncate at or before `max_bytes` without splitting a UTF-8 character.
///
/// Slicing a `&str` at a byte index that is not a char boundary panics. The
/// truncation limits here are byte counts, so any diff or commit log over the
/// limit that contains non-ASCII text — comments, names, emoji, all routine in
/// real repositories — could land the cut mid-character and kill the command
/// task outright, leaving "Generate commit message" and "Vibe Check" dead for
/// that user whenever their diff was large.
enum SecretGuardDecision {
    Proceed {
        system: String,
        user: String,
        redacted_count: usize,
    },
    Blocked {
        error: String,
        redacted_system: String,
        redacted_user: String,
        redacted_count: usize,
    },
}

pub const SECRET_GUARD_BLOCKED_PREFIX: &str = "Blocked cloud AI request:";

fn format_secret_guard_block_error(report: &RedactionReport) -> String {
    format!(
        "{} {} potential secret(s) detected ({}). Switch to a local provider, remove the secrets, or change secret_guard_mode.",
        SECRET_GUARD_BLOCKED_PREFIX,
        report.count,
        report.summary_by_kind()
    )
}

fn format_ledger_prompt(system_prompt: &str, user_prompt: &str) -> String {
    if system_prompt.is_empty() {
        user_prompt.to_string()
    } else {
        format!("=== System Prompt ===\n{system_prompt}\n\n=== User Prompt ===\n{user_prompt}")
    }
}

fn truncate_diff_for_prompt(diff: String) -> String {
    if diff.len() > MAX_DIFF_BYTES {
        format!(
            "{}...\n[Diff truncated for length]",
            truncate_at_char_boundary(&diff, MAX_DIFF_BYTES)
        )
    } else {
        diff
    }
}

pub(crate) fn truncate_at_char_boundary(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }

    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Create the AI service state
pub fn create_ai_state(config_dir: PathBuf) -> AiState {
    Arc::new(RwLock::new(AiService::new(config_dir)))
}

/// Parse a plain-text LLM response into a commit summary and optional body.
pub(crate) fn parse_commit_message_text(text: &str) -> Result<GeneratedCommitMessage, String> {
    let text = text.trim();
    let text = text
        .strip_prefix("```")
        .and_then(|inner| inner.strip_suffix("```"))
        .unwrap_or(text)
        .trim();
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return Err("Empty response from AI".to_string());
    }
    let summary = lines
        .iter()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
        .ok_or("No commit message generated")?;
    let body = if lines.len() > 2 {
        let body_start = lines
            .iter()
            .position(|line| line.trim().is_empty())
            .map(|index| index + 1)
            .unwrap_or(lines.len());
        if body_start < lines.len() {
            let body_text = lines[body_start..]
                .iter()
                .map(|line| line.trim())
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();
            if body_text.is_empty() {
                None
            } else {
                Some(body_text)
            }
        } else {
            None
        }
    } else {
        None
    };
    Ok(GeneratedCommitMessage { summary, body })
}

#[cfg(test)]
mod tests {

    /// Truncation limits are BYTE counts, but slicing a &str at a byte index
    /// that is not a char boundary panics. A diff over the limit containing any
    /// non-ASCII text — comments, names, emoji, all routine — could land the cut
    /// mid-character and kill the command task.
    #[test]
    fn test_truncate_at_char_boundary_never_splits_a_character() {
        // é is two bytes, so every odd cut inside the string is mid-character.
        let s = "ééééééééé";
        assert_eq!(s.len(), 18);

        for max in 0..=s.len() {
            let out = truncate_at_char_boundary(s, max);
            assert!(out.len() <= max, "must not exceed the limit");
            assert!(s.starts_with(out), "must be a prefix");
            // Round-tripping through chars proves it is valid UTF-8 at the cut.
            assert_eq!(out.chars().count() * 2, out.len());
        }
    }

    #[test]
    fn test_truncate_at_char_boundary_handles_wide_characters() {
        // A 4-byte emoji: a cut anywhere inside it must fall back to before it.
        let s = "ab🎉cd";
        assert_eq!(truncate_at_char_boundary(s, 3), "ab");
        assert_eq!(truncate_at_char_boundary(s, 4), "ab");
        assert_eq!(truncate_at_char_boundary(s, 5), "ab");
        assert_eq!(truncate_at_char_boundary(s, 6), "ab🎉");
    }

    #[test]
    fn test_truncate_at_char_boundary_returns_short_input_unchanged() {
        assert_eq!(truncate_at_char_boundary("abc", 10), "abc");
        assert_eq!(truncate_at_char_boundary("abc", 3), "abc");
    }
    use super::*;
    use crate::services::security::test_support::no_policy;

    #[test]
    fn test_provider_type_display_name() {
        assert_eq!(AiProviderType::Ollama.display_name(), "Ollama");
        assert_eq!(AiProviderType::OpenAi.display_name(), "OpenAI");
        assert_eq!(AiProviderType::Anthropic.display_name(), "Anthropic Claude");
        assert_eq!(AiProviderType::Deepseek.display_name(), "DeepSeek");
        assert_eq!(AiProviderType::Zai.display_name(), "Z.AI");
    }

    #[test]
    fn test_provider_type_requires_api_key() {
        assert!(!AiProviderType::Ollama.requires_api_key());
        assert!(!AiProviderType::LmStudio.requires_api_key());
        assert!(!AiProviderType::GithubCopilot.requires_api_key());
        assert!(AiProviderType::OpenAi.requires_api_key());
        assert!(AiProviderType::Anthropic.requires_api_key());
        assert!(AiProviderType::GoogleGemini.requires_api_key());
        assert!(AiProviderType::Deepseek.requires_api_key());
        assert!(AiProviderType::Zai.requires_api_key());
    }

    #[test]
    fn test_all_providers() {
        let all = AiProviderType::all();
        assert_eq!(all.len(), 8);
    }

    /// A provider that is always available and answers instantly, standing in
    /// for a configured cloud provider without touching the network.
    struct StubProvider;

    #[async_trait]
    impl AiProvider for StubProvider {
        fn provider_type(&self) -> AiProviderType {
            AiProviderType::Anthropic
        }

        fn name(&self) -> &str {
            "stub"
        }

        async fn is_available(&self) -> bool {
            true
        }

        async fn list_models(&self) -> Result<Vec<String>, String> {
            Ok(vec![])
        }

        async fn generate_commit_message(
            &self,
            _diff: &str,
            _model: Option<&str>,
        ) -> Result<GeneratedCommitMessage, String> {
            Ok(GeneratedCommitMessage {
                summary: "feat: stub".to_string(),
                body: None,
            })
        }

        async fn generate_text(
            &self,
            _system_prompt: &str,
            _user_prompt: &str,
            _model: Option<&str>,
            _max_tokens: Option<u32>,
        ) -> Result<String, String> {
            Ok("stub text".to_string())
        }
    }

    // --- Provider resolution -------------------------------------------------
    //
    // A provider picked in Settings is a privacy decision, not a preference:
    // falling through to a cloud provider whose key happens to be saved would
    // ship the staged diff, conflict contents or commit log somewhere the user
    // never chose. These tests pin that the choice is honoured exactly, and
    // that the scan still runs when nothing has been chosen.

    /// A service whose probing providers point at a closed port, so a real
    /// Ollama/LM Studio on the machine running the tests cannot be picked up.
    fn test_service(dir: &tempfile::TempDir) -> AiService {
        let mut service = AiService::new(dir.path().to_path_buf());
        for pt in [AiProviderType::Ollama, AiProviderType::LmStudio] {
            service.config.providers.entry(pt).or_default().endpoint =
                Some("http://127.0.0.1:1".to_string());
        }
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some("__gitduda_nonexistent_copilot__".to_string());
        service.init_providers();
        service
    }

    fn copilot_mock_executable(dir: &tempfile::TempDir) -> std::path::PathBuf {
        copilot_mock_executable_with_log(dir, None)
    }

    fn copilot_mock_executable_with_log(
        dir: &tempfile::TempDir,
        invocations_log: Option<&std::path::Path>,
    ) -> std::path::PathBuf {
        let log_prelude = invocations_log
            .map(|path| {
                let log_json = serde_json::to_string(&path.to_string_lossy().as_ref()).unwrap();
                format!("const fs = require('fs');\nfs.appendFileSync({log_json}, '1\\n');\n")
            })
            .unwrap_or_default();
        let script = dir.path().join("copilot-acp-mock.js");
        let source = r#"
__LOG_PRELUDE__const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, models:['gpt-4o'], account:{login:'octocat'}}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'session-44', models:['gpt-4o'], accountLabel:'octocat'}}) + '\n');
  } else if (message.method === 'session/prompt') {
    const prompt = message.params && message.params.prompt && message.params.prompt[0] ? message.params.prompt[0].text : '';
    const commit = prompt.includes('Generate a concise git commit message');
    const text = commit
      ? 'feat(ai): integrate Copilot ACP\n\nAdd the Copilot CLI transport.'
      : JSON.stringify({summary:'Copilot CLI explained the diff',details:['ACP was used','No tools were granted'],risks:['No destructive operations'],tests:'Mock transport'});
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionUpdate:'agent_message_chunk', update:{content:[{type:'text', text}]}}}) + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{content:[{type:'text', text}]}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        std::fs::write(&script, source.replace("__LOG_PRELUDE__", &log_prelude)).unwrap();

        #[cfg(windows)]
        {
            let executable = dir.path().join("copilot-mock.cmd");
            let mut file = std::fs::File::create(&executable).unwrap();
            use std::io::Write;
            writeln!(file, "@echo off").unwrap();
            writeln!(
                file,
                "\"{}\" \"{}\" %*",
                std::env::var("NODE_EXE").unwrap_or_else(|_| "node.exe".to_string()),
                script.to_string_lossy()
            )
            .unwrap();
            executable
        }

        #[cfg(not(windows))]
        {
            let executable = dir.path().join("copilot-mock");
            let mut file = std::fs::File::create(&executable).unwrap();
            use std::io::Write;
            writeln!(file, "#!/bin/sh").unwrap();
            writeln!(
                file,
                "exec node '{}' \"$@\"",
                script.to_string_lossy().replace('\'', "'\\''")
            )
            .unwrap();
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))
                    .unwrap();
            }
            executable
        }
    }

    #[tokio::test]
    async fn copilot_in_dir_generates_commit_message_and_records_ledger() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let executable = copilot_mock_executable(&dir);
        let mut service = test_service(&dir);
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some(executable.to_string_lossy().to_string());
        service.config.active_provider = Some(AiProviderType::GithubCopilot);
        service.init_providers();

        let message = service
            .generate_commit_message_in_dir(
                "diff --git a/src/a.ts b/src/a.ts\n+export const a = 1;\n".to_string(),
                Some(dir.path()),
            )
            .await
            .unwrap();

        assert!(message.summary.starts_with("feat(ai):"));
        assert!(message.body.is_some());
        let ledger = service.get_ledger();
        assert_eq!(ledger[0].provider_type, AiProviderType::GithubCopilot);
        assert!(!ledger[0].is_local);
        assert_eq!(ledger[0].feature, "commit_message");
    }

    #[tokio::test]
    async fn copilot_in_dir_explains_diff_as_structured_text() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let executable = copilot_mock_executable(&dir);
        let mut service = test_service(&dir);
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some(executable.to_string_lossy().to_string());
        service.config.active_provider = Some(AiProviderType::GithubCopilot);
        service.init_providers();

        let response = service
            .generate_text_for_feature_in_dir(
                "explain_diff",
                AiTaskTier::CodeReview,
                "Explain the diff as JSON",
                "Explain this diff: diff --git a/a.rs b/a.rs",
                Some(1200),
                Some(dir.path()),
            )
            .await
            .unwrap();

        assert!(response.contains("Copilot CLI explained the diff"));
        assert!(serde_json::from_str::<serde_json::Value>(&response).is_ok());
    }

    #[tokio::test]
    async fn copilot_is_blocked_before_acp_in_offline_mode() {
        let dir = tempfile::tempdir().unwrap();
        let executable = copilot_mock_executable(&dir);
        let mut service = test_service(&dir);
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some(executable.to_string_lossy().to_string());
        service.config.active_provider = Some(AiProviderType::GithubCopilot);
        service.init_providers();
        let _offline = crate::services::security::test_support::offline();

        let error = service
            .generate_commit_message_in_dir(
                "diff --git a/a.rs b/a.rs".to_string(),
                Some(dir.path()),
            )
            .await
            .unwrap_err();
        assert!(
            error.to_lowercase().contains("offline") || error.to_lowercase().contains("security")
        );
    }

    fn set_key(service: &mut AiService, pt: AiProviderType, key: &str) {
        service.config.providers.entry(pt).or_default().api_key = Some(key.to_string());
        service.init_providers();
    }

    /// Point a keyed cloud provider at a closed port so that, if resolution
    /// ever did fall through to it, the failure stays on this machine.
    fn dead_end(service: &mut AiService, pt: AiProviderType) {
        service.config.providers.entry(pt).or_default().endpoint =
            Some("http://127.0.0.1:1".to_string());
        service.init_providers();
    }

    #[tokio::test]
    async fn resolve_provider_refuses_to_substitute_an_unchosen_provider() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");
        // Chosen provider has no key, so it is unavailable — while Gemini,
        // configured at some point in the past, reports available.
        service.config.active_provider = Some(AiProviderType::Anthropic);

        let err = service
            .resolve_provider()
            .await
            .map(|(_, pt)| pt)
            .unwrap_err();
        assert!(err.contains("Anthropic Claude"), "{err}");
        assert!(err.contains("Settings"), "{err}");
    }

    #[tokio::test]
    async fn generate_commit_message_never_hands_the_diff_to_a_substitute_provider() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");
        dead_end(&mut service, AiProviderType::GoogleGemini);
        service.config.active_provider = Some(AiProviderType::Anthropic);

        let err = service
            .generate_commit_message("diff --git a/a.rs b/a.rs\n+secret\n".to_string())
            .await
            .unwrap_err();
        assert!(err.contains("Anthropic Claude"), "{err}");
        assert!(!err.to_lowercase().contains("gemini"), "{err}");
    }

    #[tokio::test]
    async fn generate_text_never_hands_the_prompt_to_a_substitute_provider() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");
        dead_end(&mut service, AiProviderType::GoogleGemini);
        service.config.active_provider = Some(AiProviderType::Anthropic);

        let err = service
            .generate_text(
                CONFLICT_RESOLUTION_PROMPT,
                "<<<<<<< ours\nsecret\n=======\ntheirs\n>>>>>>>",
                None,
            )
            .await
            .unwrap_err();
        assert!(err.contains("Anthropic Claude"), "{err}");
        assert!(!err.to_lowercase().contains("gemini"), "{err}");
    }

    #[tokio::test]
    async fn resolve_provider_uses_the_provider_the_user_selected() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::Anthropic, "test-key");
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");
        service.config.active_provider = Some(AiProviderType::Anthropic);

        let (_, pt) = service
            .resolve_provider()
            .await
            .expect("chosen provider is available");
        assert_eq!(pt, AiProviderType::Anthropic);
    }

    #[tokio::test]
    async fn resolve_provider_still_scans_when_nothing_is_selected() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        assert!(service.config.active_provider.is_none());
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");

        let (_, pt) = service
            .resolve_provider()
            .await
            .expect("a configured provider should still be found");
        assert_eq!(pt, AiProviderType::GoogleGemini);
        assert!(service.find_available_provider().await.is_some());
    }

    #[tokio::test]
    async fn test_unavailable_reason_is_generic_when_nothing_is_configured() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(&dir);
        assert!(service.config.active_provider.is_none());

        let reason = service.unavailable_reason().await.expect("unavailable");
        assert!(reason.contains("No AI provider available"), "{reason}");
    }

    #[tokio::test]
    async fn test_unavailable_reason_is_none_for_the_chosen_provider() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::Anthropic, "test-key");
        service.config.active_provider = Some(AiProviderType::Anthropic);

        assert!(service.unavailable_reason().await.is_none());
        assert!(service.has_available_provider().await);
    }

    #[tokio::test]
    async fn test_task_route_override_and_fallback() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        set_key(&mut service, AiProviderType::Anthropic, "test-key");
        set_key(&mut service, AiProviderType::GoogleGemini, "test-key");
        service.config.active_provider = Some(AiProviderType::Anthropic);

        // Route FastText to GoogleGemini with a specific model
        service
            .set_task_route(
                AiTaskTier::FastText,
                Some(AiTaskRoute {
                    provider: AiProviderType::GoogleGemini,
                    model: Some("gemini-2.5-flash".to_string()),
                    reasoning_effort: None,
                    context_tier: None,
                }),
            )
            .unwrap();

        let (_, pt_fast, model_fast) = service
            .resolve_provider_for_tier(AiTaskTier::FastText)
            .await
            .unwrap();
        assert_eq!(pt_fast, AiProviderType::GoogleGemini);
        assert_eq!(model_fast.as_deref(), Some("gemini-2.5-flash"));

        // CodeReview has no override, so it falls back to active provider (Anthropic)
        let (_, pt_review, _) = service
            .resolve_provider_for_tier(AiTaskTier::CodeReview)
            .await
            .unwrap();
        assert_eq!(pt_review, AiProviderType::Anthropic);

        // If the routed provider for ReasoningMerge is unavailable, it falls back to active provider
        service
            .set_task_route(
                AiTaskTier::ReasoningMerge,
                Some(AiTaskRoute {
                    provider: AiProviderType::OpenAi, // no API key configured
                    model: None,
                    reasoning_effort: None,
                    context_tier: None,
                }),
            )
            .unwrap();
        let (_, pt_merge, _) = service
            .resolve_provider_for_tier(AiTaskTier::ReasoningMerge)
            .await
            .unwrap();
        assert_eq!(pt_merge, AiProviderType::Anthropic);
    }

    #[tokio::test]
    async fn test_ledger_recording_and_privacy_badge() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        service
            .set_active_provider(AiProviderType::Anthropic)
            .unwrap();
        service
            .providers
            .insert(AiProviderType::Anthropic, Arc::new(StubProvider));

        let badge = service
            .active_route_info(Some(AiTaskTier::FastText))
            .await
            .unwrap();
        assert_eq!(badge.provider_type, AiProviderType::Anthropic);
        assert!(!badge.is_local);
        assert_eq!(badge.tier, Some(AiTaskTier::FastText));

        service
            .set_commit_prompt(Some("Write in Portuguese (pt-BR)".to_string()))
            .unwrap();
        let _ = service
            .generate_commit_message("diff --git a/x b/x".to_string())
            .await
            .unwrap();
        let _ = service
            .generate_text_for_feature(
                "vibe_check",
                AiTaskTier::CodeReview,
                "sys",
                "user diff",
                Some(100),
            )
            .await
            .unwrap();

        let entries = service.get_ledger();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].feature, "vibe_check");
        assert_eq!(entries[0].task_tier, AiTaskTier::CodeReview);
        assert!(entries[0].prompt_text.contains("=== System Prompt ==="));
        assert!(entries[0].prompt_text.contains("sys"));
        assert!(entries[0].prompt_text.contains("user diff"));
        assert!(entries[0].response_text.is_some());
        assert_eq!(entries[1].feature, "commit_message");
        assert_eq!(entries[1].task_tier, AiTaskTier::FastText);
        assert!(entries[1]
            .prompt_text
            .contains("Write in Portuguese (pt-BR)"));
        assert!(entries[1].response_text.is_some());

        let summary = service.get_privacy_summary();
        assert_eq!(summary.total_calls, 2);
        assert_eq!(summary.cloud_calls, 2);
        assert_eq!(summary.local_calls, 0);

        service.clear_ledger();
        assert!(service.get_ledger().is_empty());
    }

    #[derive(Default)]
    struct CapturedPrompts {
        commit_diffs: Vec<String>,
        text_calls: Vec<(String, String)>,
        stream_calls: Vec<(String, String)>,
    }

    impl CapturedPrompts {
        fn total_calls(&self) -> usize {
            self.commit_diffs.len() + self.text_calls.len() + self.stream_calls.len()
        }
    }

    struct CaptureProvider {
        provider_type: AiProviderType,
        captured: Arc<std::sync::Mutex<CapturedPrompts>>,
    }

    impl CaptureProvider {
        fn new(provider_type: AiProviderType) -> (Self, Arc<std::sync::Mutex<CapturedPrompts>>) {
            let captured = Arc::new(std::sync::Mutex::new(CapturedPrompts::default()));
            (
                Self {
                    provider_type,
                    captured: Arc::clone(&captured),
                },
                captured,
            )
        }
    }

    #[async_trait]
    impl AiProvider for CaptureProvider {
        fn provider_type(&self) -> AiProviderType {
            self.provider_type
        }

        fn name(&self) -> &str {
            "capture"
        }

        async fn is_available(&self) -> bool {
            true
        }

        async fn list_models(&self) -> Result<Vec<String>, String> {
            Ok(vec![])
        }

        async fn generate_commit_message(
            &self,
            diff: &str,
            _model: Option<&str>,
        ) -> Result<GeneratedCommitMessage, String> {
            self.captured
                .lock()
                .unwrap()
                .commit_diffs
                .push(diff.to_string());
            Ok(GeneratedCommitMessage {
                summary: "feat: captured".to_string(),
                body: None,
            })
        }

        async fn generate_text(
            &self,
            system_prompt: &str,
            user_prompt: &str,
            _model: Option<&str>,
            _max_tokens: Option<u32>,
        ) -> Result<String, String> {
            self.captured
                .lock()
                .unwrap()
                .text_calls
                .push((system_prompt.to_string(), user_prompt.to_string()));
            Ok("captured text".to_string())
        }

        async fn generate_text_stream_with_options(
            &self,
            system_prompt: &str,
            user_prompt: &str,
            _options: AiRequestOptions<'_>,
            chunk_tx: mpsc::Sender<String>,
            _cancel_token: CancellationToken,
        ) -> Result<String, String> {
            self.captured
                .lock()
                .unwrap()
                .stream_calls
                .push((system_prompt.to_string(), user_prompt.to_string()));
            let _ = chunk_tx.send("captured stream".to_string()).await;
            Ok("captured stream".to_string())
        }
    }

    #[tokio::test]
    async fn dlp_cloud_default_redact_covers_all_egress_points() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        assert_eq!(service.config.secret_guard_mode, AiSecretGuardMode::Redact);
        let (provider, captured) = CaptureProvider::new(AiProviderType::Anthropic);
        service
            .set_active_provider(AiProviderType::Anthropic)
            .unwrap();
        service
            .providers
            .insert(AiProviderType::Anthropic, Arc::new(provider));

        let gh_token = "ghp_0123456789abcdefghij";
        let aws_key = "AKIAIOSFODNN7EXAMPLE";

        // 1. commit_message without custom prompt
        service
            .generate_commit_message(format!("diff --git a/a b/a\n+const t = \"{gh_token}\";\n"))
            .await
            .unwrap();

        // 2. commit_message with custom prompt
        service
            .set_commit_prompt(Some(format!("Always follow spec {aws_key}")))
            .unwrap();
        service
            .generate_commit_message(format!("diff --git a/b b/b\n+const t = \"{gh_token}\";\n"))
            .await
            .unwrap();

        // 3. generate_text_for_feature_in_dir
        service
            .generate_text_for_feature_in_dir(
                "explain_diff",
                AiTaskTier::CodeReview,
                &format!("sys {aws_key}"),
                &format!("user {gh_token}"),
                Some(128),
                None,
            )
            .await
            .unwrap();

        // 4. generate_text_stream_for_feature_in_dir
        let (tx, mut rx) = mpsc::channel(8);
        service
            .generate_text_stream_for_feature_in_dir(
                "chat_stream",
                AiTaskTier::CodeReview,
                &format!("sys {aws_key}"),
                &format!("user {gh_token}"),
                Some(128),
                None,
                tx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let _ = rx.try_recv();

        let cap = captured.lock().unwrap();
        assert_eq!(cap.commit_diffs.len(), 1);
        assert!(!cap.commit_diffs[0].contains(gh_token));
        assert!(cap.commit_diffs[0].contains("[REDACTED:GITHUB_TOKEN#1]"));

        assert_eq!(cap.text_calls.len(), 2);
        // Custom commit prompt call (2 findings: AWS key in custom prompt, GH token in diff)
        assert!(!cap.text_calls[0].1.contains(aws_key));
        assert!(!cap.text_calls[0].1.contains(gh_token));
        assert!(cap.text_calls[0].1.contains("[REDACTED:AWS_KEY#1]"));
        assert!(cap.text_calls[0].1.contains("[REDACTED:GITHUB_TOKEN#2]"));
        // generate_text_for_feature_in_dir (continuous numbering across system & user)
        assert!(!cap.text_calls[1].0.contains(aws_key));
        assert!(!cap.text_calls[1].1.contains(gh_token));
        assert!(cap.text_calls[1].0.contains("[REDACTED:AWS_KEY#1]"));
        assert!(cap.text_calls[1].1.contains("[REDACTED:GITHUB_TOKEN#2]"));

        assert_eq!(cap.stream_calls.len(), 1);
        assert!(!cap.stream_calls[0].0.contains(aws_key));
        assert!(!cap.stream_calls[0].1.contains(gh_token));
        assert!(cap.stream_calls[0].0.contains("[REDACTED:AWS_KEY#1]"));
        assert!(cap.stream_calls[0].1.contains("[REDACTED:GITHUB_TOKEN#2]"));
        drop(cap);

        let entries = service.get_ledger();
        assert_eq!(entries.len(), 4);
        for entry in &entries {
            assert!(!entry.prompt_text.contains(gh_token));
            assert!(!entry.prompt_text.contains(aws_key));
        }
        let summary = service.get_privacy_summary();
        assert_eq!(summary.redacted_secrets_count, 7);
    }

    #[tokio::test]
    async fn dlp_redacts_pem_before_max_diff_bytes_truncation() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        let (provider, captured) = CaptureProvider::new(AiProviderType::Anthropic);
        service
            .set_active_provider(AiProviderType::Anthropic)
            .unwrap();
        service
            .providers
            .insert(AiProviderType::Anthropic, Arc::new(provider));

        let body_line = "MIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyz+/==";
        let repeated_body =
            format!("+{body_line}\n").repeat((MAX_DIFF_BYTES / body_line.len()) + 5);
        assert!(repeated_body.len() > MAX_DIFF_BYTES);

        // Full PEM exceeding MAX_DIFF_BYTES
        let full_pem_diff = format!(
            "diff --git a/key.pem b/key.pem\n+-----BEGIN RSA PRIVATE KEY-----\n{repeated_body}+-----END RSA PRIVATE KEY-----\n"
        );
        service
            .generate_commit_message(full_pem_diff)
            .await
            .unwrap();

        // Truncated PEM without END marker
        let truncated_pem_diff = format!(
            "diff --git a/key2.pem b/key2.pem\n+-----BEGIN RSA PRIVATE KEY-----\n{repeated_body}"
        );
        service
            .generate_commit_message(truncated_pem_diff)
            .await
            .unwrap();

        let cap = captured.lock().unwrap();
        assert_eq!(cap.commit_diffs.len(), 2);
        for sent in &cap.commit_diffs {
            assert!(!sent.contains(body_line), "PEM body leaked to provider");
            assert!(sent.contains("[REDACTED:PRIVATE_KEY#1]"));
        }
        drop(cap);

        for entry in service.get_ledger() {
            assert!(!entry.prompt_text.contains(body_line));
            assert_eq!(entry.redacted_secrets_count, 1);
        }
    }

    #[tokio::test]
    async fn dlp_cloud_block_aborts_before_provider_call_and_redacts_ledger() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let mut service = test_service(&dir);
        service.config.secret_guard_mode = AiSecretGuardMode::Block;
        let (provider, captured) = CaptureProvider::new(AiProviderType::Anthropic);
        service
            .set_active_provider(AiProviderType::Anthropic)
            .unwrap();
        service
            .providers
            .insert(AiProviderType::Anthropic, Arc::new(provider));

        let secret = "ghp_0123456789abcdefghij";

        let err_commit = service
            .generate_commit_message(format!("diff --git a/a b/a\n+const t = \"{secret}\";\n"))
            .await
            .unwrap_err();
        assert!(err_commit.contains("1 potential secret(s) detected"));
        assert!(err_commit.contains("GITHUB_TOKEN=1"));
        assert!(!err_commit.contains(secret));

        let err_text = service
            .generate_text_for_feature_in_dir(
                "vibe_check",
                AiTaskTier::CodeReview,
                "sys",
                &format!("token = \"{secret}\""),
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(err_text.contains("GITHUB_TOKEN=1"));
        assert!(!err_text.contains(secret));

        let (tx, _rx) = mpsc::channel(8);
        let err_stream = service
            .generate_text_stream_for_feature_in_dir(
                "chat_stream",
                AiTaskTier::CodeReview,
                "sys",
                &format!("token = \"{secret}\""),
                None,
                None,
                tx,
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(err_stream.contains("GITHUB_TOKEN=1"));
        assert!(!err_stream.contains(secret));

        assert_eq!(captured.lock().unwrap().total_calls(), 0);

        let entries = service.get_ledger();
        assert_eq!(entries.len(), 3);
        for entry in &entries {
            assert!(!entry.success);
            assert!(!entry.prompt_text.contains(secret));
            assert_eq!(entry.redacted_secrets_count, 1);
        }
        assert_eq!(service.get_privacy_summary().redacted_secrets_count, 3);
    }

    #[tokio::test]
    async fn dlp_off_and_local_provider_bypass_redaction() {
        let _policy = no_policy();
        let secret = "ghp_0123456789abcdefghij";

        // Cloud with secret_guard_mode == Off
        let dir_off = tempfile::tempdir().unwrap();
        let mut svc_off = test_service(&dir_off);
        svc_off.config.secret_guard_mode = AiSecretGuardMode::Off;
        let (cloud_provider, cloud_cap) = CaptureProvider::new(AiProviderType::Anthropic);
        svc_off
            .set_active_provider(AiProviderType::Anthropic)
            .unwrap();
        svc_off
            .providers
            .insert(AiProviderType::Anthropic, Arc::new(cloud_provider));
        svc_off
            .generate_text_for_feature_in_dir(
                "explain_diff",
                AiTaskTier::CodeReview,
                "sys",
                &format!("+const t = \"{secret}\";"),
                None,
                None,
            )
            .await
            .unwrap();
        assert!(cloud_cap.lock().unwrap().text_calls[0].1.contains(secret));
        assert_eq!(svc_off.get_privacy_summary().redacted_secrets_count, 0);

        // Local Ollama with default Redact
        let dir_local = tempfile::tempdir().unwrap();
        let mut svc_local = test_service(&dir_local);
        svc_local.config.secret_guard_mode = AiSecretGuardMode::Redact;
        svc_local
            .config
            .providers
            .entry(AiProviderType::Ollama)
            .or_default()
            .endpoint = Some("http://localhost:11434".to_string());
        let (local_provider, local_cap) = CaptureProvider::new(AiProviderType::Ollama);
        svc_local
            .set_active_provider(AiProviderType::Ollama)
            .unwrap();
        svc_local
            .providers
            .insert(AiProviderType::Ollama, Arc::new(local_provider));
        svc_local
            .generate_text_for_feature_in_dir(
                "explain_diff",
                AiTaskTier::CodeReview,
                "sys",
                &format!("+const t = \"{secret}\";"),
                None,
                None,
            )
            .await
            .unwrap();
        assert!(local_cap.lock().unwrap().text_calls[0].1.contains(secret));
        assert_eq!(svc_local.get_privacy_summary().redacted_secrets_count, 0);
        // Ledger still redacts stored prompt text even on bypass.
        assert!(!svc_local.get_ledger()[0].prompt_text.contains(secret));
    }

    #[tokio::test]
    async fn dlp_rejects_loopback_host_bypass_endpoints() {
        let _policy = no_policy();
        let secret = "ghp_0123456789abcdefghij";

        for (provider_type, endpoint) in [
            (AiProviderType::Ollama, "http://localhost.evil.test:11434"),
            (AiProviderType::Ollama, "http://127.0.0.1.nip.io:11434"),
            (AiProviderType::LmStudio, "http://localhost@evil.test/v1"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let mut service = test_service(&dir);
            service
                .config
                .providers
                .entry(provider_type)
                .or_default()
                .endpoint = Some(endpoint.to_string());
            assert!(
                !service.is_local_provider(provider_type),
                "{endpoint} must not be treated as loopback"
            );

            let (provider, captured) = CaptureProvider::new(provider_type);
            service.set_active_provider(provider_type).unwrap();
            service.providers.insert(provider_type, Arc::new(provider));

            service
                .generate_text_for_feature_in_dir(
                    "explain_diff",
                    AiTaskTier::CodeReview,
                    "sys",
                    &format!("+const t = \"{secret}\";"),
                    None,
                    None,
                )
                .await
                .unwrap();

            let sent = &captured.lock().unwrap().text_calls[0].1;
            assert!(!sent.contains(secret), "{endpoint} bypassed DLP");
            assert!(sent.contains("[REDACTED:GITHUB_TOKEN#1]"));
            assert_eq!(service.get_privacy_summary().redacted_secrets_count, 1);
        }
    }

    #[tokio::test]
    async fn get_providers_snapshot_is_instant_and_never_spawns_copilot() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let invocations_log = dir.path().join("invocations.log");
        let executable = copilot_mock_executable_with_log(&dir, Some(&invocations_log));
        let mut service = test_service(&dir);
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some(executable.to_string_lossy().to_string());
        service.config.active_provider = Some(AiProviderType::GithubCopilot);
        service.init_providers();

        let infos = service.get_providers_snapshot().await;

        assert!(
            !invocations_log.exists(),
            "snapshot must not spawn Copilot CLI"
        );

        let copilot = infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::GithubCopilot)
            .unwrap();
        assert!(!copilot.probed);
        assert!(!copilot.available);
        assert_eq!(
            copilot.cli_status.as_ref().unwrap().state,
            CliAvailabilityState::Unchecked
        );

        let openai = infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::OpenAi)
            .unwrap();
        assert!(openai.probed);
        assert!(!openai.available);
        assert!(openai.models.is_empty());

        let anthropic = infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::Anthropic)
            .unwrap();
        assert!(anthropic.probed);
        assert!(!anthropic.available);
        assert!(!anthropic.models.is_empty());

        let gemini = infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::GoogleGemini)
            .unwrap();
        assert!(gemini.probed);
        assert!(!gemini.available);
        assert!(!gemini.models.is_empty());
    }

    #[tokio::test]
    async fn get_providers_info_skips_inactive_copilot_live_probe() {
        let _policy = no_policy();
        let dir = tempfile::tempdir().unwrap();
        let invocations_log = dir.path().join("invocations.log");
        let executable = copilot_mock_executable_with_log(&dir, Some(&invocations_log));
        let mut service = test_service(&dir);
        service
            .config
            .providers
            .entry(AiProviderType::GithubCopilot)
            .or_default()
            .executable_path = Some(executable.to_string_lossy().to_string());
        service.init_providers();

        // Inactive and unrouted Copilot skips live ACP probe
        let infos = service.get_providers_info().await;
        assert!(
            !invocations_log.exists(),
            "inactive Copilot must not be live-probed"
        );
        let copilot = infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::GithubCopilot)
            .unwrap();
        assert!(!copilot.probed);
        assert_eq!(
            copilot.cli_status.as_ref().unwrap().state,
            CliAvailabilityState::Unchecked
        );

        // Once routed on a task tier, live probe runs and caches Authenticated status
        service
            .set_task_route(
                AiTaskTier::CodeReview,
                Some(AiTaskRoute {
                    provider: AiProviderType::GithubCopilot,
                    model: None,
                    reasoning_effort: None,
                    context_tier: None,
                }),
            )
            .unwrap();
        let routed_infos = service.get_providers_info().await;
        assert_eq!(
            std::fs::read_to_string(&invocations_log)
                .unwrap()
                .lines()
                .count(),
            1
        );
        let copilot_routed = routed_infos
            .iter()
            .find(|i| i.provider_type == AiProviderType::GithubCopilot)
            .unwrap();
        assert!(copilot_routed.probed);
        assert!(copilot_routed.available);
        assert_eq!(
            copilot_routed.cli_status.as_ref().unwrap().state,
            CliAvailabilityState::Authenticated
        );
    }

    #[tokio::test]
    async fn openai_compatible_list_models_and_probe_without_key_make_no_network_calls() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let provider = OpenAiCompatibleProvider::new(
            AiProviderType::OpenAi,
            "OpenAI".to_string(),
            format!("http://{addr}/v1"),
            None,
        );

        assert!(provider.list_models().await.unwrap().is_empty());
        assert_eq!(provider.probe().await, (false, Vec::new()));
        assert_eq!(provider.cached_probe().await, Some((false, Vec::new())));
        assert!(matches!(
            listener.accept(),
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock
        ));
    }

    mod api_key_storage {
        use super::*;
        use crate::services::ai::config::tests::MemorySecretStore;
        use std::sync::atomic::Ordering;
        use std::sync::Arc;

        fn store_service(dir: &tempfile::TempDir, store: &Arc<MemorySecretStore>) -> AiService {
            AiService::new_with_store(dir.path().to_path_buf(), store.clone())
        }

        #[test]
        fn set_api_key_goes_to_keyring_not_disk_and_survives_reload() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            service
                .set_api_key(AiProviderType::OpenAi, Some("sk-new".to_string()))
                .unwrap();

            let raw = std::fs::read_to_string(dir.path().join("ai_config.json")).unwrap();
            assert!(!raw.contains("sk-new"));
            assert_eq!(service.config.active_provider, Some(AiProviderType::OpenAi));
            let reloaded = store_service(&dir, &store);
            assert_eq!(
                reloaded.config.providers[&AiProviderType::OpenAi]
                    .api_key
                    .as_deref(),
                Some("sk-new")
            );
        }

        #[test]
        fn set_api_key_keyring_failure_is_surfaced_and_changes_nothing() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            store.fail.store(true, Ordering::SeqCst);

            let err = service
                .set_api_key(AiProviderType::OpenAi, Some("sk-new".to_string()))
                .unwrap_err();

            assert!(err.contains("OS keyring"));
            assert!(!service
                .config
                .providers
                .contains_key(&AiProviderType::OpenAi));
            assert!(!dir.path().join("ai_config.json").exists());
        }

        #[test]
        fn local_provider_settings_can_be_saved_when_keyring_is_unavailable() {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(
                dir.path().join("ai_config.json"),
                r#"{"activeProvider":"ollama","providers":{"ollama":{"enabled":true,"model":"llama3.2"},"open_ai":{"enabled":false}}}"#,
            )
            .unwrap();
            let store = Arc::new(MemorySecretStore::default());
            store.fail.store(true, Ordering::SeqCst);
            let mut service = store_service(&dir, &store);

            service.set_active_provider(AiProviderType::Ollama).unwrap();

            assert_eq!(service.config.active_provider, Some(AiProviderType::Ollama));
            assert!(service
                .config
                .key_errors
                .contains_key(&AiProviderType::OpenAi));
            let raw = std::fs::read_to_string(dir.path().join("ai_config.json")).unwrap();
            assert!(raw.contains("llama3.2"));
        }

        #[test]
        fn clearing_api_key_deletes_it_from_keyring() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            service
                .set_api_key(AiProviderType::Anthropic, Some("k".to_string()))
                .unwrap();

            service
                .set_api_key(AiProviderType::Anthropic, None)
                .unwrap();

            assert!(store.secrets.lock().unwrap().is_empty());
            assert!(service.config.providers[&AiProviderType::Anthropic]
                .api_key
                .is_none());
        }

        #[tokio::test]
        async fn provider_info_reports_keyring_failure() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(
                dir.path().join("ai_config.json"),
                r#"{"activeProvider":"ollama","providers":{"ollama":{"enabled":true,"model":"llama3.2"},"open_ai":{"enabled":true}}}"#,
            )
            .unwrap();
            let store = Arc::new(MemorySecretStore::default());
            store.fail.store(true, Ordering::SeqCst);
            let service = store_service(&dir, &store);

            let infos = service.get_providers_info().await;

            let openai = infos
                .iter()
                .find(|i| i.provider_type == AiProviderType::OpenAi)
                .unwrap();
            assert!(openai.key_error.as_deref().unwrap().contains("keyring"));
            assert!(infos
                .iter()
                .filter(|i| !i.requires_api_key)
                .all(|i| i.key_error.is_none()));
        }

        #[tokio::test]
        async fn set_api_key_preserves_unrelated_provider_cache() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let invocations_log = dir.path().join("invocations.log");
            let executable = copilot_mock_executable_with_log(&dir, Some(&invocations_log));
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            service
                .set_endpoint(
                    AiProviderType::Ollama,
                    Some("http://127.0.0.1:1".to_string()),
                )
                .unwrap();
            service
                .set_endpoint(
                    AiProviderType::LmStudio,
                    Some("http://127.0.0.1:1".to_string()),
                )
                .unwrap();
            service
                .set_executable_path(
                    AiProviderType::GithubCopilot,
                    Some(executable.to_string_lossy().to_string()),
                )
                .unwrap();
            service
                .set_active_provider(AiProviderType::GithubCopilot)
                .unwrap();

            let initial = service.get_providers_info().await;
            let copilot_initial = initial
                .iter()
                .find(|i| i.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert!(copilot_initial.probed);
            assert!(copilot_initial.available);
            assert_eq!(
                std::fs::read_to_string(&invocations_log)
                    .unwrap()
                    .lines()
                    .count(),
                1
            );

            // Saving an OpenAI key rebuilds only OpenAI, preserving Copilot's probe cache.
            service
                .set_api_key(AiProviderType::OpenAi, Some("sk-unrelated".to_string()))
                .unwrap();

            let snapshot = service.get_providers_snapshot().await;
            let copilot_after = snapshot
                .iter()
                .find(|i| i.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert!(copilot_after.probed);
            assert!(copilot_after.available);
            assert_eq!(
                copilot_after.cli_status.as_ref().unwrap().state,
                CliAvailabilityState::Authenticated
            );
            assert_eq!(
                std::fs::read_to_string(&invocations_log)
                    .unwrap()
                    .lines()
                    .count(),
                1
            );
        }

        #[test]
        fn blank_api_key_clears_instead_of_storing_an_empty_secret() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            service
                .set_api_key(AiProviderType::OpenAi, Some("k".to_string()))
                .unwrap();

            service
                .set_api_key(AiProviderType::OpenAi, Some("  ".to_string()))
                .unwrap();

            assert!(store.secrets.lock().unwrap().is_empty());
            assert!(service.config.providers[&AiProviderType::OpenAi]
                .api_key
                .is_none());
        }

        #[test]
        fn unreadable_keyring_blocks_saves_so_legacy_key_is_not_lost() {
            let dir = tempfile::tempdir().unwrap();
            let legacy = r#"{"activeProvider":"open_ai","providers":{"open_ai":{"enabled":true,"model":"gpt-4o","endpoint":"https://example.test","apiKey":"sk-legacy"},"ollama":{"enabled":true,"model":"llama3.2"}}}"#;
            std::fs::write(dir.path().join("ai_config.json"), legacy).unwrap();
            let store = Arc::new(MemorySecretStore::default());
            store.fail.store(true, Ordering::SeqCst);
            let mut service = store_service(&dir, &store);

            assert_eq!(service.config.active_provider, Some(AiProviderType::OpenAi));
            assert_eq!(
                service.config.providers[&AiProviderType::OpenAi]
                    .model
                    .as_deref(),
                Some("gpt-4o")
            );
            assert_eq!(
                service.config.providers[&AiProviderType::OpenAi]
                    .endpoint
                    .as_deref(),
                Some("https://example.test")
            );
            assert_eq!(
                service.config.providers[&AiProviderType::OpenAi]
                    .api_key
                    .as_deref(),
                Some("sk-legacy")
            );
            assert_eq!(
                service.config.providers[&AiProviderType::Ollama]
                    .model
                    .as_deref(),
                Some("llama3.2")
            );
            assert!(service.set_active_provider(AiProviderType::Ollama).is_err());
            assert_eq!(service.config.active_provider, Some(AiProviderType::OpenAi));
            assert!(service
                .set_model(AiProviderType::OpenAi, Some("changed".to_string()))
                .is_err());
            assert_eq!(
                service.config.providers[&AiProviderType::OpenAi]
                    .model
                    .as_deref(),
                Some("gpt-4o")
            );
            assert!(service
                .set_endpoint(
                    AiProviderType::OpenAi,
                    Some("https://changed.example.test".to_string())
                )
                .is_err());
            assert_eq!(
                service.config.providers[&AiProviderType::OpenAi]
                    .endpoint
                    .as_deref(),
                Some("https://example.test")
            );
            assert!(service
                .set_task_route(
                    AiTaskTier::FastText,
                    Some(AiTaskRoute {
                        provider: AiProviderType::Ollama,
                        model: None,
                        reasoning_effort: None,
                        context_tier: None,
                    })
                )
                .is_err());
            assert!(service.config.task_routes.is_empty());
            assert!(service
                .set_api_key(AiProviderType::OpenAi, Some("x".to_string()))
                .is_err());

            let raw = std::fs::read_to_string(dir.path().join("ai_config.json")).unwrap();
            assert_eq!(raw, legacy);
        }

        #[tokio::test]
        async fn set_model_for_copilot_persists_and_clears_whitespace() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            service
                .set_model(
                    AiProviderType::GithubCopilot,
                    Some("  claude-haiku-5.5  ".to_string()),
                )
                .unwrap();

            let loaded = AiConfig::load_with(dir.path(), store.as_ref()).unwrap();
            assert_eq!(
                loaded.providers[&AiProviderType::GithubCopilot]
                    .model
                    .as_deref(),
                Some("claude-haiku-5.5")
            );

            let snapshot = service.get_providers_snapshot().await;
            let copilot = snapshot
                .iter()
                .find(|p| p.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert_eq!(copilot.selected_model.as_deref(), Some("claude-haiku-5.5"));

            service
                .set_model(AiProviderType::GithubCopilot, Some("   ".to_string()))
                .unwrap();
            let reloaded = AiConfig::load_with(dir.path(), store.as_ref()).unwrap();
            assert!(reloaded.providers[&AiProviderType::GithubCopilot]
                .model
                .is_none());

            let snapshot_after = service.get_providers_snapshot().await;
            let copilot_after = snapshot_after
                .iter()
                .find(|p| p.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert!(copilot_after.selected_model.is_none());
        }

        #[tokio::test]
        async fn set_commit_prompt_persists_and_clears_whitespace() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            assert!(service.get_commit_prompt().is_none());
            let initial_info = service.get_commit_prompt_info();
            assert!(!initial_info.is_custom);
            assert_eq!(initial_info.prompt, DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS);
            assert_eq!(
                initial_info.default_prompt,
                DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS
            );

            service
                .set_commit_prompt(Some(
                    "  Custom commit instructions with bullet list.  ".to_string(),
                ))
                .unwrap();
            assert_eq!(
                service.get_commit_prompt().as_deref(),
                Some("Custom commit instructions with bullet list.")
            );
            let custom_info = service.get_commit_prompt_info();
            assert!(custom_info.is_custom);
            assert_eq!(
                custom_info.prompt,
                "Custom commit instructions with bullet list."
            );

            let loaded = AiConfig::load_with(dir.path(), store.as_ref()).unwrap();
            assert_eq!(
                loaded.commit_prompt.as_deref(),
                Some("Custom commit instructions with bullet list.")
            );

            // Saving unchanged default normalizes back to None (is_custom = false).
            service
                .set_commit_prompt(Some(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS.to_string()))
                .unwrap();
            assert!(service.get_commit_prompt().is_none());
            assert!(!service.get_commit_prompt_info().is_custom);

            service
                .set_commit_prompt(Some("Custom".to_string()))
                .unwrap();
            service.set_commit_prompt(Some("   ".to_string())).unwrap();
            assert!(service.get_commit_prompt().is_none());
            let reloaded = AiConfig::load_with(dir.path(), store.as_ref()).unwrap();
            assert!(reloaded.commit_prompt.is_none());
        }

        #[tokio::test]
        async fn zai_billing_mode_switches_endpoint_and_isolates_keyring_keys() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            // Standard mode is default; saving a key stores under api-key:zai:standard.
            assert_eq!(
                service.endpoint_for(AiProviderType::Zai),
                ZaiBillingMode::Standard.endpoint()
            );
            service
                .set_api_key(AiProviderType::Zai, Some("std-key".to_string()))
                .unwrap();
            assert_eq!(
                store
                    .secrets
                    .lock()
                    .unwrap()
                    .get("api-key:zai:standard")
                    .map(String::as_str),
                Some("std-key")
            );

            // Switching to CodingPlan must NOT reuse std-key in memory or keyring.
            service
                .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::CodingPlan)
                .unwrap();
            assert_eq!(
                service.endpoint_for(AiProviderType::Zai),
                ZaiBillingMode::CodingPlan.endpoint()
            );
            assert!(service.config.providers[&AiProviderType::Zai]
                .api_key
                .is_none());

            let snapshot = service.get_providers_snapshot().await;
            let zai_info = snapshot
                .iter()
                .find(|p| p.provider_type == AiProviderType::Zai)
                .unwrap();
            assert_eq!(zai_info.billing_mode, Some(ZaiBillingMode::CodingPlan));
            assert_eq!(zai_info.endpoint, ZaiBillingMode::CodingPlan.endpoint());
            assert!(!zai_info.has_api_key);

            // Saving CodingPlan key writes to api-key:zai:coding_plan without touching standard.
            service
                .set_api_key(AiProviderType::Zai, Some("coding-key".to_string()))
                .unwrap();
            {
                let secrets = store.secrets.lock().unwrap();
                assert_eq!(
                    secrets.get("api-key:zai:standard").map(String::as_str),
                    Some("std-key")
                );
                assert_eq!(
                    secrets.get("api-key:zai:coding_plan").map(String::as_str),
                    Some("coding-key")
                );
            }

            // Switching back to Standard reloads std-key and restores Standard endpoint.
            service
                .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::Standard)
                .unwrap();
            assert_eq!(
                service.endpoint_for(AiProviderType::Zai),
                ZaiBillingMode::Standard.endpoint()
            );
            assert_eq!(
                service.config.providers[&AiProviderType::Zai]
                    .api_key
                    .as_deref(),
                Some("std-key")
            );

            // Clearing key only deletes the active mode's keyring entry.
            service.set_api_key(AiProviderType::Zai, None).unwrap();
            {
                let secrets = store.secrets.lock().unwrap();
                assert!(!secrets.contains_key("api-key:zai:standard"));
                assert_eq!(
                    secrets.get("api-key:zai:coding_plan").map(String::as_str),
                    Some("coding-key")
                );
            }
        }

        #[test]
        fn set_billing_mode_rejects_non_zai_and_blocks_on_secret_error() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            let non_zai = service
                .set_billing_mode(AiProviderType::Deepseek, ZaiBillingMode::CodingPlan)
                .unwrap_err();
            assert!(non_zai.contains("Z.AI"));

            // Simulate legacy secret_error blocking config mutations.
            let legacy = r#"{"activeProvider":"zai","providers":{"zai":{"enabled":true,"apiKey":"legacy-zai-key"}}}"#;
            let blocked_dir = tempfile::tempdir().unwrap();
            std::fs::write(blocked_dir.path().join("ai_config.json"), legacy).unwrap();
            let failing_store = Arc::new(MemorySecretStore::default());
            failing_store.fail.store(true, Ordering::SeqCst);
            let mut blocked_service = store_service(&blocked_dir, &failing_store);

            assert!(blocked_service
                .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::CodingPlan)
                .is_err());
            assert_eq!(
                std::fs::read_to_string(blocked_dir.path().join("ai_config.json")).unwrap(),
                legacy
            );
        }

        #[test]
        fn set_billing_mode_clears_default_mode_endpoint_but_keeps_custom_endpoint() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            service
                .set_endpoint(
                    AiProviderType::Zai,
                    Some(ZaiBillingMode::Standard.endpoint().to_string()),
                )
                .unwrap();
            service
                .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::CodingPlan)
                .unwrap();
            assert!(service.config.providers[&AiProviderType::Zai]
                .endpoint
                .is_none());
            assert_eq!(
                service.endpoint_for(AiProviderType::Zai),
                ZaiBillingMode::CodingPlan.endpoint()
            );

            // Custom proxy endpoint should not be overwritten by billing mode switches.
            service
                .set_endpoint(
                    AiProviderType::Zai,
                    Some("https://proxy.example.test/v4".to_string()),
                )
                .unwrap();
            service
                .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::Standard)
                .unwrap();
            assert_eq!(
                service.endpoint_for(AiProviderType::Zai),
                "https://proxy.example.test/v4"
            );
        }

        #[tokio::test]
        async fn deepseek_and_zai_respect_offline_mode_and_remote_allowlist() {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            service
                .set_api_key(AiProviderType::Deepseek, Some("ds-key".to_string()))
                .unwrap();
            service
                .set_api_key(AiProviderType::Zai, Some("zai-key".to_string()))
                .unwrap();

            // Offline mode blocks both DeepSeek and Z.AI.
            {
                let _offline = crate::services::security::test_support::offline();
                assert!(!service.provider_network_allowed(AiProviderType::Deepseek));
                assert!(!service.provider_network_allowed(AiProviderType::Zai));
                let ds_endpoint = service.endpoint_for(AiProviderType::Deepseek);
                let zai_endpoint = service.endpoint_for(AiProviderType::Zai);
                assert!(crate::services::security::guard_endpoint(&ds_endpoint).is_err());
                assert!(crate::services::security::guard_endpoint(&zai_endpoint).is_err());

                service
                    .set_active_provider(AiProviderType::Deepseek)
                    .unwrap();
                let err = service.resolve_provider().await.err().unwrap();
                assert!(err.contains("offline") || err.contains("security"), "{err}");
            }

            // Allowlist permits only matching hosts.
            {
                let _allow =
                    crate::services::security::test_support::allowlist(&["api.deepseek.com"]);
                assert!(service.provider_network_allowed(AiProviderType::Deepseek));
                assert!(!service.provider_network_allowed(AiProviderType::Zai));
            }

            {
                let _allow = crate::services::security::test_support::allowlist(&["api.z.ai"]);
                assert!(!service.provider_network_allowed(AiProviderType::Deepseek));
                assert!(service.provider_network_allowed(AiProviderType::Zai));
                service
                    .set_billing_mode(AiProviderType::Zai, ZaiBillingMode::CodingPlan)
                    .unwrap();
                assert!(service.provider_network_allowed(AiProviderType::Zai));
            }
        }

        #[tokio::test]
        async fn deepseek_and_zai_are_marked_cloud_in_routing_and_ledger() {
            struct CloudStub(AiProviderType);

            #[async_trait]
            impl AiProvider for CloudStub {
                fn provider_type(&self) -> AiProviderType {
                    self.0
                }
                fn name(&self) -> &str {
                    self.0.display_name()
                }
                async fn is_available(&self) -> bool {
                    true
                }
                async fn list_models(&self) -> Result<Vec<String>, String> {
                    Ok(vec![self.0.default_model().to_string()])
                }
                async fn generate_commit_message(
                    &self,
                    _diff: &str,
                    _model: Option<&str>,
                ) -> Result<GeneratedCommitMessage, String> {
                    Ok(GeneratedCommitMessage {
                        summary: "feat: cloud".to_string(),
                        body: None,
                    })
                }
                async fn generate_text(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    _model: Option<&str>,
                    _max_tokens: Option<u32>,
                ) -> Result<String, String> {
                    Ok("cloud response".to_string())
                }
            }

            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            assert!(!service.is_local_provider(AiProviderType::Deepseek));
            assert!(!service.is_local_provider(AiProviderType::Zai));

            service.providers.insert(
                AiProviderType::Deepseek,
                Arc::new(CloudStub(AiProviderType::Deepseek)),
            );
            service.providers.insert(
                AiProviderType::Zai,
                Arc::new(CloudStub(AiProviderType::Zai)),
            );
            service
                .set_active_provider(AiProviderType::Deepseek)
                .unwrap();
            service
                .set_task_route(
                    AiTaskTier::CodeReview,
                    Some(AiTaskRoute {
                        provider: AiProviderType::Zai,
                        model: Some("glm-5.3-flash".to_string()),
                        reasoning_effort: None,
                        context_tier: None,
                    }),
                )
                .unwrap();

            let fast_badge = service
                .active_route_info(Some(AiTaskTier::FastText))
                .await
                .unwrap();
            assert_eq!(fast_badge.provider_type, AiProviderType::Deepseek);
            assert!(!fast_badge.is_local);

            let review_badge = service
                .active_route_info(Some(AiTaskTier::CodeReview))
                .await
                .unwrap();
            assert_eq!(review_badge.provider_type, AiProviderType::Zai);
            assert!(!review_badge.is_local);

            service
                .generate_commit_message("diff --git a/x b/x".to_string())
                .await
                .unwrap();
            service
                .generate_text_for_feature(
                    "code_review",
                    AiTaskTier::CodeReview,
                    "sys",
                    "user",
                    Some(64),
                )
                .await
                .unwrap();

            let entries = service.get_ledger();
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[0].provider_type, AiProviderType::Zai);
            assert!(!entries[0].is_local);
            assert_eq!(entries[1].provider_type, AiProviderType::Deepseek);
            assert!(!entries[1].is_local);
        }

        #[tokio::test]
        async fn context_tier_rejected_outside_copilot_and_normalized() {
            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);

            // Reject non-empty context_tier on non-Copilot provider
            let err = service
                .set_context_tier(AiProviderType::OpenAi, Some("1m".to_string()))
                .unwrap_err();
            assert!(err.contains("GitHub Copilot CLI"));

            // Whitespace normalizes to None and succeeds even on non-Copilot
            service
                .set_context_tier(AiProviderType::OpenAi, Some("   ".to_string()))
                .unwrap();
            assert!(service
                .config
                .providers
                .get(&AiProviderType::OpenAi)
                .and_then(|s| s.context_tier.as_ref())
                .is_none());

            // Copilot accepts and trims context_tier, and reasoning_effort persists
            service
                .set_context_tier(AiProviderType::GithubCopilot, Some("  200k  ".to_string()))
                .unwrap();
            service
                .set_reasoning_effort(
                    AiProviderType::GithubCopilot,
                    Some(AiReasoningEffort::Xhigh),
                )
                .unwrap();

            let loaded = AiConfig::load_with(dir.path(), store.as_ref()).unwrap();
            let copilot = &loaded.providers[&AiProviderType::GithubCopilot];
            assert_eq!(copilot.context_tier.as_deref(), Some("200k"));
            assert_eq!(copilot.reasoning_effort, Some(AiReasoningEffort::Xhigh));

            // set_task_route also rejects context_tier for non-Copilot providers
            let route_err = service
                .set_task_route(
                    AiTaskTier::CodeReview,
                    Some(AiTaskRoute {
                        provider: AiProviderType::Anthropic,
                        model: Some("  claude-sonnet-4.6  ".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::High),
                        context_tier: Some("1m".to_string()),
                    }),
                )
                .unwrap_err();
            assert!(route_err.contains("GitHub Copilot CLI"));
            assert!(!service
                .config
                .task_routes
                .contains_key(&AiTaskTier::CodeReview));

            // set_task_route normalizes whitespace model/context_tier and accepts Copilot context_tier
            service
                .set_task_route(
                    AiTaskTier::CodeReview,
                    Some(AiTaskRoute {
                        provider: AiProviderType::Anthropic,
                        model: Some("   ".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::Medium),
                        context_tier: Some("   ".to_string()),
                    }),
                )
                .unwrap();
            let saved_route = &service.config.task_routes[&AiTaskTier::CodeReview];
            assert_eq!(saved_route.model, None);
            assert_eq!(saved_route.context_tier, None);
            assert_eq!(
                saved_route.reasoning_effort,
                Some(AiReasoningEffort::Medium)
            );

            service
                .set_task_route(
                    AiTaskTier::ReasoningMerge,
                    Some(AiTaskRoute {
                        provider: AiProviderType::GithubCopilot,
                        model: Some("  gpt-5  ".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::High),
                        context_tier: Some("  1m  ".to_string()),
                    }),
                )
                .unwrap();
            let copilot_route = &service.config.task_routes[&AiTaskTier::ReasoningMerge];
            assert_eq!(copilot_route.model.as_deref(), Some("gpt-5"));
            assert_eq!(copilot_route.context_tier.as_deref(), Some("1m"));
        }

        #[tokio::test]
        async fn route_precedence_and_options_forwarding() {
            #[derive(Debug, Default, Clone, PartialEq, Eq)]
            struct CapturedCall {
                kind: &'static str,
                model: Option<String>,
                reasoning_effort: Option<AiReasoningEffort>,
                context_tier: Option<String>,
                max_tokens: Option<u32>,
            }

            struct RecordingCopilotStub {
                calls: Arc<std::sync::Mutex<Vec<CapturedCall>>>,
                has_cached_probe: bool,
            }

            #[async_trait]
            impl AiProvider for RecordingCopilotStub {
                fn provider_type(&self) -> AiProviderType {
                    AiProviderType::GithubCopilot
                }
                fn name(&self) -> &str {
                    "GitHub Copilot CLI"
                }
                async fn is_available(&self) -> bool {
                    true
                }
                async fn list_models(&self) -> Result<Vec<String>, String> {
                    Ok(vec!["gpt-5".to_string(), "claude-sonnet-4.6".to_string()])
                }
                async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
                    if self.has_cached_probe {
                        Some((true, vec!["gpt-5".to_string()]))
                    } else {
                        None
                    }
                }
                async fn cached_capabilities(&self) -> Option<AcpCapabilitiesSnapshot> {
                    let mut caps = HashMap::new();
                    caps.insert(
                        "gpt-5".to_string(),
                        AcpModelCapabilities {
                            effort_levels: vec![AcpConfigChoice {
                                value: "high".to_string(),
                                name: "High".to_string(),
                                description: None,
                            }],
                            context_tiers: vec![AcpConfigChoice {
                                value: "1m".to_string(),
                                name: "1M".to_string(),
                                description: None,
                            }],
                        },
                    );
                    Some(AcpCapabilitiesSnapshot {
                        default_model: Some("gpt-5".to_string()),
                        model_capabilities: caps,
                    })
                }
                async fn generate_commit_message(
                    &self,
                    _diff: &str,
                    _model: Option<&str>,
                ) -> Result<GeneratedCommitMessage, String> {
                    unreachable!("expected generate_commit_message_with_options")
                }
                async fn generate_text(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    _model: Option<&str>,
                    _max_tokens: Option<u32>,
                ) -> Result<String, String> {
                    unreachable!("expected generate_text_with_options")
                }
                async fn generate_commit_message_with_options(
                    &self,
                    _diff: &str,
                    options: AiRequestOptions<'_>,
                ) -> Result<GeneratedCommitMessage, String> {
                    self.calls.lock().unwrap().push(CapturedCall {
                        kind: "commit",
                        model: options.model.map(str::to_string),
                        reasoning_effort: options.reasoning_effort,
                        context_tier: options.context_tier.map(str::to_string),
                        max_tokens: options.max_tokens,
                    });
                    Ok(GeneratedCommitMessage {
                        summary: "feat: routed".to_string(),
                        body: None,
                    })
                }
                async fn generate_text_with_options(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    options: AiRequestOptions<'_>,
                ) -> Result<String, String> {
                    self.calls.lock().unwrap().push(CapturedCall {
                        kind: "text",
                        model: options.model.map(str::to_string),
                        reasoning_effort: options.reasoning_effort,
                        context_tier: options.context_tier.map(str::to_string),
                        max_tokens: options.max_tokens,
                    });
                    Ok("routed text".to_string())
                }
            }

            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            let calls = Arc::new(std::sync::Mutex::new(Vec::new()));

            service.providers.insert(
                AiProviderType::GithubCopilot,
                Arc::new(RecordingCopilotStub {
                    calls: Arc::clone(&calls),
                    has_cached_probe: true,
                }),
            );
            service
                .set_active_provider(AiProviderType::GithubCopilot)
                .unwrap();
            service
                .set_model(AiProviderType::GithubCopilot, Some("gpt-5".to_string()))
                .unwrap();
            service
                .set_reasoning_effort(AiProviderType::GithubCopilot, Some(AiReasoningEffort::Low))
                .unwrap();
            service
                .set_context_tier(AiProviderType::GithubCopilot, Some("200k".to_string()))
                .unwrap();

            // Route overrides model + reasoning_effort, falls back to provider for context_tier
            service
                .set_task_route(
                    AiTaskTier::CodeReview,
                    Some(AiTaskRoute {
                        provider: AiProviderType::GithubCopilot,
                        model: Some("claude-sonnet-4.6".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::Max),
                        context_tier: None,
                    }),
                )
                .unwrap();

            let resolved_fast = service
                .resolve_route_for_tier(AiTaskTier::FastText)
                .await
                .unwrap();
            assert_eq!(resolved_fast.model.as_deref(), Some("gpt-5"));
            assert_eq!(resolved_fast.reasoning_effort, Some(AiReasoningEffort::Low));
            assert_eq!(resolved_fast.context_tier.as_deref(), Some("200k"));

            let resolved_review = service
                .resolve_route_for_tier(AiTaskTier::CodeReview)
                .await
                .unwrap();
            assert_eq!(resolved_review.model.as_deref(), Some("claude-sonnet-4.6"));
            assert_eq!(
                resolved_review.reasoning_effort,
                Some(AiReasoningEffort::Max)
            );
            assert_eq!(resolved_review.context_tier.as_deref(), Some("200k"));

            service
                .generate_commit_message("diff --git a/a b/a".to_string())
                .await
                .unwrap();
            service
                .generate_text_for_feature(
                    "code_review",
                    AiTaskTier::CodeReview,
                    "sys",
                    "user",
                    Some(256),
                )
                .await
                .unwrap();

            let recorded = calls.lock().unwrap().clone();
            assert_eq!(
                recorded,
                vec![
                    CapturedCall {
                        kind: "commit",
                        model: Some("gpt-5".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::Low),
                        context_tier: Some("200k".to_string()),
                        max_tokens: None,
                    },
                    CapturedCall {
                        kind: "text",
                        model: Some("claude-sonnet-4.6".to_string()),
                        reasoning_effort: Some(AiReasoningEffort::Max),
                        context_tier: Some("200k".to_string()),
                        max_tokens: Some(256),
                    },
                ]
            );

            // Snapshot populates capabilities when cached_probe returns Some(...)
            let snapshot = service.get_providers_snapshot().await;
            let copilot_snap = snapshot
                .iter()
                .find(|p| p.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert!(copilot_snap.probed);
            assert_eq!(
                copilot_snap.selected_reasoning_effort,
                Some(AiReasoningEffort::Low)
            );
            assert_eq!(copilot_snap.selected_context_tier.as_deref(), Some("200k"));
            assert_eq!(copilot_snap.default_model.as_deref(), Some("gpt-5"));
            assert!(copilot_snap.model_capabilities.contains_key("gpt-5"));

            // Unprobed snapshot leaves default_model and model_capabilities empty
            service.providers.insert(
                AiProviderType::GithubCopilot,
                Arc::new(RecordingCopilotStub {
                    calls: Arc::clone(&calls),
                    has_cached_probe: false,
                }),
            );
            let unprobed = service.get_providers_snapshot().await;
            let copilot_unprobed = unprobed
                .iter()
                .find(|p| p.provider_type == AiProviderType::GithubCopilot)
                .unwrap();
            assert!(!copilot_unprobed.probed);
            assert_eq!(copilot_unprobed.default_model, None);
            assert!(copilot_unprobed.model_capabilities.is_empty());
            assert_eq!(
                copilot_unprobed.selected_reasoning_effort,
                Some(AiReasoningEffort::Low)
            );
            assert_eq!(
                copilot_unprobed.selected_context_tier.as_deref(),
                Some("200k")
            );
        }

        #[tokio::test]
        async fn default_stream_impl_emits_single_chunk_and_cancels_cooperatively() {
            let _policy = no_policy();

            struct FallbackProvider {
                delay_ms: u64,
                reply: String,
            }

            #[async_trait]
            impl AiProvider for FallbackProvider {
                fn provider_type(&self) -> AiProviderType {
                    AiProviderType::Ollama
                }

                fn name(&self) -> &str {
                    "FallbackStub"
                }

                async fn is_available(&self) -> bool {
                    true
                }

                async fn list_models(&self) -> Result<Vec<String>, String> {
                    Ok(vec!["stub-model".to_string()])
                }

                async fn generate_commit_message(
                    &self,
                    _diff: &str,
                    _model: Option<&str>,
                ) -> Result<GeneratedCommitMessage, String> {
                    Ok(GeneratedCommitMessage {
                        summary: "chore: stub".to_string(),
                        body: None,
                    })
                }

                async fn generate_text(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    _model: Option<&str>,
                    _max_tokens: Option<u32>,
                ) -> Result<String, String> {
                    if self.delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(self.delay_ms)).await;
                    }
                    Ok(self.reply.clone())
                }
            }

            // 1. Successful fallback emits a single chunk
            let fast = FallbackProvider {
                delay_ms: 0,
                reply: "hello stream".to_string(),
            };
            let (tx, mut rx) = mpsc::channel(8);
            let res = fast
                .generate_text_stream_with_options(
                    "sys",
                    "usr",
                    AiRequestOptions::default(),
                    tx,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(res, "hello stream");
            let mut chunks = Vec::new();
            while let Some(c) = rx.recv().await {
                chunks.push(c);
            }
            assert_eq!(chunks, vec!["hello stream"]);

            // 2. Cooperative cancellation aborts pending fallback immediately
            let slow = FallbackProvider {
                delay_ms: 5_000,
                reply: "too late".to_string(),
            };
            let (tx_cancel, mut rx_cancel) = mpsc::channel(8);
            let token = CancellationToken::new();
            let cancel_handle = token.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                cancel_handle.cancel();
            });
            let cancelled_res = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                slow.generate_text_stream_with_options(
                    "sys",
                    "usr",
                    AiRequestOptions::default(),
                    tx_cancel,
                    token,
                ),
            )
            .await
            .expect("default stream impl must abort promptly on cancel");
            assert_eq!(cancelled_res, Err(AI_CANCELLED_ERROR.to_string()));
            assert!(rx_cancel.recv().await.is_none());
        }

        #[tokio::test]
        async fn stream_service_records_ledger_on_success_partial_failure_and_cancellation() {
            #[derive(Clone)]
            enum StreamMode {
                Success(Vec<String>),
                PartialFailure(Vec<String>, String),
                WaitForCancel(Vec<String>),
            }

            struct StreamingStubProvider {
                mode: StreamMode,
            }

            #[async_trait]
            impl AiProvider for StreamingStubProvider {
                fn provider_type(&self) -> AiProviderType {
                    AiProviderType::Ollama
                }

                fn name(&self) -> &str {
                    "StreamingStub"
                }

                async fn is_available(&self) -> bool {
                    true
                }

                async fn list_models(&self) -> Result<Vec<String>, String> {
                    Ok(vec!["stub-model".to_string()])
                }

                async fn generate_commit_message(
                    &self,
                    _diff: &str,
                    _model: Option<&str>,
                ) -> Result<GeneratedCommitMessage, String> {
                    Ok(GeneratedCommitMessage {
                        summary: "chore: stub".to_string(),
                        body: None,
                    })
                }

                async fn generate_text(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    _model: Option<&str>,
                    _max_tokens: Option<u32>,
                ) -> Result<String, String> {
                    Ok(String::new())
                }

                async fn generate_text_stream_with_options(
                    &self,
                    _system_prompt: &str,
                    _user_prompt: &str,
                    _options: AiRequestOptions<'_>,
                    chunk_tx: mpsc::Sender<String>,
                    cancel_token: CancellationToken,
                ) -> Result<String, String> {
                    match &self.mode {
                        StreamMode::Success(chunks) => {
                            let mut full = String::new();
                            for c in chunks {
                                full.push_str(c);
                                let _ = chunk_tx.send(c.clone()).await;
                            }
                            Ok(full)
                        }
                        StreamMode::PartialFailure(chunks, err) => {
                            for c in chunks {
                                let _ = chunk_tx.send(c.clone()).await;
                            }
                            Err(err.clone())
                        }
                        StreamMode::WaitForCancel(chunks) => {
                            for c in chunks {
                                let _ = chunk_tx.send(c.clone()).await;
                            }
                            cancel_token.cancelled().await;
                            Err(AI_CANCELLED_ERROR.to_string())
                        }
                    }
                }
            }

            let _policy = no_policy();
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(MemorySecretStore::default());
            let mut service = store_service(&dir, &store);
            service.set_active_provider(AiProviderType::Ollama).unwrap();

            // 1. Success
            service.providers.insert(
                AiProviderType::Ollama,
                Arc::new(StreamingStubProvider {
                    mode: StreamMode::Success(vec!["Hello ".to_string(), "world!".to_string()]),
                }),
            );
            let (tx1, mut rx1) = mpsc::channel(16);
            let ok_res = service
                .generate_text_stream_for_feature_in_dir(
                    "explain_stream",
                    AiTaskTier::FastText,
                    "sys",
                    "prompt",
                    Some(128),
                    None,
                    tx1,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(ok_res, "Hello world!");
            let mut got1 = Vec::new();
            while let Some(c) = rx1.recv().await {
                got1.push(c);
            }
            assert_eq!(got1, vec!["Hello ", "world!"]);
            let entries = service.ledger.lock().unwrap().list();
            assert_eq!(entries.len(), 1);
            assert!(entries[0].success);
            assert_eq!(entries[0].error_message, None);
            assert_eq!(entries[0].response_bytes, "Hello world!".len());
            assert_eq!(entries[0].response_text.as_deref(), Some("Hello world!"));

            // 2. Partial failure
            service.providers.insert(
                AiProviderType::Ollama,
                Arc::new(StreamingStubProvider {
                    mode: StreamMode::PartialFailure(
                        vec!["partial ".to_string(), "output".to_string()],
                        "upstream disconnect".to_string(),
                    ),
                }),
            );
            let (tx2, mut rx2) = mpsc::channel(16);
            let err_res = service
                .generate_text_stream_for_feature_in_dir(
                    "review_stream",
                    AiTaskTier::CodeReview,
                    "sys",
                    "prompt",
                    Some(256),
                    None,
                    tx2,
                    CancellationToken::new(),
                )
                .await;
            assert_eq!(err_res, Err("upstream disconnect".to_string()));
            let mut got2 = Vec::new();
            while let Some(c) = rx2.recv().await {
                got2.push(c);
            }
            assert_eq!(got2, vec!["partial ", "output"]);
            let entries = service.ledger.lock().unwrap().list();
            assert_eq!(entries.len(), 2);
            assert!(!entries[0].success);
            assert_eq!(
                entries[0].error_message.as_deref(),
                Some("upstream disconnect")
            );
            assert_eq!(entries[0].response_bytes, "partial output".len());
            assert_eq!(entries[0].response_text.as_deref(), Some("partial output"));

            // 3. Cancellation with partial output containing a secret token (must be redacted)
            let secret_token = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
            let partial_with_secret = format!("Draft token={secret_token}");
            service.providers.insert(
                AiProviderType::Ollama,
                Arc::new(StreamingStubProvider {
                    mode: StreamMode::WaitForCancel(vec![
                        "Draft ".to_string(),
                        format!("token={secret_token}"),
                    ]),
                }),
            );
            let (tx3, mut rx3) = mpsc::channel(16);
            let cancel_token = CancellationToken::new();
            let cancel_trigger = cancel_token.clone();

            let collector = tokio::spawn(async move {
                let mut chunks = Vec::new();
                while let Some(c) = rx3.recv().await {
                    chunks.push(c);
                    if chunks.len() == 2 {
                        cancel_trigger.cancel();
                    }
                }
                chunks
            });

            let cancel_res = service
                .generate_text_stream_for_feature_in_dir(
                    "conflict_stream",
                    AiTaskTier::CodeReview,
                    "sys",
                    "prompt",
                    Some(256),
                    None,
                    tx3,
                    cancel_token,
                )
                .await;
            let got3 = collector.await.unwrap();
            assert_eq!(cancel_res, Err(AI_CANCELLED_ERROR.to_string()));
            assert_eq!(got3.concat(), partial_with_secret);

            let entries = service.ledger.lock().unwrap().list();
            assert_eq!(entries.len(), 3);
            assert!(!entries[0].success);
            assert_eq!(
                entries[0].error_message.as_deref(),
                Some(AI_CANCELLED_ERROR)
            );
            assert_eq!(entries[0].response_bytes, partial_with_secret.len());
            let stored = entries[0]
                .response_text
                .as_deref()
                .expect("partial response must be recorded on cancellation");
            assert!(stored.starts_with("Draft token="));
            assert!(
                !stored.contains(secret_token),
                "partial response in ledger must be sanitized"
            );
        }
    }
}
