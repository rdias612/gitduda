//! AI-powered branch/PR review, comment-to-patch resolution, and CI failure diagnostics
//!
//! Implements:
//! - Local AI Branch / PR Review (#623)
//! - PR Review Comment -> Suggested Patch (#624)
//! - "Explain This CI Failure" (#626)

use std::collections::HashSet;
use std::path::Path;
use std::result::Result;

use serde::{Deserialize, Serialize};
use tauri::{command, AppHandle, Emitter, State};

use crate::commands::path_utils::validate_path_within_repo;
use crate::services::ai::{
    truncate_at_char_boundary, AiService, AiState, AI_CANCELLED_ERROR, MAX_DIFF_BYTES,
    SECRET_GUARD_BLOCKED_PREFIX,
};
use crate::services::cancellation::{CancellationRegistry, CancellationToken};

const MAX_REVIEW_DIFF_BYTES: usize = 512 * 1024;

/// Scope selector for working-tree AI reviews.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkingTreeReviewScope {
    All,
    Staged,
    Unstaged,
}

impl WorkingTreeReviewScope {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Staged => "staged",
            Self::Unstaged => "unstaged",
        }
    }

    pub(crate) fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(Self::All),
            Some(s) if s.eq_ignore_ascii_case("all") => Ok(Self::All),
            Some(s) if s.eq_ignore_ascii_case("staged") => Ok(Self::Staged),
            Some(s) if s.eq_ignore_ascii_case("unstaged") => Ok(Self::Unstaged),
            Some(other) => Err(format!(
                "Invalid working tree review scope '{}'. Expected 'all', 'staged', or 'unstaged'.",
                other
            )),
        }
    }
}

/// A single finding from an AI branch or pull-request diff review (#623)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiReviewFinding {
    pub file_path: String,
    pub line: Option<u32>,
    /// `"critical" | "warning" | "suggestion"`
    pub severity: String,
    /// `"bug" | "security" | "performance" | "maintainability"`
    pub category: String,
    pub title: String,
    pub message: String,
    pub suggested_fix: Option<String>,
}

/// Structured result of an AI branch / PR diff review (#623)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiBranchReviewResult {
    pub summary: String,
    /// `"low" | "medium" | "high"`
    pub risk_level: String,
    pub findings: Vec<AiReviewFinding>,
    pub files_reviewed: usize,
}

/// Event payload emitted during streaming branch/PR diff review generation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiReviewTokenPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    pub token: String,
    pub done: bool,
}

/// Suggested unified diff patch to resolve a PR/MR review comment (#624)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommentResolutionPatch {
    pub file_path: String,
    pub explanation: String,
    pub unified_diff: String,
    pub can_apply_cleanly: bool,
}

/// Structured root-cause diagnosis and fix suggestion for a failing CI check (#626)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CiFailureExplanation {
    pub check_name: String,
    pub root_cause: String,
    pub failing_step: Option<String>,
    pub suggested_fix: String,
    pub relevant_files: Vec<String>,
}

/// System prompt for AI branch / PR review
pub const BRANCH_REVIEW_PROMPT: &str = r#"You are a senior staff code reviewer analyzing a git branch diff.
Identify concrete bugs, security vulnerabilities, performance regressions, and maintainability issues.

Return ONLY a JSON object (no markdown fences) with this exact structure:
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
}

Rules:
- Focus on high-signal issues; avoid nitpicking formatting
- severity MUST be one of: "critical", "warning", "suggestion"
- category MUST be one of: "bug", "security", "performance", "maintainability"
- riskLevel MUST be one of: "low", "medium", "high"
- If no issues are found, return an empty findings array with riskLevel "low"
"#;

/// System prompt for turning a PR review comment into a suggested patch
pub const COMMENT_RESOLUTION_PROMPT: &str = r#"You are an expert software engineer resolving a code review comment on a pull request.
You will be given the target file path, line number, reviewer comment, and the file content around that line.

Return ONLY a JSON object (no markdown fences) with this exact structure:
{
  "explanation": "1-2 sentence explanation of how the change addresses the reviewer's comment",
  "unifiedDiff": "valid unified diff (with --- a/path, +++ b/path, and @@ ... @@ hunks) OR leave empty if providing updatedSnippet",
  "originalSnippet": "exact contiguous lines from the file to replace (optional fallback)",
  "updatedSnippet": "replacement lines for originalSnippet (optional fallback)"
}

Rules:
- Preserve existing indentation and code style
- Only change the lines necessary to address the review comment
- Prefer providing both a valid unifiedDiff and originalSnippet/updatedSnippet so the patch can be verified cleanly
"#;

/// System prompt for explaining a CI failure
pub const CI_FAILURE_EXPLAIN_PROMPT: &str = r#"You are a CI/CD and build diagnostics specialist.
Given a failing CI check name, its log output or failure summary, and optional recent commit diff context, identify the root cause and provide a concrete fix.

Return ONLY a JSON object (no markdown fences) with this exact structure:
{
  "checkName": "name of the check",
  "rootCause": "concise explanation of why the CI check failed",
  "failingStep": "name of the failing job/step/command or null",
  "suggestedFix": "actionable steps or code changes to fix the failure",
  "relevantFiles": ["path/to/file1", "path/to/file2"]
}

Rules:
- Be specific and actionable
- Extract any file paths implicated by stack traces, compiler errors, test failures, or recent commit changes into relevantFiles
"#;

/// Refuse an AI request when the active provider's endpoint is blocked by security policy.
fn guard_ai_request(service: &AiService) -> Result<(), String> {
    match service.active_provider_endpoint() {
        Some(endpoint) => {
            crate::services::security::guard_endpoint(&endpoint).map_err(|e| e.to_string())
        }
        None => Ok(()),
    }
}

/// Strip markdown code fences from an LLM response if present.
pub(crate) fn strip_code_fences(s: &str) -> &str {
    let trimmed = s.trim();
    if trimmed.starts_with("```") {
        let after_open = trimmed
            .strip_prefix("```json")
            .or_else(|| trimmed.strip_prefix("```diff"))
            .or_else(|| trimmed.strip_prefix("```patch"))
            .or_else(|| trimmed.strip_prefix("```"))
            .unwrap_or(trimmed);
        after_open.strip_suffix("```").unwrap_or(after_open).trim()
    } else {
        trimmed
    }
}

/// Truncate content to at most `max_bytes` on a UTF-8 char and line boundary.
pub(crate) fn truncate_content(content: &str, max_bytes: usize) -> &str {
    if content.len() <= max_bytes {
        return content;
    }
    let head = truncate_at_char_boundary(content, max_bytes);
    match head.rfind('\n') {
        Some(pos) => &head[..pos],
        None => head,
    }
}

/// Resolve a git ref name (branch, `refs/heads/...`, `origin/...`, tag, or SHA) to a commit tree.
fn resolve_ref_tree<'repo>(
    repo: &'repo git2::Repository,
    ref_name: &str,
) -> Result<git2::Tree<'repo>, String> {
    let trimmed = ref_name.trim();
    if trimmed.is_empty() {
        return Err("Reference name cannot be empty".to_string());
    }
    crate::utils::reject_flag_like(trimmed, "Git ref").map_err(|e| e.to_string())?;

    let stripped = trimmed.trim_start_matches("refs/heads/");
    let candidates = [
        trimmed.to_string(),
        stripped.to_string(),
        format!("refs/heads/{}", stripped),
        format!("refs/remotes/origin/{}", stripped),
        format!("origin/{}", stripped),
    ];

    for candidate in &candidates {
        if let Ok(obj) = repo.revparse_single(candidate) {
            if let Ok(tree) = obj.peel_to_tree() {
                return Ok(tree);
            }
        }
    }

    Err(format!("Could not resolve git reference '{}'", trimmed))
}

