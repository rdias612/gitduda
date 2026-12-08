//! Unified profile models - combines git identity with global integration accounts
//!
//! Architecture (v3):
//! - Profiles contain git identity (name, email, signing key) + default account preferences
//! - Integration accounts are GLOBAL - available to all profiles, not owned by profiles
//! - Repository assignments map repos to profiles (for git identity)
//! - Any account can be used regardless of active profile
//!
//! This replaces the separate GitProfile and IntegrationAccount systems.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

// Re-use the integration types from the existing module
pub use super::integration_accounts::{CachedUser, IntegrationConfig, IntegrationType};

/// Current version of the unified profiles config format
/// v3: Global accounts (accounts no longer nested in profiles)
pub const UNIFIED_PROFILES_CONFIG_VERSION: u32 = 3;

/// Default profile colors for UI display
pub const PROFILE_COLORS: &[&str] = &[
    "#3b82f6", // blue
    "#10b981", // green
    "#f59e0b", // amber
    "#ef4444", // red
    "#8b5cf6", // purple
    "#ec4899", // pink
    "#06b6d4", // cyan
    "#f97316", // orange
];

// =============================================================================
// Global Integration Account (v3)
// =============================================================================

/// Global integration account (v3)
///
/// Accounts are now global - not owned by profiles. Any account can be used
/// regardless of which profile is active. Profiles only reference accounts
/// via their default_accounts preferences.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationAccount {
    /// Unique identifier (UUID)
    pub id: String,
    /// Display name (e.g., "Work GitHub", "GitHub Enterprise SSO")
    pub name: String,
    /// Integration type
    pub integration_type: IntegrationType,
    /// Integration-specific configuration
    pub config: IntegrationConfig,
    /// Optional color for UI display
    pub color: Option<String>,
    /// Cached user info (updated on connection check)
    pub cached_user: Option<CachedUser>,
    /// URL patterns for auto-detection (e.g., "github.com/mycompany/*")
    pub url_patterns: Vec<String>,
    /// Whether this is the default account for this integration type globally
    pub is_default: bool,
}

impl IntegrationAccount {
    /// Create a new GitHub account
    pub fn new_github(name: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::GitHub,
            config: IntegrationConfig::GitHub,
            color: None,
            cached_user: None,
            url_patterns: Vec::new(),
            is_default: false,
        }
    }

    /// Create a new GitLab account
    pub fn new_gitlab(name: String, instance_url: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::GitLab,
            config: IntegrationConfig::GitLab { instance_url },
            color: None,
            cached_user: None,
            url_patterns: Vec::new(),
            is_default: false,
        }
    }

    /// Create a new Azure DevOps account
    pub fn new_azure_devops(name: String, organization: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::AzureDevOps,
            config: IntegrationConfig::AzureDevOps { organization },
            color: None,
            cached_user: None,
            url_patterns: Vec::new(),
            is_default: false,
        }
    }

    /// Create a new Bitbucket account
    pub fn new_bitbucket(name: String, workspace: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::Bitbucket,
            config: IntegrationConfig::Bitbucket { workspace },
            color: None,
            cached_user: None,
            url_patterns: Vec::new(),
            is_default: false,
        }
    }

    /// Update cached user info
    pub fn update_cached_user(&mut self, user: CachedUser) {
        self.cached_user = Some(user);
    }

    /// Clear cached user info
    pub fn clear_cached_user(&mut self) {
        self.cached_user = None;
    }
}

// =============================================================================
// Deprecated V2 Types (for migration only)
// =============================================================================

/// Integration account linked to a unified profile (v2 format)
///
/// Unlike standalone IntegrationAccount, this doesn't have its own URL patterns -
/// it inherits the profile's patterns for auto-detection.
#[allow(deprecated)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileIntegrationAccount {
    /// Unique identifier (UUID)
    pub id: String,
    /// Display name (e.g., "Work GitHub", "GitHub Enterprise SSO")
    pub name: String,
    /// Integration type
    pub integration_type: IntegrationType,
    /// Integration-specific configuration
    pub config: IntegrationConfig,
    /// Optional color for UI display (inherits from profile if null)
    pub color: Option<String>,
    /// Cached user info (updated on connection check)
    pub cached_user: Option<CachedUser>,
    /// Whether this is the default account for this integration type within the profile
    pub is_default_for_type: bool,
}

impl ProfileIntegrationAccount {
    /// Create a new GitHub account
    pub fn new_github(name: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::GitHub,
            config: IntegrationConfig::GitHub,
            color: None,
            cached_user: None,
            is_default_for_type: false,
        }
    }

    /// Create a new GitLab account
    pub fn new_gitlab(name: String, instance_url: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::GitLab,
            config: IntegrationConfig::GitLab { instance_url },
            color: None,
            cached_user: None,
            is_default_for_type: false,
        }
    }

    /// Create a new Azure DevOps account
    pub fn new_azure_devops(name: String, organization: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::AzureDevOps,
            config: IntegrationConfig::AzureDevOps { organization },
            color: None,
            cached_user: None,
            is_default_for_type: false,
        }
    }

    /// Create a new Bitbucket account
    pub fn new_bitbucket(name: String, workspace: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            integration_type: IntegrationType::Bitbucket,
            config: IntegrationConfig::Bitbucket { workspace },
            color: None,
            cached_user: None,
            is_default_for_type: false,
        }
    }

    /// Update cached user info
    pub fn update_cached_user(&mut self, user: CachedUser) {
        self.cached_user = Some(user);
    }

    /// Clear cached user info
    pub fn clear_cached_user(&mut self) {
        self.cached_user = None;
    }
}

// =============================================================================
// Transport Policy & SSH Key Override Types
// =============================================================================

/// Explicit transport policy for Git remote operations
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteTransportPolicy {
    #[default]
    Auto,
    SshOnly,
    HttpsProfile,
}

/// Per-repository override for transport policy and SSH key
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoTransportOverride {
    /// Explicit transport policy (`None` = inherit from Profile; `Some(Auto)` = explicit override to `Auto`)
    #[serde(default)]
    pub policy: Option<RemoteTransportPolicy>,
    /// Explicit SSH private key path for this repository
    #[serde(default)]
    pub ssh_key_path: Option<String>,
}

/// References to an SSH key across unified profiles and repository overrides
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKeyUsage {
    pub profiles: Vec<String>,
    pub repositories: Vec<String>,
}

// =============================================================================
// Unified Profile (v3)
// =============================================================================

/// Unified profile containing git identity and default account preferences (v3)
///
/// A profile represents a git identity context (e.g., "Work", "Personal").
/// Accounts are now global - profiles only store preferences for which account
/// to use as default for each integration type.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProfile {
    /// Unique identifier
    pub id: String,
    /// Display name (e.g., "Work", "Personal", "Open Source")
    pub name: String,

    // Git Identity
    /// Git user.name value
    pub git_name: String,
    /// Git user.email value
    pub git_email: String,
    /// Optional GPG signing key ID
    pub signing_key: Option<String>,

    // Profile Settings
    /// URL patterns for auto-detection (e.g., "github.com/mycompany/*")
    pub url_patterns: Vec<String>,
    /// Whether this is the default profile
    pub is_default: bool,
    /// Color for UI display
    pub color: String,

    // Default Account Preferences (v3)
    /// Default account ID for each integration type (optional per type)
    #[serde(default)]
    pub default_accounts: HashMap<IntegrationType, String>,

    // Transport & SSH Preferences (retrocompatible v3 extension)
    /// Optional SSH private key path for this profile
    #[serde(default)]
    pub ssh_key_path: Option<String>,
    /// Optional SSH host alias (retained in schema for Issue #41)
    #[serde(default)]
    pub ssh_host_alias: Option<String>,
    /// Default transport policy for repositories using this profile
    #[serde(default)]
    pub default_transport_mode: Option<RemoteTransportPolicy>,
}

/// Unified profile with embedded accounts (v2 format)
///
/// A profile represents a complete "context" (e.g., "Work", "Personal") that includes
/// both the git identity and all associated platform accounts.
#[allow(deprecated)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProfileV2 {
    /// Unique identifier
    pub id: String,
    /// Display name (e.g., "Work", "Personal", "Open Source")
    pub name: String,

    // Git Identity
    /// Git user.name value
    pub git_name: String,
    /// Git user.email value
    pub git_email: String,
    /// Optional GPG signing key ID
    pub signing_key: Option<String>,

    // Profile Settings
    /// URL patterns for auto-detection (e.g., "github.com/mycompany/*")
    pub url_patterns: Vec<String>,
    /// Whether this is the default profile
    pub is_default: bool,
    /// Color for UI display
    pub color: String,

    // Linked Integration Accounts (v2)
    /// Integration accounts associated with this profile
    pub integration_accounts: Vec<ProfileIntegrationAccount>,
}

