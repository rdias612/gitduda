//! Central catalog of configurable AI system prompts and protected output contracts.

use super::config::{AiPromptCategory, AiPromptKey};
use serde::{Deserialize, Serialize};

/// Static specification of a configurable AI prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PromptSpec {
    pub key: AiPromptKey,
    pub category: AiPromptCategory,
    pub label: &'static str,
    pub description: &'static str,
    pub default_instructions: &'static str,
    pub protected_output_contract: Option<&'static str>,
}

/// Prompt entry exposed to the Settings UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPromptInfo {
    pub key: AiPromptKey,
    pub category: AiPromptCategory,
    pub label: String,
    pub description: String,
    pub prompt: String,
    pub default_prompt: String,
    pub is_custom: bool,
    pub protected_output_contract: Option<String>,
}

// ============================================================================
// Commits & Staging
// ============================================================================

pub const DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS: &str = r#"Generate a concise git commit message for the following diff.
Use conventional commit format: type(scope): description
Types: feat, fix, docs, style, refactor, test, chore

Rules:
- Summary line should be 50 characters or less
- Use imperative mood ("add" not "added")
- Do not end summary with a period
- If the change is simple, just provide the summary
- Only add a body if the change needs explanation"#;

const STASH_MESSAGE_DEFAULT_INSTRUCTIONS: &str = r#"Generate a single concise, descriptive git stash message for the following working tree changes.

Rules:
- Format: `WIP on <branch>: <concise summary of changes>` (or `<concise summary of changes>` if no branch is given)
- Keep under 72 characters
- Use imperative mood ("validate OAuth state parameter", not "validated")
- Return ONLY the single-line stash message with no quotes or markdown fences"#;

const BRANCH_NAME_DEFAULT_INSTRUCTIONS: &str = r#"You are a git workflow assistant that suggests clean, conventional git branch names from working tree diffs.

Rules:
- Always prefix with a conventional category such as `feat/`, `fix/`, `refactor/`, `docs/`, `test/`, or `chore/`
- Use lowercase ASCII letters, digits, and single hyphens inside the slug (e.g. `feat/ai-explain-drawer`)
- Keep the total branch name under 45 characters
- Provide 2-3 distinct, meaningful alternatives"#;

const BRANCH_NAME_OUTPUT_CONTRACT: &str = r#"Return ONLY a valid JSON object (no markdown code fences) with this exact schema:
{
  "name": "feat/short-kebab-slug",
  "alternatives": ["fix/alternative-slug", "refactor/another-option"],
  "rationale": "One concise sentence explaining why this branch name fits the changes."
}"#;

const COMMIT_SPLIT_DEFAULT_INSTRUCTIONS: &str = r#"Analyze the following staged diff and determine if it contains multiple logically separate concerns that should be split into separate commits.

Rules:
- Only suggest splitting if there are genuinely separate concerns (e.g., a bug fix mixed with a refactor, or a feature addition mixed with test updates for unrelated code)
- Touching multiple files does NOT mean it should be split — related changes across files are normal
- If changes are cohesive, set shouldSplit to false with an empty groups array
- Each group's suggestedMessage should follow conventional commit format (feat:, fix:, refactor:, test:, docs:, chore:)
- File paths should match the paths in the diff headers"#;

const COMMIT_SPLIT_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences):
{"shouldSplit": true|false, "groups": [{"label": "short description", "files": ["path1", "path2"], "suggestedMessage": "conventional commit message"}], "explanation": "why splitting is recommended or why changes are cohesive"}

Diff:"#;

const RECOMPOSE_DEFAULT_INSTRUCTIONS: &str = r#"You are reorganising a set of code changes into a clean series of git commits. The input lists every changed file and then the diff. Group the files into logically separate commits, ordered so that each commit builds on the previous ones (foundations first, then features that use them, then tests and docs).

Rules:
- Every listed file must appear in exactly one group; use the paths exactly as listed
- Use as few commits as make sense; a single cohesive change is one group
- suggestedMessage: a conventional commit subject line (type(scope): summary), under 72 characters"#;

const RECOMPOSE_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this structure:
{"shouldSplit": true, "groups": [{"label": "short description", "files": ["path1", "path2"], "suggestedMessage": "conventional commit message"}], "explanation": "one sentence on how the changes were grouped"}"#;

