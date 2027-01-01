//! JIRA Integration Commands
//!
//! Provides integration with Atlassian JIRA for issue tracking, transitions,
//! and branch creation from issues.

use crate::commands::credentials::{
    read_keyring_token, remove_keyring_token, write_keyring_token, INTEGRATION_SERVICE,
};
use crate::error::{GitdudaError, Result};
use crate::services::ai::config::SecretStore;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::command;
use tracing::{debug, error, info};

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

// ============================================================================
// Types
// ============================================================================

fn deserialize_optional_string<'de, D>(deserializer: D) -> std::result::Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

/// JIRA connection configuration.
///
/// `api_token` is held in memory only: it is persisted in the OS keyring under
/// `gitduda-integrations` and never serialized to `jira.json`. It is still
/// deserialized so legacy plaintext files can be migrated and IPC callers can
/// submit a new token.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JiraConfig {
    pub base_url: String,
    pub email: String,
    #[serde(
        default,
        skip_serializing,
        deserialize_with = "deserialize_optional_string"
    )]
    pub api_token: String,
    pub project_key: Option<String>,
}

/// Public JIRA configuration returned to the frontend over IPC.
/// Never exposes the raw API token.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JiraConfigView {
    pub base_url: String,
    pub email: String,
    pub has_api_token: bool,
    pub project_key: Option<String>,
}

impl From<&JiraConfig> for JiraConfigView {
    fn from(config: &JiraConfig) -> Self {
        Self {
            base_url: config.base_url.clone(),
            email: config.email.clone(),
            has_api_token: !config.api_token.trim().is_empty(),
            project_key: config.project_key.clone(),
        }
    }
}

/// [`SecretStore`] backed by the shared `gitduda-integrations` OS keyring service.
struct JiraKeyringSecretStore;

impl SecretStore for JiraKeyringSecretStore {
    fn get(&self, account: &str) -> std::result::Result<Option<String>, String> {
        read_keyring_token(INTEGRATION_SERVICE, account).map_err(|e| e.to_string())
    }

    fn set(&self, account: &str, secret: &str) -> std::result::Result<(), String> {
        write_keyring_token(INTEGRATION_SERVICE, account, secret).map_err(|e| e.to_string())
    }

    fn delete(&self, account: &str) -> std::result::Result<(), String> {
        remove_keyring_token(INTEGRATION_SERVICE, account).map_err(|e| e.to_string())
    }
}

/// JIRA issue summary
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JiraIssue {
    pub key: String,
    pub summary: String,
    pub status: String,
    pub issue_type: String,
    pub assignee: Option<String>,
    pub priority: Option<String>,
    pub url: String,
}

/// JIRA status transition
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JiraTransition {
    pub id: String,
    pub name: String,
}

// ============================================================================
// Helper Functions
// ============================================================================

/// Build Basic auth header from email and API token
fn get_jira_auth_header(email: &str, api_token: &str) -> String {
    let credentials = format!("{}:{}", email, api_token);
    format!("Basic {}", BASE64.encode(credentials.as_bytes()))
}

/// The HTTP client every outbound Jira call in this module goes through.
///
/// A Jira site is per-repository (`JiraConfig::base_url`), so that is the host
/// the allowlist is checked against. Also enforces any active per-host
/// rate-limit cooldown.
fn api_client(base_url: &str) -> Result<reqwest::Client> {
    crate::services::provider_http::build_guarded_provider_http_client(base_url)
}

fn build_jira_api_url(base_url: &str, path: &str) -> String {
    let base = base_url.trim_end_matches('/');
    format!("{}/rest/api/3/{}", base, path)
}

fn same_jira_base_url(a: &str, b: &str) -> bool {
    a.trim().trim_end_matches('/') == b.trim().trim_end_matches('/')
}

/// Resolve both the repo-level config directory (`<commondir>/gitduda`) and
/// the deterministic OS keyring account key for a repository.
///
/// Resolved via `commondir` rather than joining `.git` onto the working tree:
/// in a linked worktree `<wt>/.git` is a pointer FILE, and using `commondir`
/// also keeps one config and keyring entry shared across every worktree of the
/// same repository.
fn jira_storage_location(repo_path: &str) -> Result<(std::path::PathBuf, String)> {
    let repo = git2::Repository::open(Path::new(repo_path))?;
    let common_dir = repo.commondir();
    let canonical = std::fs::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let keyring_key = format!("jira_token_{hex}");
    let config_dir = crate::utils::app_paths::repo_dir(common_dir);
    Ok((config_dir, keyring_key))
}

#[cfg(test)]
fn gitduda_config_dir(repo_path: &str) -> Result<std::path::PathBuf> {
    Ok(jira_storage_location(repo_path)?.0)
}

/// Write `jira.json` atomically without any secret fields, restricting mode to
/// `0o600` on Unix.
fn write_jira_config_file(gitduda_dir: &Path, config: &JiraConfig) -> Result<()> {
    if !gitduda_dir.exists() {
        std::fs::create_dir_all(gitduda_dir).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to create gitduda config directory: {}",
                e
            ))
        })?;
    }

    let config_path = gitduda_dir.join("jira.json");
    let content = serde_json::to_string_pretty(config).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to serialize JIRA config: {}", e))
    })?;

    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = gitduda_dir.join(format!("jira.json.tmp.{}.{}", std::process::id(), seq));

    // Restrict config file to owner-only (0600) on Unix; Windows has no
    // meaningful POSIX permission bits.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to write JIRA config: {}", e))
            })?;
        file.write_all(content.as_bytes()).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to write JIRA config: {}", e))
        })?;
        file.sync_all().map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to sync JIRA config: {}", e))
        })?;
        let perms = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(&tmp_path, perms).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to set JIRA config permissions: {}", e))
        })?;
    }

    #[cfg(not(unix))]
    {
        std::fs::write(&tmp_path, content).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to write JIRA config: {}", e))
        })?;
    }

    std::fs::rename(&tmp_path, &config_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        GitdudaError::OperationFailed(format!("Failed to replace JIRA config: {}", e))
    })?;

    Ok(())
}