impl UnifiedProfile {
    /// Create a new unified profile (v3)
    pub fn new(name: String, git_name: String, git_email: String) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            git_name,
            git_email,
            signing_key: None,
            url_patterns: Vec::new(),
            is_default: false,
            color: PROFILE_COLORS[0].to_string(),
            default_accounts: HashMap::new(),
            ssh_key_path: None,
            ssh_host_alias: None,
            default_transport_mode: None,
        }
    }

    /// Check if this profile matches a remote URL
    pub fn matches_url(&self, url: &str) -> bool {
        self.url_patterns
            .iter()
            .any(|pattern| url_matches_pattern(url, pattern))
    }

    /// Get the default account ID for a specific integration type
    pub fn get_default_account_id(&self, integration_type: &IntegrationType) -> Option<&String> {
        self.default_accounts.get(integration_type)
    }

    /// Set the default account for a specific integration type
    pub fn set_default_account(&mut self, integration_type: IntegrationType, account_id: String) {
        self.default_accounts.insert(integration_type, account_id);
    }

    /// Remove the default account for a specific integration type
    pub fn remove_default_account(&mut self, integration_type: &IntegrationType) {
        self.default_accounts.remove(integration_type);
    }
}

#[allow(deprecated)]
impl UnifiedProfileV2 {
    /// Check if this profile matches a remote URL
    pub fn matches_url(&self, url: &str) -> bool {
        self.url_patterns
            .iter()
            .any(|pattern| url_matches_pattern(url, pattern))
    }

    /// Get the default account for a specific integration type
    pub fn get_default_account(
        &self,
        integration_type: &IntegrationType,
    ) -> Option<&ProfileIntegrationAccount> {
        self.integration_accounts
            .iter()
            .find(|a| &a.integration_type == integration_type && a.is_default_for_type)
            .or_else(|| {
                self.integration_accounts
                    .iter()
                    .find(|a| &a.integration_type == integration_type)
            })
    }

    /// Convert v2 profile to v3 profile (accounts are extracted separately)
    pub fn to_v3(&self) -> UnifiedProfile {
        let mut default_accounts = HashMap::new();
        for account in &self.integration_accounts {
            if account.is_default_for_type {
                default_accounts.insert(account.integration_type.clone(), account.id.clone());
            }
        }
        // If no default was set, use the first account of each type
        for account in &self.integration_accounts {
            default_accounts
                .entry(account.integration_type.clone())
                .or_insert_with(|| account.id.clone());
        }

        UnifiedProfile {
            id: self.id.clone(),
            name: self.name.clone(),
            git_name: self.git_name.clone(),
            git_email: self.git_email.clone(),
            signing_key: self.signing_key.clone(),
            url_patterns: self.url_patterns.clone(),
            is_default: self.is_default,
            color: self.color.clone(),
            default_accounts,
            ssh_key_path: None,
            ssh_host_alias: None,
            default_transport_mode: None,
        }
    }

    /// Extract accounts from v2 profile as global IntegrationAccounts.
    ///
    /// V8: url_patterns are copied from the owning v2 profile so that
    /// account-level auto-detection survives the migration (both the
    /// `UnifiedProfilesConfigV2::to_v3` migration path and the
    /// command-level `execute_unified_profiles_migration` path carry
    /// `url_patterns` from the legacy account — for v2 profiles the
    /// per-account patterns are the profile's own patterns, since
    /// `ProfileIntegrationAccount` never had its own).
    pub fn extract_accounts(&self) -> Vec<IntegrationAccount> {
        self.integration_accounts
            .iter()
            .map(|a| IntegrationAccount {
                id: a.id.clone(),
                name: a.name.clone(),
                integration_type: a.integration_type.clone(),
                config: a.config.clone(),
                color: a.color.clone(),
                cached_user: a.cached_user.clone(),
                // V8: inherit the owning profile's url_patterns so that
                // auto-detection works the same regardless of migration path.
                url_patterns: self.url_patterns.clone(),
                is_default: a.is_default_for_type,
            })
            .collect()
    }
}

// =============================================================================
// Configuration Types (v3)
// =============================================================================

/// Configuration for storing unified profiles and global accounts (v3)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProfilesConfig {
    /// Version number for migration support (currently 3)
    pub version: u32,
    /// All saved profiles
    pub profiles: Vec<UnifiedProfile>,
    /// Global integration accounts (available to all profiles)
    #[serde(default)]
    pub accounts: Vec<IntegrationAccount>,
    /// Repository to profile assignments (repo path -> profile id)
    pub repository_assignments: HashMap<String, String>,
    /// Per-repository transport policy and SSH key overrides (repo path -> override)
    #[serde(default)]
    pub repository_transport_overrides: HashMap<String, RepoTransportOverride>,
}

/// Configuration for storing unified profiles (v2 format - for migration)
#[allow(deprecated)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProfilesConfigV2 {
    /// Version number
    pub version: u32,
    /// All saved profiles (with embedded accounts)
    pub profiles: Vec<UnifiedProfileV2>,
    /// Repository to profile assignments (repo path -> profile id)
    pub repository_assignments: HashMap<String, String>,
}

impl Default for UnifiedProfilesConfig {
    fn default() -> Self {
        Self {
            version: UNIFIED_PROFILES_CONFIG_VERSION,
            profiles: Vec::new(),
            accounts: Vec::new(),
            repository_assignments: HashMap::new(),
            repository_transport_overrides: HashMap::new(),
        }
    }
}

impl UnifiedProfilesConfig {
    // =========================================================================
    // Profile Methods
    // =========================================================================

    /// Get a profile by ID
    pub fn get_profile(&self, profile_id: &str) -> Option<&UnifiedProfile> {
        self.profiles.iter().find(|p| p.id == profile_id)
    }

    /// Get a mutable profile by ID
    pub fn get_profile_mut(&mut self, profile_id: &str) -> Option<&mut UnifiedProfile> {
        self.profiles.iter_mut().find(|p| p.id == profile_id)
    }

    /// Get the default profile
    pub fn get_default_profile(&self) -> Option<&UnifiedProfile> {
        self.profiles.iter().find(|p| p.is_default)
    }