const HUNK_SPLIT_DEFAULT_INSTRUCTIONS: &str = r#"You are a git staging assistant that groups diff hunks into logical, atomic commits.
You will receive a numbered list of diff hunks across modified files. Note that different hunks within the SAME file may belong to different logical commits (for example, a bug fix and an unrelated refactor in the same file).

Rules:
- Every input hunk must appear in exactly one group
- Use conventional commit format (feat:, fix:, refactor:, test:, docs:, chore:) for commitMessage
- Keep commitMessage under 72 characters
- Split hunks from the same file into separate groups when they address distinct concerns"#;

const HUNK_SPLIT_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON array (no markdown fences) with this structure:
[
  {
    "commitMessage": "type(scope): concise imperative summary",
    "description": "Brief explanation of why these hunks belong together",
    "hunks": [
      { "filePath": "path/to/file", "hunkIndex": 0 }
    ]
  }
]"#;

const FIXUP_TARGET_DEFAULT_INSTRUCTIONS: &str = r#"You are a git history assistant helping identify the best recent commit to target with `git commit --fixup`.
You will receive a summary of the current uncommitted changes and a list of candidate recent commits with their deterministic line-overlap scores.

Rules:
- Preserve only the provided commitOid values
- Confidence must be a float between 0.0 and 1.0
- Keep each rationale to one concise sentence"#;

const FIXUP_TARGET_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON array (no markdown fences) with this structure:
[
  {
    "commitOid": "full_commit_oid",
    "confidence": 0.92,
    "rationale": "Concise explanation of why the current changes belong as a fixup to this commit"
  }
]"#;

// ============================================================================
// Review, PR & Release
// ============================================================================

const VIBE_CHECK_DEFAULT_INSTRUCTIONS: &str = r#"Analyze the following git diff for potential issues.

Check for:
1. **Secrets**: Hardcoded API keys, tokens, passwords, connection strings, private keys
2. **Complexity**: Functions that grew very large, deeply nested logic, high cyclomatic complexity
3. **Quality**: Missing error handling, TODO/FIXME comments added, console.log/println left in

Rules:
- Be concise — one sentence per finding
- Only flag genuine issues, not false positives
- If no issues found, return empty findings array with riskLevel "low"
- filePath should be the file path from the diff header (a/path or b/path)"#;

const VIBE_CHECK_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this structure:
{"findings": [{"category": "secret|complexity|quality", "severity": "info|warning|error", "message": "description", "filePath": "path/to/file or null"}], "summary": "one-line summary", "riskLevel": "low|medium|high"}

Diff:"#;

const BRANCH_REVIEW_DEFAULT_INSTRUCTIONS: &str = r#"You are a senior staff code reviewer analyzing a git branch diff.
Identify concrete bugs, security vulnerabilities, performance regressions, and maintainability issues.

Rules:
- Focus on high-signal issues; avoid nitpicking formatting
- severity MUST be one of: "critical", "warning", "suggestion"
- category MUST be one of: "bug", "security", "performance", "maintainability"
- riskLevel MUST be one of: "low", "medium", "high"
- If no issues are found, return an empty findings array with riskLevel "low""#;

const BRANCH_REVIEW_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this exact structure:
{
  "summary": "concise 1-2 sentence overview of the branch changes and overall quality",
  "riskLevel": "low|medium|high",
  "findings": [
    {
      "filePath": "path/to/file.ext",
      "line": 42,
      "severity": "critical|warning|suggestion",
      "category": "bug|security|performance|maintainability",
      "title": "short 3-7 word title",
      "message": "clear explanation of the issue and why it matters",
      "suggestedFix": "optional concrete code snippet or instruction to fix"
    }
  ]
}"#;

const COMMENT_RESOLUTION_DEFAULT_INSTRUCTIONS: &str = r#"You are an expert software engineer resolving a code review comment on a pull request.
You will be given the target file path, line number, reviewer comment, and the file content around that line.

Rules:
- Preserve existing indentation and code style
- Only change the lines necessary to address the review comment
- Prefer providing both a valid unifiedDiff and originalSnippet/updatedSnippet so the patch can be verified cleanly"#;