/// Read `jira.json` from disk without touching the keyring, returning whether
/// the legacy `apiToken` key was present (even if empty or null).
fn read_jira_disk_file(config_path: &Path) -> Result<Option<(JiraConfig, bool)>> {
    if !config_path.exists() {
        return Ok(None);
    }

    let content = std::fs::read_to_string(config_path)
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to read JIRA config: {}", e)))?;

    let raw_value: serde_json::Value = serde_json::from_str(&content).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse JIRA config: {}", e))
    })?;
    let has_legacy_field = raw_value
        .as_object()
        .is_some_and(|obj| obj.contains_key("apiToken"));

    let config: JiraConfig = serde_json::from_value(raw_value).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse JIRA config: {}", e))
    })?;

    Ok(Some((config, has_legacy_field)))
}

/// Load JIRA config (if `jira.json` exists), migrating any legacy plaintext
/// `apiToken` into `store` and stripping it from disk only after the keyring
/// write succeeds.
fn load_jira_config_optional_with(
    repo_path: &str,
    store: &dyn SecretStore,
) -> Result<Option<JiraConfig>> {
    let (gitduda_dir, keyring_key) = jira_storage_location(repo_path)?;
    let config_path = gitduda_dir.join("jira.json");

    let Some((mut config, has_legacy_field)) = read_jira_disk_file(&config_path)? else {
        return Ok(None);
    };

    if !config.api_token.trim().is_empty() {
        let legacy_token = config.api_token.trim().to_string();
        store.set(&keyring_key, &legacy_token).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to migrate JIRA API token to the OS keyring: {}. jira.json was left unchanged.",
                e
            ))
        })?;
        config.api_token = legacy_token;
        // Rewrite jira.json without apiToken only after the keyring write succeeded.
        write_jira_config_file(&gitduda_dir, &config)?;
        info!(
            "Migrated legacy JIRA API token to OS keyring for {:?}",
            config_path
        );
    } else {
        if has_legacy_field {
            // Scrub empty/null legacy apiToken field without requiring a keyring write.
            write_jira_config_file(&gitduda_dir, &config)?;
        }
        config.api_token = store
            .get(&keyring_key)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!(
                    "Failed to read JIRA API token from the OS keyring: {}",
                    e
                ))
            })?
            .unwrap_or_default();
    }

    Ok(Some(config))
}

fn load_jira_config_with(repo_path: &str, store: &dyn SecretStore) -> Result<JiraConfig> {
    let config = load_jira_config_optional_with(repo_path, store)?.ok_or_else(|| {
        GitdudaError::OperationFailed(
            "JIRA not configured. Save a JIRA configuration first.".to_string(),
        )
    })?;
    if config.api_token.trim().is_empty() {
        return Err(GitdudaError::OperationFailed(
            "JIRA API token is missing from the OS keyring. Save a JIRA configuration first."
                .to_string(),
        ));
    }
    Ok(config)
}

fn load_jira_config(repo_path: &str) -> Result<JiraConfig> {
    load_jira_config_with(repo_path, &JiraKeyringSecretStore)
}

fn save_jira_config_with(
    repo_path: &str,
    mut config: JiraConfig,
    store: &dyn SecretStore,
) -> Result<()> {
    let (gitduda_dir, keyring_key) = jira_storage_location(repo_path)?;
    let config_path = gitduda_dir.join("jira.json");
    let existed = config_path.exists();

    let trimmed_token = config.api_token.trim().to_string();
    let mut stored_new_token = false;

    if trimmed_token.is_empty() {
        // Allow omitting the token only when updating an existing config whose
        // base URL has not changed, so a stored token can never be redirected
        // to another host.
        let Some((existing, _)) = read_jira_disk_file(&config_path)? else {
            return Err(GitdudaError::OperationFailed(
                "JIRA base URL, email, and API token are required".to_string(),
            ));
        };
        if !same_jira_base_url(&existing.base_url, &config.base_url) {
            return Err(GitdudaError::OperationFailed(
                "API token is required when changing the JIRA base URL".to_string(),
            ));
        }

        let has_saved_token = store
            .get(&keyring_key)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!(
                    "Failed to read JIRA API token from the OS keyring: {}",
                    e
                ))
            })?
            .is_some_and(|t| !t.trim().is_empty());

        if !has_saved_token {
            // Preserve a legacy plaintext token instead of silently dropping it
            // if the user saves metadata before triggering a read migration.
            let legacy_token = existing.api_token.trim();
            if legacy_token.is_empty() {
                return Err(GitdudaError::OperationFailed(
                    "JIRA API token is required".to_string(),
                ));
            }
            store.set(&keyring_key, legacy_token).map_err(|e| {
                GitdudaError::OperationFailed(format!(
                    "Failed to store JIRA API token in the OS keyring: {}",
                    e
                ))
            })?;
            stored_new_token = true;
        }
    } else {
        config.api_token = trimmed_token;
        store.set(&keyring_key, &config.api_token).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to store JIRA API token in the OS keyring: {}",
                e
            ))
        })?;
        stored_new_token = true;
    }

    if let Err(e) = write_jira_config_file(&gitduda_dir, &config) {
        if stored_new_token && !existed {
            let _ = store.delete(&keyring_key);
        }
        return Err(e);
    }

    info!("JIRA config saved to {:?}", config_path);
    Ok(())
}