/// Compute unified diff and count of changed files between `base_ref` and `head_ref` (or `HEAD`).
pub(crate) fn compute_branch_diff(
    repo_path: &Path,
    base_ref: &str,
    head_ref: Option<&str>,
) -> Result<(String, usize), String> {
    let repo = git2::Repository::open(repo_path)
        .map_err(|e| format!("Failed to open repository: {}", e))?;

    let base_tree = resolve_ref_tree(&repo, base_ref)?;
    let head_target = head_ref
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");
    let head_tree = resolve_ref_tree(&repo, head_target)?;

    let mut diff_opts = git2::DiffOptions::new();
    diff_opts.context_lines(3);

    // Compute diff from merge-base if available, otherwise directly from base_tree to head_tree
    let effective_base_tree = if let (Ok(base_obj), Ok(head_obj)) = (
        repo.revparse_single(base_ref.trim())
            .or_else(|_| repo.revparse_single(base_ref.trim().trim_start_matches("refs/heads/"))),
        repo.revparse_single(head_target)
            .or_else(|_| repo.revparse_single(head_target.trim_start_matches("refs/heads/"))),
    ) {
        if let (Ok(base_commit), Ok(head_commit)) =
            (base_obj.peel_to_commit(), head_obj.peel_to_commit())
        {
            if let Ok(merge_base_oid) = repo.merge_base(base_commit.id(), head_commit.id()) {
                if let Ok(mb_commit) = repo.find_commit(merge_base_oid) {
                    mb_commit.tree().ok()
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let diff = repo
        .diff_tree_to_tree(
            Some(effective_base_tree.as_ref().unwrap_or(&base_tree)),
            Some(&head_tree),
            Some(&mut diff_opts),
        )
        .map_err(|e| format!("Failed to compute branch diff: {}", e))?;

    let files_reviewed = diff.deltas().len();
    let diff_str = format_git_diff(&diff, MAX_REVIEW_DIFF_BYTES)?;

    Ok((diff_str, files_reviewed))
}

fn format_git_diff(diff: &git2::Diff<'_>, max_bytes: usize) -> Result<String, String> {
    let mut diff_str = String::new();
    let mut stopped_early = false;

    let print_res = diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
        if let Ok(content) = std::str::from_utf8(line.content()) {
            let prefix = match line.origin() {
                '+' => "+",
                '-' => "-",
                ' ' => " ",
                _ => "",
            };
            if diff_str
                .len()
                .saturating_add(prefix.len())
                .saturating_add(content.len())
                > max_bytes
            {
                stopped_early = true;
                return false;
            }
            diff_str.push_str(prefix);
            diff_str.push_str(content);
        }
        true
    });

    match print_res {
        Ok(()) => {}
        Err(e) if stopped_early && e.code() == git2::ErrorCode::User => {}
        Err(e) => return Err(format!("Failed to format diff: {}", e)),
    }

    Ok(diff_str)
}

fn record_diff_paths(diff: &git2::Diff<'_>, files: &mut HashSet<String>) {
    for delta in diff.deltas() {
        let path = delta.new_file().path().or_else(|| delta.old_file().path());
        if let Some(p) = path {
            files.insert(p.to_string_lossy().into_owned());
        }
    }
}

fn combine_working_tree_diffs(staged_diff: &str, unstaged_diff: &str) -> String {
    let mut combined = String::new();
    if !staged_diff.is_empty() {
        combined.push_str(staged_diff);
    }
    if !unstaged_diff.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(unstaged_diff);
    }
    combined
}

/// Compute staged and unstaged working-tree diffs for the requested scope,
/// supporting unborn HEAD repositories and untracked file contents.
pub(crate) fn compute_working_tree_diff(
    repo_path: &Path,
    scope: WorkingTreeReviewScope,
) -> Result<(String, String, usize), String> {
    let repo = git2::Repository::open(repo_path)
        .map_err(|e| format!("Failed to open repository: {}", e))?;
    let index = repo
        .index()
        .map_err(|e| format!("Failed to read repository index: {}", e))?;
    let head_tree = repo
        .head()
        .ok()
        .and_then(|h| h.peel_to_commit().ok())
        .and_then(|c| c.tree().ok());

    let mut files = HashSet::new();
    let mut staged_patch = String::new();
    let mut unstaged_patch = String::new();

    if matches!(
        scope,
        WorkingTreeReviewScope::All | WorkingTreeReviewScope::Staged
    ) {
        let mut staged_opts = git2::DiffOptions::new();
        staged_opts.context_lines(3);
        let staged_diff = repo
            .diff_tree_to_index(head_tree.as_ref(), Some(&index), Some(&mut staged_opts))
            .map_err(|e| format!("Failed to compute staged diff: {}", e))?;
        record_diff_paths(&staged_diff, &mut files);
        let budget = match scope {
            WorkingTreeReviewScope::All => MAX_REVIEW_DIFF_BYTES / 2,
            _ => MAX_REVIEW_DIFF_BYTES,
        };
        staged_patch = format_git_diff(&staged_diff, budget)?;
    }

    if matches!(
        scope,
        WorkingTreeReviewScope::All | WorkingTreeReviewScope::Unstaged
    ) {
        let mut unstaged_opts = git2::DiffOptions::new();
        unstaged_opts
            .context_lines(3)
            .include_untracked(true)
            .recurse_untracked_dirs(true)
            .show_untracked_content(true);
        let unstaged_diff = repo
            .diff_index_to_workdir(Some(&index), Some(&mut unstaged_opts))
            .map_err(|e| format!("Failed to compute unstaged diff: {}", e))?;
        record_diff_paths(&unstaged_diff, &mut files);
        let budget = match scope {
            WorkingTreeReviewScope::All => MAX_REVIEW_DIFF_BYTES.saturating_sub(staged_patch.len()),
            _ => MAX_REVIEW_DIFF_BYTES,
        };
        unstaged_patch = format_git_diff(&unstaged_diff, budget)?;
    }

    Ok((staged_patch, unstaged_patch, files.len()))
}

static RE_CONFLICT_MARKER: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"^(?:<{7}|={7}|>{7})(?:\s|$)").unwrap());

static RE_DEBUGGER_STMT: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\bdebugger\s*;").unwrap());

static RE_TODO_MACRO: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\b(?:todo!|unimplemented!)\s*\(").unwrap());

static RE_CONSOLE_DEBUG: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\bconsole\.(?:log|debug)\s*\(").unwrap());

static RE_HUNK_HEADER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@").unwrap()
});

fn secret_kind_metadata(
    kind: crate::services::secret_redactor::SecretKind,
) -> (&'static str, &'static str, &'static str) {
    use crate::services::secret_redactor::SecretKind;
    match kind {
        SecretKind::UrlCredentials => (
            "Hardcoded URL Credentials",
            "Credentials embedded in a URL were detected in added code.",
            "Remove embedded credentials from the URL and supply them via environment variables or a credential helper.",
        ),
        SecretKind::AwsAccessKey => (
            "Hardcoded AWS Access Key",
            "Possible AWS Access Key ID detected in added code.",
            "Move the AWS key to environment variables or a secret manager and rotate the exposed key.",
        ),
        SecretKind::GithubToken => (
            "Hardcoded GitHub Token",
            "Possible GitHub personal access token detected in added code.",
            "Remove the token from version control, store it in a credential manager, and revoke/rotate it.",
        ),
        SecretKind::GitlabToken => (
            "Hardcoded GitLab Token",
            "Possible GitLab personal access token detected in added code.",
            "Remove the token from version control, store it in a credential manager, and revoke/rotate it.",
        ),
        SecretKind::SlackToken => (
            "Hardcoded Slack Token",
            "Possible Slack API token detected in added code.",
            "Move the Slack token to environment variables or a secret manager and rotate the exposed token.",
        ),
        SecretKind::ApiKey => (
            "Hardcoded API Key",
            "Possible hardcoded API or secret key detected in added code.",
            "Store API keys in environment variables or secure credential storage.",
        ),
        SecretKind::GoogleApiKey => (
            "Hardcoded Google API Key",
            "Possible Google API key detected in added code.",
            "Move the API key to environment variables and restrict or rotate it in Google Cloud Console.",
        ),
        SecretKind::PrivateKey => (
            "Private Key in Diff",
            "A PEM-encoded private key was added to the repository.",
            "Remove the private key from version control, add the file to .gitignore, and revoke/rotate the key.",
        ),
        SecretKind::Jwt => (
            "Hardcoded JWT",
            "Possible JSON Web Token detected in added code.",
            "Remove the hardcoded JWT and obtain tokens dynamically at runtime.",
        ),
        SecretKind::BearerToken => (
            "Hardcoded Bearer Token",
            "Possible hardcoded bearer token detected in added code.",
            "Retrieve bearer tokens dynamically or from secure credential storage.",
        ),
        SecretKind::HardcodedPassword => (
            "Hardcoded Password",
            "Possible hardcoded password literal detected in added code.",
            "Read the password from secure configuration or OS keyring instead of hardcoding it.",
        ),
        SecretKind::NamedSecret => (
            "Hardcoded Auth Token",
            "Possible hardcoded authentication token detected in added code.",
            "Retrieve tokens dynamically or from the system keychain.",
        ),
    }
}