const COMMENT_RESOLUTION_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this exact structure:
{
  "explanation": "1-2 sentence explanation of how the change addresses the reviewer's comment",
  "unifiedDiff": "valid unified diff (with --- a/path, +++ b/path, and @@ ... @@ hunks) OR leave empty if providing updatedSnippet",
  "originalSnippet": "exact contiguous lines from the file to replace (optional fallback)",
  "updatedSnippet": "replacement lines for originalSnippet (optional fallback)"
}"#;

const PR_DESCRIPTION_DEFAULT_INSTRUCTIONS: &str = r#"Generate a pull request title and description based on the following commits and diff statistics.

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
- Use present tense ("Adds", "Fixes", "Updates")"#;

const PR_DESCRIPTION_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this structure:
{"title": "...", "body": "..."}

PR Title: {title}

Commits and stats:"#;

const CHANGELOG_DEFAULT_INSTRUCTIONS: &str = r#"Analyze the following git commits and generate structured release notes in Markdown.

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

Commits:"#;

// ============================================================================
// Conflicts, Diagnostics & Explain
// ============================================================================

const CONFLICT_RESOLUTION_DEFAULT_INSTRUCTIONS: &str = r#"You are a merge conflict resolution assistant. You will be given the "ours" (current branch) and "theirs" (incoming branch) versions of a conflicting code section, optionally with a common ancestor "base" version and surrounding context.

Your task is to produce a single, correct, merged version that:
1. Preserves the intent of both changes when possible
2. Resolves any contradictions intelligently based on code context
3. Maintains correct syntax, indentation, and style consistent with the file"#;

const CONFLICT_RESOLUTION_OUTPUT_CONTRACT: &str = r#"Respond with ONLY a JSON object (no markdown code fences) in this format:
{"resolvedContent": "the merged code here", "explanation": "brief explanation of how you resolved the conflict"}

Do NOT include conflict markers (<<<<<<, =======, >>>>>>>) in the resolved content."#;

const CONFLICT_EXPLAIN_DEFAULT_INSTRUCTIONS: &str = r#"You are a git merge conflict analyst. Explain why this conflict occurred in plain language.

Rules:
- Be concise — 1-2 sentences each
- Focus on the semantic intent, not line-by-line differences
- Use the branch names if provided
- Mention if the changes are compatible (can coexist) or contradictory"#;

const CONFLICT_EXPLAIN_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences):
{"explanation": "plain language explanation of why the conflict exists", "oursSummary": "what the current branch changed", "theirsSummary": "what the incoming branch changed"}"#;

const CI_FAILURE_EXPLAIN_DEFAULT_INSTRUCTIONS: &str = r#"You are a CI/CD and build diagnostics specialist.
Given a failing CI check name, its log output or failure summary, and optional recent commit diff context, identify the root cause and provide a concrete fix.

Rules:
- Be specific and actionable
- Extract any file paths implicated by stack traces, compiler errors, test failures, or recent commit changes into relevantFiles"#;

const CI_FAILURE_EXPLAIN_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences) with this exact structure:
{
  "checkName": "name of the check",
  "rootCause": "concise explanation of why the CI check failed",
  "failingStep": "name of the failing job/step/command or null",
  "suggestedFix": "actionable steps or code changes to fix the failure",
  "relevantFiles": ["path/to/file1", "path/to/file2"]
}"#;

const REFLOG_MATCH_DEFAULT_INSTRUCTIONS: &str = r#"Given the following git reflog entries and a user's natural language request, identify which reflog entry best matches their intent.

Rules:
- Match the user's intent to the closest reflog entry
- For time-based queries ("10 minutes ago"), match by timestamp
- For action-based queries ("before the rebase"), find the entry just before that action
- For count-based queries ("undo last 3 commits"), count back from HEAD
- The description should explain what will change in plain language"#;

const REFLOG_MATCH_OUTPUT_CONTRACT: &str = r#"Return ONLY a JSON object (no markdown fences):
{"index": <reflog_index_number>, "description": "human-readable description of what resetting to this state will do"}

User request: {query}

Reflog:"#;

const EXPLAIN_DEFAULT_INSTRUCTIONS: &str = r#"You are a senior software engineer explaining git changes clearly and concisely.
Analyze the provided git target metadata, changed files, and diff context.

Rules:
- Focus on architectural intent and semantic behavior rather than repeating line-by-line diffs
- Keep key changes to 2-6 crisp, high-signal bullets
- Keep potential risks realistic and grounded in the diff (1-4 bullets)"#;

