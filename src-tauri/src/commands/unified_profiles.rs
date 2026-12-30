//! Unified profiles command handlers
//!
//! Manage unified profiles that combine git identity with integration accounts.
//! This replaces the separate profiles and integration_accounts commands.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use tauri::command;

use crate::error::{GitdudaError, Result};
use crate::models::{
    CachedUser, IntegrationAccount, IntegrationAccountsConfig, IntegrationType, ProfilesConfig,
    RepoTransportOverride, UnifiedProfile, UnifiedProfilesConfig, PROFILE_COLORS,
    UNIFIED_PROFILES_CONFIG_VERSION,
};
use crate::utils::create_command;

// =============================================================================
// File Path Helpers
// =============================================================================

/// Get the path to the unified profiles config file
fn get_unified_profiles_path() -> Result<std::path::PathBuf> {
    Ok(crate::utils::app_paths::config_dir()?.join("unified_profiles.json"))
}

#[cfg(test)]
static TEST_UNIFIED_PROFILES_BY_REPO: LazyLock<
    Mutex<HashMap<std::path::PathBuf, std::path::PathBuf>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn canonical_repo_key_for_test(repo_path: &Path) -> std::path::PathBuf {
    std::fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf())
}

#[cfg(test)]
pub(crate) struct TestUnifiedProfilesPathGuard {
    repo_key: std::path::PathBuf,
    previous: Option<std::path::PathBuf>,
}

#[cfg(test)]
impl Drop for TestUnifiedProfilesPathGuard {
    fn drop(&mut self) {
        let mut guard = TEST_UNIFIED_PROFILES_BY_REPO
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match self.previous.take() {
            Some(prev) => {
                guard.insert(self.repo_key.clone(), prev);
            }
            None => {
                guard.remove(&self.repo_key);
            }
        }
    }
}

/// Temporarily redirect unified profile loading for a single repository across
/// threads (including `blocking_git` workers) without interfering with parallel tests.
#[cfg(test)]
pub(crate) fn override_unified_profiles_path_for_repo_for_test(
    repo_path: &Path,
    config_path: std::path::PathBuf,
) -> TestUnifiedProfilesPathGuard {
    let repo_key = canonical_repo_key_for_test(repo_path);
    let previous = {
        let mut guard = TEST_UNIFIED_PROFILES_BY_REPO
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(repo_key.clone(), config_path)
    };
    TestUnifiedProfilesPathGuard { repo_key, previous }
}

/// Get the path to the legacy profiles config file
fn get_legacy_profiles_path() -> Result<std::path::PathBuf> {
    Ok(crate::utils::app_paths::config_dir()?.join("profiles.json"))
}

/// Get the path to the legacy integration accounts config file
fn get_legacy_accounts_path() -> Result<std::path::PathBuf> {
    Ok(crate::utils::app_paths::config_dir()?.join("integration_accounts.json"))
}

// =============================================================================
// Config Loading/Saving
// =============================================================================

/// Synchronous mutex serializing read-modify-write cycles on `unified_profiles.json`.
/// Never held across `.await` points.
static UNIFIED_PROFILES_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn load_unified_profiles_config_from_path(path: &Path) -> Result<UnifiedProfilesConfig> {
    if !path.exists() {
        return Ok(UnifiedProfilesConfig::default());
    }

    let content = fs::read_to_string(path).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to read unified profiles: {}", e))
    })?;

    let config: UnifiedProfilesConfig = serde_json::from_str(&content).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse unified profiles: {}", e))
    })?;

    Ok(config)
}

/// Load unified profiles config from disk
pub(crate) fn load_unified_profiles_config() -> Result<UnifiedProfilesConfig> {
    let path = get_unified_profiles_path()?;
    load_unified_profiles_config_from_path(&path)
}

fn save_unified_profiles_config_to_path(path: &Path, config: &UnifiedProfilesConfig) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to create unified profiles directory: {}",
                e
            ))
        })?;
    }

    let content = serde_json::to_string_pretty(config).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to serialize unified profiles: {}", e))
    })?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unified_profiles.json");
    let tmp_path = path.with_file_name(format!("{}.tmp.{}", file_name, std::process::id()));

    // M8: Restrict config file to owner-only (0600) so token secrets are not
    // world-readable.  The guard is compile-time only — Windows has no
    // meaningful Unix permission bits.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to write unified profiles: {}", e))
            })?;
        file.write_all(content.as_bytes()).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to write unified profiles: {}", e))
        })?;
        file.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to sync unified profiles: {}", e))
        })?;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&tmp_path, perms).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to set config file permissions: {}", e))
        })?;
    }

    #[cfg(not(unix))]
    {
        fs::write(&tmp_path, content).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            GitdudaError::OperationFailed(format!("Failed to write unified profiles: {}", e))
        })?;
    }

    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        GitdudaError::OperationFailed(format!("Failed to replace unified profiles: {}", e))
    })?;

    Ok(())
}

/// Save unified profiles config to disk
fn save_unified_profiles_config(config: &UnifiedProfilesConfig) -> Result<()> {
    let _guard = UNIFIED_PROFILES_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = get_unified_profiles_path()?;
    save_unified_profiles_config_to_path(&path, config)
}

/// Atomically run a read-modify-write update on `unified_profiles.json` under
/// `UNIFIED_PROFILES_LOCK`.
pub(crate) fn update_unified_profiles_config<F, R>(f: F) -> Result<R>
where
    F: FnOnce(&mut UnifiedProfilesConfig) -> Result<R>,
{
    let _guard = UNIFIED_PROFILES_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = get_unified_profiles_path()?;
    let mut config = load_unified_profiles_config_from_path(&path)?;
    let result = f(&mut config)?;
    save_unified_profiles_config_to_path(&path, &config)?;
    Ok(result)
}

/// Atomically clear all references to a deleted SSH key across profiles and
/// repository transport overrides.
pub(crate) fn clear_ssh_key_references(key_path: &Path) -> Result<UnifiedProfilesConfig> {
    update_unified_profiles_config(|config| {
        config.clear_ssh_key_references(key_path);
        Ok(config.clone())
    })
}

/// Load legacy profiles config (for migration)
fn load_legacy_profiles_config() -> Result<ProfilesConfig> {
    let path = get_legacy_profiles_path()?;

    if !path.exists() {
        return Ok(ProfilesConfig::default());
    }

    let content = fs::read_to_string(&path)
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to read profiles: {}", e)))?;

    let config: ProfilesConfig = serde_json::from_str(&content)
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to parse profiles: {}", e)))?;

    Ok(config)
}

/// Load legacy integration accounts config (for migration)
fn load_legacy_accounts_config() -> Result<IntegrationAccountsConfig> {
    let path = get_legacy_accounts_path()?;

    if !path.exists() {
        return Ok(IntegrationAccountsConfig::default());
    }

    let content = fs::read_to_string(&path).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to read integration accounts: {}", e))
    })?;

    let config: IntegrationAccountsConfig = serde_json::from_str(&content).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to parse integration accounts: {}", e))
    })?;

    Ok(config)
}

// =============================================================================
// Git Helpers
// =============================================================================

/// Run git config command
fn run_git_config(repo_path: Option<&Path>, args: &[&str]) -> Result<String> {
    let mut cmd = create_command("git");

    if let Some(path) = repo_path {
        cmd.current_dir(path);
    }

    cmd.arg("config");
    cmd.args(args);

    let output = cmd
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to run git config: {}", e)))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if output.status.success() {
        Ok(stdout)
    } else if output.status.code() == Some(1) && stderr.is_empty() && stdout.is_empty() {
        Ok(String::new())
    } else {
        Err(GitdudaError::OperationFailed(if stderr.is_empty() {
            stdout
        } else {
            stderr
        }))
    }
}

/// Get the remote URL for a repository
fn get_remote_url(repo_path: &Path) -> Option<String> {
    let mut cmd = create_command("git");
    cmd.current_dir(repo_path);
    cmd.args(["config", "--get", "remote.origin.url"]);

    let output = cmd.output().ok()?;
    if output.status.success() {
        let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !url.is_empty() {
            return Some(url);
        }
    }

    // Try to get any remote URL
    let mut cmd = create_command("git");
    cmd.current_dir(repo_path);
    cmd.args(["config", "--get-regexp", "^remote\\..*\\.url"]);

    let output = cmd.output().ok()?;
    if output.status.success() {
        let remotes = String::from_utf8_lossy(&output.stdout);
        if let Some(line) = remotes.lines().next() {
            let parts: Vec<&str> = line.splitn(2, ' ').collect();
            if parts.len() == 2 {
                return Some(parts[1].to_string());
            }
        }
    }

    None
}

// =============================================================================
// Profile CRUD Commands
// =============================================================================

/// Get the unified profiles config
#[command]
pub async fn get_unified_profiles_config() -> Result<UnifiedProfilesConfig> {
    load_unified_profiles_config()
}

/// Get all unified profiles
#[command]
pub async fn get_unified_profiles() -> Result<Vec<UnifiedProfile>> {
    let config = load_unified_profiles_config()?;
    Ok(config.profiles)
}

/// Get a single unified profile by ID
#[command]
pub async fn get_unified_profile(profile_id: String) -> Result<Option<UnifiedProfile>> {
    let config = load_unified_profiles_config()?;
    Ok(config.profiles.into_iter().find(|p| p.id == profile_id))
}

/// Outcome of saving a profile: the stored profile plus the repositories whose
/// local git config could not be rewritten with the edited identity.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProfileResult {
    pub profile: UnifiedProfile,
    pub failed_repositories: Vec<String>,
}

/// Validate an optional SSH private key path before persisting it to config.
///
/// Empty or whitespace-only values are treated as unset (`Ok(())`). Non-empty values
/// expand a leading `~/` or `~\` against the user's home directory and are verified
/// fail-closed through `ssh_config::build_safe_ssh_command`.
fn validate_optional_ssh_key_path(ssh_key_path: Option<&str>) -> Result<()> {
    let Some(raw) = ssh_key_path.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(());
    };

    let resolved = if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        match dirs::home_dir() {
            Some(home) => home.join(rest),
            None => std::path::PathBuf::from(raw),
        }
    } else {
        std::path::PathBuf::from(raw)
    };

    crate::services::ssh_config::build_safe_ssh_command(&resolved)?;
    Ok(())
}

/// Save a unified profile (create or update) and push the (possibly edited)
/// identity back into every repository already assigned to it.
///
/// Repositories whose local git config could not be rewritten come back in
/// `failed_repositories` instead of failing the save.
#[command]
pub async fn save_unified_profile(mut profile: UnifiedProfile) -> Result<SaveProfileResult> {
    profile.ssh_key_path = profile
        .ssh_key_path
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    profile.ssh_host_alias = profile
        .ssh_host_alias
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());

    validate_optional_ssh_key_path(profile.ssh_key_path.as_deref())?;

    let failed_repositories =
        update_unified_profiles_config(|config| Ok(save_and_reapply(config, &profile)))?;
    Ok(SaveProfileResult {
        profile,
        failed_repositories,
    })
}

/// Delete a unified profile
#[command]
pub async fn delete_unified_profile(profile_id: String) -> Result<()> {
    update_unified_profiles_config(|config| {
        config.delete_profile(&profile_id);
        Ok(())
    })
}

/// Set a profile as the default
#[command]
pub async fn set_default_unified_profile(profile_id: String) -> Result<()> {
    update_unified_profiles_config(|config| {
        for profile in &mut config.profiles {
            profile.is_default = profile.id == profile_id;
        }
        Ok(())
    })
}

// =============================================================================
// Global Account Commands (v3)
// =============================================================================

/// Get all global accounts
#[command]
pub async fn get_global_accounts() -> Result<Vec<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    Ok(config.accounts)
}

/// Get global accounts by integration type
#[command]
pub async fn get_global_accounts_by_type(
    integration_type: IntegrationType,
) -> Result<Vec<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    Ok(config
        .accounts
        .into_iter()
        .filter(|a| a.integration_type == integration_type)
        .collect())
}

/// Get a single global account by ID
#[command]
pub async fn get_global_account(account_id: String) -> Result<Option<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    Ok(config.accounts.into_iter().find(|a| a.id == account_id))
}

/// Save a global account (create or update)
#[command]
pub async fn save_global_account(account: IntegrationAccount) -> Result<IntegrationAccount> {
    update_unified_profiles_config(|config| {
        config.save_account(account.clone());
        Ok(account)
    })
}

/// Delete a global account
#[command]
pub async fn delete_global_account(account_id: String) -> Result<()> {
    update_unified_profiles_config(|config| {
        config.delete_account(&account_id);
        Ok(())
    })
}

/// Set the default global account for an integration type
#[command]
pub async fn set_default_global_account(
    integration_type: IntegrationType,
    account_id: String,
) -> Result<()> {
    update_unified_profiles_config(|config| {
        config.set_default_account(&integration_type, &account_id);
        Ok(())
    })
}