/// Fast local regex scanner for secrets, debug leftovers, and conflict markers in a unified diff.
pub(crate) fn scan_diff_local(diff: &str) -> Vec<AiReviewFinding> {
    let mut findings: Vec<AiReviewFinding> =
        crate::services::secret_redactor::scan_diff_added_lines(diff)
            .into_iter()
            .map(|m| {
                let (title, message, fix) = secret_kind_metadata(m.kind);
                AiReviewFinding {
                    file_path: m.file_path,
                    line: m.line,
                    severity: "critical".to_string(),
                    category: "security".to_string(),
                    title: title.to_string(),
                    message: message.to_string(),
                    suggested_fix: Some(fix.to_string()),
                }
            })
            .collect();

    let debug_patterns: [(&regex::Regex, &str, &str, &str, &str, &str); 4] = [
        (
            &RE_CONFLICT_MARKER,
            "critical",
            "bug",
            "Unresolved Merge Conflict Marker",
            "Unresolved git merge conflict marker found in added line.",
            "Resolve the merge conflict and remove the conflict markers before merging.",
        ),
        (
            &RE_DEBUGGER_STMT,
            "warning",
            "bug",
            "Leftover debugger Statement",
            "A `debugger;` statement was left in added code.",
            "Remove the `debugger;` statement before merging.",
        ),
        (
            &RE_TODO_MACRO,
            "warning",
            "bug",
            "Unimplemented Panic Macro",
            "A `todo!()` or `unimplemented!()` macro was added and will panic at runtime if reached.",
            "Implement the missing logic or return a handled error instead of panicking.",
        ),
        (
            &RE_CONSOLE_DEBUG,
            "suggestion",
            "maintainability",
            "Leftover Console Debug Log",
            "Debug `console.log`/`console.debug` call detected in added code.",
            "Remove temporary console logging or replace with the structured logger.",
        ),
    ];

    let mut current_file = String::new();
    let mut current_new_line: Option<u32> = None;

    for raw_line in diff.lines() {
        if let Some(rest) = raw_line.strip_prefix("+++ b/") {
            current_file = rest.trim().to_string();
            current_new_line = None;
            continue;
        }
        if raw_line.starts_with("+++ ") || raw_line.starts_with("--- ") {
            continue;
        }
        if let Some(caps) = RE_HUNK_HEADER.captures(raw_line) {
            if let Some(m) = caps.get(1) {
                current_new_line = m.as_str().parse::<u32>().ok();
            }
            continue;
        }

        if let Some(added) = raw_line.strip_prefix('+') {
            let line_no = current_new_line;
            let file_path = if current_file.is_empty() {
                "unknown".to_string()
            } else {
                current_file.clone()
            };

            for (re, severity, category, title, message, fix) in &debug_patterns {
                if re.is_match(added) {
                    findings.push(AiReviewFinding {
                        file_path: file_path.clone(),
                        line: line_no,
                        severity: (*severity).to_string(),
                        category: (*category).to_string(),
                        title: (*title).to_string(),
                        message: (*message).to_string(),
                        suggested_fix: Some((*fix).to_string()),
                    });
                }
            }

            if let Some(n) = current_new_line {
                current_new_line = Some(n.saturating_add(1));
            }
        } else if raw_line.starts_with(' ') {
            if let Some(n) = current_new_line {
                current_new_line = Some(n.saturating_add(1));
            }
        }
    }

    findings
}

fn normalize_severity(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "critical" | "error" | "high" => "critical".to_string(),
        "warning" | "warn" | "medium" => "warning".to_string(),
        _ => "suggestion".to_string(),
    }
}

fn normalize_category(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "bug" | "correctness" | "defect" => "bug".to_string(),
        "security" | "secret" | "vulnerability" => "security".to_string(),
        "performance" | "perf" => "performance".to_string(),
        _ => "maintainability".to_string(),
    }
}