fn delete_jira_config_with(repo_path: &str, store: &dyn SecretStore) -> Result<()> {
    let (gitduda_dir, keyring_key) = jira_storage_location(repo_path)?;
    // Delete the keyring entry first so a keyring error leaves jira.json intact
    // and the user can retry without losing the reference.
    store.delete(&keyring_key).map_err(|e| {
        GitdudaError::OperationFailed(format!(
            "Failed to delete JIRA API token from the OS keyring: {}",
            e
        ))
    })?;

    let config_path = gitduda_dir.join("jira.json");
    if config_path.exists() {
        std::fs::remove_file(&config_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to delete JIRA config: {}", e))
        })?;
    }

    info!("JIRA config deleted for {}", repo_path);
    Ok(())
}

fn resolve_test_connection_config_with(
    path: Option<&str>,
    config: Option<JiraConfig>,
    store: &dyn SecretStore,
) -> Result<JiraConfig> {
    let resolved = match config {
        Some(mut c) => {
            if c.api_token.trim().is_empty() {
                if let Some(repo_path) = path {
                    if let Some(saved) = load_jira_config_optional_with(repo_path, store)? {
                        if same_jira_base_url(&saved.base_url, &c.base_url) {
                            c.api_token = saved.api_token;
                        } else {
                            return Err(GitdudaError::OperationFailed(
                                "API token is required when testing a different JIRA base URL"
                                    .to_string(),
                            ));
                        }
                    }
                }
            }
            c
        }
        None => {
            let repo_path = path.ok_or_else(|| {
                GitdudaError::OperationFailed(
                    "Either config or repository path is required".to_string(),
                )
            })?;
            load_jira_config_with(repo_path, store)?
        }
    };

    if resolved.base_url.trim().is_empty()
        || resolved.email.trim().is_empty()
        || resolved.api_token.trim().is_empty()
    {
        return Err(GitdudaError::OperationFailed(
            "JIRA base URL, email, and API token are required".to_string(),
        ));
    }

    Ok(resolved)
}

/// Generate a branch-safe name from an issue key and summary
fn generate_branch_name(issue_key: &str, summary: &str, branch_type: Option<&str>) -> String {
    let prefix = branch_type.unwrap_or("feature");

    // Sanitize the summary for use in a branch name
    let sanitized: String = summary
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c
            } else if c == ' ' || c == '-' || c == '_' {
                '-'
            } else {
                // Skip other characters
                '\0'
            }
        })
        .filter(|c| *c != '\0')
        .collect();

    // Remove consecutive dashes and trim
    let mut result = String::new();
    let mut last_was_dash = false;
    for c in sanitized.chars() {
        if c == '-' {
            if !last_was_dash {
                result.push(c);
            }
            last_was_dash = true;
        } else {
            result.push(c);
            last_was_dash = false;
        }
    }
    let result = result.trim_matches('-');

    // Truncate to reasonable length. `result` may contain multi-byte Unicode
    // (CJK/accented letters survive `is_alphanumeric`), so we must cut on a char
    // boundary — slicing at a raw byte index would panic mid-codepoint.
    let max_summary_len = 50;
    let truncated = if result.len() > max_summary_len {
        // Largest char boundary <= max_summary_len (equals max_summary_len for ASCII).
        let byte_limit = (0..=max_summary_len)
            .rev()
            .find(|&i| result.is_char_boundary(i))
            .unwrap_or(0);
        let head = &result[..byte_limit];
        // Prefer cutting at a dash boundary, mirroring the original ASCII behavior.
        match head.rfind('-') {
            Some(pos) if pos > 10 => &result[..pos],
            _ => head,
        }
    } else {
        result
    };

    format!("{}/{}-{}", prefix, issue_key, truncated)
}

// ============================================================================
// Commands
// ============================================================================

/// Get JIRA configuration for a repository (never exposes the raw API token).
#[command]
pub async fn get_jira_config(path: String) -> Result<Option<JiraConfigView>> {
    debug!("Getting JIRA config for: {}", path);

    crate::utils::blocking_git(move || {
        Ok(
            load_jira_config_optional_with(&path, &JiraKeyringSecretStore)?
                .map(|config| JiraConfigView::from(&config)),
        )
    })
    .await
}

/// Save JIRA configuration for a repository (token stored in the OS keyring).
#[command]
pub async fn save_jira_config(path: String, config: JiraConfig) -> Result<()> {
    debug!("Saving JIRA config for: {}", path);

    crate::utils::blocking_git(move || {
        save_jira_config_with(&path, config, &JiraKeyringSecretStore)
    })
    .await
}

/// Delete JIRA configuration and its OS keyring token for a repository.
#[command]
pub async fn delete_jira_config(path: String) -> Result<()> {
    debug!("Deleting JIRA config for: {}", path);

    crate::utils::blocking_git(move || delete_jira_config_with(&path, &JiraKeyringSecretStore))
        .await
}

/// Test JIRA connection credentials
#[command]
pub async fn test_jira_connection(
    path: Option<String>,
    config: Option<JiraConfig>,
) -> Result<bool> {
    let config = crate::utils::blocking_git(move || {
        resolve_test_connection_config_with(path.as_deref(), config, &JiraKeyringSecretStore)
    })
    .await?;

    let url = build_jira_api_url(&config.base_url, "myself");
    let client = api_client(&config.base_url)?;
    let response = client
        .get(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            error!("JIRA connection test failed: {}", e);
            GitdudaError::OperationFailed(format!("Failed to connect to JIRA: {}", e))
        })?;

    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA connection failed ({}): {}",
            status, body
        )));
    }

    Ok(true)
}