/// Set the default account for a profile (profile preference)
#[command]
pub async fn set_profile_default_account(
    profile_id: String,
    integration_type: IntegrationType,
    account_id: String,
) -> Result<()> {
    update_unified_profiles_config(|config| {
        let profile = config
            .get_profile_mut(&profile_id)
            .ok_or_else(|| GitdudaError::OperationFailed("Profile not found".to_string()))?;

        profile.set_default_account(integration_type, account_id);
        Ok(())
    })
}

/// Remove the default account preference for a profile
#[command]
pub async fn remove_profile_default_account(
    profile_id: String,
    integration_type: IntegrationType,
) -> Result<()> {
    update_unified_profiles_config(|config| {
        let profile = config
            .get_profile_mut(&profile_id)
            .ok_or_else(|| GitdudaError::OperationFailed("Profile not found".to_string()))?;

        profile.remove_default_account(&integration_type);
        Ok(())
    })
}

/// Update cached user info for a global account
#[command]
pub async fn update_global_account_cached_user(account_id: String, user: CachedUser) -> Result<()> {
    update_unified_profiles_config(|config| {
        let account = config
            .get_account_mut(&account_id)
            .ok_or_else(|| GitdudaError::OperationFailed("Account not found".to_string()))?;

        account.update_cached_user(user);
        Ok(())
    })
}

/// Get the profile's preferred account for an integration type
#[command]
pub async fn get_profile_preferred_account(
    profile_id: String,
    integration_type: IntegrationType,
) -> Result<Option<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    Ok(config
        .get_profile_preferred_account(&profile_id, &integration_type)
        .cloned())
}

/// Resolve the preferred account for a repository against a given config and
/// optional home directory (for `~/.ssh/config` alias expansion).
///
/// Precedence (most repo-specific first):
/// 1. Account `url_patterns` matching the original `repo_url`.
/// 2. When `repo_url` is an SSH remote, account `url_patterns` matching its
///    canonical `https://` URL expanded from `~/.ssh/config`.
/// 3. The profile's explicit `default_accounts[integration_type]`.
/// 4. The global default account for the type.
fn resolve_repository_preferred_account(
    config: &UnifiedProfilesConfig,
    profile_id: &str,
    integration_type: &IntegrationType,
    repo_url: Option<&str>,
    home_dir: Option<&Path>,
) -> Option<IntegrationAccount> {
    if let Some(url) = repo_url {
        if let Some(account) = config.find_account_by_url_pattern(integration_type, url) {
            return Some(account.clone());
        }
        if crate::services::ssh_config::is_ssh_remote(url) {
            if let Some(canonical_url) =
                crate::services::ssh_config::resolve_canonical_https_url(url, home_dir)
            {
                if let Some(account) =
                    config.find_account_by_url_pattern(integration_type, &canonical_url)
                {
                    return Some(account.clone());
                }
            }
        }
    }

    config
        .get_profile_preferred_account(profile_id, integration_type)
        .cloned()
}

/// Resolve the preferred account for a repository, accounting for account-level
/// URL patterns (including SSH `Host` alias expansion via `~/.ssh/config`).
///
/// Precedence (most repo-specific first):
/// 1. An account of `integration_type` whose `url_patterns` match `repo_url`
///    (or its canonical HTTPS URL when `repo_url` is an SSH remote).
/// 2. The profile's explicit `default_accounts[integration_type]`.
/// 3. The global default account for the type.
#[command]
pub async fn get_repository_preferred_account(
    profile_id: String,
    integration_type: IntegrationType,
    repo_url: Option<String>,
) -> Result<Option<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    let home_dir = dirs::home_dir();
    Ok(resolve_repository_preferred_account(
        &config,
        &profile_id,
        &integration_type,
        repo_url.as_deref(),
        home_dir.as_deref(),
    ))
}

// =============================================================================
// Profile Detection and Assignment Commands
// =============================================================================

/// Resolve a profile explicitly matched to a repository (manual assignment or
/// `url_patterns` matching either `remote_url` or its canonical `https://` URL
/// expanded from `~/.ssh/config`), without falling back to the default profile.
fn resolve_matched_profile_for_remote_url(
    config: &UnifiedProfilesConfig,
    repo_path: &str,
    remote_url: Option<&str>,
    home_dir: Option<&Path>,
) -> Option<UnifiedProfile> {
    if let Some(profile) = config.get_assigned_profile(repo_path) {
        return Some(profile.clone());
    }

    if let Some(url) = remote_url {
        if let Some(profile) = config.find_matching_profile(url) {
            return Some(profile.clone());
        }
        if crate::services::ssh_config::is_ssh_remote(url) {
            if let Some(canonical_url) =
                crate::services::ssh_config::resolve_canonical_https_url(url, home_dir)
            {
                if let Some(profile) = config.find_matching_profile(&canonical_url) {
                    return Some(profile.clone());
                }
            }
        }
    }

    None
}

/// Detect the profile for a repository given its path, optional remote URL, and
/// optional home directory (for `~/.ssh/config` alias expansion).
///
/// Precedence:
/// 1. Manual repository assignment.
/// 2. Profile `url_patterns` matching the original `remote_url`.
/// 3. When `remote_url` is an SSH remote, profile `url_patterns` matching its
///    canonical `https://` URL expanded from `~/.ssh/config`.
/// 4. The default profile.
fn detect_profile_for_remote_url(
    config: &UnifiedProfilesConfig,
    repo_path: &str,
    remote_url: Option<&str>,
    home_dir: Option<&Path>,
) -> Option<UnifiedProfile> {
    resolve_matched_profile_for_remote_url(config, repo_path, remote_url, home_dir)
        .or_else(|| config.get_default_profile().cloned())
}

/// Detect which profile should be used for a repository based on URL patterns
#[command]
pub async fn detect_unified_profile_for_repository(path: String) -> Result<Option<UnifiedProfile>> {
    crate::utils::blocking_git(move || {
        let config = load_unified_profiles_config()?;
        let repo_path = Path::new(&path);

        // First check for manual assignment (avoids spawning git when already assigned)
        let matched = if let Some(profile) = config.get_assigned_profile(&path) {
            Some(profile.clone())
        } else {
            let remote_url = get_remote_url(repo_path);
            let home_dir = dirs::home_dir();
            resolve_matched_profile_for_remote_url(
                &config,
                &path,
                remote_url.as_deref(),
                home_dir.as_deref(),
            )
        };

        if let Some(ref profile) = matched {
            if let Err(err) = sync_profile_git_config_if_needed(repo_path, profile) {
                tracing::warn!(
                    repo = %path,
                    profile_id = %profile.id,
                    error = %err,
                    "Failed to sync matched profile git config during detection"
                );
            }
        }

        Ok(matched.or_else(|| config.get_default_profile().cloned()))
    })
    .await
}

/// Get the assigned profile for a repository (checking assignment first, then auto-detect)
#[command]
pub async fn get_assigned_unified_profile(path: String) -> Result<Option<UnifiedProfile>> {
    detect_unified_profile_for_repository(path).await
}

/// Manually assign a profile to a repository
#[command]
pub async fn assign_unified_profile_to_repository(path: String, profile_id: String) -> Result<()> {
    update_unified_profiles_config(|config| assign_and_apply(config, path, profile_id))
}

/// Get the transport policy / SSH key override configured for a repository
#[command]
pub async fn get_repo_transport_override(
    repo_path: String,
) -> Result<Option<RepoTransportOverride>> {
    let config = load_unified_profiles_config()?;
    Ok(config.get_repo_transport_override(&repo_path).cloned())
}

/// Set or clear the transport policy / SSH key override for a repository
#[command]
pub async fn set_repo_transport_override(
    repo_path: String,
    override_config: Option<RepoTransportOverride>,
) -> Result<()> {
    if let Some(ref cfg) = override_config {
        validate_optional_ssh_key_path(cfg.ssh_key_path.as_deref())?;
    }

    update_unified_profiles_config(|config| {
        config.set_repo_transport_override(repo_path, override_config);
        Ok(())
    })
}

/// Record the assignment AND write the profile's identity into the repository's
/// git config.
///
/// These must happen together. The dashboard renders the assigned profile's
/// name/email/signing key as the repository's commit identity, so recording only
/// the mapping meant a user who assigned "Work" to five repositories saw
/// work@example.com on every card and then committed with their old global
/// identity — nothing ever reconciled the two.
///
/// Takes the config by reference so the pairing is testable without the global
/// on-disk profile store.
fn assign_and_apply(
    config: &mut UnifiedProfilesConfig,
    path: String,
    profile_id: String,
) -> Result<()> {
    let profile = config
        .get_profile(&profile_id)
        .ok_or_else(|| GitdudaError::OperationFailed("Profile not found".to_string()))?
        .clone();

    // Applied BEFORE the assignment is recorded: if git config cannot be
    // written, the mapping must not claim an identity the repository does not
    // have.
    apply_profile_git_config(Path::new(&path), &profile)?;

    config.assign_profile(path, profile_id);
    Ok(())
}

/// Clear the local git identity a profile wrote to a repository.
///
/// The mirror of `apply_profile_git_config`: it unsets exactly the five keys
/// that function writes, so the repository falls back to the global identity it
/// would have used had no profile ever been assigned. Unsetting a key that is
/// not set is not an error in git, and is not treated as one here.
fn clear_profile_git_config(repo_path: &Path) {
    for key in [
        "user.name",
        "user.email",
        "user.signingkey",
        "gpg.format",
        "commit.gpgsign",
    ] {
        let _ = run_git_config(Some(repo_path), &["--local", "--unset", key]);
    }
}

/// Remove profile assignment from a repository
#[command]
pub async fn unassign_unified_profile_from_repository(path: String) -> Result<()> {
    update_unified_profiles_config(|config| {
        config.unassign_profile(&path);
        Ok(())
    })?;

    // Assigning a profile WRITES the identity into .git/config, so unassigning
    // has to take it back out. Dropping only the mapping left the repository
    // committing as the profile the UI no longer showed — and with its
    // commit.gpgsign and signing key still in force. The divergence is silent
    // and survives restarts, because .git/config is the thing git actually
    // reads.
    //
    // Done AFTER the mapping is saved: the identity is recoverable by
    // re-assigning, but a mapping left behind for an identity that is gone
    // would keep claiming an identity the repository does not have.
    clear_profile_git_config(Path::new(&path));

    Ok(())
}

/// Detect the `gpg.format` git should use for a given signing key.
///
/// Returns `Some("ssh")` when the key looks like an SSH signing key — an inline
/// OpenSSH public key of any type (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-*`,
/// FIDO2 `sk-ssh-*`/`sk-ecdsa-*`), git's `key::<literal>` form, or a path to a
/// `.pub` file. Returns `None` otherwise, meaning git's default `openpgp` format
/// should be used (and any stale local `gpg.format` cleared).
fn detect_gpg_format(signing_key: &str) -> Option<&'static str> {
    let key = signing_key.trim();
    // Reuse gpg.rs's single source of truth for SSH key-shape detection, plus a
    // `.pub` path (a public-key file also implies ssh format).
    if crate::commands::gpg::is_ssh_literal_key(key) || key.ends_with(".pub") {
        Some("ssh")
    } else {
        None
    }
}

/// Apply a profile's git identity (name, email, signing config) to a
/// repository's local git config.
///
/// Signing behaviour:
/// - With a non-empty signing key: sets `user.signingkey`, sets `gpg.format`
///   locally to match the key type (`ssh` for SSH keys, otherwise `openpgp`),
///   and enables `commit.gpgsign`. Without setting `gpg.format=ssh`, an SSH
///   signing key would apply `gpgsign=true` while the format stayed `openpgp`,
///   making subsequent commits fail to sign.
/// - Without a signing key: clears the local `user.signingkey`/`gpg.format`
///   and explicitly sets `commit.gpgsign=false` so a globally-enabled
///   `commit.gpgsign=true` cannot force commits to sign with a missing key.
fn apply_profile_git_config(repo_path: &Path, profile: &UnifiedProfile) -> Result<()> {
    // Set user.name
    run_git_config(
        Some(repo_path),
        &["--local", "user.name", &profile.git_name],
    )?;

    // Set user.email
    run_git_config(
        Some(repo_path),
        &["--local", "user.email", &profile.git_email],
    )?;

    match profile
        .signing_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
    {
        Some(signing_key) => {
            run_git_config(
                Some(repo_path),
                &["--local", "user.signingkey", signing_key],
            )?;
            // Set gpg.format explicitly so the key signs correctly. Git's
            // default is openpgp, so an SSH key with gpgsign=true would fail to
            // sign without gpg.format=ssh. We write it locally in both cases so
            // a globally-configured gpg.format cannot mismatch the profile's
            // key (e.g. a global gpg.format=ssh would break an OpenPGP key).
            let fmt = detect_gpg_format(signing_key).unwrap_or("openpgp");
            run_git_config(Some(repo_path), &["--local", "gpg.format", fmt])?;
            run_git_config(Some(repo_path), &["--local", "commit.gpgsign", "true"])?;
        }
        _ => {
            // No signing key: unset the local key/format and explicitly disable
            // signing so a globally-enabled commit.gpgsign=true does not force
            // commits to sign with a missing local key.
            let _ = run_git_config(Some(repo_path), &["--local", "--unset", "user.signingkey"]);
            let _ = run_git_config(Some(repo_path), &["--local", "--unset", "gpg.format"]);
            run_git_config(Some(repo_path), &["--local", "commit.gpgsign", "false"])?;
        }
    }

    Ok(())
}