fn normalize_risk_level(raw: &str, findings: &[AiReviewFinding]) -> String {
    let has_critical = findings.iter().any(|f| f.severity == "critical");
    let has_warning = findings.iter().any(|f| f.severity == "warning");

    match raw.trim().to_ascii_lowercase().as_str() {
        "high" => "high".to_string(),
        "medium" if !has_critical => "medium".to_string(),
        "low" if !has_critical && !has_warning => "low".to_string(),
        _ => {
            if has_critical {
                "high".to_string()
            } else if has_warning {
                "medium".to_string()
            } else {
                "low".to_string()
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAiReviewFinding {
    #[serde(default)]
    file_path: String,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    severity: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    suggested_fix: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAiBranchReview {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    risk_level: String,
    #[serde(default)]
    findings: Vec<RawAiReviewFinding>,
}

/// Parse the AI response for branch review and merge with local findings.
pub(crate) fn parse_branch_review_response(
    response: &str,
    local_findings: Vec<AiReviewFinding>,
    files_reviewed: usize,
) -> Result<AiBranchReviewResult, String> {
    let json_str = strip_code_fences(response);
    let raw: RawAiBranchReview = serde_json::from_str(json_str)
        .map_err(|e| format!("Failed to parse AI branch review response: {}", e))?;

    let mut combined = local_findings;
    let mut seen: HashSet<(String, Option<u32>, String)> = combined
        .iter()
        .map(|f| (f.file_path.clone(), f.line, f.title.to_lowercase()))
        .collect();

    for item in raw.findings {
        if item.message.trim().is_empty() && item.title.trim().is_empty() {
            continue;
        }
        let title = if item.title.trim().is_empty() {
            "Code Review Finding".to_string()
        } else {
            item.title.trim().to_string()
        };
        let message = if item.message.trim().is_empty() {
            title.clone()
        } else {
            item.message.trim().to_string()
        };
        let file_path = item
            .file_path
            .trim()
            .trim_start_matches("b/")
            .trim_start_matches("a/")
            .to_string();
        let key = (file_path.clone(), item.line, title.to_lowercase());
        if seen.insert(key) {
            combined.push(AiReviewFinding {
                file_path,
                line: item.line,
                severity: normalize_severity(&item.severity),
                category: normalize_category(&item.category),
                title,
                message,
                suggested_fix: item
                    .suggested_fix
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            });
        }
    }

    let risk_level = normalize_risk_level(&raw.risk_level, &combined);
    let summary = if raw.summary.trim().is_empty() {
        if combined.is_empty() {
            format!(
                "Reviewed {} file(s); no significant issues found.",
                files_reviewed
            )
        } else {
            format!(
                "Reviewed {} file(s) and found {} issue(s).",
                files_reviewed,
                combined.len()
            )
        }
    } else {
        raw.summary.trim().to_string()
    };

    Ok(AiBranchReviewResult {
        summary,
        risk_level,
        findings: combined,
        files_reviewed,
    })
}

fn build_branch_review_prompt(
    base_ref: &str,
    head_ref: Option<&str>,
    diff_text: &str,
    files_reviewed: usize,
) -> String {
    let truncated_diff = truncate_content(diff_text, MAX_DIFF_BYTES);
    format!(
        "Base ref: {}\nHead ref: {}\nFiles changed: {}\n\nDiff:\n{}",
        base_ref.trim(),
        head_ref.unwrap_or("HEAD").trim(),
        files_reviewed,
        truncated_diff
    )
}

fn format_prompt_diff_section(diff: &str, budget: usize) -> String {
    let truncated = truncate_content(diff, budget);
    if truncated.len() < diff.len() {
        format!("{}\n[diff truncated]", truncated)
    } else {
        truncated.to_string()
    }
}

fn build_working_tree_review_prompt(
    scope: WorkingTreeReviewScope,
    staged_diff: &str,
    unstaged_diff: &str,
    files_reviewed: usize,
) -> String {
    let has_staged = !staged_diff.trim().is_empty();
    let has_unstaged = !unstaged_diff.trim().is_empty();

    let (staged_budget, unstaged_budget) = match scope {
        WorkingTreeReviewScope::Staged => (MAX_DIFF_BYTES, 0),
        WorkingTreeReviewScope::Unstaged => (0, MAX_DIFF_BYTES),
        WorkingTreeReviewScope::All => match (has_staged, has_unstaged) {
            (true, true) => {
                let half = MAX_DIFF_BYTES / 2;
                if staged_diff.len() <= half {
                    (half, MAX_DIFF_BYTES.saturating_sub(staged_diff.len()))
                } else if unstaged_diff.len() <= half {
                    (MAX_DIFF_BYTES.saturating_sub(unstaged_diff.len()), half)
                } else {
                    (half, MAX_DIFF_BYTES.saturating_sub(half))
                }
            }
            (true, false) => (MAX_DIFF_BYTES, 0),
            (false, true) => (0, MAX_DIFF_BYTES),
            (false, false) => (0, 0),
        },
    };

    let mut sections = Vec::new();
    if has_staged && staged_budget > 0 {
        sections.push(format!(
            "Staged Diff:\n{}",
            format_prompt_diff_section(staged_diff, staged_budget)
        ));
    }
    if has_unstaged && unstaged_budget > 0 {
        sections.push(format!(
            "Unstaged Diff:\n{}",
            format_prompt_diff_section(unstaged_diff, unstaged_budget)
        ));
    }

    format!(
        "Scope: {}\nFiles changed: {}\n\n{}",
        scope.as_str(),
        files_reviewed,
        sections.join("\n\n")
    )
}

fn finalize_branch_review_ai_result(
    ai_result: Result<String, String>,
    local_findings: Vec<AiReviewFinding>,
    files_reviewed: usize,
) -> Result<AiBranchReviewResult, String> {
    match ai_result {
        Ok(response) => parse_branch_review_response(&response, local_findings, files_reviewed),
        Err(ai_err) => {
            if ai_err == AI_CANCELLED_ERROR || ai_err.starts_with(SECRET_GUARD_BLOCKED_PREFIX) {
                return Err(ai_err);
            }
            if !local_findings.is_empty() {
                let risk_level = normalize_risk_level("", &local_findings);
                let summary = format!(
                    "Found {} issue(s) via local static scan across {} file(s) (AI provider unavailable: {}).",
                    local_findings.len(),
                    files_reviewed,
                    ai_err
                );
                Ok(AiBranchReviewResult {
                    summary,
                    risk_level,
                    findings: local_findings,
                    files_reviewed,
                })
            } else {
                Err(ai_err)
            }
        }
    }
}

/// Review a branch or PR diff using both fast local secret/debug scanning and the active AI provider (#623).
#[command]
pub async fn review_branch_diff(
    state: State<'_, AiState>,
    path: String,
    base_ref: String,
    head_ref: Option<String>,
) -> Result<AiBranchReviewResult, String> {
    let service = state.read().await;
    guard_ai_request(&service)?;

    let repo_path = path.clone();
    let base = base_ref.clone();
    let head = head_ref.clone();

    let (diff_text, files_reviewed) = crate::utils::blocking_git(move || {
        compute_branch_diff(Path::new(&repo_path), &base, head.as_deref())
            .map_err(crate::error::GitdudaError::OperationFailed)
    })
    .await
    .map_err(|e| e.to_string())?;

    if diff_text.trim().is_empty() {
        return Ok(AiBranchReviewResult {
            summary: "No changes found between the specified refs.".to_string(),
            risk_level: "low".to_string(),
            findings: vec![],
            files_reviewed: 0,
        });
    }

    let local_findings = scan_diff_local(&diff_text);
    let user_prompt =
        build_branch_review_prompt(&base_ref, head_ref.as_deref(), &diff_text, files_reviewed);

    let ai_result = service
        .generate_text_for_feature(
            "review_branch_diff",
            crate::services::ai::AiTaskTier::CodeReview,
            BRANCH_REVIEW_PROMPT,
            &user_prompt,
            Some(1500),
        )
        .await;

    finalize_branch_review_ai_result(ai_result, local_findings, files_reviewed)
}

struct ReviewStreamRequest<'a> {
    repo_path: &'a Path,
    feature_name: &'a str,
    diff_text: &'a str,
    user_prompt: &'a str,
    files_reviewed: usize,
    empty_summary: &'a str,
    operation_id: Option<String>,
}

async fn run_review_stream(
    app_handle: AppHandle,
    service: &AiService,
    cancel: CancellationToken,
    request: ReviewStreamRequest<'_>,
) -> Result<AiBranchReviewResult, String> {
    if cancel.is_cancelled() {
        return Err(AI_CANCELLED_ERROR.to_string());
    }

    if request.diff_text.trim().is_empty() {
        let _ = app_handle.emit(
            "ai-review-token",
            AiReviewTokenPayload {
                operation_id: request.operation_id,
                token: String::new(),
                done: true,
            },
        );
        return Ok(AiBranchReviewResult {
            summary: request.empty_summary.to_string(),
            risk_level: "low".to_string(),
            findings: vec![],
            files_reviewed: 0,
        });
    }

    let local_findings = scan_diff_local(request.diff_text);

    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(64);
    let emit_app = app_handle.clone();
    let emit_op_id = request.operation_id.clone();
    let emit_handle = tokio::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            let _ = emit_app.emit(
                "ai-review-token",
                AiReviewTokenPayload {
                    operation_id: emit_op_id.clone(),
                    token: chunk,
                    done: false,
                },
            );
        }
    });

    let stream_result = service
        .generate_text_stream_for_feature_in_dir(
            request.feature_name,
            crate::services::ai::AiTaskTier::CodeReview,
            BRANCH_REVIEW_PROMPT,
            request.user_prompt,
            Some(1500),
            Some(request.repo_path),
            tx,
            cancel.clone(),
        )
        .await;

    // Drain all forwarded chunks before emitting `done: true` or returning an error.
    let _ = emit_handle.await;

    if cancel.is_cancelled() {
        return Err(AI_CANCELLED_ERROR.to_string());
    }

    let result =
        finalize_branch_review_ai_result(stream_result, local_findings, request.files_reviewed)?;

    let _ = app_handle.emit(
        "ai-review-token",
        AiReviewTokenPayload {
            operation_id: request.operation_id,
            token: String::new(),
            done: true,
        },
    );

    Ok(result)
}

/// Stream an AI branch or PR diff review, emitting `"ai-review-token"` events as
/// tokens arrive and supporting cooperative cancellation via `CancellationRegistry`.
#[command]
pub async fn review_branch_diff_stream(
    app_handle: AppHandle,
    state: State<'_, AiState>,
    cancel_registry: State<'_, CancellationRegistry>,
    path: String,
    base_ref: String,
    head_ref: Option<String>,
    operation_id: Option<String>,
) -> Result<AiBranchReviewResult, String> {
    let _guard = cancel_registry.guard(operation_id.clone());
    let cancel = _guard.token();

    let service = state.read().await;
    guard_ai_request(&service)?;

    let repo_path = path.clone();
    let base = base_ref.clone();
    let head = head_ref.clone();

    let (diff_text, files_reviewed) = crate::utils::blocking_git(move || {
        compute_branch_diff(Path::new(&repo_path), &base, head.as_deref())
            .map_err(crate::error::GitdudaError::OperationFailed)
    })
    .await
    .map_err(|e| e.to_string())?;

    let user_prompt =
        build_branch_review_prompt(&base_ref, head_ref.as_deref(), &diff_text, files_reviewed);

    run_review_stream(
        app_handle,
        &service,
        cancel,
        ReviewStreamRequest {
            repo_path: Path::new(&path),
            feature_name: "review_branch_diff",
            diff_text: &diff_text,
            user_prompt: &user_prompt,
            files_reviewed,
            empty_summary: "No changes found between the specified refs.",
            operation_id,
        },
    )
    .await
}

/// Stream an AI working-tree diff review (`all`, `staged`, or `unstaged`),
/// emitting `"ai-review-token"` events and supporting cooperative cancellation.
#[command]
pub async fn review_working_tree_diff_stream(
    app_handle: AppHandle,
    state: State<'_, AiState>,
    cancel_registry: State<'_, CancellationRegistry>,
    path: String,
    scope: Option<String>,
    operation_id: Option<String>,
) -> Result<AiBranchReviewResult, String> {
    let review_scope = WorkingTreeReviewScope::parse(scope.as_deref())?;
    let _guard = cancel_registry.guard(operation_id.clone());
    let cancel = _guard.token();

    let service = state.read().await;
    guard_ai_request(&service)?;

    let repo_path = path.clone();
    let (staged_diff, unstaged_diff, files_reviewed) = crate::utils::blocking_git(move || {
        compute_working_tree_diff(Path::new(&repo_path), review_scope)
            .map_err(crate::error::GitdudaError::OperationFailed)
    })
    .await
    .map_err(|e| e.to_string())?;

    let combined_diff = combine_working_tree_diffs(&staged_diff, &unstaged_diff);
    let user_prompt = build_working_tree_review_prompt(
        review_scope,
        &staged_diff,
        &unstaged_diff,
        files_reviewed,
    );
    let empty_summary = match review_scope {
        WorkingTreeReviewScope::All => "No working tree changes found.",
        WorkingTreeReviewScope::Staged => "No staged changes found.",
        WorkingTreeReviewScope::Unstaged => "No unstaged changes found.",
    };

    run_review_stream(
        app_handle,
        &service,
        cancel,
        ReviewStreamRequest {
            repo_path: Path::new(&path),
            feature_name: "review_working_tree_diff",
            diff_text: &combined_diff,
            user_prompt: &user_prompt,
            files_reviewed,
            empty_summary,
            operation_id,
        },
    )
    .await
}

// ============================================================================
// PR Review Comment -> Suggested Patch (#624)
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCommentResolution {
    #[serde(default)]
    explanation: String,
    #[serde(default)]
    unified_diff: String,
    #[serde(default)]
    original_snippet: Option<String>,
    #[serde(default)]
    updated_snippet: Option<String>,
}

/// Generate a unified diff between `old_content` and `new_content` for `file_path` using libgit2.
pub(crate) fn create_unified_diff_from_buffers(
    file_path: &str,
    old_content: &str,
    new_content: &str,
) -> Result<String, String> {
    let mut diff_opts = git2::DiffOptions::new();
    diff_opts.context_lines(3);

    let mut patch = git2::Patch::from_buffers(
        old_content.as_bytes(),
        Some(Path::new(file_path)),
        new_content.as_bytes(),
        Some(Path::new(file_path)),
        Some(&mut diff_opts),
    )
    .map_err(|e| format!("Failed to generate unified diff: {}", e))?;

    let buf = patch
        .to_buf()
        .map_err(|e| format!("Failed to serialize patch buffer: {}", e))?;
    std::str::from_utf8(&buf)
        .map(|s| s.to_string())
        .map_err(|e| format!("Patch contains invalid UTF-8: {}", e))
}

/// Check whether `unified_diff` parses as a valid git diff and applies cleanly to `repo_path`'s working tree.
pub(crate) fn check_patch_applies_cleanly(repo_path: &Path, unified_diff: &str) -> bool {
    if unified_diff.trim().is_empty() {
        return false;
    }
    let Ok(repo) = git2::Repository::open(repo_path) else {
        return false;
    };
    let Ok(diff) = git2::Diff::from_buffer(unified_diff.as_bytes()) else {
        return false;
    };
    if diff.deltas().len() == 0 {
        return false;
    }
    for delta in diff.deltas() {
        for p in [delta.old_file().path(), delta.new_file().path()]
            .into_iter()
            .flatten()
        {
            if let Some(s) = p.to_str() {
                if validate_path_within_repo(repo_path, s).is_err() {
                    return false;
                }
            } else {
                return false;
            }
        }
    }
    let mut apply_opts = git2::ApplyOptions::new();
    apply_opts.check(true);
    repo.apply(&diff, git2::ApplyLocation::WorkDir, Some(&mut apply_opts))
        .is_ok()
}

/// Apply `unified_diff` to the working tree of `repo_path` after validating all delta paths.
pub(crate) fn apply_unified_diff_to_workdir(
    repo_path: &Path,
    unified_diff: &str,
) -> Result<(), String> {
    if unified_diff.trim().is_empty() {
        return Err("Unified diff cannot be empty".to_string());
    }
    let repo = git2::Repository::open(repo_path)
        .map_err(|e| format!("Failed to open repository: {}", e))?;
    let diff = git2::Diff::from_buffer(unified_diff.as_bytes())
        .map_err(|e| format!("Invalid unified diff format: {}", e))?;

    if diff.deltas().len() == 0 {
        return Err("Unified diff contains no file changes".to_string());
    }

    for delta in diff.deltas() {
        for p in [delta.old_file().path(), delta.new_file().path()]
            .into_iter()
            .flatten()
        {
            let path_str = p
                .to_str()
                .ok_or_else(|| "Invalid UTF-8 in patch file path".to_string())?;
            validate_path_within_repo(repo_path, path_str).map_err(|e| e.to_string())?;
        }
    }

    // Dry-run check first so partial changes are never written on failure
    let mut check_opts = git2::ApplyOptions::new();
    check_opts.check(true);
    repo.apply(&diff, git2::ApplyLocation::WorkDir, Some(&mut check_opts))
        .map_err(|e| format!("Patch does not apply cleanly to working tree: {}", e))?;

    repo.apply(&diff, git2::ApplyLocation::WorkDir, None)
        .map_err(|e| format!("Failed to apply patch: {}", e))?;

    Ok(())
}

/// Extract surrounding lines around a 1-based line number from file content.
pub(crate) fn extract_file_window(
    file_content: &str,
    target_line: Option<u32>,
    radius: usize,
) -> (usize, usize, String) {
    let lines: Vec<&str> = file_content.lines().collect();
    if lines.is_empty() {
        return (1, 1, String::new());
    }
    let total = lines.len();
    let center_idx = target_line
        .and_then(|l| l.checked_sub(1))
        .map(|idx| (idx as usize).min(total.saturating_sub(1)))
        .unwrap_or(0);

    let start_idx = if target_line.is_some() {
        center_idx.saturating_sub(radius)
    } else {
        0
    };
    let end_idx = if target_line.is_some() {
        (center_idx + radius + 1).min(total)
    } else {
        total.min(radius * 2 + 1)
    };

    let mut numbered = String::new();
    for (i, line) in lines[start_idx..end_idx].iter().enumerate() {
        let line_num = start_idx + i + 1;
        numbered.push_str(&format!("{:>4} | {}\n", line_num, line));
    }
    (start_idx + 1, end_idx, numbered)
}

/// Build a `CommentResolutionPatch` from the AI response and the current file content.
pub(crate) fn build_comment_resolution_patch(
    repo_path: &Path,
    file_path: &str,
    original_content: &str,
    ai_response: &str,
) -> Result<CommentResolutionPatch, String> {
    let cleaned = strip_code_fences(ai_response);

    let (explanation, candidate_diff, original_snippet, updated_snippet) =
        if let Ok(parsed) = serde_json::from_str::<RawCommentResolution>(cleaned) {
            (
                parsed.explanation,
                strip_code_fences(&parsed.unified_diff).to_string(),
                parsed.original_snippet,
                parsed.updated_snippet,
            )
        } else if cleaned.contains("--- ") && cleaned.contains("+++ ") && cleaned.contains("@@") {
            (
                "Generated patch from review comment.".to_string(),
                cleaned.to_string(),
                None,
                None,
            )
        } else {
            return Err("Could not parse AI patch suggestion response".to_string());
        };

    let mut final_diff = candidate_diff;
    let mut applies = check_patch_applies_cleanly(repo_path, &final_diff);

    // If the raw unified diff from the model does not apply cleanly (e.g. slightly wrong hunk counts)
    // and we have original_snippet + updated_snippet, synthesize an exact diff with libgit2!
    if !applies {
        if let (Some(orig), Some(updated)) =
            (original_snippet.as_deref(), updated_snippet.as_deref())
        {
            if !orig.is_empty() && original_content.contains(orig) {
                let new_full = original_content.replacen(orig, updated, 1);
                if let Ok(synthesized) =
                    create_unified_diff_from_buffers(file_path, original_content, &new_full)
                {
                    if !synthesized.trim().is_empty() {
                        applies = check_patch_applies_cleanly(repo_path, &synthesized);
                        final_diff = synthesized;
                    }
                }
            }
        }
    }

    let explanation = if explanation.trim().is_empty() {
        format!("Suggested fix for review comment on {}", file_path)
    } else {
        explanation.trim().to_string()
    };

    Ok(CommentResolutionPatch {
        file_path: file_path.to_string(),
        explanation,
        unified_diff: final_diff,
        can_apply_cleanly: applies,
    })
}

/// Generate a suggested unified diff patch from a PR review comment (#624).
#[command]
pub async fn suggest_comment_resolution_patch(
    state: State<'_, AiState>,
    path: String,
    file_path: String,
    line: Option<u32>,
    comment_body: String,
) -> Result<CommentResolutionPatch, String> {
    let trimmed_comment = comment_body.trim();
    if trimmed_comment.is_empty() {
        return Err("Review comment body cannot be empty".to_string());
    }
    let trimmed_file = file_path.trim();
    if trimmed_file.is_empty() {
        return Err("File path cannot be empty".to_string());
    }

    let repo_root = Path::new(&path);
    let abs_file = validate_path_within_repo(repo_root, trimmed_file).map_err(|e| e.to_string())?;
    if !abs_file.exists() {
        return Err(format!(
            "Target file '{}' does not exist in the working tree",
            trimmed_file
        ));
    }

    let original_content = std::fs::read_to_string(&abs_file)
        .map_err(|e| format!("Failed to read '{}': {}", trimmed_file, e))?;

    let (start_line, end_line, numbered_window) = extract_file_window(&original_content, line, 25);
    let raw_window: String = original_content
        .lines()
        .skip(start_line.saturating_sub(1))
        .take(end_line.saturating_sub(start_line) + 1)
        .collect::<Vec<_>>()
        .join("\n");

    let service = state.read().await;
    guard_ai_request(&service)?;

    let user_prompt = format!(
        "File path: {}\nTarget line: {}\nReviewer comment:\n{}\n\nNumbered context (lines {}..={}):\n```\n{}\n```\n\nRaw excerpt (lines {}..={}):\n```\n{}\n```",
        trimmed_file,
        line.map(|l| l.to_string()).unwrap_or_else(|| "general".to_string()),
        trimmed_comment,
        start_line,
        end_line,
        numbered_window,
        start_line,
        end_line,
        truncate_content(&raw_window, MAX_DIFF_BYTES / 2),
    );

    let ai_response = service
        .generate_text_for_feature(
            "suggest_comment_resolution_patch",
            crate::services::ai::AiTaskTier::CodeReview,
            COMMENT_RESOLUTION_PROMPT,
            &user_prompt,
            Some(1500),
        )
        .await?;

    let repo_path_buf = repo_root.to_path_buf();
    let file_path_owned = trimmed_file.to_string();
    crate::utils::blocking_git(move || {
        build_comment_resolution_patch(
            &repo_path_buf,
            &file_path_owned,
            &original_content,
            &ai_response,
        )
        .map_err(crate::error::GitdudaError::OperationFailed)
    })
    .await
    .map_err(|e| e.to_string())
}

/// Apply a generated unified diff patch to the working tree (#624).
#[command]
pub async fn apply_comment_resolution_patch(
    path: String,
    unified_diff: String,
) -> Result<(), String> {
    crate::utils::blocking_git(move || {
        apply_unified_diff_to_workdir(Path::new(&path), &unified_diff)
            .map_err(crate::error::GitdudaError::OperationFailed)
    })
    .await
    .map_err(|e| e.to_string())
}

// ============================================================================
// "Explain This CI Failure" (#626)
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCiFailureExplanation {
    #[serde(default)]
    check_name: String,
    #[serde(default)]
    root_cause: String,
    #[serde(default)]
    failing_step: Option<String>,
    #[serde(default)]
    suggested_fix: String,
    #[serde(default)]
    relevant_files: Vec<String>,
}

/// Get recent HEAD commit diff and changed file paths for CI failure context.
fn get_recent_head_context(repo_path: &Path) -> (String, Vec<String>) {
    let Ok(repo) = git2::Repository::open(repo_path) else {
        return (String::new(), Vec::new());
    };
    let Ok(head) = repo.head() else {
        return (String::new(), Vec::new());
    };
    let Ok(commit) = head.peel_to_commit() else {
        return (String::new(), Vec::new());
    };
    let Ok(head_tree) = commit.tree() else {
        return (String::new(), Vec::new());
    };
    let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

    let mut diff_opts = git2::DiffOptions::new();
    diff_opts.context_lines(2);

    let Ok(diff) =
        repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&head_tree), Some(&mut diff_opts))
    else {
        return (String::new(), Vec::new());
    };

    let mut files = Vec::new();
    for delta in diff.deltas() {
        if let Some(p) = delta.new_file().path().or_else(|| delta.old_file().path()) {
            if let Some(s) = p.to_str() {
                files.push(s.to_string());
            }
        }
    }

    let mut diff_text = String::new();
    let _ = diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
        if let Ok(content) = std::str::from_utf8(line.content()) {
            let prefix = match line.origin() {
                '+' => "+",
                '-' => "-",
                ' ' => " ",
                _ => "",
            };
            diff_text.push_str(prefix);
            diff_text.push_str(content);
        }
        true
    });

    (diff_text, files)
}