/// Fetch JIRA issues via JQL search
#[command]
pub async fn get_jira_issues(
    path: String,
    jql: Option<String>,
    max_results: Option<u32>,
) -> Result<Vec<JiraIssue>> {
    debug!("Fetching JIRA issues for: {}", path);

    let config = crate::utils::blocking_git(move || load_jira_config(&path)).await?;
    let max_results = max_results.unwrap_or(50);

    // Build default JQL if none provided
    let jql = jql.unwrap_or_else(|| {
        if let Some(ref project_key) = config.project_key {
            format!(
                "project = {} AND statusCategory != Done ORDER BY updated DESC",
                project_key
            )
        } else {
            "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC".to_string()
        }
    });

    let url = build_jira_api_url(&config.base_url, "search");

    #[derive(Serialize)]
    struct SearchRequest {
        jql: String,
        #[serde(rename = "maxResults")]
        max_results: u32,
        fields: Vec<String>,
    }

    let body = SearchRequest {
        jql,
        max_results,
        fields: vec![
            "summary".to_string(),
            "status".to_string(),
            "issuetype".to_string(),
            "assignee".to_string(),
            "priority".to_string(),
        ],
    };

    let client = api_client(&config.base_url)?;
    let response = client
        .post(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            error!("JIRA API request failed: {}", e);
            GitdudaError::OperationFailed(format!("Failed to fetch JIRA issues: {}", e))
        })?;

    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA API error {}: {}",
            status, body
        )));
    }

    #[derive(Deserialize)]
    struct SearchResponse {
        issues: Vec<ApiIssue>,
    }

    #[derive(Deserialize)]
    struct ApiIssue {
        key: String,
        fields: ApiFields,
    }

    #[derive(Deserialize)]
    struct ApiFields {
        summary: String,
        status: ApiStatus,
        issuetype: ApiIssueType,
        assignee: Option<ApiAssignee>,
        priority: Option<ApiPriority>,
    }

    #[derive(Deserialize)]
    struct ApiStatus {
        name: String,
    }

    #[derive(Deserialize)]
    struct ApiIssueType {
        name: String,
    }

    #[derive(Deserialize)]
    struct ApiAssignee {
        #[serde(rename = "displayName")]
        display_name: String,
    }

    #[derive(Deserialize)]
    struct ApiPriority {
        name: String,
    }

    let data: SearchResponse = response.json().await.map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse JIRA response: {}", e))
    })?;

    let base_url = config.base_url.trim_end_matches('/');

    Ok(data
        .issues
        .into_iter()
        .map(|issue| JiraIssue {
            url: format!("{}/browse/{}", base_url, issue.key),
            key: issue.key,
            summary: issue.fields.summary,
            status: issue.fields.status.name,
            issue_type: issue.fields.issuetype.name,
            assignee: issue.fields.assignee.map(|a| a.display_name),
            priority: issue.fields.priority.map(|p| p.name),
        })
        .collect())
}

/// Fetch a single JIRA issue by key
#[command]
pub async fn get_jira_issue(path: String, issue_key: String) -> Result<JiraIssue> {
    debug!("Fetching JIRA issue: {}", issue_key);

    let config = crate::utils::blocking_git(move || load_jira_config(&path)).await?;
    let url = build_jira_api_url(
        &config.base_url,
        &format!(
            "issue/{}?fields=summary,status,issuetype,assignee,priority",
            issue_key
        ),
    );

    let client = api_client(&config.base_url)?;
    let response = client
        .get(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|e| {
            error!("JIRA API request failed: {}", e);
            GitdudaError::OperationFailed(format!("Failed to fetch JIRA issue: {}", e))
        })?;

    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA API error {}: {}",
            status, body
        )));
    }

    #[derive(Deserialize)]
    struct ApiIssue {
        key: String,
        fields: ApiFields,
    }

    #[derive(Deserialize)]
    struct ApiFields {
        summary: String,
        status: ApiStatus,
        issuetype: ApiIssueType,
        assignee: Option<ApiAssignee>,
        priority: Option<ApiPriority>,
    }

    #[derive(Deserialize)]
    struct ApiStatus {
        name: String,
    }

    #[derive(Deserialize)]
    struct ApiIssueType {
        name: String,
    }

    #[derive(Deserialize)]
    struct ApiAssignee {
        #[serde(rename = "displayName")]
        display_name: String,
    }

    #[derive(Deserialize)]
    struct ApiPriority {
        name: String,
    }

    let issue: ApiIssue = response
        .json()
        .await
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to parse JIRA issue: {}", e)))?;

    let base_url = config.base_url.trim_end_matches('/');

    Ok(JiraIssue {
        url: format!("{}/browse/{}", base_url, issue.key),
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status.name,
        issue_type: issue.fields.issuetype.name,
        assignee: issue.fields.assignee.map(|a| a.display_name),
        priority: issue.fields.priority.map(|p| p.name),
    })
}