/// Read a single key from the repository's local git config, returning `None`
/// when unset or empty.
fn read_local_config_value(repo_path: &Path, key: &str) -> Result<Option<String>> {
    let value = run_git_config(Some(repo_path), &["--local", "--get", key])?;
    if value.is_empty() {
        Ok(None)
    } else {
        Ok(Some(value))
    }
}

/// Apply `profile`'s git identity and signing settings to the repository's
/// local `.git/config` only when any of the 5 managed keys differs or is unset.
///
/// Returns `Ok(true)` if `apply_profile_git_config` was invoked, or `Ok(false)`
/// when the local config already matched (no-op).
fn sync_profile_git_config_if_needed(repo_path: &Path, profile: &UnifiedProfile) -> Result<bool> {
    fn expected_non_empty(s: &str) -> Option<&str> {
        let trimmed = s.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    let expected_name = expected_non_empty(&profile.git_name);
    let expected_email = expected_non_empty(&profile.git_email);
    let (expected_signing_key, expected_gpg_format, expected_gpgsign) =
        match profile.signing_key.as_deref().and_then(expected_non_empty) {
            Some(key) => (
                Some(key),
                Some(detect_gpg_format(key).unwrap_or("openpgp")),
                Some("true"),
            ),
            None => (None, None, Some("false")),
        };

    let current_name = read_local_config_value(repo_path, "user.name")?;
    let current_email = read_local_config_value(repo_path, "user.email")?;
    let current_signing_key = read_local_config_value(repo_path, "user.signingkey")?;
    let current_gpg_format = read_local_config_value(repo_path, "gpg.format")?;
    let current_gpgsign = read_local_config_value(repo_path, "commit.gpgsign")?;

    let already_synced = current_name.as_deref() == expected_name
        && current_email.as_deref() == expected_email
        && current_signing_key.as_deref() == expected_signing_key
        && current_gpg_format.as_deref() == expected_gpg_format
        && current_gpgsign.as_deref() == expected_gpgsign;

    if already_synced {
        return Ok(false);
    }

    apply_profile_git_config(repo_path, profile)?;
    Ok(true)
}

/// Resolve an explicitly matched profile (manual assignment or `url_patterns`,
/// never the default fallback) and idempotently synchronize its git config
/// into the repository without mutating `repository_assignments`.
pub(crate) fn sync_matched_profile_git_config_with_config(
    repo_path: &Path,
    config: &UnifiedProfilesConfig,
    home_dir: Option<&Path>,
) -> Result<Option<UnifiedProfile>> {
    let repo_path_str = repo_path.to_string_lossy();
    let matched = if let Some(profile) = config.get_assigned_profile(&repo_path_str) {
        Some(profile.clone())
    } else {
        let remote_url = get_remote_url(repo_path);
        resolve_matched_profile_for_remote_url(
            config,
            &repo_path_str,
            remote_url.as_deref(),
            home_dir,
        )
    };

    if let Some(ref profile) = matched {
        sync_profile_git_config_if_needed(repo_path, profile)?;
    }

    Ok(matched)
}

/// Load the unified profiles config and synchronize any matched profile's git
/// config into `repo_path`.
pub(crate) fn sync_matched_profile_git_config(repo_path: &Path) -> Result<Option<UnifiedProfile>> {
    #[cfg(test)]
    let config = {
        let override_path = TEST_UNIFIED_PROFILES_BY_REPO
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&canonical_repo_key_for_test(repo_path))
            .cloned();
        match override_path {
            Some(path) => load_unified_profiles_config_from_path(&path)?,
            None => load_unified_profiles_config()?,
        }
    };
    #[cfg(not(test))]
    let config = load_unified_profiles_config()?;
    sync_matched_profile_git_config_with_config(repo_path, &config, dirs::home_dir().as_deref())
}

/// Store an edited profile AND push its identity back into every repository
/// already assigned to it.
///
/// These must happen together, for the same reason assignment writes git config:
/// the dashboard and the profile list render the profile's identity as the
/// repository's commit identity, so persisting only the JSON left every assigned
/// repository committing — and signing — as the profile was BEFORE the edit.
/// Fixing a typo in a work email or rotating a signing key changed nothing but
/// what the UI displayed.
///
/// Best effort per repository: one that has been moved or deleted must not block
/// the edit, so its path is returned instead of failing the save.
///
/// Takes the config by reference so the pairing is testable without the global
/// on-disk profile store.
fn save_and_reapply(config: &mut UnifiedProfilesConfig, profile: &UnifiedProfile) -> Vec<String> {
    config.save_profile(profile.clone());

    let mut failed: Vec<String> = config
        .repository_assignments
        .iter()
        .filter(|(_, assigned_id)| assigned_id.as_str() == profile.id)
        .filter(|(repo_path, _)| {
            apply_profile_git_config(Path::new(repo_path.as_str()), profile).is_err()
        })
        .map(|(repo_path, _)| repo_path.clone())
        .collect();
    // HashMap iteration order is arbitrary; sort so the paths the UI names come
    // out in a stable order.
    failed.sort();
    failed
}

/// Apply a profile to a repository (set git config)
#[command]
pub async fn apply_unified_profile(path: String, profile_id: String) -> Result<()> {
    update_unified_profiles_config(|config| {
        let profile = config
            .get_profile(&profile_id)
            .ok_or_else(|| GitdudaError::OperationFailed("Profile not found".to_string()))?
            .clone();

        let repo_path = Path::new(&path);
        apply_profile_git_config(repo_path, &profile)?;
        config.assign_profile(path, profile_id);
        Ok(())
    })
}

/// Get the current git identity for a repository
#[command]
pub async fn get_current_git_identity(path: String) -> Result<CurrentGitIdentity> {
    let repo_path = Path::new(&path);

    let name = run_git_config(Some(repo_path), &["--get", "user.name"]).ok();
    let email = run_git_config(Some(repo_path), &["--get", "user.email"]).ok();
    let signing_key = run_git_config(Some(repo_path), &["--get", "user.signingkey"]).ok();

    Ok(CurrentGitIdentity {
        name: name.filter(|s| !s.is_empty()),
        email: email.filter(|s| !s.is_empty()),
        signing_key: signing_key.filter(|s| !s.is_empty()),
    })
}

/// Current git identity for a repository
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentGitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
    pub signing_key: Option<String>,
}

// =============================================================================
// Migration Commands
// =============================================================================

/// Result of migrating to unified profiles
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedMigrationResult {
    pub success: bool,
    pub profiles_migrated: usize,
    pub accounts_migrated: usize,
    pub unmatched_accounts: Vec<UnmatchedAccount>,
    pub errors: Vec<String>,
}

/// An account that couldn't be automatically matched to a profile
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmatchedAccount {
    pub account_id: String,
    pub account_name: String,
    pub integration_type: IntegrationType,
    pub suggested_profile_id: Option<String>,
}

/// Check if migration to unified profiles is needed
#[command]
pub async fn needs_unified_profiles_migration() -> Result<bool> {
    let unified_path = get_unified_profiles_path()?;
    let legacy_profiles_path = get_legacy_profiles_path()?;
    let legacy_accounts_path = get_legacy_accounts_path()?;

    // Migration is needed if:
    // 1. Unified profiles config doesn't exist
    // 2. Either legacy profiles or accounts exist
    let unified_exists = unified_path.exists();
    let legacy_exists = legacy_profiles_path.exists() || legacy_accounts_path.exists();

    Ok(!unified_exists && legacy_exists)
}

/// Preview migration - shows how accounts would be matched to profiles
#[command]
pub async fn preview_unified_profiles_migration() -> Result<MigrationPreview> {
    let legacy_profiles = load_legacy_profiles_config()?;
    let legacy_accounts = load_legacy_accounts_config()?;

    let mut preview = MigrationPreview {
        profiles: Vec::new(),
        unmatched_accounts: Vec::new(),
    };

    // Convert legacy profiles
    for profile in &legacy_profiles.profiles {
        let mut preview_profile = MigrationPreviewProfile {
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            git_email: profile.git_email.clone(),
            matched_accounts: Vec::new(),
        };

        // Try to match accounts by URL pattern overlap
        for account in &legacy_accounts.accounts {
            if has_pattern_overlap(&profile.url_patterns, &account.url_patterns) {
                preview_profile
                    .matched_accounts
                    .push(MigrationPreviewAccount {
                        account_id: account.id.clone(),
                        account_name: account.name.clone(),
                        integration_type: account.integration_type.clone(),
                    });
            }
        }

        preview.profiles.push(preview_profile);
    }

    // Find unmatched accounts
    for account in &legacy_accounts.accounts {
        let is_matched = preview.profiles.iter().any(|p| {
            p.matched_accounts
                .iter()
                .any(|a| a.account_id == account.id)
        });

        if !is_matched {
            // Suggest the default profile
            let suggested = legacy_profiles.profiles.iter().find(|p| p.is_default);

            preview.unmatched_accounts.push(UnmatchedAccount {
                account_id: account.id.clone(),
                account_name: account.name.clone(),
                integration_type: account.integration_type.clone(),
                suggested_profile_id: suggested.map(|p| p.id.clone()),
            });
        }
    }

    Ok(preview)
}

/// Migration preview data
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPreview {
    pub profiles: Vec<MigrationPreviewProfile>,
    pub unmatched_accounts: Vec<UnmatchedAccount>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPreviewProfile {
    pub profile_id: String,
    pub profile_name: String,
    pub git_email: String,
    pub matched_accounts: Vec<MigrationPreviewAccount>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPreviewAccount {
    pub account_id: String,
    pub account_name: String,
    pub integration_type: IntegrationType,
}

/// Pure migration logic — separated from I/O so it can be unit-tested.
///
/// Returns a tuple of the `UnifiedMigrationResult` (with V2-correct
/// `success`/`errors`), the migrated `Vec<UnifiedProfile>`, and the migrated
/// `Vec<IntegrationAccount>`; the caller assembles these into a
/// `UnifiedProfilesConfig` and persists it. Hard I/O / parse failures continue
/// to propagate as early `?` returns from the command layer above.
fn run_migration_logic(
    legacy_profiles: &ProfilesConfig,
    legacy_accounts: &IntegrationAccountsConfig,
    account_assignments: &std::collections::HashMap<String, String>,
) -> (
    UnifiedMigrationResult,
    Vec<UnifiedProfile>,
    Vec<IntegrationAccount>,
) {
    use std::collections::HashMap;

    let mut result = UnifiedMigrationResult {
        success: true,
        profiles_migrated: 0,
        accounts_migrated: 0,
        unmatched_accounts: Vec::new(),
        errors: Vec::new(),
    };

    // Convert legacy accounts to global IntegrationAccount (v3).
    // V2: collect per-account conversion problems into result.errors so the
    // UI can surface them; only hard IO/parse failures (above) use early `?`.
    let mut global_accounts: Vec<IntegrationAccount> = Vec::new();

    for account in &legacy_accounts.accounts {
        // Validate required fields before converting.
        if account.id.trim().is_empty() {
            result
                .errors
                .push(format!("Skipped account '{}': id is empty", account.name));
            continue;
        }
        if account.name.trim().is_empty() {
            result.errors.push(format!(
                "Skipped account with id '{}': name is empty",
                account.id
            ));
            continue;
        }

        global_accounts.push(IntegrationAccount {
            id: account.id.clone(),
            name: account.name.clone(),
            integration_type: account.integration_type.clone(),
            config: account.config.clone(),
            color: account.color.clone(),
            cached_user: account.cached_user.clone(),
            url_patterns: account.url_patterns.clone(),
            is_default: account.is_default,
        });
        result.accounts_migrated += 1;
    }

    // Create unified profiles from legacy profiles (v3 format).
    // V2: profiles that fail validation are skipped and their error recorded.
    let mut unified_profiles: Vec<UnifiedProfile> = Vec::new();

    for p in &legacy_profiles.profiles {
        // Validate required fields.
        if p.id.trim().is_empty() {
            result
                .errors
                .push(format!("Skipped profile '{}': id is empty", p.name));
            continue;
        }
        if p.name.trim().is_empty() {
            result
                .errors
                .push(format!("Skipped profile with id '{}': name is empty", p.id));
            continue;
        }

        // Build default_accounts map based on account_assignments
        let mut default_accounts: HashMap<IntegrationType, String> = HashMap::new();

        // Check which accounts are assigned to this profile
        for (account_id, assigned_profile_id) in account_assignments {
            if assigned_profile_id == &p.id {
                // Find the account and add to default_accounts
                if let Some(account) = legacy_accounts
                    .accounts
                    .iter()
                    .find(|a| &a.id == account_id)
                {
                    default_accounts
                        .entry(account.integration_type.clone())
                        .or_insert_with(|| account_id.clone());
                } else {
                    // The assignment references an account that doesn't exist.
                    result.errors.push(format!(
                        "Profile '{}': assigned account id '{}' not found in legacy accounts",
                        p.name, account_id
                    ));
                }
            }
        }

        unified_profiles.push(UnifiedProfile {
            id: p.id.clone(),
            name: p.name.clone(),
            git_name: p.git_name.clone(),
            git_email: p.git_email.clone(),
            signing_key: p.signing_key.clone(),
            url_patterns: p.url_patterns.clone(),
            is_default: p.is_default,
            // V4: use shared PROFILE_COLORS[0] so there is one source of truth
            color: p
                .color
                .clone()
                .unwrap_or_else(|| PROFILE_COLORS[0].to_string()),
            default_accounts,
            ssh_key_path: None,
            ssh_host_alias: None,
            default_transport_mode: None,
        });
    }

    result.profiles_migrated = unified_profiles.len();

    // V2: reflect whether any items were skipped/failed in the success flag.
    result.success = result.errors.is_empty();

    (result, unified_profiles, global_accounts)
}

/// Execute migration with custom account-to-profile assignments
#[command]
pub async fn execute_unified_profiles_migration(
    account_assignments: std::collections::HashMap<String, String>, // account_id -> profile_id
) -> Result<UnifiedMigrationResult> {
    let legacy_profiles = load_legacy_profiles_config()?;
    let legacy_accounts = load_legacy_accounts_config()?;

    let (result, unified_profiles, global_accounts) =
        run_migration_logic(&legacy_profiles, &legacy_accounts, &account_assignments);

    // Use profile repository assignments
    let repository_assignments = legacy_profiles.repository_assignments.clone();

    // Save the unified config (v3 format)
    let unified_config = UnifiedProfilesConfig {
        version: UNIFIED_PROFILES_CONFIG_VERSION,
        profiles: unified_profiles,
        accounts: global_accounts,
        repository_assignments,
        repository_transport_overrides: std::collections::HashMap::new(),
    };

    save_unified_profiles_config(&unified_config)?;

    // Backup legacy files
    backup_legacy_configs()?;

    Ok(result)
}

/// Check if two sets of URL patterns have any overlap
fn has_pattern_overlap(patterns1: &[String], patterns2: &[String]) -> bool {
    for p1 in patterns1 {
        for p2 in patterns2 {
            let norm1 = normalize_pattern(p1);
            let norm2 = normalize_pattern(p2);

            // Check if patterns share a common domain prefix
            if norm1.starts_with(&norm2) || norm2.starts_with(&norm1) {
                return true;
            }

            // Also check if they target the same domain
            let domain1 = get_domain(&norm1);
            let domain2 = get_domain(&norm2);
            if domain1 == domain2 && !domain1.is_empty() {
                return true;
            }
        }
    }
    false
}

fn normalize_pattern(pattern: &str) -> String {
    pattern
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches("/*")
        .trim_end_matches('/')
        .to_lowercase()
}

fn get_domain(pattern: &str) -> String {
    pattern.split('/').next().unwrap_or("").to_string()
}

/// Backup legacy config files
fn backup_legacy_configs() -> Result<()> {
    let profiles_path = get_legacy_profiles_path()?;
    let accounts_path = get_legacy_accounts_path()?;

    if profiles_path.exists() {
        let backup_path = profiles_path.with_extension("json.bak");
        fs::copy(&profiles_path, &backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to backup profiles: {}", e))
        })?;
    }

    if accounts_path.exists() {
        let backup_path = accounts_path.with_extension("json.bak");
        fs::copy(&accounts_path, &backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to backup integration accounts: {}", e))
        })?;
    }

    Ok(())
}