static RE_CI_FILE_PATH: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(
        r"\b([A-Za-z0-9_./\-]+\.(?:rs|ts|tsx|js|jsx|py|go|java|cs|cpp|c|h|hpp|json|yml|yaml|toml|md|css|html))\b",
    )
    .unwrap()
});

/// Extract file paths and failing step hints heuristically from a CI log or summary.
pub(crate) fn extract_ci_heuristics(
    log_text: &str,
    recent_files: &[String],
) -> (Option<String>, Vec<String>) {
    let mut files = Vec::new();
    let mut seen = HashSet::new();

    for cap in RE_CI_FILE_PATH.captures_iter(log_text) {
        if let Some(m) = cap.get(1) {
            let candidate = m.as_str().trim_start_matches("./").to_string();
            if seen.insert(candidate.clone()) {
                files.push(candidate);
            }
        }
    }

    for f in recent_files {
        if files.len() >= 8 {
            break;
        }
        if seen.insert(f.clone()) {
            files.push(f.clone());
        }
    }

    let mut failing_step = None;
    for line in log_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("fail ")
            || lower.starts_with("failed:")
            || lower.starts_with("error:")
            || lower.starts_with("error[")
            || lower.contains("panicked at")
            || lower.contains("exit code")
            || lower.contains("step failed")
        {
            failing_step = Some(trimmed.chars().take(120).collect());
            break;
        }
    }

    (failing_step, files)
}