    /// Add or update a profile
    pub fn save_profile(&mut self, profile: UnifiedProfile) {
        // If this profile is being set as default, unset other defaults
        if profile.is_default {
            for existing in &mut self.profiles {
                if existing.id != profile.id {
                    existing.is_default = false;
                }
            }
        }

        // Update existing or add new
        if let Some(existing) = self.profiles.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            self.profiles.push(profile);
        }
    }

    /// Delete a profile
    pub fn delete_profile(&mut self, profile_id: &str) {
        self.profiles.retain(|p| p.id != profile_id);
        // Also remove any repository assignments for this profile
        self.repository_assignments.retain(|_, v| v != profile_id);
    }

    /// Find matching profile for a repository URL
    pub fn find_matching_profile(&self, url: &str) -> Option<&UnifiedProfile> {
        self.profiles.iter().find(|p| p.matches_url(url))
    }

    /// Get the profile assigned to a repository
    pub fn get_assigned_profile(&self, repo_path: &str) -> Option<&UnifiedProfile> {
        let key = normalize_repo_path_key(repo_path);
        self.repository_assignments
            .get(&key)
            .or_else(|| {
                self.repository_assignments
                    .iter()
                    .find(|(k, _)| normalize_repo_path_key(k) == key)
                    .map(|(_, v)| v)
            })
            .and_then(|profile_id| self.get_profile(profile_id))
    }

    /// Assign a profile to a repository
    pub fn assign_profile(&mut self, repo_path: String, profile_id: String) {
        let key = normalize_repo_path_key(&repo_path);
        self.repository_assignments
            .retain(|k, _| normalize_repo_path_key(k) != key);
        self.repository_assignments.insert(key, profile_id);
    }

    /// Remove profile assignment from a repository
    pub fn unassign_profile(&mut self, repo_path: &str) {
        let key = normalize_repo_path_key(repo_path);
        self.repository_assignments
            .retain(|k, _| normalize_repo_path_key(k) != key);
    }

    // =========================================================================
    // Repository Transport Override & SSH Key Usage Methods
    // =========================================================================

    /// Get the transport override configured for a repository
    pub fn get_repo_transport_override(&self, repo_path: &str) -> Option<&RepoTransportOverride> {
        let key = normalize_repo_path_key(repo_path);
        self.repository_transport_overrides.get(&key).or_else(|| {
            self.repository_transport_overrides
                .iter()
                .find(|(k, _)| normalize_repo_path_key(k) == key)
                .map(|(_, v)| v)
        })
    }

    /// Set or clear the transport override for a repository.
    ///
    /// Empty or whitespace-only `ssh_key_path` strings are normalized to `None`.
    /// The entry is removed from the map only when `override_cfg` is `None` or
    /// both `policy` and `ssh_key_path` are `None` (preserving `policy: Some(Auto)`
    /// so repositories can explicitly override `SshOnly`/`HttpsProfile` on the profile).
    pub fn set_repo_transport_override(
        &mut self,
        repo_path: String,
        override_cfg: Option<RepoTransportOverride>,
    ) {
        let key = normalize_repo_path_key(&repo_path);
        self.repository_transport_overrides
            .retain(|k, _| normalize_repo_path_key(k) != key);

        let Some(mut cfg) = override_cfg else {
            return;
        };

        cfg.ssh_key_path = non_empty_trimmed(cfg.ssh_key_path.as_deref());

        if cfg.policy.is_some() || cfg.ssh_key_path.is_some() {
            self.repository_transport_overrides.insert(key, cfg);
        }
    }

    /// Remove any transport override for a repository
    pub fn clear_repo_transport_override(&mut self, repo_path: &str) -> bool {
        let key = normalize_repo_path_key(repo_path);
        let before = self.repository_transport_overrides.len();
        self.repository_transport_overrides
            .retain(|k, _| normalize_repo_path_key(k) != key);
        self.repository_transport_overrides.len() < before
    }

    /// Resolve effective `(RemoteTransportPolicy, Option<ssh_key_path>)` for a repository.
    ///
    /// Precedence: repository override > effective profile > `RemoteTransportPolicy::Auto`.
    pub fn resolve_effective_transport(
        &self,
        repo_path: Option<&str>,
        remote_url: Option<&str>,
    ) -> (RemoteTransportPolicy, Option<String>) {
        let profile = repo_path
            .and_then(|p| self.get_assigned_profile(p))
            .or_else(|| remote_url.and_then(|u| self.find_matching_profile(u)))
            .or_else(|| self.get_default_profile());

        let override_cfg = repo_path.and_then(|p| self.get_repo_transport_override(p));

        let policy = override_cfg
            .and_then(|o| o.policy)
            .or_else(|| profile.and_then(|p| p.default_transport_mode))
            .unwrap_or(RemoteTransportPolicy::Auto);

        let ssh_key_path = override_cfg
            .and_then(|o| non_empty_trimmed(o.ssh_key_path.as_deref()))
            .or_else(|| profile.and_then(|p| non_empty_trimmed(p.ssh_key_path.as_deref())));

        (policy, ssh_key_path)
    }

    /// Find all profiles and repository overrides referencing `key_path`.
    pub fn find_ssh_key_usage(&self, key_path: &Path) -> SshKeyUsage {
        self.find_ssh_key_usage_with_home(key_path, dirs::home_dir().as_deref())
    }

    /// Testable variant of [`Self::find_ssh_key_usage`] accepting an explicit `home_dir`.
    pub(crate) fn find_ssh_key_usage_with_home(
        &self,
        key_path: &Path,
        home_dir: Option<&Path>,
    ) -> SshKeyUsage {
        let target = normalize_key_path_with_home(&key_path.to_string_lossy(), home_dir);
        if target.is_empty() {
            return SshKeyUsage::default();
        }

        let mut profiles = Vec::new();
        for profile in &self.profiles {
            if let Some(ref p) = profile.ssh_key_path {
                if !p.trim().is_empty() && normalize_key_path_with_home(p, home_dir) == target {
                    profiles.push(profile.name.clone());
                }
            }
        }

        let mut repositories = Vec::new();
        for (repo_path, override_cfg) in &self.repository_transport_overrides {
            if let Some(ref p) = override_cfg.ssh_key_path {
                if !p.trim().is_empty() && normalize_key_path_with_home(p, home_dir) == target {
                    repositories.push(repo_path.clone());
                }
            }
        }

        profiles.sort();
        repositories.sort();

        SshKeyUsage {
            profiles,
            repositories,
        }
    }

    /// Clear all `ssh_key_path` references to `key_path` from profiles and
    /// repository transport overrides (removing empty overrides).
    pub fn clear_ssh_key_references(&mut self, key_path: &Path) -> bool {
        self.clear_ssh_key_references_with_home(key_path, dirs::home_dir().as_deref())
    }

    /// Testable variant of [`Self::clear_ssh_key_references`] accepting an explicit `home_dir`.
    pub(crate) fn clear_ssh_key_references_with_home(
        &mut self,
        key_path: &Path,
        home_dir: Option<&Path>,
    ) -> bool {
        let target = normalize_key_path_with_home(&key_path.to_string_lossy(), home_dir);
        if target.is_empty() {
            return false;
        }

        let mut changed = false;

        for profile in &mut self.profiles {
            let matches = profile.ssh_key_path.as_deref().is_some_and(|p| {
                !p.trim().is_empty() && normalize_key_path_with_home(p, home_dir) == target
            });
            if matches {
                profile.ssh_key_path = None;
                changed = true;
            }
        }

        self.repository_transport_overrides
            .retain(|_, override_cfg| {
                let matches = override_cfg.ssh_key_path.as_deref().is_some_and(|p| {
                    !p.trim().is_empty() && normalize_key_path_with_home(p, home_dir) == target
                });
                if matches {
                    override_cfg.ssh_key_path = None;
                    changed = true;
                    override_cfg.policy.is_some()
                } else {
                    true
                }
            });

        changed
    }

    // =========================================================================
    // Global Account Methods (v3)
    // =========================================================================

    /// Get a global account by ID
    pub fn get_account(&self, account_id: &str) -> Option<&IntegrationAccount> {
        self.accounts.iter().find(|a| a.id == account_id)
    }

    /// Get a mutable global account by ID
    pub fn get_account_mut(&mut self, account_id: &str) -> Option<&mut IntegrationAccount> {
        self.accounts.iter_mut().find(|a| a.id == account_id)
    }

    /// Get all accounts of a specific type
    pub fn get_accounts_by_type(
        &self,
        integration_type: &IntegrationType,
    ) -> Vec<&IntegrationAccount> {
        self.accounts
            .iter()
            .filter(|a| &a.integration_type == integration_type)
            .collect()
    }

    /// Get the default global account for a specific type
    pub fn get_default_account(
        &self,
        integration_type: &IntegrationType,
    ) -> Option<&IntegrationAccount> {
        self.accounts
            .iter()
            .find(|a| &a.integration_type == integration_type && a.is_default)
            .or_else(|| {
                // Fall back to first account of this type
                self.accounts
                    .iter()
                    .find(|a| &a.integration_type == integration_type)
            })
    }

    /// Add or update a global account
    pub fn save_account(&mut self, account: IntegrationAccount) {
        // If this account is being set as default, unset other defaults of same type
        if account.is_default {
            for existing in &mut self.accounts {
                if existing.integration_type == account.integration_type
                    && existing.id != account.id
                {
                    existing.is_default = false;
                }
            }
        }

        // Update existing or add new
        if let Some(existing) = self.accounts.iter_mut().find(|a| a.id == account.id) {
            *existing = account;
        } else {
            self.accounts.push(account);
        }
    }

    /// Delete a global account
    pub fn delete_account(&mut self, account_id: &str) {
        self.accounts.retain(|a| a.id != account_id);
        // Also remove from any profile's default_accounts
        for profile in &mut self.profiles {
            profile.default_accounts.retain(|_, v| v != account_id);
        }
    }

    /// Set the default global account for a specific type
    pub fn set_default_account(&mut self, integration_type: &IntegrationType, account_id: &str) {
        for account in &mut self.accounts {
            if &account.integration_type == integration_type {
                account.is_default = account.id == account_id;
            }
        }
    }

    /// Get the profile's preferred account for a specific integration type.
    ///
    /// Precedence (V3 — explicit and safe):
    /// 1. Profile-level explicit default: the account stored in
    ///    `profile.default_accounts[integration_type]`.  If that account ID
    ///    still exists in the global pool, it is returned immediately.
    /// 2. Global `is_default` fallback: the global account whose `is_default`
    ///    flag is set for the requested type (via
    ///    [`set_default_account`][Self::set_default_account]).  Use
    ///    [`clear_profile_default_account`][Self::clear_profile_default_account]
    ///    to remove a profile-level preference so that a profile reverts to
    ///    this fallback.
    ///
    /// Returns `None` when there are no accounts of the requested type at all.
    pub fn get_profile_preferred_account(
        &self,
        profile_id: &str,
        integration_type: &IntegrationType,
    ) -> Option<&IntegrationAccount> {
        if let Some(profile) = self.get_profile(profile_id) {
            if let Some(account_id) = profile.get_default_account_id(integration_type) {
                if let Some(account) = self.get_account(account_id) {
                    return Some(account);
                }
            }
        }
        // Fall back to global default
        self.get_default_account(integration_type)
    }

    /// Find the first global account of `integration_type` whose `url_patterns`
    /// match `url`.
    pub fn find_account_by_url_pattern(
        &self,
        integration_type: &IntegrationType,
        url: &str,
    ) -> Option<&IntegrationAccount> {
        self.accounts.iter().find(|a| {
            &a.integration_type == integration_type
                && a.url_patterns
                    .iter()
                    .any(|pattern| url_matches_pattern(url, pattern))
        })
    }

    /// Resolve the preferred account for a given repository.
    ///
    /// This extends [`get_profile_preferred_account`][Self::get_profile_preferred_account]
    /// with repo-specific awareness via account-level `url_patterns`.
    ///
    /// Precedence (V3 — repo-aware, most-specific first):
    /// 1. **Account URL-pattern match** — an account of the requested
    ///    `integration_type` whose `url_patterns` MATCH `repo_url` (using
    ///    [`url_matches_pattern`]). This is the most repo-specific signal and
    ///    wins over everything else. When `repo_url` is `None` this tier is
    ///    skipped.
    /// 2. **Profile explicit default** — the account stored in
    ///    `profile.default_accounts[integration_type]` (if it still exists).
    /// 3. **Global default** — the global `is_default` account for the type
    ///    (or the first account of that type as a final fallback).
    ///
    /// Returns `None` when there are no accounts of the requested type at all.
    pub fn get_repository_preferred_account(
        &self,
        profile_id: &str,
        integration_type: &IntegrationType,
        repo_url: Option<&str>,
    ) -> Option<&IntegrationAccount> {
        // Tier 1: account whose url_patterns match the repo URL (most specific).
        if let Some(url) = repo_url {
            if let Some(account) = self.find_account_by_url_pattern(integration_type, url) {
                return Some(account);
            }
        }

        // Tiers 2 & 3: profile explicit default, then global default.
        self.get_profile_preferred_account(profile_id, integration_type)
    }

    /// Clear the per-profile explicit default account for an integration type.
    ///
    /// After calling this the profile no longer has a local preference and
    /// [`get_profile_preferred_account`][Self::get_profile_preferred_account]
    /// will fall back to the global `is_default` account for the type.
    ///
    /// Returns `true` when a preference was present and removed, `false` when
    /// the profile had no preference for the given type (or did not exist).
    ///
    /// Note: a corresponding Tauri command `clear_profile_default_account`
    /// should be registered in `lib.rs` for the UI to consume this.  That
    /// registration is intentionally left to the caller because it requires
    /// editing `lib.rs` which is out of scope here.
    pub fn clear_profile_default_account(
        &mut self,
        profile_id: &str,
        integration_type: &IntegrationType,
    ) -> bool {
        if let Some(profile) = self.get_profile_mut(profile_id) {
            let had_entry = profile.default_accounts.contains_key(integration_type);
            profile.default_accounts.remove(integration_type);
            had_entry
        } else {
            false
        }
    }

    /// Get count of accounts by type
    pub fn account_count_by_type(&self) -> HashMap<IntegrationType, usize> {
        let mut counts = HashMap::new();
        for account in &self.accounts {
            *counts.entry(account.integration_type.clone()).or_insert(0) += 1;
        }
        counts
    }
}