/// Get available transitions for a JIRA issue
#[command]
pub async fn get_jira_transitions(path: String, issue_key: String) -> Result<Vec<JiraTransition>> {
    debug!("Fetching transitions for JIRA issue: {}", issue_key);

    let config = crate::utils::blocking_git(move || load_jira_config(&path)).await?;
    let url = build_jira_api_url(
        &config.base_url,
        &format!("issue/{}/transitions", issue_key),
    );

    let client = api_client(&config.base_url)?;
    let response = client
        .get(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|e| {
            error!("JIRA API request failed: {}", e);
            GitdudaError::OperationFailed(format!("Failed to fetch JIRA transitions: {}", e))
        })?;

    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA API error {}: {}",
            status, body
        )));
    }

    #[derive(Deserialize)]
    struct TransitionsResponse {
        transitions: Vec<ApiTransition>,
    }

    #[derive(Deserialize)]
    struct ApiTransition {
        id: String,
        name: String,
    }

    let data: TransitionsResponse = response.json().await.map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse JIRA transitions: {}", e))
    })?;

    Ok(data
        .transitions
        .into_iter()
        .map(|t| JiraTransition {
            id: t.id,
            name: t.name,
        })
        .collect())
}

/// Transition a JIRA issue to a new status
#[command]
pub async fn transition_jira_issue(
    path: String,
    issue_key: String,
    transition_id: String,
) -> Result<()> {
    debug!(
        "Transitioning JIRA issue {} with transition {}",
        issue_key, transition_id
    );

    let config = crate::utils::blocking_git(move || load_jira_config(&path)).await?;
    let url = build_jira_api_url(
        &config.base_url,
        &format!("issue/{}/transitions", issue_key),
    );

    #[derive(Serialize)]
    struct TransitionRequest {
        transition: TransitionId,
    }

    #[derive(Serialize)]
    struct TransitionId {
        id: String,
    }

    let body = TransitionRequest {
        transition: TransitionId {
            id: transition_id.clone(),
        },
    };

    let client = api_client(&config.base_url)?;
    let response = client
        .post(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            error!("JIRA API request failed: {}", e);
            GitdudaError::OperationFailed(format!("Failed to transition JIRA issue: {}", e))
        })?;

    // JIRA returns 204 No Content on successful transition
    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA API error {}: {}",
            status, body
        )));
    }

    info!(
        "Successfully transitioned JIRA issue {} with transition {}",
        issue_key, transition_id
    );
    Ok(())
}