/// Parse the AI response for `explain_ci_failure`.
pub(crate) fn parse_ci_failure_response(
    response: &str,
    check_name: &str,
    fallback_step: Option<String>,
    fallback_files: Vec<String>,
) -> Result<CiFailureExplanation, String> {
    let json_str = strip_code_fences(response);
    let raw: RawCiFailureExplanation = serde_json::from_str(json_str)
        .map_err(|e| format!("Failed to parse CI failure explanation: {}", e))?;

    let root_cause = if raw.root_cause.trim().is_empty() {
        format!("Check '{}' reported a failure.", check_name)
    } else {
        raw.root_cause.trim().to_string()
    };

    let suggested_fix = if raw.suggested_fix.trim().is_empty() {
        "Inspect the failing step output and run the corresponding check locally.".to_string()
    } else {
        raw.suggested_fix.trim().to_string()
    };

    let failing_step = raw
        .failing_step
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(fallback_step);

    let mut relevant_files: Vec<String> = raw
        .relevant_files
        .into_iter()
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .collect();
    if relevant_files.is_empty() {
        relevant_files = fallback_files;
    }

    Ok(CiFailureExplanation {
        check_name: if raw.check_name.trim().is_empty() {
            check_name.to_string()
        } else {
            raw.check_name.trim().to_string()
        },
        root_cause,
        failing_step,
        suggested_fix,
        relevant_files,
    })
}