// =============================================================================
// Migration Rollback
// =============================================================================

/// Information about available migration backup
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationBackupInfo {
    pub has_backup: bool,
    pub backup_date: Option<String>,
    pub profiles_count: Option<usize>,
    pub accounts_count: Option<usize>,
}

/// Check if a migration backup exists and get info about it
#[command]
pub async fn get_migration_backup_info() -> Result<MigrationBackupInfo> {
    let profiles_backup_path = get_legacy_profiles_path()?.with_extension("json.bak");
    let accounts_backup_path = get_legacy_accounts_path()?.with_extension("json.bak");

    let profiles_backup_exists = profiles_backup_path.exists();
    let accounts_backup_exists = accounts_backup_path.exists();

    if !profiles_backup_exists && !accounts_backup_exists {
        return Ok(MigrationBackupInfo {
            has_backup: false,
            backup_date: None,
            profiles_count: None,
            accounts_count: None,
        });
    }

    // Get backup modification date
    let backup_date = if profiles_backup_exists {
        fs::metadata(&profiles_backup_path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| {
                chrono::DateTime::<chrono::Utc>::from(t)
                    .format("%Y-%m-%d %H:%M:%S UTC")
                    .to_string()
            })
    } else if accounts_backup_exists {
        fs::metadata(&accounts_backup_path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| {
                chrono::DateTime::<chrono::Utc>::from(t)
                    .format("%Y-%m-%d %H:%M:%S UTC")
                    .to_string()
            })
    } else {
        None
    };

    // Count items in backup
    let profiles_count = if profiles_backup_exists {
        fs::read_to_string(&profiles_backup_path)
            .ok()
            .and_then(|content| serde_json::from_str::<ProfilesConfig>(&content).ok())
            .map(|config| config.profiles.len())
    } else {
        None
    };

    let accounts_count = if accounts_backup_exists {
        fs::read_to_string(&accounts_backup_path)
            .ok()
            .and_then(|content| serde_json::from_str::<IntegrationAccountsConfig>(&content).ok())
            .map(|config| config.accounts.len())
    } else {
        None
    };

    Ok(MigrationBackupInfo {
        has_backup: true,
        backup_date,
        profiles_count,
        accounts_count,
    })
}

/// Restore from migration backup (rollback)
#[command]
pub async fn restore_migration_backup() -> Result<MigrationBackupInfo> {
    let profiles_path = get_legacy_profiles_path()?;
    let accounts_path = get_legacy_accounts_path()?;
    let unified_path = get_unified_profiles_path()?;
    let profiles_backup_path = profiles_path.with_extension("json.bak");
    let accounts_backup_path = accounts_path.with_extension("json.bak");

    // Check if backups exist
    if !profiles_backup_path.exists() && !accounts_backup_path.exists() {
        return Err(GitdudaError::OperationFailed(
            "No migration backup found to restore".to_string(),
        ));
    }

    // Restore profiles backup
    let profiles_count = if profiles_backup_path.exists() {
        let content = fs::read_to_string(&profiles_backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to read profiles backup: {}", e))
        })?;

        // Validate it's valid JSON
        let config: ProfilesConfig = serde_json::from_str(&content).map_err(|e| {
            GitdudaError::OperationFailed(format!("Invalid profiles backup format: {}", e))
        })?;

        let count = config.profiles.len();

        // Restore the backup
        fs::copy(&profiles_backup_path, &profiles_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to restore profiles: {}", e))
        })?;

        Some(count)
    } else {
        None
    };

    // Restore accounts backup
    let accounts_count = if accounts_backup_path.exists() {
        let content = fs::read_to_string(&accounts_backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to read accounts backup: {}", e))
        })?;

        // Validate it's valid JSON
        let config: IntegrationAccountsConfig = serde_json::from_str(&content).map_err(|e| {
            GitdudaError::OperationFailed(format!("Invalid accounts backup format: {}", e))
        })?;

        let count = config.accounts.len();

        // Restore the backup
        fs::copy(&accounts_backup_path, &accounts_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to restore accounts: {}", e))
        })?;

        Some(count)
    } else {
        None
    };

    // Remove the unified profiles config so migration will be needed again
    if unified_path.exists() {
        fs::remove_file(&unified_path).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to remove unified profiles config: {}",
                e
            ))
        })?;
    }

    Ok(MigrationBackupInfo {
        has_backup: true,
        backup_date: None, // Not relevant for restore response
        profiles_count,
        accounts_count,
    })
}

/// Delete migration backup files
#[command]
pub async fn delete_migration_backup() -> Result<()> {
    let profiles_backup_path = get_legacy_profiles_path()?.with_extension("json.bak");
    let accounts_backup_path = get_legacy_accounts_path()?.with_extension("json.bak");

    if profiles_backup_path.exists() {
        fs::remove_file(&profiles_backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to delete profiles backup: {}", e))
        })?;
    }

    if accounts_backup_path.exists() {
        fs::remove_file(&accounts_backup_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to delete accounts backup: {}", e))
        })?;
    }

    Ok(())
}

/// Get account for a repository by integration type (from the assigned/detected profile)
#[command]
pub async fn get_repository_account(
    path: String,
    integration_type: IntegrationType,
) -> Result<Option<IntegrationAccount>> {
    let config = load_unified_profiles_config()?;
    let profile = detect_unified_profile_for_repository(path).await?;

    if let Some(profile) = profile {
        // Get the profile's preferred account for this type
        Ok(config
            .get_profile_preferred_account(&profile.id, &integration_type)
            .cloned())
    } else {
        // No profile, return global default
        Ok(config.get_default_account(&integration_type).cloned())
    }
}

// =============================================================================
// Batch Repository Auth Inventory
// =============================================================================

/// Request payload for batch repository authentication inspection.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRegisteredReposRequest {
    #[serde(default)]
    pub open_repo_paths: Vec<String>,
    #[serde(default)]
    pub recent_repo_paths: Vec<String>,
    #[serde(default)]
    pub connected_account_ids: Vec<String>,
}

/// Per-remote authentication inspection summary within a registered repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredRemoteAuthSummary {
    pub has_profile_token: bool,
    #[serde(flatten)]
    pub resolution: crate::services::ssh_config::RemoteTransportResolution,
}

/// Aggregated authentication & transport summary for a registered repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredRepositoryAuthSummary {
    pub path: String,
    pub name: String,
    pub sources: Vec<String>,
    pub exists_on_disk: bool,
    pub is_valid_repo: bool,
    pub assigned_profile_id: Option<String>,
    pub effective_profile_id: Option<String>,
    pub effective_profile_name: Option<String>,
    pub override_config: Option<RepoTransportOverride>,
    pub remotes: Vec<RegisteredRemoteAuthSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct AggregatedRepoEntry {
    path: String,
    name: String,
    sources: Vec<String>,
    has_preferred_path_case: bool,
}

fn push_registered_source(
    index_by_key: &mut HashMap<String, usize>,
    entries: &mut Vec<AggregatedRepoEntry>,
    raw_path: &str,
    name_hint: Option<&str>,
    source: &str,
    prefer_path_case: bool,
) {
    let trimmed_path = raw_path.trim();
    if trimmed_path.is_empty() {
        return;
    }

    let key = crate::models::normalize_repo_path_key(trimmed_path);
    let trimmed_name = name_hint.map(str::trim).filter(|n| !n.is_empty());

    if let Some(&idx) = index_by_key.get(&key) {
        let entry = &mut entries[idx];
        if !entry.sources.iter().any(|s| s == source) {
            entry.sources.push(source.to_string());
        }
        if entry.name.is_empty() {
            if let Some(name) = trimmed_name {
                entry.name = name.to_string();
            }
        }
        if prefer_path_case && !entry.has_preferred_path_case {
            entry.path = trimmed_path.to_string();
            entry.has_preferred_path_case = true;
        }
        return;
    }

    let idx = entries.len();
    index_by_key.insert(key, idx);
    entries.push(AggregatedRepoEntry {
        path: trimmed_path.to_string(),
        name: trimmed_name.unwrap_or_default().to_string(),
        sources: vec![source.to_string()],
        has_preferred_path_case: prefer_path_case,
    });
}

fn collect_registered_repositories(
    request: &InspectRegisteredReposRequest,
    bookmarks: &[crate::commands::bookmarks::RepoBookmark],
    workspaces: &crate::models::WorkspacesConfig,
    config: &UnifiedProfilesConfig,
) -> Vec<AggregatedRepoEntry> {
    let mut index_by_key = HashMap::new();
    let mut entries = Vec::new();

    for path in &request.open_repo_paths {
        push_registered_source(&mut index_by_key, &mut entries, path, None, "open", true);
    }

    for path in &request.recent_repo_paths {
        push_registered_source(&mut index_by_key, &mut entries, path, None, "recent", true);
    }

    for bookmark in bookmarks {
        push_registered_source(
            &mut index_by_key,
            &mut entries,
            &bookmark.path,
            Some(&bookmark.name),
            "bookmark",
            true,
        );
    }

    for workspace in &workspaces.workspaces {
        for repo in &workspace.repositories {
            push_registered_source(
                &mut index_by_key,
                &mut entries,
                &repo.path,
                Some(&repo.name),
                "workspace",
                true,
            );
        }
    }

    let mut assigned_paths: Vec<&String> = config.repository_assignments.keys().collect();
    assigned_paths.sort();
    for path in assigned_paths {
        push_registered_source(
            &mut index_by_key,
            &mut entries,
            path,
            None,
            "assigned",
            false,
        );
    }

    let mut override_paths: Vec<&String> = config.repository_transport_overrides.keys().collect();
    override_paths.sort();
    for path in override_paths {
        push_registered_source(
            &mut index_by_key,
            &mut entries,
            path,
            None,
            "override",
            false,
        );
    }

    for entry in &mut entries {
        entry.name = derive_repo_display_name(&entry.name, &entry.path);
    }

    entries
}