#[allow(deprecated)]
impl UnifiedProfilesConfigV2 {
    /// Migrate v2 config to v3
    pub fn to_v3(&self) -> UnifiedProfilesConfig {
        let mut accounts = Vec::new();
        let mut profiles = Vec::new();

        // Extract all accounts from profiles
        for v2_profile in &self.profiles {
            // Convert profile to v3
            profiles.push(v2_profile.to_v3());

            // Extract accounts
            for account in v2_profile.extract_accounts() {
                // Only add if not already present (by ID)
                if !accounts
                    .iter()
                    .any(|a: &IntegrationAccount| a.id == account.id)
                {
                    accounts.push(account);
                }
            }
        }

        UnifiedProfilesConfig {
            version: UNIFIED_PROFILES_CONFIG_VERSION,
            profiles,
            accounts,
            repository_assignments: self.repository_assignments.clone(),
            repository_transport_overrides: HashMap::new(),
        }
    }
}

fn non_empty_trimmed(opt: Option<&str>) -> Option<String> {
    opt.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Normalize a repository path into a canonical map key for
/// `repository_assignments` and `repository_transport_overrides`.
///
/// - Uses best-effort `std::fs::canonicalize` (stripping Windows `\\?\` verbatim
///   prefixes) with lexical fallback when the path does not exist on disk.
/// - Normalizes `\` separators to `/`, collapses duplicate slashes (preserving
///   UNC `//server/share` prefixes), and drops trailing slashes while keeping
///   roots (`/` and `C:/`).
/// - Applies ASCII case-folding for Windows-shaped paths (`^[a-zA-Z]:/` or `^//`).
pub(crate) fn normalize_repo_path_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let candidate = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| trimmed.to_string());

    normalize_repo_path_lexical(&candidate)
}

fn normalize_repo_path_lexical(raw: &str) -> String {
    let mut normalized = raw.trim().replace('\\', "/");

    if let Some(rest) = normalized.strip_prefix("//?/") {
        if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC/") {
            normalized = format!("//{}", &rest[4..]);
        } else {
            let bytes = rest.as_bytes();
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                normalized = rest.to_string();
            }
        }
    }

    let is_unc =
        normalized.starts_with("//") && normalized.as_bytes().get(2).is_some_and(|&b| b != b'/');
    let body = if is_unc {
        normalized.trim_start_matches('/')
    } else {
        normalized.as_str()
    };

    let mut collapsed = String::with_capacity(normalized.len());
    if is_unc {
        collapsed.push_str("//");
    }
    let mut prev_slash = false;
    for ch in body.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }

    let stripped = if collapsed == "/" {
        collapsed
    } else {
        let trimmed_end = collapsed.trim_end_matches('/');
        let bytes = trimmed_end.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            if collapsed.len() > 2 {
                format!("{}/", trimmed_end)
            } else {
                trimmed_end.to_string()
            }
        } else if trimmed_end.is_empty() {
            "/".to_string()
        } else {
            trimmed_end.to_string()
        }
    };

    let bytes = stripped.as_bytes();
    let is_windows_path = (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'/')
        || stripped.starts_with("//");

    if is_windows_path {
        stripped.to_ascii_lowercase()
    } else {
        stripped
    }
}