/// Analyze a failing CI check or pipeline log and return structured root cause + actionable fix (#626).
#[command]
pub async fn explain_ci_failure(
    state: State<'_, AiState>,
    path: Option<String>,
    check_name: String,
    failure_log_or_summary: String,
) -> Result<CiFailureExplanation, String> {
    let trimmed_name = check_name.trim();
    if trimmed_name.is_empty() {
        return Err("Check name cannot be empty".to_string());
    }

    let service = state.read().await;
    guard_ai_request(&service)?;

    let (recent_diff, recent_files) = if let Some(ref repo_path) = path {
        let p = repo_path.trim().to_string();
        if !p.is_empty() {
            crate::utils::blocking_git(move || Ok(get_recent_head_context(Path::new(&p))))
                .await
                .unwrap_or_default()
        } else {
            (String::new(), Vec::new())
        }
    } else {
        (String::new(), Vec::new())
    };

    let (heuristic_step, heuristic_files) =
        extract_ci_heuristics(&failure_log_or_summary, &recent_files);

    let truncated_log = truncate_content(&failure_log_or_summary, MAX_DIFF_BYTES);
    let mut user_prompt = format!(
        "Check Name: {}\n\nFailure Log / Summary:\n{}\n",
        trimmed_name,
        if truncated_log.trim().is_empty() {
            "(No detailed log output provided; only check name and status available)"
        } else {
            truncated_log
        }
    );

    if !recent_diff.trim().is_empty() {
        let truncated_diff = truncate_content(&recent_diff, MAX_DIFF_BYTES / 2);
        user_prompt.push_str(&format!(
            "\nRecent HEAD commit diff:\n```diff\n{}\n```\n",
            truncated_diff
        ));
    }

    let response = service
        .generate_text_for_feature(
            "explain_ci_failure",
            crate::services::ai::AiTaskTier::CodeReview,
            CI_FAILURE_EXPLAIN_PROMPT,
            &user_prompt,
            Some(1000),
        )
        .await?;

    parse_ci_failure_response(&response, trimmed_name, heuristic_step, heuristic_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;

    #[test]
    fn test_scan_diff_local_detects_secrets_and_debug_statements() {
        let sample_diff = r#"diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,6 @@ export function login() {
   const user = getUser();
+  const awsKey = "AKIAIOSFODNN7EXAMPLE";
+  debugger;
+  console.log("debug user", user);
   return user;
 }
"#;

        let findings = scan_diff_local(sample_diff);
        assert_eq!(findings.len(), 3);

        let secret = findings.iter().find(|f| f.category == "security").unwrap();
        assert_eq!(secret.file_path, "src/auth.ts");
        assert_eq!(secret.line, Some(11));
        assert_eq!(secret.severity, "critical");

        let dbg = findings
            .iter()
            .find(|f| f.title.contains("debugger"))
            .unwrap();
        assert_eq!(dbg.file_path, "src/auth.ts");
        assert_eq!(dbg.line, Some(12));
        assert_eq!(dbg.severity, "warning");

        let log = findings
            .iter()
            .find(|f| f.title.contains("Console"))
            .unwrap();
        assert_eq!(log.file_path, "src/auth.ts");
        assert_eq!(log.line, Some(13));
        assert_eq!(log.severity, "suggestion");
    }

    #[test]
    fn test_scan_diff_local_detects_tokens_pem_jwt_and_skips_identifier_false_positive() {
        let sample_diff = r#"diff --git a/src/secrets.ts b/src/secrets.ts
index 1111111..2222222 100644
--- a/src/secrets.ts
+++ b/src/secrets.ts
@@ -1,1 +1,5 @@
+let password = load();
+const gh = "ghp_0123456789abcdefghij";
+-----BEGIN RSA PRIVATE KEY-----
+const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
"#;

        let findings = scan_diff_local(sample_diff);
        assert_eq!(findings.len(), 3, "unexpected findings: {findings:?}");
        assert!(findings.iter().all(|f| f.file_path == "src/secrets.ts"));
        assert!(findings.iter().all(|f| f.category == "security"));
        assert!(findings.iter().all(|f| f.severity == "critical"));

        assert_eq!(findings[0].line, Some(2));
        assert_eq!(findings[0].title, "Hardcoded GitHub Token");
        assert_eq!(findings[1].line, Some(3));
        assert_eq!(findings[1].title, "Private Key in Diff");
        assert_eq!(findings[2].line, Some(4));
        assert_eq!(findings[2].title, "Hardcoded JWT");
    }

    #[test]
    fn test_parse_branch_review_response_merges_and_deduplicates() {
        let local = vec![AiReviewFinding {
            file_path: "src/app.ts".to_string(),
            line: Some(5),
            severity: "warning".to_string(),
            category: "bug".to_string(),
            title: "Leftover debugger Statement".to_string(),
            message: "Debugger found".to_string(),
            suggested_fix: Some("Remove debugger;".to_string()),
        }];

        let ai_json = r#"```json
{
  "summary": "Reviewed branch changes.",
  "riskLevel": "low",
  "findings": [
    {
      "filePath": "b/src/app.ts",
      "line": 5,
      "severity": "warning",
      "category": "bug",
      "title": "Leftover debugger statement",
      "message": "Duplicate from AI"
    },
    {
      "filePath": "src/db.rs",
      "line": 42,
      "severity": "critical",
      "category": "performance",
      "title": "Unbounded query in loop",
      "message": "N+1 query inside loop",
      "suggestedFix": "Batch the query outside the loop"
    }
  ]
}
```"#;

        let result = parse_branch_review_response(ai_json, local, 2).unwrap();
        assert_eq!(result.files_reviewed, 2);
        assert_eq!(result.findings.len(), 2);
        // Critical finding elevates risk level to "high" even if AI said "low"
        assert_eq!(result.risk_level, "high");
        assert_eq!(result.summary, "Reviewed branch changes.");
    }

    #[test]
    fn test_compute_branch_diff_between_branches() {
        let repo = TestRepo::with_initial_commit();
        repo.create_branch("feature-review");
        repo.checkout_branch("feature-review");
        repo.create_commit(
            "Add feature module",
            &[("src/feature.ts", "export const x = 42;\n")],
        );

        let (diff, files_reviewed) =
            compute_branch_diff(&repo.path, "main", Some("feature-review")).unwrap();
        assert_eq!(files_reviewed, 1);
        assert!(diff.contains("+++ b/src/feature.ts"));
        assert!(diff.contains("+export const x = 42;"));
    }

    #[test]
    fn test_build_and_apply_comment_resolution_patch() {
        let repo = TestRepo::with_initial_commit();
        let initial_code = "function greet(name: string) {\n  return 'Hello ' + name;\n}\n";
        repo.create_commit("Add greet", &[("src/greet.ts", initial_code)]);

        let ai_response = r#"{
  "explanation": "Use template literal and trim the input name.",
  "unifiedDiff": "",
  "originalSnippet": "  return 'Hello ' + name;",
  "updatedSnippet": "  return `Hello ${name.trim()}`;"
}"#;

        let patch =
            build_comment_resolution_patch(&repo.path, "src/greet.ts", initial_code, ai_response)
                .unwrap();

        assert_eq!(patch.file_path, "src/greet.ts");
        assert!(patch.can_apply_cleanly);
        assert!(patch.unified_diff.contains("-  return 'Hello ' + name;"));
        assert!(patch
            .unified_diff
            .contains("+  return `Hello ${name.trim()}`;"));

        // Apply patch to working tree
        apply_unified_diff_to_workdir(&repo.path, &patch.unified_diff).unwrap();
        let updated_on_disk = std::fs::read_to_string(repo.path.join("src/greet.ts")).unwrap();
        assert!(updated_on_disk.contains("return `Hello ${name.trim()}`;"));
    }

    #[test]
    fn test_apply_unified_diff_rejects_path_traversal() {
        let repo = TestRepo::with_initial_commit();
        let malicious_diff = "\
--- a/../escape.txt
+++ b/../escape.txt
@@ -0,0 +1 @@
+pwned
";
        assert!(!check_patch_applies_cleanly(&repo.path, malicious_diff));
        let res = apply_unified_diff_to_workdir(&repo.path, malicious_diff);
        assert!(res.is_err());
    }

    #[test]
    fn test_parse_ci_failure_response_and_heuristics() {
        let log_text = "FAIL src/components/button.test.ts\nError: expected true to be false at src/components/button.ts:18:5";
        let recent = vec!["src/styles/theme.ts".to_string()];
        let (step, files) = extract_ci_heuristics(log_text, &recent);

        assert_eq!(step.as_deref(), Some("FAIL src/components/button.test.ts"));
        assert!(files.contains(&"src/components/button.test.ts".to_string()));
        assert!(files.contains(&"src/components/button.ts".to_string()));
        assert!(files.contains(&"src/styles/theme.ts".to_string()));

        let ai_json = r#"{
  "checkName": "unit-tests",
  "rootCause": "Assertion failed in button.test.ts because disabled state was inverted.",
  "failingStep": null,
  "suggestedFix": "Update disabled prop check in src/components/button.ts line 18.",
  "relevantFiles": []
}"#;

        let explanation = parse_ci_failure_response(ai_json, "unit-tests", step, files).unwrap();
        assert_eq!(explanation.check_name, "unit-tests");
        assert!(explanation.root_cause.contains("Assertion failed"));
        assert_eq!(
            explanation.failing_step.as_deref(),
            Some("FAIL src/components/button.test.ts")
        );
        assert_eq!(explanation.relevant_files.len(), 3);
    }

    #[test]
    fn test_finalize_branch_review_propagates_cancellation_and_dlp_block_with_local_findings() {
        let local = vec![AiReviewFinding {
            file_path: "src/config.ts".to_string(),
            line: Some(10),
            severity: "critical".to_string(),
            category: "security".to_string(),
            title: "Possible secret".to_string(),
            message: "Hardcoded API key detected".to_string(),
            suggested_fix: None,
        }];

        let cancelled =
            finalize_branch_review_ai_result(Err(AI_CANCELLED_ERROR.to_string()), local.clone(), 1);
        assert_eq!(cancelled.unwrap_err(), AI_CANCELLED_ERROR);

        let dlp_err = format!(
            "{} 1 potential secret(s) detected (api_key: 1).",
            SECRET_GUARD_BLOCKED_PREFIX
        );
        let blocked = finalize_branch_review_ai_result(Err(dlp_err.clone()), local.clone(), 1);
        assert_eq!(blocked.unwrap_err(), dlp_err);

        let provider_err =
            finalize_branch_review_ai_result(Err("provider timeout".to_string()), local, 1)
                .unwrap();
        assert_eq!(provider_err.findings.len(), 1);
        assert_eq!(provider_err.risk_level, "high");
        assert!(provider_err.summary.contains("provider timeout"));
    }

    #[test]
    fn test_working_tree_review_scope_parse() {
        assert_eq!(
            WorkingTreeReviewScope::parse(None).unwrap(),
            WorkingTreeReviewScope::All
        );
        assert_eq!(
            WorkingTreeReviewScope::parse(Some("")).unwrap(),
            WorkingTreeReviewScope::All
        );
        assert_eq!(
            WorkingTreeReviewScope::parse(Some("  STAGED ")).unwrap(),
            WorkingTreeReviewScope::Staged
        );
        assert_eq!(
            WorkingTreeReviewScope::parse(Some("unstaged")).unwrap(),
            WorkingTreeReviewScope::Unstaged
        );
        let err = WorkingTreeReviewScope::parse(Some("invalid")).unwrap_err();
        assert!(err.contains("Invalid working tree review scope"));
    }

    #[test]
    fn test_compute_working_tree_diff_scopes_and_clean_tree() {
        let test_repo = TestRepo::with_initial_commit();
        let (clean_staged, clean_unstaged, clean_count) =
            compute_working_tree_diff(&test_repo.path, WorkingTreeReviewScope::All).unwrap();
        assert!(clean_staged.is_empty());
        assert!(clean_unstaged.is_empty());
        assert_eq!(clean_count, 0);

        // Stage a change to staged.ts
        test_repo.create_file("staged.ts", "export const staged = 1;\n");
        let repo = test_repo.repo();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged.ts")).unwrap();
        index.write().unwrap();

        // Also modify staged.ts in workdir (same path in both staged and unstaged)
        // and add an untracked file.
        test_repo.create_file("staged.ts", "export const staged = 2;\n");
        test_repo.create_file("untracked.ts", "export const untracked = true;\n");

        let (staged_only, unstaged_empty, staged_count) =
            compute_working_tree_diff(&test_repo.path, WorkingTreeReviewScope::Staged).unwrap();
        assert!(staged_only.contains("staged.ts"));
        assert!(staged_only.contains("+export const staged = 1;"));
        assert!(!staged_only.contains("untracked.ts"));
        assert!(unstaged_empty.is_empty());
        assert_eq!(staged_count, 1);

        let (staged_empty, unstaged_only, unstaged_count) =
            compute_working_tree_diff(&test_repo.path, WorkingTreeReviewScope::Unstaged).unwrap();
        assert!(staged_empty.is_empty());
        assert!(unstaged_only.contains("staged.ts"));
        assert!(unstaged_only.contains("+export const staged = 2;"));
        assert!(unstaged_only.contains("untracked.ts"));
        assert!(unstaged_only.contains("+export const untracked = true;"));
        assert_eq!(unstaged_count, 2);

        let (all_staged, all_unstaged, all_count) =
            compute_working_tree_diff(&test_repo.path, WorkingTreeReviewScope::All).unwrap();
        assert!(all_staged.contains("staged.ts"));
        assert!(all_unstaged.contains("untracked.ts"));
        // staged.ts appears in both diffs, so distinct file count must be 2.
        assert_eq!(all_count, 2);

        let combined = combine_working_tree_diffs("diff a", "diff b");
        assert_eq!(combined, "diff a\ndiff b");
    }

    #[test]
    fn test_compute_working_tree_diff_unborn_head_includes_untracked() {
        let test_repo = TestRepo::new();
        test_repo.create_file("new_file.rs", "fn main() {}\n");

        let (staged, unstaged, files_count) =
            compute_working_tree_diff(&test_repo.path, WorkingTreeReviewScope::All).unwrap();
        assert!(staged.is_empty());
        assert!(unstaged.contains("new_file.rs"));
        assert!(unstaged.contains("+fn main() {}"));
        assert_eq!(files_count, 1);
    }

    #[test]
    fn test_build_working_tree_review_prompt_preserves_unstaged_when_staged_exceeds_budget() {
        let large_staged = format!(
            "diff --git a/big.ts b/big.ts\n{}",
            "+const line = 1234567890;\n".repeat(700)
        );
        assert!(large_staged.len() > MAX_DIFF_BYTES);
        let small_unstaged =
            "diff --git a/small.ts b/small.ts\n+export const keepMe = true;\n".to_string();

        let prompt = build_working_tree_review_prompt(
            WorkingTreeReviewScope::All,
            &large_staged,
            &small_unstaged,
            2,
        );

        assert!(prompt.contains("Scope: all"));
        assert!(prompt.contains("Files changed: 2"));
        assert!(prompt.contains("Staged Diff:"));
        assert!(prompt.contains("Unstaged Diff:"));
        assert!(prompt.contains("[diff truncated]"));
        assert!(prompt.contains("+export const keepMe = true;"));
        assert!(!prompt.contains("Base ref:"));
        assert!(!prompt.contains("Head ref:"));
    }

    #[test]
    fn test_review_token_payload_serialization() {
        let payload = AiReviewTokenPayload {
            operation_id: Some("op-review-1".to_string()),
            token: "{".to_string(),
            done: false,
        };
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["operationId"], "op-review-1");
        assert_eq!(json["token"], "{");
        assert_eq!(json["done"], false);
    }
}