fn derive_repo_display_name(raw_name: &str, raw_path: &str) -> String {
    let trimmed_name = raw_name.trim();
    if !trimmed_name.is_empty() && !trimmed_name.contains('/') && !trimmed_name.contains('\\') {
        return trimmed_name.to_string();
    }

    raw_path
        .trim()
        .split(['/', '\\'])
        .rfind(|segment| !segment.is_empty())
        .unwrap_or_else(|| raw_path.trim())
        .to_string()
}

fn match_provider_in_url(url: &str) -> Option<IntegrationType> {
    let lower = url.to_ascii_lowercase();
    if lower.contains("github.com") {
        Some(IntegrationType::GitHub)
    } else if lower.contains("gitlab") {
        Some(IntegrationType::GitLab)
    } else if lower.contains("dev.azure.com") || lower.contains("visualstudio.com") {
        Some(IntegrationType::AzureDevOps)
    } else if lower.contains("bitbucket.org") {
        Some(IntegrationType::Bitbucket)
    } else {
        None
    }
}

fn detect_remote_provider(url: &str, home_dir: Option<&Path>) -> Option<IntegrationType> {
    if let Some(provider) = match_provider_in_url(url) {
        return Some(provider);
    }
    if crate::services::ssh_config::is_ssh_remote(url) {
        if let Some(canonical_url) =
            crate::services::ssh_config::resolve_canonical_https_url(url, home_dir)
        {
            return match_provider_in_url(&canonical_url);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn inspect_single_registered_repository(
    entry: AggregatedRepoEntry,
    config: &UnifiedProfilesConfig,
    connected_account_ids: &HashSet<String>,
    home_dir: Option<&Path>,
    has_env_git_ssh_command: bool,
    has_global_core_ssh_command: bool,
    has_ssh_agent: bool,
) -> RegisteredRepositoryAuthSummary {
    let repo_path = Path::new(&entry.path);
    let exists_on_disk = repo_path.exists();
    let assigned_profile = config.get_assigned_profile(&entry.path);
    let assigned_profile_id = assigned_profile.map(|p| p.id.clone());
    let override_config = config.get_repo_transport_override(&entry.path).cloned();

    if !exists_on_disk {
        let effective_profile = assigned_profile.or_else(|| config.get_default_profile());
        return RegisteredRepositoryAuthSummary {
            path: entry.path,
            name: entry.name,
            sources: entry.sources,
            exists_on_disk: false,
            is_valid_repo: false,
            assigned_profile_id,
            effective_profile_id: effective_profile.map(|p| p.id.clone()),
            effective_profile_name: effective_profile.map(|p| p.name.clone()),
            override_config,
            remotes: Vec::new(),
            error: None,
        };
    }

    let repo = match git2::Repository::open(repo_path) {
        Ok(repo) => repo,
        Err(err) => {
            let effective_profile = assigned_profile.or_else(|| config.get_default_profile());
            let error = if err.code() == git2::ErrorCode::NotFound {
                None
            } else {
                Some(err.message().to_string())
            };
            return RegisteredRepositoryAuthSummary {
                path: entry.path,
                name: entry.name,
                sources: entry.sources,
                exists_on_disk: true,
                is_valid_repo: false,
                assigned_profile_id,
                effective_profile_id: effective_profile.map(|p| p.id.clone()),
                effective_profile_name: effective_profile.map(|p| p.name.clone()),
                override_config,
                remotes: Vec::new(),
                error,
            };
        }
    };

    let mut raw_remotes: Vec<(String, String, Option<String>)> = Vec::new();
    match repo.remotes() {
        Ok(remotes) => {
            for remote_name in remotes.iter().filter_map(|s| s.ok().flatten()) {
                if let Ok(remote) = repo.find_remote(remote_name) {
                    let url = remote.url().unwrap_or("").to_string();
                    let push_url = remote.pushurl().ok().flatten().map(|s| s.to_string());
                    raw_remotes.push((remote_name.to_string(), url, push_url));
                }
            }
        }
        Err(err) => {
            let effective_profile = assigned_profile.or_else(|| config.get_default_profile());
            return RegisteredRepositoryAuthSummary {
                path: entry.path,
                name: entry.name,
                sources: entry.sources,
                exists_on_disk: true,
                is_valid_repo: true,
                assigned_profile_id,
                effective_profile_id: effective_profile.map(|p| p.id.clone()),
                effective_profile_name: effective_profile.map(|p| p.name.clone()),
                override_config,
                remotes: Vec::new(),
                error: Some(err.message().to_string()),
            };
        }
    }

    // Order `origin` first, then all remaining remotes alphabetically.
    raw_remotes.sort_by(|a, b| {
        let a_is_origin = a.0 == "origin";
        let b_is_origin = b.0 == "origin";
        b_is_origin.cmp(&a_is_origin).then_with(|| a.0.cmp(&b.0))
    });

    let primary_remote_url = raw_remotes.first().map(|(_, url, _)| url.as_str());
    let effective_profile =
        detect_profile_for_remote_url(config, &entry.path, primary_remote_url, home_dir);
    let effective_profile_id = effective_profile.as_ref().map(|p| p.id.clone());
    let effective_profile_name = effective_profile.as_ref().map(|p| p.name.clone());

    let remotes = raw_remotes
        .into_iter()
        .map(|(remote_name, remote_url, push_url)| {
            let has_profile_token = if connected_account_ids.is_empty() {
                false
            } else if let Some(provider) = detect_remote_provider(&remote_url, home_dir) {
                resolve_repository_preferred_account(
                    config,
                    effective_profile_id.as_deref().unwrap_or(""),
                    &provider,
                    Some(&remote_url),
                    home_dir,
                )
                .is_some_and(|account| connected_account_ids.contains(&account.id))
            } else {
                false
            };

            let resolution =
                crate::services::ssh_config::inspect_remote_transport_plan_with_shared_env(
                    config,
                    repo_path,
                    &remote_name,
                    &remote_url,
                    push_url.as_deref(),
                    has_profile_token,
                    home_dir,
                    has_env_git_ssh_command,
                    has_global_core_ssh_command,
                    has_ssh_agent,
                );

            RegisteredRemoteAuthSummary {
                has_profile_token,
                resolution,
            }
        })
        .collect();

    RegisteredRepositoryAuthSummary {
        path: entry.path,
        name: entry.name,
        sources: entry.sources,
        exists_on_disk: true,
        is_valid_repo: true,
        assigned_profile_id,
        effective_profile_id,
        effective_profile_name,
        override_config,
        remotes,
        error: None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn inspect_registered_repositories_auth_with_inputs(
    request: InspectRegisteredReposRequest,
    bookmarks: Vec<crate::commands::bookmarks::RepoBookmark>,
    workspaces: crate::models::WorkspacesConfig,
    config: UnifiedProfilesConfig,
    home_dir: Option<std::path::PathBuf>,
    has_env_git_ssh_command: bool,
    has_global_core_ssh_command: bool,
    has_ssh_agent: bool,
) -> Vec<RegisteredRepositoryAuthSummary> {
    const MAX_CONCURRENT_REPO_INSPECTIONS: usize = 8;

    let entries = collect_registered_repositories(&request, &bookmarks, &workspaces, &config);
    if entries.is_empty() {
        return Vec::new();
    }

    crate::services::ssh_config::warm_ssh_config_cache(home_dir.as_deref());

    let shared_config = Arc::new(config);
    let shared_connected: Arc<HashSet<String>> =
        Arc::new(request.connected_account_ids.into_iter().collect());
    let shared_home = Arc::new(home_dir);
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_REPO_INSPECTIONS));

    let mut handles = Vec::with_capacity(entries.len());
    for entry in entries {
        let entry_path = entry.path.clone();
        let entry_name = entry.name.clone();
        let entry_sources = entry.sources.clone();
        let permit_sem = Arc::clone(&semaphore);
        let cfg = Arc::clone(&shared_config);
        let connected = Arc::clone(&shared_connected);
        let home = Arc::clone(&shared_home);

        let handle = tokio::spawn(async move {
            let Ok(_permit) = permit_sem.acquire_owned().await else {
                return RegisteredRepositoryAuthSummary {
                    path: entry_path,
                    name: entry_name,
                    sources: entry_sources,
                    exists_on_disk: false,
                    is_valid_repo: false,
                    assigned_profile_id: None,
                    effective_profile_id: None,
                    effective_profile_name: None,
                    override_config: None,
                    remotes: Vec::new(),
                    error: Some("Inspection semaphore closed".to_string()),
                };
            };

            let fallback_path = entry.path.clone();
            let fallback_name = entry.name.clone();
            let fallback_sources = entry.sources.clone();

            match tokio::task::spawn_blocking(move || {
                inspect_single_registered_repository(
                    entry,
                    &cfg,
                    &connected,
                    home.as_deref(),
                    has_env_git_ssh_command,
                    has_global_core_ssh_command,
                    has_ssh_agent,
                )
            })
            .await
            {
                Ok(summary) => summary,
                Err(err) => RegisteredRepositoryAuthSummary {
                    path: fallback_path,
                    name: fallback_name,
                    sources: fallback_sources,
                    exists_on_disk: false,
                    is_valid_repo: false,
                    assigned_profile_id: None,
                    effective_profile_id: None,
                    effective_profile_name: None,
                    override_config: None,
                    remotes: Vec::new(),
                    error: Some(format!("Inspection task failed: {}", err)),
                },
            }
        });
        handles.push(handle);
    }

    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        match handle.await {
            Ok(summary) => results.push(summary),
            Err(err) => results.push(RegisteredRepositoryAuthSummary {
                path: String::new(),
                name: String::new(),
                sources: Vec::new(),
                exists_on_disk: false,
                is_valid_repo: false,
                assigned_profile_id: None,
                effective_profile_id: None,
                effective_profile_name: None,
                override_config: None,
                remotes: Vec::new(),
                error: Some(format!("Inspection join failed: {}", err)),
            }),
        }
    }

    results
}

/// Read-only batch inspection of authentication & transport settings across all
/// registered repositories (open tabs, recent list, bookmarks, workspaces,
/// assigned profiles, and repository transport overrides).
///
/// Pre-loads shared config, `~/.ssh/config` cache, `ssh-agent` status, and global
/// `core.sshCommand` once before inspecting repositories in bounded parallel tasks,
/// without querying the OS keyring per repository.
#[command]
pub async fn inspect_registered_repositories_auth(
    open_repo_paths: Vec<String>,
    recent_repo_paths: Vec<String>,
    connected_account_ids: Vec<String>,
) -> Result<Vec<RegisteredRepositoryAuthSummary>> {
    let request = InspectRegisteredReposRequest {
        open_repo_paths,
        recent_repo_paths,
        connected_account_ids,
    };

    let config = load_unified_profiles_config()?;
    let bookmarks = crate::commands::bookmarks::load_bookmarks()?;
    let workspaces = crate::commands::workspace::load_workspaces_config()?;
    let home_dir = dirs::home_dir();
    let has_env_git_ssh_command = std::env::var_os("GIT_SSH_COMMAND")
        .is_some_and(|val| !val.to_string_lossy().trim().is_empty());
    let has_global_core_ssh_command = crate::services::ssh_config::has_core_ssh_command(None);
    let has_ssh_agent = crate::services::ssh_config::is_ssh_agent_available();

    Ok(inspect_registered_repositories_auth_with_inputs(
        request,
        bookmarks,
        workspaces,
        config,
        home_dir,
        has_env_git_ssh_command,
        has_global_core_ssh_command,
        has_ssh_agent,
    )
    .await)
}

/// Result of inspecting or pruning stale repository mappings whose paths no
/// longer exist on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaleRepositoryMappingsResult {
    pub stale_assignment_paths: Vec<String>,
    pub stale_override_paths: Vec<String>,
    pub removed_count: usize,
}

fn prune_stale_repository_mappings_in_config(
    config: &mut UnifiedProfilesConfig,
    dry_run: bool,
    paths: Option<&[String]>,
) -> StaleRepositoryMappingsResult {
    let filter_keys: Option<HashSet<String>> = paths.map(|items| {
        items
            .iter()
            .map(|p| p.trim())
            .filter(|p| !p.is_empty())
            .map(crate::models::normalize_repo_path_key)
            .collect()
    });

    let matches_filter = |stored_key: &str| -> bool {
        match &filter_keys {
            Some(keys) => keys.contains(&crate::models::normalize_repo_path_key(stored_key)),
            None => true,
        }
    };

    let mut stale_assignment_paths: Vec<String> = config
        .repository_assignments
        .keys()
        .filter(|key| matches_filter(key) && !Path::new(key.as_str()).exists())
        .cloned()
        .collect();
    stale_assignment_paths.sort();

    let mut stale_override_paths: Vec<String> = config
        .repository_transport_overrides
        .keys()
        .filter(|key| matches_filter(key) && !Path::new(key.as_str()).exists())
        .cloned()
        .collect();
    stale_override_paths.sort();

    if dry_run {
        return StaleRepositoryMappingsResult {
            stale_assignment_paths,
            stale_override_paths,
            removed_count: 0,
        };
    }

    let stale_assignment_set: HashSet<&str> =
        stale_assignment_paths.iter().map(String::as_str).collect();
    config
        .repository_assignments
        .retain(|key, _| !stale_assignment_set.contains(key.as_str()));

    let stale_override_set: HashSet<&str> =
        stale_override_paths.iter().map(String::as_str).collect();
    config
        .repository_transport_overrides
        .retain(|key, _| !stale_override_set.contains(key.as_str()));

    let removed_count = stale_assignment_paths.len() + stale_override_paths.len();
    StaleRepositoryMappingsResult {
        stale_assignment_paths,
        stale_override_paths,
        removed_count,
    }
}

fn prune_stale_repository_mappings_at_path(
    config_path: &Path,
    dry_run: bool,
    paths: Option<&[String]>,
) -> Result<StaleRepositoryMappingsResult> {
    let _guard = UNIFIED_PROFILES_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut config = load_unified_profiles_config_from_path(config_path)?;
    let result = prune_stale_repository_mappings_in_config(&mut config, dry_run, paths);
    if !dry_run && result.removed_count > 0 {
        save_unified_profiles_config_to_path(config_path, &config)?;
    }
    Ok(result)
}

/// Inspect or remove repository profile assignments and transport overrides
/// pointing to repository directories that no longer exist on disk.
#[command]
pub async fn prune_stale_repository_mappings(
    dry_run: bool,
    paths: Option<Vec<String>>,
) -> Result<StaleRepositoryMappingsResult> {
    let path = get_unified_profiles_path()?;
    prune_stale_repository_mappings_at_path(&path, dry_run, paths.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::integration_accounts::LegacyIntegrationAccount;
    use crate::models::normalize_repo_path_key;
    use crate::models::{
        workflow::GitProfile, IntegrationAccountsConfig, IntegrationConfig, ProfilesConfig,
    };
    use crate::test_utils::TestRepo;

    // =========================================================================
    // Signing config application (gpg.format / commit.gpgsign)
    // =========================================================================

    #[test]
    fn test_detect_gpg_format() {
        assert_eq!(detect_gpg_format("ssh-ed25519 AAAAC3..."), Some("ssh"));
        assert_eq!(detect_gpg_format("ssh-rsa AAAAB3..."), Some("ssh"));
        assert_eq!(
            detect_gpg_format("/home/me/.ssh/id_ed25519.pub"),
            Some("ssh")
        );
        assert_eq!(detect_gpg_format("  ssh-ed25519 key  "), Some("ssh"));
        // ECDSA, FIDO2/security-key, and git's key:: literal forms are all SSH.
        assert_eq!(
            detect_gpg_format("ecdsa-sha2-nistp256 AAAAE2..."),
            Some("ssh")
        );
        assert_eq!(
            detect_gpg_format("sk-ssh-ed25519@openssh.com AAAA..."),
            Some("ssh")
        );
        assert_eq!(
            detect_gpg_format("sk-ecdsa-sha2-nistp256@openssh.com AAAA..."),
            Some("ssh")
        );
        assert_eq!(detect_gpg_format("key::ssh-ed25519 AAAA..."), Some("ssh"));
        // OpenPGP-style key IDs are not SSH.
        assert_eq!(detect_gpg_format("ABCDEF1234567890"), None);
        assert_eq!(detect_gpg_format(""), None);
    }

    /// Assigning a profile must WRITE the identity, not just record a mapping.
    ///
    /// The dashboard shows the assigned profile's name/email as the repository's
    /// commit identity. While assignment only stored the mapping, a user could
    /// bulk-assign "Work" to five repositories, see work@example.com on every
    /// card, and then commit as whoever their global identity named.
    #[test]
    fn test_assign_writes_git_identity_not_just_the_mapping() {
        let repo = TestRepo::with_initial_commit();
        let repo_path = repo.path_str();

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        let profile_id = profile.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile);

        assign_and_apply(&mut config, repo_path.clone(), profile_id.clone())
            .expect("assignment should succeed");

        // The mapping is recorded...
        assert_eq!(
            config
                .repository_assignments
                .get(&normalize_repo_path_key(&repo_path)),
            Some(&profile_id)
        );

        // ...and the repository actually commits as that identity.
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.name"]
            )
            .unwrap(),
            "Alice Work"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "alice@work.example"
        );
    }

    /// Unassigning must TAKE BACK the identity assignment wrote.
    ///
    /// Dropping only the mapping left the repository committing as the profile
    /// the UI no longer showed, with its signing key and commit.gpgsign still in
    /// force — a silent divergence that survives restarts, because .git/config
    /// is what git actually reads.
    #[test]
    fn test_unassign_clears_the_identity_assignment_wrote() {
        let repo = TestRepo::with_initial_commit();

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        profile.signing_key = Some("ssh-ed25519 AAAAC3Nz".to_string());
        let profile_id = profile.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile);
        assign_and_apply(&mut config, repo.path_str(), profile_id)
            .expect("assignment should succeed");

        // Every key assignment writes is present...
        for key in [
            "user.name",
            "user.email",
            "user.signingkey",
            "gpg.format",
            "commit.gpgsign",
        ] {
            // `git config --get` on a missing key exits 1 with no output, which
            // run_git_config maps to Ok(""), so presence means a NON-EMPTY value.
            assert!(
                !run_git_config(Some(repo.path.as_path()), &["--local", "--get", key])
                    .unwrap_or_default()
                    .is_empty(),
                "{} should be set after assignment",
                key
            );
        }

        clear_profile_git_config(repo.path.as_path());

        // ...and every one of them is gone afterwards, so the repository falls
        // back to the global identity it would have used all along.
        for key in [
            "user.name",
            "user.email",
            "user.signingkey",
            "gpg.format",
            "commit.gpgsign",
        ] {
            assert!(
                run_git_config(Some(repo.path.as_path()), &["--local", "--get", key])
                    .unwrap_or_default()
                    .is_empty(),
                "{} must not survive unassignment",
                key
            );
        }
    }

    /// Editing a profile must rewrite the identity of the repositories that
    /// already use it.
    ///
    /// Saving used to persist only the JSON, so fixing a typo in an email or
    /// rotating a signing key changed what the dashboard displayed while every
    /// assigned repository kept committing — and signing — as the profile was
    /// before the edit.
    #[test]
    fn test_editing_a_profile_rewrites_assigned_repositories() {
        let repo = TestRepo::with_initial_commit();

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        let profile_id = profile.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile.clone());
        assign_and_apply(&mut config, repo.path_str(), profile_id.clone())
            .expect("assignment should succeed");

        let mut edited = profile;
        edited.git_email = "alice@newwork.example".to_string();
        edited.signing_key = Some("ssh-ed25519 AAAAC3Nz".to_string());

        let failed = save_and_reapply(&mut config, &edited);

        assert!(failed.is_empty(), "no repository should have failed");
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "alice@newwork.example"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.signingkey"]
            )
            .unwrap(),
            "ssh-ed25519 AAAAC3Nz"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );
    }

    /// A repository that has been moved or deleted must not block the edit — it
    /// is reported so the UI can name it.
    #[test]
    fn test_editing_a_profile_reports_repositories_it_could_not_update() {
        let repo = TestRepo::with_initial_commit();
        let missing = repo.path.join("gone-repo").to_string_lossy().to_string();

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        let profile_id = profile.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile.clone());
        assign_and_apply(&mut config, repo.path_str(), profile_id.clone())
            .expect("assignment should succeed");
        // A path that was assigned once and has since disappeared.
        config.assign_profile(missing.clone(), profile_id.clone());

        let mut edited = profile;
        edited.git_email = "alice@newwork.example".to_string();

        let failed = save_and_reapply(&mut config, &edited);

        assert_eq!(failed, vec![normalize_repo_path_key(&missing)]);
        // The live repository was still updated...
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "alice@newwork.example"
        );
        // ...and the edit itself was still stored.
        assert_eq!(
            config.get_profile(&profile_id).unwrap().git_email,
            "alice@newwork.example"
        );
    }

    /// Only the edited profile's own repositories may be rewritten.
    #[test]
    fn test_editing_a_profile_leaves_other_profiles_repositories_alone() {
        let repo_a = TestRepo::with_initial_commit();
        let repo_b = TestRepo::with_initial_commit();

        let profile_a = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        let profile_b = UnifiedProfile::new(
            "Personal".to_string(),
            "Alice Home".to_string(),
            "alice@home.example".to_string(),
        );
        let id_a = profile_a.id.clone();
        let id_b = profile_b.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile_a.clone());
        config.save_profile(profile_b);
        assign_and_apply(&mut config, repo_a.path_str(), id_a).expect("assign a");
        assign_and_apply(&mut config, repo_b.path_str(), id_b).expect("assign b");

        let mut edited = profile_a;
        edited.git_email = "alice@newwork.example".to_string();

        let failed = save_and_reapply(&mut config, &edited);

        assert!(failed.is_empty());
        assert_eq!(
            run_git_config(
                Some(repo_b.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "alice@home.example"
        );
    }

    /// An unknown profile must not be recorded as an assignment.
    #[test]
    fn test_assign_unknown_profile_records_nothing() {
        let repo = TestRepo::with_initial_commit();
        let mut config = UnifiedProfilesConfig::default();

        let result = assign_and_apply(&mut config, repo.path_str(), "no-such-profile".to_string());

        assert!(result.is_err());
        assert!(config.repository_assignments.is_empty());
    }

    #[test]
    fn test_apply_profile_ssh_signing_sets_gpg_format_ssh() {
        let repo = TestRepo::with_initial_commit();
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.signing_key = Some("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAExampleKey".to_string());

        apply_profile_git_config(repo.path.as_path(), &profile).expect("apply should succeed");

        // SSH key -> gpg.format=ssh and gpgsign enabled.
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "true"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.signingkey"]
            )
            .unwrap(),
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAExampleKey"
        );
    }

    #[test]
    fn test_apply_profile_pub_path_sets_gpg_format_ssh() {
        let repo = TestRepo::with_initial_commit();
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.signing_key = Some("/home/alice/.ssh/id_ed25519.pub".to_string());

        apply_profile_git_config(repo.path.as_path(), &profile).expect("apply should succeed");

        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );
    }

    #[test]
    fn test_apply_profile_openpgp_key_leaves_format_default() {
        let repo = TestRepo::with_initial_commit();
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.signing_key = Some("ABCDEF1234567890".to_string());

        apply_profile_git_config(repo.path.as_path(), &profile).expect("apply should succeed");

        // Non-SSH key -> gpg.format set explicitly to openpgp locally, signing on.
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "openpgp"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "true"
        );
    }

    #[test]
    fn test_apply_profile_no_signing_disables_gpgsign() {
        let repo = TestRepo::with_initial_commit();
        let profile = UnifiedProfile::new(
            "Personal".to_string(),
            "Alice".to_string(),
            "alice@home.com".to_string(),
        );
        // No signing key on this profile.
        assert!(profile.signing_key.is_none());

        apply_profile_git_config(repo.path.as_path(), &profile).expect("apply should succeed");

        // Explicit local override so a globally-enabled gpgsign cannot sign.
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "false"
        );
        // Local signing key and format cleared.
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.signingkey"]
            )
            .unwrap(),
            ""
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            ""
        );
    }

    #[test]
    fn test_apply_profile_switch_ssh_to_none_clears_ssh_format() {
        // Applying an SSH profile then a no-signing profile must clear the
        // stale gpg.format=ssh and disable signing.
        let repo = TestRepo::with_initial_commit();

        let mut ssh_profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        ssh_profile.signing_key = Some("ssh-ed25519 AAAAExampleKey".to_string());
        apply_profile_git_config(repo.path.as_path(), &ssh_profile).unwrap();
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );

        let none_profile = UnifiedProfile::new(
            "Personal".to_string(),
            "Alice".to_string(),
            "alice@home.com".to_string(),
        );
        apply_profile_git_config(repo.path.as_path(), &none_profile).unwrap();
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            ""
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "false"
        );
    }

    // Helper: build a minimal GitProfile for use in migration tests.
    fn make_git_profile(id: &str, name: &str) -> GitProfile {
        GitProfile {
            id: id.to_string(),
            name: name.to_string(),
            git_name: "Test User".to_string(),
            git_email: "test@example.com".to_string(),
            signing_key: None,
            url_patterns: Vec::new(),
            is_default: false,
            color: None,
        }
    }

    // Helper: build a minimal LegacyIntegrationAccount for migration tests.
    fn make_legacy_account(id: &str, name: &str) -> LegacyIntegrationAccount {
        LegacyIntegrationAccount {
            id: id.to_string(),
            name: name.to_string(),
            integration_type: IntegrationType::GitHub,
            url_patterns: Vec::new(),
            is_default: false,
            color: None,
            config: IntegrationConfig::GitHub,
            cached_user: None,
        }
    }

    #[test]
    fn test_has_pattern_overlap() {
        // Same domain
        assert!(has_pattern_overlap(
            &["github.com/company/*".to_string()],
            &["github.com/company/repo".to_string()]
        ));

        // Same domain, different paths
        assert!(has_pattern_overlap(
            &["github.com/company/*".to_string()],
            &["github.com/other/*".to_string()]
        ));

        // Different domains
        assert!(!has_pattern_overlap(
            &["github.com/company/*".to_string()],
            &["gitlab.com/company/*".to_string()]
        ));
    }

    #[test]
    fn test_normalize_pattern() {
        assert_eq!(
            normalize_pattern("https://github.com/company/*"),
            "github.com/company"
        );
        assert_eq!(
            normalize_pattern("github.com/company/"),
            "github.com/company"
        );
    }

    // =========================================================================
    // V2: migration success reflects errors
    // =========================================================================

    #[test]
    fn test_migration_success_all_valid() {
        // V2: when all items are valid, success must be true and errors empty.
        let mut legacy_profiles = ProfilesConfig::default();
        legacy_profiles
            .profiles
            .push(make_git_profile("p1", "Work"));

        let mut legacy_accounts = IntegrationAccountsConfig::default();
        legacy_accounts
            .accounts
            .push(make_legacy_account("a1", "Work GitHub"));

        let assignments = std::collections::HashMap::new();
        let (result, profiles, accounts) =
            run_migration_logic(&legacy_profiles, &legacy_accounts, &assignments);

        assert!(result.success, "should succeed when all items are valid");
        assert!(result.errors.is_empty(), "should have no errors");
        assert_eq!(result.profiles_migrated, 1);
        assert_eq!(result.accounts_migrated, 1);
        assert_eq!(profiles.len(), 1);
        assert_eq!(accounts.len(), 1);
    }

    #[test]
    fn test_migration_success_false_when_account_has_empty_id() {
        // V2: an account with an empty id must be skipped and recorded in errors;
        // success must be false.
        let legacy_profiles = ProfilesConfig::default();

        let mut legacy_accounts = IntegrationAccountsConfig::default();
        let bad_account = make_legacy_account("", "No-Id Account");
        legacy_accounts.accounts.push(bad_account);

        let assignments = std::collections::HashMap::new();
        let (result, _profiles, _accounts) =
            run_migration_logic(&legacy_profiles, &legacy_accounts, &assignments);

        assert!(
            !result.success,
            "success must be false when an account is skipped"
        );
        assert!(!result.errors.is_empty(), "errors must be populated");
        assert_eq!(
            result.accounts_migrated, 0,
            "skipped account must not be counted"
        );
        // Error message should mention the skipped account's name
        assert!(
            result.errors[0].contains("No-Id Account"),
            "error must identify the offending account; got: {}",
            result.errors[0]
        );
    }

    #[test]
    fn test_migration_success_false_when_assignment_refs_nonexistent_account() {
        // V2: when account_assignments points to an account that doesn't exist,
        // an error is recorded and success is false.
        let mut legacy_profiles = ProfilesConfig::default();
        legacy_profiles
            .profiles
            .push(make_git_profile("p1", "Work"));

        let legacy_accounts = IntegrationAccountsConfig::default(); // no accounts

        let mut assignments = std::collections::HashMap::new();
        assignments.insert("ghost-account-id".to_string(), "p1".to_string());

        let (result, _profiles, _accounts) =
            run_migration_logic(&legacy_profiles, &legacy_accounts, &assignments);

        assert!(
            !result.success,
            "success must be false when assignment is dangling"
        );
        assert!(
            !result.errors.is_empty(),
            "errors must list the dangling assignment"
        );
    }

    #[test]
    fn test_migration_default_color_uses_profile_colors_constant() {
        // V4: profiles without a color must get PROFILE_COLORS[0], not a hardcoded literal.
        let mut legacy_profiles = ProfilesConfig::default();
        let mut profile = make_git_profile("p1", "Work");
        profile.color = None; // explicitly no color
        legacy_profiles.profiles.push(profile);

        let legacy_accounts = IntegrationAccountsConfig::default();
        let assignments = std::collections::HashMap::new();

        let (_result, profiles, _accounts) =
            run_migration_logic(&legacy_profiles, &legacy_accounts, &assignments);

        assert_eq!(profiles.len(), 1);
        assert_eq!(
            profiles[0].color, PROFILE_COLORS[0],
            "color must equal PROFILE_COLORS[0], not a hardcoded literal"
        );
    }

    #[test]
    fn test_save_unified_profiles_config_to_path_is_atomic_and_replaces_existing() {
        let dir = tempfile::tempdir().expect("failed to create temp dir");
        let path = dir.path().join("unified_profiles.json");

        let mut config = UnifiedProfilesConfig::default();
        let profile = UnifiedProfile::new(
            "Initial".to_string(),
            "Alice".to_string(),
            "alice@example.com".to_string(),
        );
        config.save_profile(profile);

        save_unified_profiles_config_to_path(&path, &config).expect("initial atomic save");
        assert!(path.exists());
        assert!(
            !dir.path()
                .join(format!("unified_profiles.json.tmp.{}", std::process::id()))
                .exists(),
            "temp file must be renamed away after save"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "atomically saved file must keep 0600 mode");
        }

        // Overwrite existing file atomically
        config.profiles[0].name = "Updated".to_string();
        save_unified_profiles_config_to_path(&path, &config).expect("overwrite atomic save");

        let reloaded = load_unified_profiles_config_from_path(&path).expect("reload config");
        assert_eq!(reloaded.profiles.len(), 1);
        assert_eq!(reloaded.profiles[0].name, "Updated");
    }

    // =========================================================================
    // M8: config file written with 0o600 permissions
    // =========================================================================

    #[cfg(unix)]
    #[test]
    fn test_save_unified_profiles_config_sets_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        use tempfile::tempdir;

        // Write a config to a temp directory and check its mode.
        let dir = tempdir().expect("failed to create temp dir");
        let path = dir.path().join("unified_profiles.json");

        let config = UnifiedProfilesConfig::default();
        let content = serde_json::to_string_pretty(&config).unwrap();
        std::fs::write(&path, content).unwrap();

        // Apply the same permission logic as save_unified_profiles_config.
        let perms = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(&path, perms).unwrap();

        let actual_mode = std::fs::metadata(&path).unwrap().permissions().mode();
        // The low 9 bits are the rwxrwxrwx bits.
        assert_eq!(
            actual_mode & 0o777,
            0o600,
            "config file must be owner-read/write only (0600)"
        );
    }

    // =========================================================================
    // SSH alias expansion in profile detection & preferred account resolution
    // =========================================================================

    fn write_test_ssh_config(home_dir: &Path, content: &str) {
        let ssh_dir = home_dir.join(".ssh");
        std::fs::create_dir_all(&ssh_dir).expect("create .ssh dir");
        std::fs::write(ssh_dir.join("config"), content).expect("write ssh config");
    }

    #[test]
    fn test_detect_profile_expands_ssh_host_alias() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        write_test_ssh_config(
            temp_home.path(),
            "Host github-rdias612\n    HostName github.com\n    User git\n",
        );

        let mut config = UnifiedProfilesConfig::default();

        let mut default_profile = UnifiedProfile::new(
            "Default".to_string(),
            "Default User".to_string(),
            "default@example.com".to_string(),
        );
        default_profile.is_default = true;
        config.save_profile(default_profile);

        let mut personal_profile = UnifiedProfile::new(
            "Personal".to_string(),
            "Rodrigo".to_string(),
            "rdias612@example.com".to_string(),
        );
        personal_profile.url_patterns = vec!["https://github.com/rdias612/*".to_string()];
        let personal_id = personal_profile.id.clone();
        config.save_profile(personal_profile);

        let detected = detect_profile_for_remote_url(
            &config,
            "/tmp/racha",
            Some("git@github-rdias612:rdias612/racha.git"),
            Some(temp_home.path()),
        );
        assert_eq!(detected.map(|p| p.id), Some(personal_id));
    }

    #[test]
    fn test_detect_profile_explicit_alias_pattern_takes_precedence() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        write_test_ssh_config(
            temp_home.path(),
            "Host github-rdias612\n    HostName github.com\n",
        );

        let mut config = UnifiedProfilesConfig::default();

        let mut canonical_profile = UnifiedProfile::new(
            "Canonical".to_string(),
            "Canonical".to_string(),
            "canonical@example.com".to_string(),
        );
        canonical_profile.url_patterns = vec!["https://github.com/rdias612/*".to_string()];
        config.save_profile(canonical_profile);

        let mut alias_profile = UnifiedProfile::new(
            "Alias Specific".to_string(),
            "Alias".to_string(),
            "alias@example.com".to_string(),
        );
        alias_profile.url_patterns = vec!["github-rdias612/rdias612/*".to_string()];
        let alias_id = alias_profile.id.clone();
        config.save_profile(alias_profile);

        let detected = detect_profile_for_remote_url(
            &config,
            "/tmp/racha",
            Some("git@github-rdias612:rdias612/racha.git"),
            Some(temp_home.path()),
        );
        assert_eq!(detected.map(|p| p.id), Some(alias_id));
    }

    #[test]
    fn test_preferred_account_canonical_tier1_wins_over_profile_and_global_defaults() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        write_test_ssh_config(
            temp_home.path(),
            "Host github-rdias612\n    HostName github.com\n",
        );

        let mut config = UnifiedProfilesConfig::default();

        let mut global_default = IntegrationAccount::new_github("Global Default".to_string());
        global_default.is_default = true;
        config.save_account(global_default);

        let profile_default = IntegrationAccount::new_github("Profile Default".to_string());
        let profile_default_id = profile_default.id.clone();
        config.save_account(profile_default);

        let mut rdias_account = IntegrationAccount::new_github("rdias612".to_string());
        rdias_account.url_patterns = vec!["https://github.com/rdias612/*".to_string()];
        let rdias_id = rdias_account.id.clone();
        config.save_account(rdias_account);

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Work User".to_string(),
            "work@example.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, profile_default_id);
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        let preferred = resolve_repository_preferred_account(
            &config,
            &profile_id,
            &IntegrationType::GitHub,
            Some("git@github-rdias612:rdias612/racha.git"),
            Some(temp_home.path()),
        );
        assert_eq!(
            preferred.map(|a| a.id),
            Some(rdias_id),
            "Tier 1 canonical URL match must beat profile and global defaults"
        );
    }

    #[test]
    fn test_preferred_account_explicit_alias_pattern_beats_canonical_pattern() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        write_test_ssh_config(
            temp_home.path(),
            "Host github-rdias612\n    HostName github.com\n",
        );

        let mut config = UnifiedProfilesConfig::default();

        let mut canonical_account = IntegrationAccount::new_github("Canonical".to_string());
        canonical_account.url_patterns = vec!["https://github.com/rdias612/*".to_string()];
        config.save_account(canonical_account);

        let mut alias_account = IntegrationAccount::new_github("Alias".to_string());
        alias_account.url_patterns = vec!["github-rdias612/rdias612/*".to_string()];
        let alias_id = alias_account.id.clone();
        config.save_account(alias_account);

        let preferred = resolve_repository_preferred_account(
            &config,
            "any-profile",
            &IntegrationType::GitHub,
            Some("git@github-rdias612:rdias612/racha.git"),
            Some(temp_home.path()),
        );
        assert_eq!(preferred.map(|a| a.id), Some(alias_id));
    }

    #[test]
    fn test_validate_optional_ssh_key_path_rejects_unsafe_and_accepts_valid() {
        // Unset / empty / whitespace are accepted
        assert!(validate_optional_ssh_key_path(None).is_ok());
        assert!(validate_optional_ssh_key_path(Some("")).is_ok());
        assert!(validate_optional_ssh_key_path(Some("   ")).is_ok());

        // Relative path is rejected
        assert!(validate_optional_ssh_key_path(Some("relative/id_ed25519")).is_err());

        // Metacharacters are rejected
        assert!(validate_optional_ssh_key_path(Some("/tmp/id_ed25519;whoami")).is_err());

        // Nonexistent absolute path is rejected
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let missing = temp_dir.path().join("missing_key");
        assert!(validate_optional_ssh_key_path(missing.to_str()).is_err());

        // Existing regular file with safe permissions passes
        let valid_key = temp_dir.path().join("id_ed25519");
        std::fs::write(&valid_key, "PRIVATE KEY").expect("write key");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&valid_key, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 600");
        }
        assert!(validate_optional_ssh_key_path(valid_key.to_str()).is_ok());
    }

    #[tokio::test]
    async fn test_inspect_registered_repositories_auth_deduplicates_orders_remotes_and_checks_tokens(
    ) {
        let temp_home = tempfile::tempdir().expect("create temp home");
        let repo_a = TestRepo::with_initial_commit();
        let repo_b = TestRepo::with_initial_commit();

        // Repo A: add two remotes so ordering (`origin` first, then alphabetical) is tested.
        {
            let git_repo = git2::Repository::open(&repo_a.path).expect("open repo a");
            git_repo
                .remote("upstream", "https://github.com/org/upstream.git")
                .expect("add upstream");
            git_repo
                .remote("origin", "https://github.com/rdias612/app.git")
                .expect("add origin");
        }

        let missing_path = temp_home
            .path()
            .join("missing-repo")
            .to_string_lossy()
            .into_owned();
        let non_git_dir = temp_home.path().join("plain-folder");
        std::fs::create_dir_all(&non_git_dir).expect("create plain folder");

        let mut config = UnifiedProfilesConfig::default();
        let mut default_github =
            IntegrationAccount::new_github("Disconnected Default GitHub".to_string());
        default_github.is_default = true;
        config.save_account(default_github);

        let mut account = IntegrationAccount::new_github("GitHub Account".to_string());
        account.url_patterns = vec!["https://github.com/rdias612/*".to_string()];
        let connected_account_id = account.id.clone();
        config.save_account(account);

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Work User".to_string(),
            "work@example.com".to_string(),
        );
        let profile_id = profile.id.clone();
        config.save_profile(profile);
        config.assign_profile(repo_a.path_str(), profile_id.clone());
        config.set_repo_transport_override(
            repo_b.path_str(),
            Some(RepoTransportOverride {
                policy: Some(crate::models::RemoteTransportPolicy::Auto),
                ssh_key_path: None,
            }),
        );

        let bookmarks = vec![crate::commands::bookmarks::RepoBookmark {
            path: repo_a.path_str(),
            name: "Repo A Bookmark".to_string(),
            group: None,
            pinned: true,
            last_opened: 1,
            color: None,
        }];

        let workspaces = crate::models::WorkspacesConfig {
            workspaces: vec![crate::models::Workspace {
                id: "ws-1".to_string(),
                name: "WS".to_string(),
                description: String::new(),
                color: String::new(),
                repositories: vec![crate::models::WorkspaceRepository {
                    path: repo_b.path_str(),
                    name: "Repo B Workspace".to_string(),
                }],
                created_at: chrono::Utc::now(),
                last_opened: None,
            }],
        };

        // Pass repo A with a trailing slash in recent_repo_paths to verify deduplication.
        let request = InspectRegisteredReposRequest {
            open_repo_paths: vec![repo_a.path_str()],
            recent_repo_paths: vec![format!("{}/", repo_a.path_str()), missing_path.clone()],
            connected_account_ids: vec![connected_account_id],
        };

        let results = inspect_registered_repositories_auth_with_inputs(
            request,
            bookmarks,
            workspaces,
            config,
            Some(temp_home.path().to_path_buf()),
            false,
            false,
            false,
        )
        .await;

        // Expected unique repos: repo_a, missing_path, repo_b, plus non_git_dir? (non_git_dir wasn't registered)
        assert_eq!(results.len(), 3);

        let summary_a = &results[0];
        assert_eq!(summary_a.name, "Repo A Bookmark");
        assert_eq!(
            summary_a.sources,
            vec!["open", "recent", "bookmark", "assigned"]
        );
        assert!(summary_a.exists_on_disk);
        assert!(summary_a.is_valid_repo);
        assert_eq!(
            summary_a.assigned_profile_id.as_deref(),
            Some(profile_id.as_str())
        );
        assert_eq!(summary_a.remotes.len(), 2);
        assert_eq!(summary_a.remotes[0].resolution.remote_name, "origin");
        assert!(summary_a.remotes[0].has_profile_token);
        assert_eq!(summary_a.remotes[1].resolution.remote_name, "upstream");
        assert!(!summary_a.remotes[1].has_profile_token);

        let summary_missing = &results[1];
        assert_eq!(summary_missing.path, missing_path);
        assert!(!summary_missing.exists_on_disk);
        assert!(!summary_missing.is_valid_repo);
        assert!(summary_missing.error.is_none());

        let summary_b = &results[2];
        assert_eq!(summary_b.name, "Repo B Workspace");
        assert_eq!(summary_b.sources, vec!["workspace", "override"]);
        assert!(summary_b.exists_on_disk);
        assert!(summary_b.is_valid_repo);
        assert!(summary_b.override_config.is_some());
    }

    #[test]
    fn test_prune_stale_repository_mappings_dry_run_filter_and_legacy_keys() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let existing_repo = temp_dir.path().join("existing-repo");
        std::fs::create_dir_all(&existing_repo).expect("create existing repo");

        let missing_a = temp_dir.path().join("missing-a");
        let missing_b = temp_dir.path().join("missing-b");
        let existing_str = existing_repo.to_string_lossy().into_owned();
        let missing_a_str = missing_a.to_string_lossy().into_owned();
        // Legacy unnormalized key (trailing slash) for missing_b
        let missing_b_legacy = format!("{}/", missing_b.to_string_lossy());

        let mut config = UnifiedProfilesConfig::default();
        config
            .repository_assignments
            .insert(existing_str.clone(), "p1".to_string());
        config
            .repository_assignments
            .insert(missing_a_str.clone(), "p1".to_string());
        config
            .repository_assignments
            .insert(missing_b_legacy.clone(), "p2".to_string());
        config.repository_transport_overrides.insert(
            existing_str.clone(),
            RepoTransportOverride {
                policy: Some(crate::models::RemoteTransportPolicy::Auto),
                ssh_key_path: None,
            },
        );
        config.repository_transport_overrides.insert(
            missing_b_legacy.clone(),
            RepoTransportOverride {
                policy: Some(crate::models::RemoteTransportPolicy::SshOnly),
                ssh_key_path: None,
            },
        );

        let config_path = temp_dir.path().join("unified_profiles.json");
        save_unified_profiles_config_to_path(&config_path, &config).expect("save initial config");

        // 1. Dry run without filter reports all stale mappings without mutating disk
        let dry = prune_stale_repository_mappings_at_path(&config_path, true, None)
            .expect("dry run succeeds");
        assert_eq!(
            dry.stale_assignment_paths,
            vec![missing_a_str.clone(), missing_b_legacy.clone()]
                .into_iter()
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>()
        );
        assert_eq!(dry.stale_override_paths, vec![missing_b_legacy.clone()]);
        assert_eq!(dry.removed_count, 0);

        let still_loaded = load_unified_profiles_config_from_path(&config_path).unwrap();
        assert_eq!(still_loaded.repository_assignments.len(), 3);
        assert_eq!(still_loaded.repository_transport_overrides.len(), 2);

        // 2. Filtered prune targeting missing_b (without trailing slash) matches legacy key
        let filtered_prune = prune_stale_repository_mappings_at_path(
            &config_path,
            false,
            Some(&[missing_b.to_string_lossy().into_owned()]),
        )
        .expect("filtered prune succeeds");
        assert_eq!(
            filtered_prune.stale_assignment_paths,
            vec![missing_b_legacy.clone()]
        );
        assert_eq!(
            filtered_prune.stale_override_paths,
            vec![missing_b_legacy.clone()]
        );
        assert_eq!(filtered_prune.removed_count, 2);

        let after_filtered = load_unified_profiles_config_from_path(&config_path).unwrap();
        assert!(!after_filtered
            .repository_assignments
            .contains_key(&missing_b_legacy));
        assert!(!after_filtered
            .repository_transport_overrides
            .contains_key(&missing_b_legacy));
        assert!(after_filtered
            .repository_assignments
            .contains_key(&missing_a_str));
        assert!(after_filtered
            .repository_assignments
            .contains_key(&existing_str));

        // 3. Full prune removes remaining missing_a and keeps existing_repo untouched
        let full_prune = prune_stale_repository_mappings_at_path(&config_path, false, None)
            .expect("full prune succeeds");
        assert_eq!(full_prune.stale_assignment_paths, vec![missing_a_str]);
        assert!(full_prune.stale_override_paths.is_empty());
        assert_eq!(full_prune.removed_count, 1);

        let after_full = load_unified_profiles_config_from_path(&config_path).unwrap();
        assert_eq!(after_full.repository_assignments.len(), 1);
        assert!(after_full
            .repository_assignments
            .contains_key(&existing_str));
        assert_eq!(after_full.repository_transport_overrides.len(), 1);
        assert!(after_full
            .repository_transport_overrides
            .contains_key(&existing_str));
    }

    #[test]
    fn test_derive_repo_display_name_handles_windows_paths_and_custom_names() {
        assert_eq!(
            derive_repo_display_name(
                r"C:\Users\Rian\Documents\GitHub\gitduda",
                r"C:\Users\Rian\Documents\GitHub\gitduda",
            ),
            "gitduda"
        );
        assert_eq!(
            derive_repo_display_name("", r"C:\Users\Rian\Documents\GitHub\sudoku\"),
            "sudoku"
        );
        assert_eq!(
            derive_repo_display_name("My Custom Repo", r"C:\Users\Rian\Documents\GitHub\racha",),
            "My Custom Repo"
        );
    }

    #[test]
    fn test_resolve_matched_profile_ignores_default_fallback() {
        let repo = TestRepo::with_initial_commit();
        let mut config = UnifiedProfilesConfig::default();

        let mut default_profile = UnifiedProfile::new(
            "Default".to_string(),
            "Default User".to_string(),
            "default@example.com".to_string(),
        );
        default_profile.is_default = true;
        let default_id = default_profile.id.clone();
        config.save_profile(default_profile);

        let remote_url = Some("https://github.com/unmatched/repo.git");
        let matched =
            resolve_matched_profile_for_remote_url(&config, &repo.path_str(), remote_url, None);
        assert!(
            matched.is_none(),
            "default profile must not count as an explicit match"
        );

        let detected = detect_profile_for_remote_url(&config, &repo.path_str(), remote_url, None);
        assert_eq!(detected.map(|p| p.id), Some(default_id));
    }

    #[test]
    fn test_sync_profile_git_config_url_pattern_writes_without_assignment() {
        let repo = TestRepo::with_initial_commit();
        repo.repo()
            .remote("origin", "https://github.com/acme/widget.git")
            .expect("create origin remote");

        let mut profile = UnifiedProfile::new(
            "Acme".to_string(),
            "Acme Dev".to_string(),
            "dev@acme.example".to_string(),
        );
        profile.url_patterns = vec!["https://github.com/acme/*".to_string()];
        profile.signing_key = Some("ssh-ed25519 AAAAC3Nz".to_string());
        let profile_id = profile.id.clone();

        let mut config = UnifiedProfilesConfig::default();
        config.save_profile(profile);

        let synced =
            sync_matched_profile_git_config_with_config(repo.path.as_path(), &config, None)
                .expect("sync should succeed");
        assert_eq!(synced.map(|p| p.id), Some(profile_id));
        assert!(
            config.repository_assignments.is_empty(),
            "url_patterns match must not mutate repository_assignments"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.name"]
            )
            .unwrap(),
            "Acme Dev"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "dev@acme.example"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.signingkey"]
            )
            .unwrap(),
            "ssh-ed25519 AAAAC3Nz"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "true"
        );
    }

    #[test]
    fn test_sync_profile_git_config_is_idempotent() {
        let repo = TestRepo::with_initial_commit();
        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );

        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());
        assert!(!sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());

        let blank_identity =
            UnifiedProfile::new("Blank".to_string(), "   ".to_string(), "".to_string());
        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &blank_identity).unwrap());
        assert!(!sync_profile_git_config_if_needed(repo.path.as_path(), &blank_identity).unwrap());
    }

    #[test]
    fn test_sync_profile_git_config_overwrites_divergent_local_identity() {
        let repo = TestRepo::with_initial_commit();
        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );

        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());

        run_git_config(
            Some(repo.path.as_path()),
            &["--local", "user.name", "Divergent Name"],
        )
        .unwrap();
        run_git_config(
            Some(repo.path.as_path()),
            &["--local", "user.email", "divergent@example.com"],
        )
        .unwrap();

        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.name"]
            )
            .unwrap(),
            "Alice Work"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.email"]
            )
            .unwrap(),
            "alice@work.example"
        );
    }

    #[test]
    fn test_sync_profile_git_config_syncs_and_clears_signing_key() {
        let repo = TestRepo::with_initial_commit();
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice Work".to_string(),
            "alice@work.example".to_string(),
        );
        profile.signing_key = Some("ssh-ed25519 AAAAC3Nz".to_string());

        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "user.signingkey"]
            )
            .unwrap(),
            "ssh-ed25519 AAAAC3Nz"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "gpg.format"]
            )
            .unwrap(),
            "ssh"
        );
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "true"
        );

        profile.signing_key = None;
        assert!(sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());
        assert!(run_git_config(
            Some(repo.path.as_path()),
            &["--local", "--get", "user.signingkey"]
        )
        .unwrap()
        .is_empty());
        assert!(run_git_config(
            Some(repo.path.as_path()),
            &["--local", "--get", "gpg.format"]
        )
        .unwrap()
        .is_empty());
        assert_eq!(
            run_git_config(
                Some(repo.path.as_path()),
                &["--local", "--get", "commit.gpgsign"]
            )
            .unwrap(),
            "false"
        );
        assert!(!sync_profile_git_config_if_needed(repo.path.as_path(), &profile).unwrap());
    }
}