fn expand_tilde_str(raw: &str, home_dir: Option<&Path>) -> String {
    let trimmed = raw.trim();
    if let Some(home) = home_dir {
        if trimmed == "~" {
            return home.to_string_lossy().into_owned();
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

fn normalize_key_path_with_home(raw: &str, home_dir: Option<&Path>) -> String {
    let expanded = expand_tilde_str(raw, home_dir);
    if expanded.is_empty() {
        return String::new();
    }

    let mut normalized = expanded.replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/'
        {
            normalized = rest.to_string();
        }
    }

    let has_leading_slash = normalized.starts_with('/');
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .collect();

    let joined = if has_leading_slash {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    };

    #[cfg(windows)]
    let joined = joined.to_ascii_lowercase();

    joined
}

/// Check if a URL matches a glob-like pattern
pub fn url_matches_pattern(url: &str, pattern: &str) -> bool {
    // Normalize URL: remove protocol and trailing slashes
    let normalized_url = url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("git@")
        .replace(':', "/")
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .to_lowercase();

    let normalized_pattern = pattern
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_lowercase();

    // Handle wildcard patterns
    if normalized_pattern.ends_with("/*") {
        let prefix = normalized_pattern.trim_end_matches("/*");
        normalized_url.starts_with(prefix)
    } else if normalized_pattern.contains('*') {
        // Simple glob matching for patterns like "github.com/*/repo"
        let parts: Vec<&str> = normalized_pattern.split('*').collect();
        if parts.len() == 2 {
            normalized_url.starts_with(parts[0]) && normalized_url.ends_with(parts[1])
        } else {
            normalized_url == normalized_pattern
        }
    } else {
        normalized_url == normalized_pattern
            || normalized_url.starts_with(&format!("{}/", normalized_pattern))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // =========================================================================
    // Profile Tests (v3)
    // =========================================================================

    #[test]
    fn test_create_profile() {
        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "John Doe".to_string(),
            "john@company.com".to_string(),
        );
        assert_eq!(profile.name, "Work");
        assert_eq!(profile.git_name, "John Doe");
        assert_eq!(profile.git_email, "john@company.com");
        assert!(!profile.is_default);
        assert!(profile.default_accounts.is_empty());
    }

    #[test]
    fn test_profile_url_matching() {
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        profile.url_patterns = vec!["github.com/company/*".to_string()];

        assert!(profile.matches_url("https://github.com/company/repo"));
        assert!(profile.matches_url("git@github.com:company/repo.git"));
        assert!(!profile.matches_url("https://github.com/personal/repo"));
    }

    #[test]
    fn test_profile_default_account_preferences() {
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );

        // Set default accounts
        profile.set_default_account(IntegrationType::GitHub, "github-account-id".to_string());
        profile.set_default_account(IntegrationType::GitLab, "gitlab-account-id".to_string());

        // Check preferences
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::GitHub),
            Some(&"github-account-id".to_string())
        );
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::GitLab),
            Some(&"gitlab-account-id".to_string())
        );
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::AzureDevOps),
            None
        );

        // Remove preference
        profile.remove_default_account(&IntegrationType::GitHub);
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::GitHub),
            None
        );
    }

    // =========================================================================
    // Global Account Tests (v3)
    // =========================================================================

    #[test]
    fn test_create_global_account() {
        let github = IntegrationAccount::new_github("My GitHub".to_string());
        assert_eq!(github.integration_type, IntegrationType::GitHub);
        assert!(!github.is_default);
        assert!(matches!(github.config, IntegrationConfig::GitHub));
        assert!(github.url_patterns.is_empty());

        let gitlab = IntegrationAccount::new_gitlab(
            "My GitLab".to_string(),
            "https://gitlab.company.com".to_string(),
        );
        assert_eq!(gitlab.integration_type, IntegrationType::GitLab);
        if let IntegrationConfig::GitLab { instance_url } = &gitlab.config {
            assert_eq!(instance_url, "https://gitlab.company.com");
        } else {
            panic!("Expected GitLab config");
        }

        let azure =
            IntegrationAccount::new_azure_devops("My Azure".to_string(), "my-org".to_string());
        assert_eq!(azure.integration_type, IntegrationType::AzureDevOps);
        if let IntegrationConfig::AzureDevOps { organization } = &azure.config {
            assert_eq!(organization, "my-org");
        } else {
            panic!("Expected AzureDevOps config");
        }
    }

    #[test]
    fn test_config_global_accounts() {
        let mut config = UnifiedProfilesConfig::default();

        // Add global accounts
        let mut account1 = IntegrationAccount::new_github("GitHub 1".to_string());
        account1.is_default = true;
        let account1_id = account1.id.clone();
        config.save_account(account1);

        let account2 = IntegrationAccount::new_github("GitHub 2".to_string());
        let account2_id = account2.id.clone();
        config.save_account(account2);

        let account3 = IntegrationAccount::new_gitlab(
            "GitLab 1".to_string(),
            "https://gitlab.com".to_string(),
        );
        config.save_account(account3);

        // Check accounts
        assert_eq!(config.accounts.len(), 3);
        assert!(config.get_account(&account1_id).is_some());
        assert!(config.get_account(&account2_id).is_some());

        // Check by type
        let github_accounts = config.get_accounts_by_type(&IntegrationType::GitHub);
        let gitlab_accounts = config.get_accounts_by_type(&IntegrationType::GitLab);
        assert_eq!(github_accounts.len(), 2);
        assert_eq!(gitlab_accounts.len(), 1);

        // Check default
        let default = config.get_default_account(&IntegrationType::GitHub);
        assert!(default.is_some());
        assert_eq!(default.unwrap().id, account1_id);
    }

    #[test]
    fn test_config_default_account_switching() {
        let mut config = UnifiedProfilesConfig::default();

        let mut account1 = IntegrationAccount::new_github("GitHub 1".to_string());
        account1.is_default = true;
        let account1_id = account1.id.clone();
        config.save_account(account1);

        let mut account2 = IntegrationAccount::new_github("GitHub 2".to_string());
        account2.is_default = true;
        let account2_id = account2.id.clone();
        config.save_account(account2);

        // Only account2 should be default now
        let acc1 = config.get_account(&account1_id).unwrap();
        let acc2 = config.get_account(&account2_id).unwrap();
        assert!(!acc1.is_default);
        assert!(acc2.is_default);

        // get_default_account should return account2
        let default = config
            .get_default_account(&IntegrationType::GitHub)
            .unwrap();
        assert_eq!(default.id, account2_id);
    }

    #[test]
    fn test_delete_global_account() {
        let mut config = UnifiedProfilesConfig::default();

        let account1 = IntegrationAccount::new_github("GitHub 1".to_string());
        let account2 = IntegrationAccount::new_gitlab(
            "GitLab 1".to_string(),
            "https://gitlab.com".to_string(),
        );
        let account1_id = account1.id.clone();
        config.save_account(account1);
        config.save_account(account2);

        // Add a profile with a default account reference
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, account1_id.clone());
        config.save_profile(profile);

        assert_eq!(config.accounts.len(), 2);

        // Delete account
        config.delete_account(&account1_id);

        assert_eq!(config.accounts.len(), 1);
        assert!(config.get_account(&account1_id).is_none());

        // Profile's default account reference should also be removed
        let profile = config.profiles.first().unwrap();
        assert!(profile
            .get_default_account_id(&IntegrationType::GitHub)
            .is_none());
    }

    #[test]
    fn test_profile_preferred_account() {
        let mut config = UnifiedProfilesConfig::default();

        // Add global accounts
        let mut account1 = IntegrationAccount::new_github("GitHub Global Default".to_string());
        account1.is_default = true;
        let _account1_id = account1.id.clone();
        config.save_account(account1);

        let account2 = IntegrationAccount::new_github("GitHub Work".to_string());
        let account2_id = account2.id.clone();
        config.save_account(account2);

        // Add profile with preference
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, account2_id.clone());
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        // Profile should prefer account2
        let preferred = config.get_profile_preferred_account(&profile_id, &IntegrationType::GitHub);
        assert!(preferred.is_some());
        assert_eq!(preferred.unwrap().id, account2_id);

        // For a type with no preference, should fall back to global default
        let preferred_gitlab =
            config.get_profile_preferred_account(&profile_id, &IntegrationType::GitLab);
        assert!(preferred_gitlab.is_none()); // No GitLab accounts exist
    }

    // =========================================================================
    // Config Tests
    // =========================================================================

    #[test]
    fn test_config_save_and_get_profile() {
        let mut config = UnifiedProfilesConfig::default();

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        assert_eq!(config.profiles.len(), 1);
        assert!(config.get_profile(&profile_id).is_some());
    }

    #[test]
    fn test_config_default_profile() {
        let mut config = UnifiedProfilesConfig::default();

        let mut profile1 =
            UnifiedProfile::new("Work".to_string(), "J".to_string(), "j@w.com".to_string());
        profile1.is_default = true;
        config.save_profile(profile1.clone());

        let mut profile2 = UnifiedProfile::new(
            "Personal".to_string(),
            "J".to_string(),
            "j@p.com".to_string(),
        );
        profile2.is_default = true;
        config.save_profile(profile2.clone());

        // Only profile2 should be default
        let p1 = config.get_profile(&profile1.id).unwrap();
        let p2 = config.get_profile(&profile2.id).unwrap();

        assert!(!p1.is_default);
        assert!(p2.is_default);
    }

    #[test]
    fn test_repository_assignment() {
        let mut config = UnifiedProfilesConfig::default();

        let profile =
            UnifiedProfile::new("Work".to_string(), "J".to_string(), "j@w.com".to_string());
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        config.assign_profile("/path/to/repo".to_string(), profile_id.clone());

        let assigned = config.get_assigned_profile("/path/to/repo");
        assert!(assigned.is_some());
        assert_eq!(assigned.unwrap().id, profile_id);

        config.unassign_profile("/path/to/repo");
        assert!(config.get_assigned_profile("/path/to/repo").is_none());
    }

    #[test]
    fn test_delete_profile_removes_assignments() {
        let mut config = UnifiedProfilesConfig::default();

        let profile =
            UnifiedProfile::new("Work".to_string(), "J".to_string(), "j@w.com".to_string());
        let profile_id = profile.id.clone();
        config.save_profile(profile);
        config.assign_profile("/path/to/repo".to_string(), profile_id.clone());

        config.delete_profile(&profile_id);

        assert!(config.get_profile(&profile_id).is_none());
        assert!(config.repository_assignments.is_empty());
    }

    #[test]
    fn test_url_matching_various_formats() {
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        profile.url_patterns = vec!["github.com/company/*".to_string()];

        // HTTPS format
        assert!(profile.matches_url("https://github.com/company/repo"));

        // Git SSH format
        assert!(profile.matches_url("git@github.com:company/repo"));

        // With .git suffix
        assert!(profile.matches_url("https://github.com/company/repo.git"));
        assert!(profile.matches_url("git@github.com:company/repo.git"));

        // Without protocol
        assert!(profile.matches_url("github.com/company/repo"));

        // Trailing slash
        assert!(profile.matches_url("https://github.com/company/repo/"));

        // Different case (should match case-insensitively)
        assert!(profile.matches_url("https://GitHub.com/Company/repo"));
    }

    #[test]
    fn test_url_matching_no_match() {
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        profile.url_patterns = vec!["github.com/company/*".to_string()];

        // Different org
        assert!(!profile.matches_url("https://github.com/personal/repo"));

        // Different domain
        assert!(!profile.matches_url("https://gitlab.com/company/repo"));
    }

    #[test]
    fn test_find_matching_profile() {
        let mut config = UnifiedProfilesConfig::default();

        let mut work_profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );
        work_profile.url_patterns = vec!["github.com/company/*".to_string()];
        let work_id = work_profile.id.clone();
        config.save_profile(work_profile);

        let mut personal_profile = UnifiedProfile::new(
            "Personal".to_string(),
            "John".to_string(),
            "john@gmail.com".to_string(),
        );
        personal_profile.url_patterns = vec!["github.com/personal/*".to_string()];
        config.save_profile(personal_profile);

        // Should detect work profile
        let detected = config.find_matching_profile("https://github.com/company/repo");
        assert!(detected.is_some());
        assert_eq!(detected.unwrap().id, work_id);

        // No match should return None
        let no_match = config.find_matching_profile("https://github.com/other/repo");
        assert!(no_match.is_none());
    }

    #[test]
    fn test_config_version() {
        let config = UnifiedProfilesConfig::default();
        assert_eq!(config.version, 3);
    }

    #[test]
    fn test_profile_colors() {
        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "John".to_string(),
            "john@work.com".to_string(),
        );

        // Default color should be set
        assert!(!profile.color.is_empty());
        // Should be a valid hex color
        assert!(profile.color.starts_with('#'));
    }

    // =========================================================================
    // Migration Tests (v2 -> v3)
    // =========================================================================

    #[allow(deprecated)]
    #[test]
    fn test_v2_to_v3_migration() {
        // Create a v2 config
        let v2_profile = UnifiedProfileV2 {
            id: "profile-1".to_string(),
            name: "Work".to_string(),
            git_name: "John".to_string(),
            git_email: "john@work.com".to_string(),
            signing_key: None,
            url_patterns: vec!["github.com/company/*".to_string()],
            is_default: true,
            color: "#3b82f6".to_string(),
            integration_accounts: vec![
                ProfileIntegrationAccount {
                    id: "account-1".to_string(),
                    name: "Work GitHub".to_string(),
                    integration_type: IntegrationType::GitHub,
                    config: IntegrationConfig::GitHub,
                    color: None,
                    cached_user: None,
                    is_default_for_type: true,
                },
                ProfileIntegrationAccount {
                    id: "account-2".to_string(),
                    name: "Work GitLab".to_string(),
                    integration_type: IntegrationType::GitLab,
                    config: IntegrationConfig::GitLab {
                        instance_url: "https://gitlab.com".to_string(),
                    },
                    color: None,
                    cached_user: None,
                    is_default_for_type: false,
                },
            ],
        };

        let v2_config = UnifiedProfilesConfigV2 {
            version: 2,
            profiles: vec![v2_profile],
            repository_assignments: HashMap::from([(
                "/path/to/repo".to_string(),
                "profile-1".to_string(),
            )]),
        };

        // Migrate to v3
        let v3_config = v2_config.to_v3();

        // Check version
        assert_eq!(v3_config.version, 3);

        // Check profiles
        assert_eq!(v3_config.profiles.len(), 1);
        let profile = &v3_config.profiles[0];
        assert_eq!(profile.id, "profile-1");
        assert_eq!(profile.name, "Work");
        assert!(profile.is_default);

        // Check profile's default accounts map
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::GitHub),
            Some(&"account-1".to_string())
        );
        assert_eq!(
            profile.get_default_account_id(&IntegrationType::GitLab),
            Some(&"account-2".to_string())
        );

        // Check global accounts
        assert_eq!(v3_config.accounts.len(), 2);
        let github_account = v3_config.get_account("account-1").unwrap();
        assert_eq!(github_account.name, "Work GitHub");
        assert!(github_account.is_default); // was is_default_for_type in v2

        // Check repository assignments preserved
        assert_eq!(v3_config.repository_assignments.len(), 1);
        assert_eq!(
            v3_config.repository_assignments.get("/path/to/repo"),
            Some(&"profile-1".to_string())
        );
    }

    // =========================================================================
    // V8: extract_accounts inherits profile url_patterns
    // =========================================================================

    #[allow(deprecated)]
    #[test]
    fn test_extract_accounts_inherits_url_patterns() {
        // V8: accounts extracted from a v2 profile must carry the profile's
        // url_patterns so that account auto-detection survives migration.
        let v2_profile = UnifiedProfileV2 {
            id: "p1".to_string(),
            name: "Work".to_string(),
            git_name: "Alice".to_string(),
            git_email: "alice@work.com".to_string(),
            signing_key: None,
            url_patterns: vec![
                "github.com/work-org/*".to_string(),
                "gitlab.work.com/*".to_string(),
            ],
            is_default: false,
            color: "#3b82f6".to_string(),
            integration_accounts: vec![ProfileIntegrationAccount {
                id: "acct-1".to_string(),
                name: "Work GitHub".to_string(),
                integration_type: IntegrationType::GitHub,
                config: IntegrationConfig::GitHub,
                color: None,
                cached_user: None,
                is_default_for_type: true,
            }],
        };

        let extracted = v2_profile.extract_accounts();
        assert_eq!(extracted.len(), 1);
        let account = &extracted[0];
        // The account must inherit the profile's url_patterns (V8)
        assert_eq!(
            account.url_patterns,
            vec![
                "github.com/work-org/*".to_string(),
                "gitlab.work.com/*".to_string(),
            ]
        );
        assert_eq!(account.id, "acct-1");
        assert!(account.is_default);
    }

    // =========================================================================
    // V3: clear_profile_default_account and explicit precedence
    // =========================================================================

    #[test]
    fn test_profile_pref_wins_over_global_default() {
        // V3: profile-level explicit default must win over global is_default.
        let mut config = UnifiedProfilesConfig::default();

        let mut global_default = IntegrationAccount::new_github("Global Default".to_string());
        global_default.is_default = true;
        let global_id = global_default.id.clone();
        config.save_account(global_default);

        let profile_specific = IntegrationAccount::new_github("Profile Specific".to_string());
        let specific_id = profile_specific.id.clone();
        config.save_account(profile_specific);

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, specific_id.clone());
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        // Profile preference wins over global is_default
        let preferred = config.get_profile_preferred_account(&profile_id, &IntegrationType::GitHub);
        assert!(preferred.is_some());
        assert_eq!(
            preferred.unwrap().id,
            specific_id,
            "profile-level explicit default must win over global is_default"
        );

        // Sanity: the global default is still set on the other account
        let global = config
            .get_default_account(&IntegrationType::GitHub)
            .unwrap();
        assert_eq!(global.id, global_id);
    }

    #[test]
    fn test_clear_profile_default_falls_back_to_global() {
        // V3: after clearing the profile preference, global is_default resolves.
        let mut config = UnifiedProfilesConfig::default();

        let mut global_default = IntegrationAccount::new_github("Global Default".to_string());
        global_default.is_default = true;
        let global_id = global_default.id.clone();
        config.save_account(global_default);

        let profile_specific = IntegrationAccount::new_github("Profile Specific".to_string());
        let specific_id = profile_specific.id.clone();
        config.save_account(profile_specific);

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, specific_id.clone());
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        // Confirm profile preference is active
        assert_eq!(
            config
                .get_profile_preferred_account(&profile_id, &IntegrationType::GitHub)
                .map(|a| a.id.as_str()),
            Some(specific_id.as_str())
        );

        // Clear the profile-level preference
        let removed = config.clear_profile_default_account(&profile_id, &IntegrationType::GitHub);
        assert!(removed, "should report that a preference was present");

        // Now the global default should resolve
        let preferred = config.get_profile_preferred_account(&profile_id, &IntegrationType::GitHub);
        assert!(preferred.is_some());
        assert_eq!(
            preferred.unwrap().id,
            global_id,
            "after clearing profile pref, global is_default must resolve"
        );
    }

    // =========================================================================
    // V3 (Wave 3): repository-aware preferred-account resolution
    // =========================================================================

    /// Build a config with: a global-default GitHub account, a profile-default
    /// GitHub account (set as the profile's preference), and a pattern-matching
    /// GitHub account whose url_patterns target `github.com/work-org/*`.
    /// Returns (config, profile_id, global_id, profile_default_id, pattern_id).
    fn make_repo_pref_config() -> (UnifiedProfilesConfig, String, String, String, String) {
        let mut config = UnifiedProfilesConfig::default();

        let mut global_default = IntegrationAccount::new_github("Global Default".to_string());
        global_default.is_default = true;
        let global_id = global_default.id.clone();
        config.save_account(global_default);

        let profile_default = IntegrationAccount::new_github("Profile Default".to_string());
        let profile_default_id = profile_default.id.clone();
        config.save_account(profile_default);

        let mut pattern_account = IntegrationAccount::new_github("Pattern Match".to_string());
        pattern_account.url_patterns = vec!["github.com/work-org/*".to_string()];
        let pattern_id = pattern_account.id.clone();
        config.save_account(pattern_account);

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.set_default_account(IntegrationType::GitHub, profile_default_id.clone());
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        (
            config,
            profile_id,
            global_id,
            profile_default_id,
            pattern_id,
        )
    }

    #[test]
    fn test_repo_preferred_account_pattern_match_wins() {
        // Tier 1: an account whose url_patterns match the repo URL wins over the
        // profile default and the global default.
        let (config, profile_id, _global_id, _profile_default_id, pattern_id) =
            make_repo_pref_config();

        let preferred = config.get_repository_preferred_account(
            &profile_id,
            &IntegrationType::GitHub,
            Some("https://github.com/work-org/some-repo"),
        );
        assert!(preferred.is_some());
        assert_eq!(
            preferred.unwrap().id,
            pattern_id,
            "account url_pattern match must win over profile/global defaults"
        );
    }

    #[test]
    fn test_repo_preferred_account_falls_back_to_profile_default() {
        // Tier 2: when no account pattern matches, fall back to the profile's
        // explicit default account.
        let (config, profile_id, _global_id, profile_default_id, _pattern_id) =
            make_repo_pref_config();

        let preferred = config.get_repository_preferred_account(
            &profile_id,
            &IntegrationType::GitHub,
            Some("https://github.com/personal/other-repo"),
        );
        assert!(preferred.is_some());
        assert_eq!(
            preferred.unwrap().id,
            profile_default_id,
            "no pattern match should fall back to the profile default"
        );
    }

    #[test]
    fn test_repo_preferred_account_falls_back_to_global_default() {
        // Tier 3: when no pattern matches AND the profile has no preference,
        // fall back to the global default account.
        let (mut config, profile_id, global_id, _profile_default_id, _pattern_id) =
            make_repo_pref_config();

        // Remove the profile's explicit preference so tier 2 cannot apply.
        config.clear_profile_default_account(&profile_id, &IntegrationType::GitHub);

        let preferred = config.get_repository_preferred_account(
            &profile_id,
            &IntegrationType::GitHub,
            Some("https://github.com/personal/other-repo"),
        );
        assert!(preferred.is_some());
        assert_eq!(
            preferred.unwrap().id,
            global_id,
            "no pattern + no profile pref should fall back to global default"
        );
    }

    #[test]
    fn test_repo_preferred_account_none_url_skips_pattern_tier() {
        // When repo_url is None, tier 1 is skipped and we behave exactly like
        // get_profile_preferred_account (profile default here).
        let (config, profile_id, _global_id, profile_default_id, _pattern_id) =
            make_repo_pref_config();

        let preferred =
            config.get_repository_preferred_account(&profile_id, &IntegrationType::GitHub, None);
        assert!(preferred.is_some());
        assert_eq!(preferred.unwrap().id, profile_default_id);
    }

    #[test]
    fn test_repo_preferred_account_no_accounts_returns_none() {
        let config = UnifiedProfilesConfig::default();
        let preferred = config.get_repository_preferred_account(
            "missing-profile",
            &IntegrationType::GitHub,
            Some("https://github.com/work-org/repo"),
        );
        assert!(preferred.is_none());
    }

    #[test]
    fn test_clear_profile_default_nonexistent_returns_false() {
        // V3: clearing a preference that was never set returns false without panic.
        let mut config = UnifiedProfilesConfig::default();

        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        let removed = config.clear_profile_default_account(&profile_id, &IntegrationType::GitHub);
        assert!(!removed);
    }

    #[test]
    fn test_find_account_by_url_pattern_matches_only_matching_type() {
        let (config, _profile_id, _global_id, _profile_default_id, pattern_id) =
            make_repo_pref_config();

        let matched = config.find_account_by_url_pattern(
            &IntegrationType::GitHub,
            "https://github.com/work-org/racha.git",
        );
        assert_eq!(matched.map(|a| a.id.as_str()), Some(pattern_id.as_str()));

        // Different integration type must not match even if URL matches.
        let wrong_type = config.find_account_by_url_pattern(
            &IntegrationType::GitLab,
            "https://github.com/work-org/racha.git",
        );
        assert!(wrong_type.is_none());

        // Non-matching URL returns None without falling back to defaults.
        let no_match = config.find_account_by_url_pattern(
            &IntegrationType::GitHub,
            "https://github.com/other-org/repo.git",
        );
        assert!(no_match.is_none());
    }

    // =========================================================================
    // Transport Policy & SSH Key Override Tests
    // =========================================================================

    #[test]
    fn test_legacy_v3_json_deserializes_without_transport_fields() {
        let legacy_json = r##"{
            "version": 3,
            "profiles": [
                {
                    "id": "p1",
                    "name": "Work",
                    "gitName": "Alice",
                    "gitEmail": "alice@work.com",
                    "signingKey": null,
                    "urlPatterns": ["github.com/work/*"],
                    "isDefault": true,
                    "color": "#3b82f6",
                    "defaultAccounts": {}
                }
            ],
            "accounts": [],
            "repositoryAssignments": {
                "/repos/app": "p1"
            }
        }"##;

        let config: UnifiedProfilesConfig =
            serde_json::from_str(legacy_json).expect("legacy v3 JSON must deserialize");
        assert_eq!(config.profiles.len(), 1);
        assert_eq!(config.profiles[0].ssh_key_path, None);
        assert_eq!(config.profiles[0].ssh_host_alias, None);
        assert_eq!(config.profiles[0].default_transport_mode, None);
        assert!(config.repository_transport_overrides.is_empty());

        let (policy, key) = config.resolve_effective_transport(Some("/repos/app"), None);
        assert_eq!(policy, RemoteTransportPolicy::Auto);
        assert_eq!(key, None);
    }

    #[test]
    fn test_transport_types_camel_case_round_trip() {
        let mut config = UnifiedProfilesConfig::default();
        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        profile.ssh_key_path = Some("/home/alice/.ssh/id_work".to_string());
        profile.ssh_host_alias = Some("github-work".to_string());
        profile.default_transport_mode = Some(RemoteTransportPolicy::SshOnly);
        config.save_profile(profile);

        config.set_repo_transport_override(
            "/repos/work".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::HttpsProfile),
                ssh_key_path: Some("/home/alice/.ssh/id_repo".to_string()),
            }),
        );

        let json = serde_json::to_string(&config).expect("serialize config");
        assert!(json.contains("\"sshKeyPath\""));
        assert!(json.contains("\"sshHostAlias\""));
        assert!(json.contains("\"defaultTransportMode\":\"sshOnly\""));
        assert!(json.contains("\"repositoryTransportOverrides\""));
        assert!(json.contains("\"policy\":\"httpsProfile\""));

        let decoded: UnifiedProfilesConfig =
            serde_json::from_str(&json).expect("round-trip deserialize");
        assert_eq!(
            decoded.profiles[0].default_transport_mode,
            Some(RemoteTransportPolicy::SshOnly)
        );
        assert_eq!(
            decoded.profiles[0].ssh_host_alias.as_deref(),
            Some("github-work")
        );
        let ov = decoded
            .get_repo_transport_override("/repos/work")
            .expect("override present");
        assert_eq!(ov.policy, Some(RemoteTransportPolicy::HttpsProfile));
        assert_eq!(ov.ssh_key_path.as_deref(), Some("/home/alice/.ssh/id_repo"));
    }

    #[test]
    fn test_set_repo_transport_override_preserves_explicit_auto_and_prunes_empty() {
        let mut config = UnifiedProfilesConfig::default();

        // Empty string ssh_key_path + policy: None removes the entry
        config.set_repo_transport_override(
            "/repos/a".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("   ".to_string()),
            }),
        );
        assert!(config.get_repo_transport_override("/repos/a").is_none());

        // policy: Some(Auto) with no key MUST be preserved (overrides profile's SshOnly/HttpsProfile)
        config.set_repo_transport_override(
            "/repos/a".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::Auto),
                ssh_key_path: Some("".to_string()),
            }),
        );
        let stored = config
            .get_repo_transport_override("/repos/a")
            .expect("Some(Auto) override must be preserved");
        assert_eq!(stored.policy, Some(RemoteTransportPolicy::Auto));
        assert_eq!(stored.ssh_key_path, None);

        // Passing None clears it
        config.set_repo_transport_override("/repos/a".to_string(), None);
        assert!(config.get_repo_transport_override("/repos/a").is_none());

        // clear_repo_transport_override returns true if present, false otherwise
        config.set_repo_transport_override(
            "/repos/b".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: None,
            }),
        );
        assert!(config.clear_repo_transport_override("/repos/b"));
        assert!(!config.clear_repo_transport_override("/repos/b"));
    }

    #[test]
    fn test_resolve_effective_transport_precedence_and_auto_override() {
        let mut config = UnifiedProfilesConfig::default();

        let mut work = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        work.url_patterns = vec!["github.com/work/*".to_string()];
        work.default_transport_mode = Some(RemoteTransportPolicy::SshOnly);
        work.ssh_key_path = Some("/keys/work_ed25519".to_string());
        let work_id = work.id.clone();
        config.save_profile(work);

        let mut personal = UnifiedProfile::new(
            "Personal".to_string(),
            "Alice".to_string(),
            "alice@personal.com".to_string(),
        );
        personal.is_default = true;
        personal.default_transport_mode = Some(RemoteTransportPolicy::HttpsProfile);
        personal.ssh_key_path = Some("/keys/personal_ed25519".to_string());
        config.save_profile(personal);

        config.assign_profile("/repos/work-app".to_string(), work_id);

        // 1. No override -> inherits assigned profile (Work: SshOnly + /keys/work_ed25519)
        let (policy, key) = config.resolve_effective_transport(Some("/repos/work-app"), None);
        assert_eq!(policy, RemoteTransportPolicy::SshOnly);
        assert_eq!(key.as_deref(), Some("/keys/work_ed25519"));

        // 2. Override with policy: None + custom key -> inherits SshOnly from Profile, overrides key
        config.set_repo_transport_override(
            "/repos/work-app".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("/keys/repo_specific".to_string()),
            }),
        );
        let (policy, key) = config.resolve_effective_transport(Some("/repos/work-app"), None);
        assert_eq!(policy, RemoteTransportPolicy::SshOnly);
        assert_eq!(key.as_deref(), Some("/keys/repo_specific"));

        // 3. Override with policy: Some(Auto) -> explicitly overrides profile's SshOnly back to Auto
        config.set_repo_transport_override(
            "/repos/work-app".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::Auto),
                ssh_key_path: None,
            }),
        );
        let (policy, key) = config.resolve_effective_transport(Some("/repos/work-app"), None);
        assert_eq!(policy, RemoteTransportPolicy::Auto);
        assert_eq!(key.as_deref(), Some("/keys/work_ed25519"));

        // 4. Unassigned repo matches URL pattern -> uses Work profile
        let (policy, key) = config.resolve_effective_transport(
            Some("/repos/unassigned"),
            Some("git@github.com:work/service.git"),
        );
        assert_eq!(policy, RemoteTransportPolicy::SshOnly);
        assert_eq!(key.as_deref(), Some("/keys/work_ed25519"));

        // 5. Unassigned repo with non-matching URL -> falls back to default profile (Personal)
        let (policy, key) = config.resolve_effective_transport(
            Some("/repos/other"),
            Some("https://github.com/other/repo.git"),
        );
        assert_eq!(policy, RemoteTransportPolicy::HttpsProfile);
        assert_eq!(key.as_deref(), Some("/keys/personal_ed25519"));

        // 6. Empty config with no profiles -> defaults to Auto, None
        let empty = UnifiedProfilesConfig::default();
        let (policy, key) = empty.resolve_effective_transport(None, None);
        assert_eq!(policy, RemoteTransportPolicy::Auto);
        assert_eq!(key, None);
    }

    #[test]
    fn test_find_ssh_key_usage_normalizes_paths_and_sorts_deterministically() {
        let mut config = UnifiedProfilesConfig::default();

        let home = if cfg!(windows) {
            Path::new(r"C:\Users\Alice")
        } else {
            Path::new("/home/alice")
        };

        let mut p_zeta = UnifiedProfile::new(
            "Zeta".to_string(),
            "Z".to_string(),
            "z@example.com".to_string(),
        );
        p_zeta.ssh_key_path = Some("~/.ssh/id_shared".to_string());
        config.save_profile(p_zeta);

        let mut p_alpha = UnifiedProfile::new(
            "Alpha".to_string(),
            "A".to_string(),
            "a@example.com".to_string(),
        );
        p_alpha.ssh_key_path = Some(if cfg!(windows) {
            r"c:\users\alice\.ssh\id_shared".to_string()
        } else {
            "/home/alice/.ssh//id_shared".to_string()
        });
        config.save_profile(p_alpha);

        let mut p_other = UnifiedProfile::new(
            "Other".to_string(),
            "O".to_string(),
            "o@example.com".to_string(),
        );
        p_other.ssh_key_path = Some("~/.ssh/id_other".to_string());
        config.save_profile(p_other);

        config.set_repo_transport_override(
            "/repos/z-repo".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some(
                    home.join(".ssh")
                        .join("id_shared")
                        .to_string_lossy()
                        .into_owned(),
                ),
            }),
        );
        config.set_repo_transport_override(
            "/repos/a-repo".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: Some("~/.ssh/id_shared".to_string()),
            }),
        );
        config.set_repo_transport_override(
            "/repos/other-repo".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("~/.ssh/id_other".to_string()),
            }),
        );

        let target = home.join(".ssh").join("id_shared");
        let usage = config.find_ssh_key_usage_with_home(&target, Some(home));
        assert_eq!(usage.profiles, vec!["Alpha", "Zeta"]);
        assert_eq!(usage.repositories, vec!["/repos/a-repo", "/repos/z-repo"]);
    }

    #[test]
    fn test_normalize_repo_path_key_handles_windows_posix_roots_and_unc() {
        assert_eq!(normalize_repo_path_key(""), "");
        assert_eq!(normalize_repo_path_key("   "), "");
        assert_eq!(normalize_repo_path_lexical("/"), "/");
        assert_eq!(normalize_repo_path_lexical("///"), "/");
        #[cfg(not(windows))]
        assert_eq!(normalize_repo_path_key("/"), "/");
        assert_eq!(normalize_repo_path_key(r"C:\"), "c:/");
        assert_eq!(normalize_repo_path_key("c:///"), "c:/");
        assert_eq!(normalize_repo_path_key(r"C:\Repo\"), "c:/repo");
        assert_eq!(normalize_repo_path_key("c:/repo/"), "c:/repo");
        assert_eq!(normalize_repo_path_key(r"\\?\C:\Repo\App\"), "c:/repo/app");
        assert_eq!(
            normalize_repo_path_key(r"\\?\UNC\Server\Share\Repo\"),
            "//server/share/repo"
        );
        assert_eq!(
            normalize_repo_path_key(r"\\Server\Share\Repo\"),
            "//server/share/repo"
        );
        // POSIX paths stay case-sensitive
        assert_eq!(
            normalize_repo_path_key("/Users/Alice/MyRepo/"),
            "/Users/Alice/MyRepo"
        );
    }

    #[test]
    fn test_repo_path_key_lookup_deduplicates_and_clears_legacy_entries() {
        let mut config = UnifiedProfilesConfig::default();
        let profile = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.example".to_string(),
        );
        let profile_id = profile.id.clone();
        config.save_profile(profile);

        // Simulate legacy unnormalized keys on disk
        config
            .repository_assignments
            .insert(r"C:\Work\Repo\".to_string(), profile_id.clone());
        config.repository_transport_overrides.insert(
            r"C:\Work\Repo\".to_string(),
            RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: None,
            },
        );

        assert_eq!(
            config.get_assigned_profile("c:/work/repo").map(|p| &p.id),
            Some(&profile_id)
        );
        assert_eq!(
            config
                .get_repo_transport_override("c:/work/repo/")
                .and_then(|o| o.policy),
            Some(RemoteTransportPolicy::SshOnly)
        );

        // Overwriting with normalized path removes the legacy duplicate
        config.assign_profile("c:/work/repo/".to_string(), profile_id.clone());
        assert_eq!(config.repository_assignments.len(), 1);
        assert!(config.repository_assignments.contains_key("c:/work/repo"));

        config.set_repo_transport_override(
            "c:/work/repo/".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::Auto),
                ssh_key_path: None,
            }),
        );
        assert_eq!(config.repository_transport_overrides.len(), 1);
        assert!(config
            .repository_transport_overrides
            .contains_key("c:/work/repo"));

        // Unassigning / clearing by any equivalent spelling removes the entry
        config.unassign_profile(r"C:\Work\Repo");
        assert!(config.repository_assignments.is_empty());
        assert!(config.clear_repo_transport_override(r"C:\Work\Repo"));
        assert!(config.repository_transport_overrides.is_empty());
    }

    #[test]
    fn test_clear_ssh_key_references_preserves_explicit_policy_and_prunes_empty_overrides() {
        let mut config = UnifiedProfilesConfig::default();
        let home = if cfg!(windows) {
            Path::new(r"C:\Users\Alice")
        } else {
            Path::new("/home/alice")
        };

        let mut p1 = UnifiedProfile::new(
            "Work".to_string(),
            "Alice".to_string(),
            "alice@work.com".to_string(),
        );
        p1.ssh_key_path = Some("~/.ssh/id_deleted".to_string());
        config.save_profile(p1);

        let mut p2 = UnifiedProfile::new(
            "Keep".to_string(),
            "Alice".to_string(),
            "alice@keep.com".to_string(),
        );
        p2.ssh_key_path = Some("~/.ssh/id_keep".to_string());
        config.save_profile(p2);

        // Override with policy + key -> key cleared, policy preserved
        config.set_repo_transport_override(
            "/repos/with-policy".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: Some("~/.ssh/id_deleted".to_string()),
            }),
        );
        // Override with key only -> entire override removed
        config.set_repo_transport_override(
            "/repos/key-only".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("~/.ssh/id_deleted".to_string()),
            }),
        );
        // Override with different key -> untouched
        config.set_repo_transport_override(
            "/repos/other-key".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("~/.ssh/id_keep".to_string()),
            }),
        );

        let deleted_path = home.join(".ssh").join("id_deleted");
        assert!(config.clear_ssh_key_references_with_home(&deleted_path, Some(home)));

        assert_eq!(config.profiles[0].ssh_key_path, None);
        assert_eq!(
            config.profiles[1].ssh_key_path.as_deref(),
            Some("~/.ssh/id_keep")
        );

        let preserved = config
            .get_repo_transport_override("/repos/with-policy")
            .expect("override with explicit policy must remain");
        assert_eq!(preserved.policy, Some(RemoteTransportPolicy::SshOnly));
        assert_eq!(preserved.ssh_key_path, None);

        assert!(config
            .get_repo_transport_override("/repos/key-only")
            .is_none());
        assert_eq!(
            config
                .get_repo_transport_override("/repos/other-key")
                .and_then(|o| o.ssh_key_path.as_deref()),
            Some("~/.ssh/id_keep")
        );
    }
}