pub const EXPLAIN_JSON_OUTPUT_CONTRACT: &str = r#"Return ONLY a valid JSON object (no markdown code fences) with this exact schema:
{
  "title": "short headline summarizing the change (under 70 chars)",
  "intent": "1-2 sentences explaining WHY this change was made and the problem it solves",
  "summary": "2-3 sentences explaining WHAT changed at a high level",
  "keyChanges": ["concise bullet point for each notable technical change"],
  "risks": ["potential side effects, edge cases, migration concerns, or 'None identified — low-risk change'"]
}"#;

pub const EXPLAIN_STREAM_OUTPUT_CONTRACT: &str = r#"Return ONLY structured Markdown (no outer code fences) using this exact section structure:
# <Short headline summarizing the change (under 70 chars)>

## Intent
1-2 sentences explaining WHY this change was made and the problem it solves.

## Summary
2-3 sentences explaining WHAT changed at a high level.

## Key Changes
- Concise bullet point for each notable technical change

## Potential Risks
- Potential side effects, edge cases, migration concerns, or "None identified — low-risk change"

Start immediately with `# ` on the first line."#;

const MCP_EXPLAIN_COMMIT_DEFAULT_INSTRUCTIONS: &str =
    "You explain git commits to developers. Given a commit's \
metadata and diff, explain in plain language what changed and why it likely changed. Start \
with a one-sentence summary, then a short list of the notable changes. Mention risks or \
follow-ups only if the diff clearly suggests them. Do not invent details not in the diff.";