/// Create a git branch named after a JIRA issue
#[command]
pub async fn create_branch_from_jira(
    path: String,
    issue_key: String,
    branch_type: Option<String>,
) -> Result<String> {
    debug!("Creating branch from JIRA issue {} in {}", issue_key, path);

    // First, fetch the issue to get its summary
    let path_for_config = path.clone();
    let config = crate::utils::blocking_git(move || load_jira_config(&path_for_config)).await?;
    let url = build_jira_api_url(
        &config.base_url,
        &format!("issue/{}?fields=summary", issue_key),
    );

    let client = api_client(&config.base_url)?;
    let response = client
        .get(&url)
        .header(
            "Authorization",
            get_jira_auth_header(&config.email, &config.api_token),
        )
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to fetch JIRA issue: {}", e)))?;

    if !response.status().is_success() {
        crate::services::provider_http::note_rate_limit(&response);
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(GitdudaError::OperationFailed(format!(
            "JIRA API error {}: {}",
            status, body
        )));
    }

    #[derive(Deserialize)]
    struct ApiIssue {
        key: String,
        fields: ApiFields,
    }

    #[derive(Deserialize)]
    struct ApiFields {
        summary: String,
    }

    let issue: ApiIssue = response
        .json()
        .await
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to parse JIRA issue: {}", e)))?;

    let branch_name =
        generate_branch_name(&issue.key, &issue.fields.summary, branch_type.as_deref());

    // Create the branch using git2 on the blocking pool
    let branch_name = crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(&path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to open repository: {}", e))
        })?;

        let head = repo
            .head()
            .map_err(|e| GitdudaError::OperationFailed(format!("Failed to get HEAD: {}", e)))?;

        let commit = head.peel_to_commit().map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to get HEAD commit: {}", e))
        })?;

        repo.branch(&branch_name, &commit, false).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to create branch '{}': {}",
                branch_name, e
            ))
        })?;

        Ok(branch_name)
    })
    .await?;

    info!(
        "Created branch '{}' from JIRA issue {}",
        branch_name, issue_key
    );

    Ok(branch_name)
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;

    #[test]
    fn test_get_jira_auth_header() {
        let header = get_jira_auth_header("user@example.com", "my-api-token");

        assert!(header.starts_with("Basic "));
        let encoded = header.trim_start_matches("Basic ");
        let decoded = String::from_utf8(base64::Engine::decode(&BASE64, encoded).unwrap()).unwrap();
        assert_eq!(decoded, "user@example.com:my-api-token");
    }

    #[test]
    fn test_build_jira_api_url() {
        let url = build_jira_api_url("https://mycompany.atlassian.net", "search");
        assert_eq!(url, "https://mycompany.atlassian.net/rest/api/3/search");
    }

    #[test]
    fn test_build_jira_api_url_trailing_slash() {
        let url = build_jira_api_url("https://mycompany.atlassian.net/", "issue/PROJ-123");
        assert_eq!(
            url,
            "https://mycompany.atlassian.net/rest/api/3/issue/PROJ-123"
        );
    }

    #[test]
    fn test_generate_branch_name_basic() {
        let name = generate_branch_name("PROJ-123", "Add user authentication", None);
        assert_eq!(name, "feature/PROJ-123-add-user-authentication");
    }

    #[test]
    fn test_generate_branch_name_with_type() {
        let name = generate_branch_name("BUG-456", "Fix login crash", Some("bugfix"));
        assert_eq!(name, "bugfix/BUG-456-fix-login-crash");
    }

    #[test]
    fn test_generate_branch_name_special_characters() {
        let name = generate_branch_name(
            "PROJ-789",
            "Handle special chars: @#$%^&*() in input!",
            None,
        );
        assert_eq!(name, "feature/PROJ-789-handle-special-chars-in-input");
    }

    #[test]
    fn test_generate_branch_name_long_summary() {
        let name = generate_branch_name(
            "PROJ-100",
            "This is a very long summary that should be truncated because it exceeds the maximum allowed length for a branch name",
            None,
        );
        assert!(name.starts_with("feature/PROJ-100-"));
        // Total length should be reasonable (prefix + key + truncated summary)
        assert!(name.len() < 80);
    }

    #[test]
    fn test_generate_branch_name_unicode_no_panic() {
        // CJK characters are alphanumeric and survive sanitization as multi-byte
        // codepoints; truncation must not panic on a non-char-boundary byte index.
        let long_cjk = "件".repeat(40); // 40 chars * 3 bytes = 120 bytes, well over 50
        let name = generate_branch_name("PROJ-999", &long_cjk, None);
        assert!(name.starts_with("feature/PROJ-999-"));
        // The multi-byte summary was preserved (not stripped) and truncated safely.
        assert!(name.contains('件'));
    }

    #[test]
    fn test_generate_branch_name_mixed_unicode_boundary() {
        // A summary whose 50th byte lands in the middle of a multi-byte char.
        let summary = "café ".repeat(15); // 'é' is 2 bytes, shifts boundaries
        let name = generate_branch_name("PROJ-1", &summary, None);
        assert!(name.starts_with("feature/PROJ-1-"));
        assert!(name.contains("caf"));
    }

    #[test]
    fn test_generate_branch_name_consecutive_dashes() {
        let name = generate_branch_name("PROJ-200", "Fix -- multiple   spaces---and dashes", None);
        assert_eq!(name, "feature/PROJ-200-fix-multiple-spaces-and-dashes");
    }

    #[test]
    fn test_jira_config_serialization() {
        let config = JiraConfig {
            base_url: "https://mycompany.atlassian.net".to_string(),
            email: "user@example.com".to_string(),
            api_token: "secret-token".to_string(),
            project_key: Some("PROJ".to_string()),
        };

        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("baseUrl"));
        assert!(json.contains("mycompany.atlassian.net"));
        assert!(json.contains("projectKey"));
        assert!(!json.contains("apiToken"));
        assert!(!json.contains("secret-token"));
    }

    #[test]
    fn test_jira_config_view_never_exposes_api_token() {
        let config = JiraConfig {
            base_url: "https://mycompany.atlassian.net".to_string(),
            email: "user@example.com".to_string(),
            api_token: "secret-token".to_string(),
            project_key: Some("PROJ".to_string()),
        };

        let view = JiraConfigView::from(&config);
        let json = serde_json::to_string(&view).unwrap();
        assert!(json.contains("\"hasApiToken\":true"));
        assert!(!json.contains("apiToken"));
        assert!(!json.contains("secret-token"));
    }

    #[test]
    fn test_jira_config_deserialization() {
        let json = r#"{
            "baseUrl": "https://mycompany.atlassian.net",
            "email": "user@example.com",
            "apiToken": "secret-token",
            "projectKey": "PROJ"
        }"#;

        let config: JiraConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.base_url, "https://mycompany.atlassian.net");
        assert_eq!(config.email, "user@example.com");
        assert_eq!(config.api_token, "secret-token");
        assert_eq!(config.project_key, Some("PROJ".to_string()));
    }

    #[test]
    fn test_jira_config_deserialization_without_or_null_token() {
        let missing = r#"{
            "baseUrl": "https://mycompany.atlassian.net",
            "email": "user@example.com"
        }"#;
        let parsed_missing: JiraConfig = serde_json::from_str(missing).unwrap();
        assert_eq!(parsed_missing.api_token, "");
        assert_eq!(parsed_missing.project_key, None);

        let null_token = r#"{
            "baseUrl": "https://mycompany.atlassian.net",
            "email": "user@example.com",
            "apiToken": null
        }"#;
        let parsed_null: JiraConfig = serde_json::from_str(null_token).unwrap();
        assert_eq!(parsed_null.api_token, "");
    }

    #[test]
    fn test_jira_config_roundtrip() {
        let config = JiraConfig {
            base_url: "https://mycompany.atlassian.net".to_string(),
            email: "user@example.com".to_string(),
            api_token: "secret-token".to_string(),
            project_key: None,
        };

        let json = serde_json::to_string(&config).unwrap();
        let deserialized: JiraConfig = serde_json::from_str(&json).unwrap();

        assert_eq!(config.base_url, deserialized.base_url);
        assert_eq!(config.email, deserialized.email);
        assert_eq!(deserialized.api_token, "");
        assert_eq!(config.project_key, deserialized.project_key);
    }

    #[test]
    fn test_jira_issue_serialization() {
        let issue = JiraIssue {
            key: "PROJ-123".to_string(),
            summary: "Add authentication".to_string(),
            status: "In Progress".to_string(),
            issue_type: "Story".to_string(),
            assignee: Some("John Doe".to_string()),
            priority: Some("High".to_string()),
            url: "https://mycompany.atlassian.net/browse/PROJ-123".to_string(),
        };

        let json = serde_json::to_string(&issue).unwrap();
        assert!(json.contains("issueType"));
        assert!(json.contains("PROJ-123"));
        assert!(json.contains("In Progress"));
    }

    #[test]
    fn test_jira_issue_no_assignee() {
        let issue = JiraIssue {
            key: "PROJ-456".to_string(),
            summary: "Unassigned task".to_string(),
            status: "To Do".to_string(),
            issue_type: "Task".to_string(),
            assignee: None,
            priority: None,
            url: "https://mycompany.atlassian.net/browse/PROJ-456".to_string(),
        };

        let json = serde_json::to_string(&issue).unwrap();
        assert!(json.contains("\"assignee\":null"));
        assert!(json.contains("\"priority\":null"));
    }

    #[test]
    fn test_jira_transition_serialization() {
        let transition = JiraTransition {
            id: "31".to_string(),
            name: "In Progress".to_string(),
        };

        let json = serde_json::to_string(&transition).unwrap();
        assert!(json.contains("\"id\":\"31\""));
        assert!(json.contains("\"name\":\"In Progress\""));
    }

    #[test]
    fn test_load_jira_config_missing_file() {
        let store = crate::services::ai::config::tests::MemorySecretStore::default();
        let result = load_jira_config_with("/nonexistent/path", &store);
        assert!(result.is_err());

        let repo = TestRepo::with_initial_commit();
        let missing = load_jira_config_optional_with(&repo.path_str(), &store).unwrap();
        assert!(missing.is_none());
    }

    #[test]
    fn test_save_load_and_delete_uses_keyring_and_0600_mode() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        let config = JiraConfig {
            base_url: "https://test.atlassian.net".to_string(),
            email: "test@example.com".to_string(),
            api_token: "super-secret-token".to_string(),
            project_key: Some("TEST".to_string()),
        };

        save_jira_config_with(&repo_path, config, &store).unwrap();

        let config_path = gitduda_config_dir(&repo_path).unwrap().join("jira.json");
        let disk_raw = std::fs::read_to_string(&config_path).unwrap();
        assert!(disk_raw.contains("https://test.atlassian.net"));
        assert!(disk_raw.contains("test@example.com"));
        assert!(disk_raw.contains("TEST"));
        assert!(!disk_raw.contains("apiToken"));
        assert!(!disk_raw.contains("super-secret-token"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&config_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "jira.json must be restricted to 0o600 on Unix");
        }

        let (_, keyring_key) = jira_storage_location(&repo_path).unwrap();
        assert!(keyring_key.starts_with("jira_token_"));
        assert_eq!(
            store
                .secrets
                .lock()
                .unwrap()
                .get(&keyring_key)
                .map(String::as_str),
            Some("super-secret-token")
        );

        let loaded = load_jira_config_with(&repo_path, &store).unwrap();
        assert_eq!(loaded.base_url, "https://test.atlassian.net");
        assert_eq!(loaded.email, "test@example.com");
        assert_eq!(loaded.api_token, "super-secret-token");
        assert_eq!(loaded.project_key, Some("TEST".to_string()));

        let view = JiraConfigView::from(&loaded);
        assert!(view.has_api_token);

        delete_jira_config_with(&repo_path, &store).unwrap();
        assert!(!config_path.exists());
        assert!(store.secrets.lock().unwrap().is_empty());

        let after_delete = load_jira_config_optional_with(&repo_path, &store).unwrap();
        assert!(after_delete.is_none());
    }

    #[test]
    fn test_legacy_migration_moves_token_to_keyring_and_scrubs_disk() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        let gitduda_dir = gitduda_config_dir(&repo_path).unwrap();
        std::fs::create_dir_all(&gitduda_dir).unwrap();
        let config_path = gitduda_dir.join("jira.json");
        let legacy_json = r#"{
            "baseUrl": "https://legacy.atlassian.net",
            "email": "legacy@example.com",
            "apiToken": "legacy-secret",
            "projectKey": "LEG"
        }"#;
        std::fs::write(&config_path, legacy_json).unwrap();

        let loaded = load_jira_config_with(&repo_path, &store).unwrap();
        assert_eq!(loaded.api_token, "legacy-secret");
        assert_eq!(loaded.project_key, Some("LEG".to_string()));

        let (_, keyring_key) = jira_storage_location(&repo_path).unwrap();
        assert_eq!(
            store
                .secrets
                .lock()
                .unwrap()
                .get(&keyring_key)
                .map(String::as_str),
            Some("legacy-secret")
        );

        let disk_after = std::fs::read_to_string(&config_path).unwrap();
        assert!(!disk_after.contains("apiToken"));
        assert!(!disk_after.contains("legacy-secret"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&config_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Subsequent load resolves the token from the keyring.
        let reloaded = load_jira_config_with(&repo_path, &store).unwrap();
        assert_eq!(reloaded.api_token, "legacy-secret");
    }

    #[test]
    fn test_legacy_migration_failure_preserves_original_file() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();
        store.fail.store(true, Ordering::SeqCst);

        let gitduda_dir = gitduda_config_dir(&repo_path).unwrap();
        std::fs::create_dir_all(&gitduda_dir).unwrap();
        let config_path = gitduda_dir.join("jira.json");
        let legacy_json = r#"{"baseUrl":"https://legacy.atlassian.net","email":"legacy@example.com","apiToken":"legacy-secret","projectKey":"LEG"}"#;
        std::fs::write(&config_path, legacy_json).unwrap();

        let err = load_jira_config_optional_with(&repo_path, &store)
            .unwrap_err()
            .to_string();
        assert!(err.contains("keyring unavailable"));

        let disk_after = std::fs::read_to_string(&config_path).unwrap();
        assert_eq!(disk_after, legacy_json);
    }

    #[test]
    fn test_legacy_empty_and_null_token_scrubbed_without_keyring_write() {
        for raw_token in ["\"\"", "null"] {
            let repo = TestRepo::with_initial_commit();
            let repo_path = repo.path_str();
            let store = crate::services::ai::config::tests::MemorySecretStore::default();

            let gitduda_dir = gitduda_config_dir(&repo_path).unwrap();
            std::fs::create_dir_all(&gitduda_dir).unwrap();
            let config_path = gitduda_dir.join("jira.json");
            let legacy = format!(
                r#"{{"baseUrl":"https://test.atlassian.net","email":"a@b.com","apiToken":{raw_token}}}"#
            );
            std::fs::write(&config_path, legacy).unwrap();

            let loaded = load_jira_config_optional_with(&repo_path, &store)
                .unwrap()
                .unwrap();
            assert_eq!(loaded.api_token, "");
            assert!(store.secrets.lock().unwrap().is_empty());

            let disk_after = std::fs::read_to_string(&config_path).unwrap();
            assert!(!disk_after.contains("apiToken"));
        }
    }

    #[test]
    fn test_save_metadata_keeps_token_for_same_base_url_and_blocks_url_change() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "orig-secret".to_string(),
                project_key: Some("OLD".to_string()),
            },
            &store,
        )
        .unwrap();

        // Same base URL (ignoring trailing slash) with blank token keeps existing secret.
        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net/".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "".to_string(),
                project_key: Some("NEW".to_string()),
            },
            &store,
        )
        .unwrap();

        let loaded = load_jira_config_with(&repo_path, &store).unwrap();
        assert_eq!(loaded.project_key, Some("NEW".to_string()));
        assert_eq!(loaded.api_token, "orig-secret");

        // Changing base URL without providing a new token must fail.
        let err = save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://other.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "".to_string(),
                project_key: Some("NEW".to_string()),
            },
            &store,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("base URL"));

        // Keyring secret remains intact.
        let (_, keyring_key) = jira_storage_location(&repo_path).unwrap();
        assert_eq!(
            store
                .secrets
                .lock()
                .unwrap()
                .get(&keyring_key)
                .map(String::as_str),
            Some("orig-secret")
        );
    }

    #[test]
    fn test_delete_failure_in_keyring_keeps_jira_json() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "secret".to_string(),
                project_key: None,
            },
            &store,
        )
        .unwrap();

        let config_path = gitduda_config_dir(&repo_path).unwrap().join("jira.json");
        store.fail.store(true, Ordering::SeqCst);

        let err = delete_jira_config_with(&repo_path, &store)
            .unwrap_err()
            .to_string();
        assert!(err.contains("keyring unavailable"));
        assert!(config_path.exists());
    }

    #[test]
    fn test_keyring_read_error_is_propagated() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "secret".to_string(),
                project_key: None,
            },
            &store,
        )
        .unwrap();

        store.fail.store(true, Ordering::SeqCst);
        let err = load_jira_config_optional_with(&repo_path, &store)
            .unwrap_err()
            .to_string();
        assert!(err.contains("keyring unavailable"));
    }

    #[test]
    fn test_save_metadata_preserves_unmigrated_legacy_token() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        let gitduda_dir = gitduda_config_dir(&repo_path).unwrap();
        std::fs::create_dir_all(&gitduda_dir).unwrap();
        std::fs::write(
            gitduda_dir.join("jira.json"),
            r#"{"baseUrl":"https://acme.atlassian.net","email":"dev@acme.com","apiToken":"legacy-tok","projectKey":"OLD"}"#,
        )
        .unwrap();

        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "".to_string(),
                project_key: Some("NEW".to_string()),
            },
            &store,
        )
        .unwrap();

        let loaded = load_jira_config_with(&repo_path, &store).unwrap();
        assert_eq!(loaded.api_token, "legacy-tok");
        assert_eq!(loaded.project_key, Some("NEW".to_string()));
        let disk = std::fs::read_to_string(gitduda_dir.join("jira.json")).unwrap();
        assert!(!disk.contains("legacy-tok"));
    }

    #[test]
    fn test_resolve_test_connection_reuses_token_only_for_same_base_url() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let store = crate::services::ai::config::tests::MemorySecretStore::default();

        save_jira_config_with(
            &repo_path,
            JiraConfig {
                base_url: "https://acme.atlassian.net".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "saved-secret".to_string(),
                project_key: None,
            },
            &store,
        )
        .unwrap();

        let same_host = resolve_test_connection_config_with(
            Some(&repo_path),
            Some(JiraConfig {
                base_url: "https://acme.atlassian.net/".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "".to_string(),
                project_key: None,
            }),
            &store,
        )
        .unwrap();
        assert_eq!(same_host.api_token, "saved-secret");

        let diff_host = resolve_test_connection_config_with(
            Some(&repo_path),
            Some(JiraConfig {
                base_url: "https://evil.example.com".to_string(),
                email: "dev@acme.com".to_string(),
                api_token: "".to_string(),
                project_key: None,
            }),
            &store,
        );
        assert!(diff_host.is_err());
    }

    #[test]
    fn test_linked_worktree_shares_config_dir_and_keyring_key() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();
        let wt_parent = tempfile::TempDir::new().unwrap();
        let wt_path = wt_parent.path().join("linked-wt");

        let status = std::process::Command::new("git")
            .args([
                "worktree",
                "add",
                "-b",
                "wt-branch",
                wt_path.to_str().unwrap(),
            ])
            .current_dir(&repo.path)
            .status()
            .unwrap();
        assert!(status.success());

        let (main_dir, main_key) = jira_storage_location(&repo_path).unwrap();
        let (wt_dir, wt_key) = jira_storage_location(wt_path.to_str().unwrap()).unwrap();
        assert_eq!(main_dir, wt_dir);
        assert_eq!(main_key, wt_key);
    }
}