/// Ordered catalog of all 18 configurable AI prompts.
pub const ALL_PROMPT_SPECS: [PromptSpec; 18] = [
    PromptSpec {
        key: AiPromptKey::CommitMessage,
        category: AiPromptCategory::CommitsStaging,
        label: "Commit message",
        description: "Instructions for generating commit messages from staged diffs.",
        default_instructions: DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS,
        protected_output_contract: None,
    },
    PromptSpec {
        key: AiPromptKey::StashMessage,
        category: AiPromptCategory::CommitsStaging,
        label: "Stash message",
        description: "Instructions for summarizing working tree changes into a stash label.",
        default_instructions: STASH_MESSAGE_DEFAULT_INSTRUCTIONS,
        protected_output_contract: None,
    },
    PromptSpec {
        key: AiPromptKey::BranchName,
        category: AiPromptCategory::CommitsStaging,
        label: "Branch name",
        description: "Guidelines for suggesting conventional branch names from changes.",
        default_instructions: BRANCH_NAME_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(BRANCH_NAME_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::CommitSplit,
        category: AiPromptCategory::CommitsStaging,
        label: "Commit split",
        description: "Criteria for detecting tangled staged diffs that should be split.",
        default_instructions: COMMIT_SPLIT_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(COMMIT_SPLIT_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::Recompose,
        category: AiPromptCategory::CommitsStaging,
        label: "Commit composer",
        description: "Guidance for regrouping changes into an ordered series of commits.",
        default_instructions: RECOMPOSE_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(RECOMPOSE_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::HunkSplit,
        category: AiPromptCategory::CommitsStaging,
        label: "Hunk split",
        description: "Rules for clustering diff hunks into atomic commits.",
        default_instructions: HUNK_SPLIT_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(HUNK_SPLIT_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::FixupTarget,
        category: AiPromptCategory::CommitsStaging,
        label: "Fixup target",
        description: "Instructions for matching uncommitted changes to a fixup commit.",
        default_instructions: FIXUP_TARGET_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(FIXUP_TARGET_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::VibeCheck,
        category: AiPromptCategory::ReviewPrRelease,
        label: "Pre-commit check",
        description: "Checks performed on staged diffs before committing.",
        default_instructions: VIBE_CHECK_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(VIBE_CHECK_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::BranchReview,
        category: AiPromptCategory::ReviewPrRelease,
        label: "Branch / PR review",
        description: "Code review focus for branch and working tree diffs.",
        default_instructions: BRANCH_REVIEW_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(BRANCH_REVIEW_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::CommentResolution,
        category: AiPromptCategory::ReviewPrRelease,
        label: "Review comment patch",
        description: "Guidelines for turning review comments into suggested patches.",
        default_instructions: COMMENT_RESOLUTION_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(COMMENT_RESOLUTION_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::PrDescription,
        category: AiPromptCategory::ReviewPrRelease,
        label: "PR description",
        description: "Structure and tone rules for generating PR titles and bodies.",
        default_instructions: PR_DESCRIPTION_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(PR_DESCRIPTION_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::Changelog,
        category: AiPromptCategory::ReviewPrRelease,
        label: "Changelog",
        description: "Formatting and tone rules for generating Markdown release notes.",
        default_instructions: CHANGELOG_DEFAULT_INSTRUCTIONS,
        protected_output_contract: None,
    },
    PromptSpec {
        key: AiPromptKey::ConflictResolution,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "Conflict resolution",
        description: "Guidance for merging conflicting ours/theirs code sections.",
        default_instructions: CONFLICT_RESOLUTION_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(CONFLICT_RESOLUTION_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::ConflictExplain,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "Conflict explanation",
        description: "Style rules for explaining why a merge conflict occurred.",
        default_instructions: CONFLICT_EXPLAIN_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(CONFLICT_EXPLAIN_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::CiFailureExplain,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "CI failure diagnosis",
        description: "Instructions for diagnosing failing CI checks and suggesting fixes.",
        default_instructions: CI_FAILURE_EXPLAIN_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(CI_FAILURE_EXPLAIN_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::ReflogMatch,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "Reflog match",
        description: "Rules for mapping natural language recovery queries to reflog entries.",
        default_instructions: REFLOG_MATCH_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(REFLOG_MATCH_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::Explain,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "Explain git target",
        description: "Guidance for explaining commits, branches, stashes, and diffs (JSON and streaming Markdown).",
        default_instructions: EXPLAIN_DEFAULT_INSTRUCTIONS,
        protected_output_contract: Some(EXPLAIN_JSON_OUTPUT_CONTRACT),
    },
    PromptSpec {
        key: AiPromptKey::McpExplainCommit,
        category: AiPromptCategory::ConflictsDiagnosticsExplain,
        label: "MCP explain commit",
        description: "Instructions used by the built-in MCP commit explanation tool.",
        default_instructions: MCP_EXPLAIN_COMMIT_DEFAULT_INSTRUCTIONS,
        protected_output_contract: None,
    },
];

/// Return the static specification for `key`.
pub fn prompt_spec(key: AiPromptKey) -> &'static PromptSpec {
    match key {
        AiPromptKey::CommitMessage => &ALL_PROMPT_SPECS[0],
        AiPromptKey::StashMessage => &ALL_PROMPT_SPECS[1],
        AiPromptKey::BranchName => &ALL_PROMPT_SPECS[2],
        AiPromptKey::CommitSplit => &ALL_PROMPT_SPECS[3],
        AiPromptKey::Recompose => &ALL_PROMPT_SPECS[4],
        AiPromptKey::HunkSplit => &ALL_PROMPT_SPECS[5],
        AiPromptKey::FixupTarget => &ALL_PROMPT_SPECS[6],
        AiPromptKey::VibeCheck => &ALL_PROMPT_SPECS[7],
        AiPromptKey::BranchReview => &ALL_PROMPT_SPECS[8],
        AiPromptKey::CommentResolution => &ALL_PROMPT_SPECS[9],
        AiPromptKey::PrDescription => &ALL_PROMPT_SPECS[10],
        AiPromptKey::Changelog => &ALL_PROMPT_SPECS[11],
        AiPromptKey::ConflictResolution => &ALL_PROMPT_SPECS[12],
        AiPromptKey::ConflictExplain => &ALL_PROMPT_SPECS[13],
        AiPromptKey::CiFailureExplain => &ALL_PROMPT_SPECS[14],
        AiPromptKey::ReflogMatch => &ALL_PROMPT_SPECS[15],
        AiPromptKey::Explain => &ALL_PROMPT_SPECS[16],
        AiPromptKey::McpExplainCommit => &ALL_PROMPT_SPECS[17],
    }
}

/// Normalize optional user prompt instructions.
///
/// Empty strings, whitespace-only values, or text matching the default
/// instructions clear any override and return `None`.
pub fn normalize_custom_prompt(key: AiPromptKey, value: Option<&str>) -> Option<String> {
    let spec = prompt_spec(key);
    value
        .map(str::trim)
        .filter(|trimmed| !trimmed.is_empty() && *trimmed != spec.default_instructions.trim())
        .map(str::to_string)
}

/// Compose the final system prompt for `key` from editable instructions plus
/// the protected output contract (when applicable).
pub fn compose_system_prompt(key: AiPromptKey, custom_instructions: Option<&str>) -> String {
    let spec = prompt_spec(key);
    let instructions = normalize_custom_prompt(key, custom_instructions)
        .unwrap_or_else(|| spec.default_instructions.to_string());
    match spec.protected_output_contract {
        Some(contract) => format!("{instructions}\n\n{contract}"),
        None => instructions,
    }
}

/// Compose the final system prompt for `AiPromptKey::Explain`, switching the
/// protected output contract between JSON (non-stream) and Markdown (stream).
pub fn compose_explain_prompt(custom_instructions: Option<&str>, is_stream: bool) -> String {
    let spec = prompt_spec(AiPromptKey::Explain);
    let instructions = normalize_custom_prompt(AiPromptKey::Explain, custom_instructions)
        .unwrap_or_else(|| spec.default_instructions.to_string());
    let contract = if is_stream {
        EXPLAIN_STREAM_OUTPUT_CONTRACT
    } else {
        EXPLAIN_JSON_OUTPUT_CONTRACT
    };
    format!("{instructions}\n\n{contract}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::ai::config::{AiConfig, SecretStore};
    use crate::services::ai::AiService;
    use std::sync::Arc;
    use tempfile::TempDir;

    struct NoopSecretStore;

    impl SecretStore for NoopSecretStore {
        fn get(&self, _account: &str) -> Result<Option<String>, String> {
            Ok(None)
        }

        fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
            Ok(())
        }

        fn delete(&self, _account: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn test_catalog_contains_all_18_prompts_in_order() {
        assert_eq!(ALL_PROMPT_SPECS.len(), 18);
        for (spec, expected_key) in ALL_PROMPT_SPECS.iter().zip(AiPromptKey::ALL.iter()) {
            assert_eq!(spec.key, *expected_key);
            assert_eq!(prompt_spec(*expected_key).key, *expected_key);
            assert!(!spec.default_instructions.trim().is_empty());
            assert!(!spec.label.trim().is_empty());
            assert!(!spec.description.trim().is_empty());
        }

        let free_keys: Vec<_> = ALL_PROMPT_SPECS
            .iter()
            .filter(|s| s.protected_output_contract.is_none())
            .map(|s| s.key)
            .collect();
        assert_eq!(
            free_keys,
            vec![
                AiPromptKey::CommitMessage,
                AiPromptKey::StashMessage,
                AiPromptKey::Changelog,
                AiPromptKey::McpExplainCommit,
            ]
        );
        assert_eq!(
            ALL_PROMPT_SPECS
                .iter()
                .filter(|s| s.protected_output_contract.is_some())
                .count(),
            14
        );
    }

    #[test]
    fn test_compose_system_prompt_preserves_protected_contracts_and_placeholders() {
        for spec in &ALL_PROMPT_SPECS {
            let composed = compose_system_prompt(spec.key, Some("Custom team instruction."));
            assert!(composed.starts_with("Custom team instruction."));
            if let Some(contract) = spec.protected_output_contract {
                assert!(
                    composed.contains(contract),
                    "missing protected contract for {:?}",
                    spec.key
                );
            } else {
                assert_eq!(composed, "Custom team instruction.");
            }
        }

        let pr_prompt = compose_system_prompt(AiPromptKey::PrDescription, Some("Keep it brief."));
        assert!(pr_prompt.contains("{title}"));
        assert!(pr_prompt.contains("Keep it brief."));

        let reflog_prompt =
            compose_system_prompt(AiPromptKey::ReflogMatch, Some("Prefer exact matches."));
        assert!(reflog_prompt.contains("{query}"));
        assert!(reflog_prompt.contains("Prefer exact matches."));
    }

    #[test]
    fn test_compose_explain_prompt_variants() {
        let json_prompt = compose_explain_prompt(Some("Explain for beginners."), false);
        assert!(json_prompt.starts_with("Explain for beginners."));
        assert!(json_prompt.contains(EXPLAIN_JSON_OUTPUT_CONTRACT));
        assert!(!json_prompt.contains("## Potential Risks"));

        let stream_prompt = compose_explain_prompt(Some("Explain for beginners."), true);
        assert!(stream_prompt.starts_with("Explain for beginners."));
        assert!(stream_prompt.contains(EXPLAIN_STREAM_OUTPUT_CONTRACT));
        assert!(!stream_prompt.contains("\"keyChanges\""));
    }

    #[test]
    fn test_normalize_custom_prompt_clears_empty_and_default() {
        let default = prompt_spec(AiPromptKey::CommitMessage).default_instructions;
        assert_eq!(
            normalize_custom_prompt(AiPromptKey::CommitMessage, None),
            None
        );
        assert_eq!(
            normalize_custom_prompt(AiPromptKey::CommitMessage, Some("")),
            None
        );
        assert_eq!(
            normalize_custom_prompt(AiPromptKey::CommitMessage, Some("   \n\t  ")),
            None
        );
        assert_eq!(
            normalize_custom_prompt(AiPromptKey::CommitMessage, Some(&format!("  {default}  "))),
            None
        );
        assert_eq!(
            normalize_custom_prompt(AiPromptKey::CommitMessage, Some("  Use emoji prefixes  ")),
            Some("Use emoji prefixes".to_string())
        );
    }

    #[test]
    fn test_service_prompt_crud_legacy_sync_and_reset_all() {
        let dir = TempDir::new().unwrap();
        let legacy_json = r#"{"commitPrompt":"Legacy commit instruction"}"#;
        std::fs::write(dir.path().join("ai_config.json"), legacy_json).unwrap();

        let mut service =
            AiService::new_with_store(dir.path().to_path_buf(), Arc::new(NoopSecretStore));

        // Legacy commitPrompt is surfaced via both new and legacy APIs.
        assert_eq!(
            service.get_custom_prompt(AiPromptKey::CommitMessage),
            Some("Legacy commit instruction")
        );
        assert_eq!(
            service.get_commit_prompt_info().prompt,
            "Legacy commit instruction"
        );
        assert!(service.get_commit_prompt_info().is_custom);

        let infos = service.get_prompts_info();
        assert_eq!(infos.len(), 18);
        let commit_info = infos
            .iter()
            .find(|i| i.key == AiPromptKey::CommitMessage)
            .unwrap();
        assert!(commit_info.is_custom);
        assert_eq!(commit_info.prompt, "Legacy commit instruction");

        // Saving a custom prompt persists it and resolves with protected contract.
        service
            .set_prompt(
                AiPromptKey::PrDescription,
                Some("  Write concise PR notes  ".to_string()),
            )
            .unwrap();
        let resolved_pr = service.resolve_prompt(AiPromptKey::PrDescription);
        assert!(resolved_pr.starts_with("Write concise PR notes"));
        assert!(resolved_pr.contains("{title}"));

        // Saving default text for CommitMessage clears both prompts entry and legacy field.
        service
            .set_commit_prompt(Some(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS.to_string()))
            .unwrap();
        assert_eq!(service.get_custom_prompt(AiPromptKey::CommitMessage), None);
        assert!(!service.get_commit_prompt_info().is_custom);

        // Seed legacy commitPrompt again and verify reset_all_prompts prevents resurrection.
        std::fs::write(
            dir.path().join("ai_config.json"),
            r#"{"commitPrompt":"Old legacy value","prompts":{"changelog":"Custom changelog"}}"#,
        )
        .unwrap();
        let mut reloaded =
            AiService::new_with_store(dir.path().to_path_buf(), Arc::new(NoopSecretStore));
        assert_eq!(
            reloaded.get_custom_prompt(AiPromptKey::CommitMessage),
            Some("Old legacy value")
        );
        reloaded.reset_all_prompts().unwrap();

        let after_reset =
            AiService::new_with_store(dir.path().to_path_buf(), Arc::new(NoopSecretStore));
        assert_eq!(
            after_reset.get_custom_prompt(AiPromptKey::CommitMessage),
            None
        );
        assert_eq!(after_reset.get_custom_prompt(AiPromptKey::Changelog), None);
        assert!(after_reset.get_prompts_info().iter().all(|i| !i.is_custom));

        let persisted = AiConfig::load_with(dir.path(), &NoopSecretStore).unwrap();
        assert!(persisted.commit_prompt.is_none());
        assert!(persisted.prompts.is_empty());
    }
}
