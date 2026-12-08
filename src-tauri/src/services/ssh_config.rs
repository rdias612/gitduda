//! Parsing of `~/.ssh/config`, SSH key detection, and canonical HTTPS URL expansion.
//!
//! This module enables Gitduda to coexist cleanly with OpenSSH configurations
//! (`Host` aliases, custom `IdentityFile`, `IdentitiesOnly`, `core.sshCommand`,
//! and `ssh-agent`) while still allowing Profile-based HTTPS fallback and
//! automatic provider/profile detection when needed.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::SystemTime;

use crate::error::{GitdudaError, Result};
use crate::models::{RemoteTransportPolicy, UnifiedProfilesConfig};

/// A single `Host` block parsed from an OpenSSH configuration file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SshHostBlock {
    /// Patterns listed after `Host` (may include `*`, `?`, and `!` negation).
    pub patterns: Vec<String>,
    /// Resolved `HostName` directive, if present in this block.
    pub hostname: Option<String>,
    /// Resolved `User` directive, if present in this block.
    pub user: Option<String>,
    /// Resolved `Port` directive, if present in this block.
    pub port: Option<u16>,
    /// `IdentityFile` paths declared in this block (with `~` expanded when `home_dir` is given).
    pub identity_files: Vec<PathBuf>,
    /// `CertificateFile` paths declared in this block (with `~` expanded when `home_dir` is given).
    pub certificate_files: Vec<PathBuf>,
    /// `IdentitiesOnly` directive, if explicitly set in this block.
    pub identities_only: Option<bool>,
    /// Resolved `ProxyJump` directive, if present in this block.
    pub proxy_jump: Option<String>,
}

/// Effective OpenSSH configuration resolved for a specific host alias using
/// OpenSSH's *first-match-wins* semantics.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SshHostConfig {
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_files: Vec<PathBuf>,
    pub certificate_files: Vec<PathBuf>,
    pub identities_only: bool,
    pub proxy_jump: Option<String>,
}

/// Resolved execution plan for an SSH or HTTPS remote operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportPlan {
    SshOnly {
        ssh_key_path: Option<PathBuf>,
    },
    SshFirstWithHttpsFallback {
        ssh_key_path: Option<PathBuf>,
        canonical_https_url: String,
    },
    HttpsProfileDirect {
        canonical_https_url: String,
    },
}

/// Auditable reason describing how [`resolve_transport_plan`] selected a [`TransportPlan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransportDecisionReason {
    ExplicitSshOnlyPolicy,
    ExplicitHttpsProfilePolicy,
    RepoOverrideSshKey,
    ProfileSshKey,
    UserEnvGitSshCommand,
    UserCoreSshCommand,
    SshConfigIdentityFile,
    SshAgentAvailable,
    DefaultSshKeyFound,
    NoSshCredentialsUsingHttpsFallback,
    MissingTokenOrCanonicalUrl,
}

/// Effective credential source identified by [`inspect_remote_transport_plan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffectiveCredentialSource {
    ManualCoreSshCommand,
    RepoOverrideKey,
    ProfileSshKey,
    SshConfig,
    SshAgent,
    DefaultKey,
    HttpsProfileToken,
    None,
}

/// Resolved OpenSSH host metadata from `~/.ssh/config` for an SSH remote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSshHostDetails {
    pub alias: String,
    pub hostname: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub proxy_jump: Option<String>,
}

/// Read-only inspection result describing effective transport, credentials,
/// and safe SSH/HTTPS conversion candidates for a repository remote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTransportResolution {
    pub remote_name: String,
    pub remote_url: String,
    pub push_url: Option<String>,
    pub has_separate_push_url: bool,
    pub protocol: String,
    pub effective_transport: String,
    pub policy: RemoteTransportPolicy,
    pub credential_source: EffectiveCredentialSource,
    pub decision_reason: Option<TransportDecisionReason>,
    pub ssh_host_details: Option<ResolvedSshHostDetails>,
    pub effective_ssh_key_path: Option<String>,
    pub canonical_https_url: Option<String>,
    pub suggested_ssh_url: Option<String>,
    pub profile_ssh_host_alias: Option<String>,
    pub fallback_available: bool,
    pub blocking_error: Option<String>,
}

/// Default SSH private key filenames checked under `~/.ssh/` when no explicit
/// `IdentityFile` is configured and `IdentitiesOnly` does not disable defaults.
const DEFAULT_SSH_KEY_NAMES: &[&str] = &["id_ed25519", "id_rsa", "id_ecdsa"];

/// Maximum recursive `Include` depth allowed when parsing `~/.ssh/config`.
const MAX_INCLUDE_DEPTH: usize = 8;

/// Maximum number of distinct home directories retained in [`SSH_CONFIG_CACHE`].
const MAX_CACHED_HOMES: usize = 64;

static SSH_CONFIG_CACHE: OnceLock<SshConfigCache> = OnceLock::new();

/// Named pipe exposed by the native Windows OpenSSH Authentication Agent service.
#[cfg(windows)]
const WINDOWS_OPENSSH_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// Returns `true` when `url` is an SSH git remote (`ssh://`, `git+ssh://`, or
/// scp-like `[user@]host:path`).
///
/// Delegates to [`crate::services::security::parse_remote_target`] so transport
/// classification never diverges from the backend network gate.
pub fn is_ssh_remote(url: &str) -> bool {
    crate::services::security::parse_remote_target(url)
        .map(|target| target.is_ssh)
        .unwrap_or(false)
}

/// Parses the contents of an OpenSSH config file (`~/.ssh/config`) into an
/// ordered list of [`SshHostBlock`]s without performing filesystem I/O.
///
/// Supports:
/// - `Host` with multiple whitespace-separated patterns, wildcards (`*`, `?`),
///   and negated patterns (`!pattern`)
/// - Comments (`# ...`) and blank lines
/// - `HostName`, `User`, `Port`, `IdentityFile`, `CertificateFile` (with quotes
///   and `~` expansion), `IdentitiesOnly`, and `ProxyJump`
/// - `Match` blocks (ignored cleanly so their directives do not leak into the
///   preceding `Host` block)
pub fn parse_ssh_config(content: &str, home_dir: Option<&Path>) -> Vec<SshHostBlock> {
    let default_patterns = vec!["*".to_string()];
    parse_ssh_config_with_includes(content, home_dir, &default_patterns, &mut |_, _| Vec::new())
}

fn parse_ssh_config_with_includes(
    content: &str,
    home_dir: Option<&Path>,
    default_patterns: &[String],
    include_resolver: &mut impl FnMut(&str, &[String]) -> Vec<SshHostBlock>,
) -> Vec<SshHostBlock> {
    let mut blocks: Vec<SshHostBlock> = Vec::new();
    let mut current: Option<SshHostBlock> = None;
    let mut in_match_block = false;
    let mut active_patterns = if default_patterns.is_empty() {
        vec!["*".to_string()]
    } else {
        default_patterns.to_vec()
    };

    for raw_line in content.lines() {
        let line = strip_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }

        let Some((keyword, value)) = split_directive(line) else {
            continue;
        };

        let kw = keyword.to_ascii_lowercase();
        match kw.as_str() {
            "host" => {
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
                in_match_block = false;
                let patterns = split_tokens(value);
                if !patterns.is_empty() {
                    active_patterns = patterns.clone();
                    current = Some(SshHostBlock {
                        patterns,
                        ..SshHostBlock::default()
                    });
                }
            }
            "match" => {
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
                in_match_block = true;
            }
            "include" => {
                if in_match_block {
                    continue;
                }
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
                for pattern in split_tokens(value) {
                    blocks.extend(include_resolver(&pattern, &active_patterns));
                }
            }
            _ => {
                if in_match_block {
                    continue;
                }
                let block = current.get_or_insert_with(|| SshHostBlock {
                    patterns: active_patterns.clone(),
                    ..SshHostBlock::default()
                });
                apply_directive(block, &kw, value, home_dir);
            }
        }
    }

    if let Some(block) = current {
        blocks.push(block);
    }

    blocks
}

/// Resolves the effective OpenSSH configuration for `host_alias` across `blocks`
/// following OpenSSH's *first-match-wins* rule for scalar options (`HostName`,
/// `User`, `Port`, `IdentitiesOnly`, `ProxyJump` where `"none"` disables
/// subsequent matches) and accumulating `IdentityFile` / `CertificateFile`
/// entries in declaration order.
pub fn resolve_ssh_host(blocks: &[SshHostBlock], host_alias: &str) -> SshHostConfig {
    let mut resolved = SshHostConfig::default();
    let mut identities_only: Option<bool> = None;
    let mut proxy_jump: Option<String> = None;

    for block in blocks {
        if !host_block_matches(&block.patterns, host_alias) {
            continue;
        }
        if resolved.hostname.is_none() {
            resolved.hostname = block.hostname.clone();
        }
        if resolved.user.is_none() {
            resolved.user = block.user.clone();
        }
        if resolved.port.is_none() {
            resolved.port = block.port;
        }
        if identities_only.is_none() {
            identities_only = block.identities_only;
        }
        if proxy_jump.is_none() {
            proxy_jump = block.proxy_jump.clone();
        }
        for identity in &block.identity_files {
            if !resolved.identity_files.contains(identity) {
                resolved.identity_files.push(identity.clone());
            }
        }
        for cert in &block.certificate_files {
            if !resolved.certificate_files.contains(cert) {
                resolved.certificate_files.push(cert.clone());
            }
        }
    }

    resolved.identities_only = identities_only.unwrap_or(false);
    resolved.proxy_jump = proxy_jump.filter(|v| !v.eq_ignore_ascii_case("none"));
    resolved
}

/// Resolves the effective OpenSSH configuration (`~/.ssh/config`, including
/// `Include` directives) for the host targeted by an SSH `remote_url`.
///
/// Returns `None` if `remote_url` cannot be parsed or is not an SSH remote.
pub fn resolve_ssh_host_for_remote(
    remote_url: &str,
    home_dir: Option<&Path>,
) -> Option<SshHostConfig> {
    let target = crate::services::security::parse_remote_target(remote_url)?;
    if !target.is_ssh {
        return None;
    }

    let blocks = load_ssh_config(home_dir);
    Some(resolve_ssh_host(&blocks, &target.host))
}

/// Clears the in-memory `~/.ssh/config` cache so subsequent lookups re-read
/// configuration files from disk.
pub fn invalidate_ssh_config_cache() {
    SSH_CONFIG_CACHE
        .get_or_init(SshConfigCache::default)
        .invalidate();
}

/// Resolves an SSH remote URL into a canonical `https://` URL by expanding any
/// matching `Host` → `HostName` alias in `~/.ssh/config` and normalizing known
/// alternate SSH endpoints.
///
/// Returns `None` if `remote_url` is not an SSH remote or has no repository path.
pub fn resolve_canonical_https_url(remote_url: &str, home_dir: Option<&Path>) -> Option<String> {
    let target = crate::services::security::parse_remote_target(remote_url)?;
    if !target.is_ssh {
        return None;
    }

    let repo_path = extract_ssh_repo_path(remote_url)?;
    let ssh_cfg = resolve_ssh_host_for_remote(remote_url, home_dir)?;

    let effective_host = ssh_cfg
        .hostname
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(str::to_lowercase)
        .unwrap_or(target.host);

    Some(normalize_canonical_https_url(&effective_host, &repo_path))
}

/// Builds a suggested SSH remote URL from an `https://` remote URL, optionally
/// substituting a custom `~/.ssh/config` `Host` alias from the active profile.
///
/// Rejects non-HTTPS schemes (such as `http://`), empty repository paths,
/// control/whitespace characters, and URLs that are already SSH remotes.
pub fn build_suggested_ssh_url(remote_url: &str, ssh_host_alias: Option<&str>) -> Option<String> {
    let trimmed = remote_url.trim();
    if trimmed.is_empty()
        || remote_url.chars().any(char::is_control)
        || trimmed.chars().any(char::is_whitespace)
        || is_ssh_remote(trimmed)
    {
        return None;
    }

    let parsed = url::Url::parse(trimmed).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return None;
    }

    let host = parsed.host_str()?.trim().to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }

    let path = parsed.path().trim_matches('/');
    if path.is_empty() {
        return None;
    }

    let custom_alias = ssh_host_alias
        .filter(|raw| !raw.chars().any(char::is_control))
        .map(str::trim)
        .filter(|alias| !alias.is_empty() && !alias.chars().any(char::is_whitespace));

    if host == "dev.azure.com" {
        let segments: Vec<&str> = path.split('/').collect();
        if segments.len() == 4
            && segments[2] == "_git"
            && !segments[0].is_empty()
            && !segments[1].is_empty()
            && !segments[3].is_empty()
        {
            let target_host = custom_alias.unwrap_or("ssh.dev.azure.com");
            return Some(format!(
                "git@{}:v3/{}/{}/{}",
                target_host, segments[0], segments[1], segments[3]
            ));
        }
    }

    let target_host = custom_alias.unwrap_or(&host);
    let ssh_path = if path.ends_with(".git") {
        path.to_string()
    } else {
        format!("{}.git", path)
    };
    Some(format!("git@{}:{}", target_host, ssh_path))
}

/// Returns `true` when Git has a non-empty `core.sshCommand` configured either
/// in the repository's local config (when `repo_path` is provided) or in the
/// user's global/system Git config.
pub fn has_core_ssh_command(repo_path: Option<&Path>) -> bool {
    let config = repo_path
        .and_then(|path| git2::Repository::open(path).ok())
        .and_then(|repo| repo.config().ok())
        .or_else(|| git2::Config::open_default().ok());

    let Some(config) = config else {
        return false;
    };

    config
        .get_string("core.sshCommand")
        .map(|val| !val.trim().is_empty())
        .unwrap_or(false)
}

/// Builds a shell-safe `GIT_SSH_COMMAND` string (`ssh -i '<path>' -o IdentitiesOnly=yes -o BatchMode=yes`)
/// for an explicit private key path, rejecting relative paths, non-regular files,
/// UNC shares, control characters, shell metacharacters, and overly permissive
/// Unix file modes (`mode & 0o077 != 0`).
pub fn build_safe_ssh_command(key_path: &Path) -> Result<String> {
    if !key_path.is_absolute() {
        return Err(GitdudaError::OperationFailed(format!(
            "SSH key path must be absolute: {}",
            key_path.display()
        )));
    }

    let raw_str = key_path.to_str().ok_or_else(|| {
        GitdudaError::OperationFailed("SSH key path is not valid UTF-8".to_string())
    })?;
    if raw_str.is_empty() {
        return Err(GitdudaError::OperationFailed(
            "SSH key path must not be empty".to_string(),
        ));
    }

    #[cfg(windows)]
    let cleaned = if let Some(rest) = raw_str.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            rest
        } else {
            return Err(GitdudaError::OperationFailed(format!(
                "Unsupported verbatim or UNC SSH key path: {}",
                key_path.display()
            )));
        }
    } else if raw_str.starts_with(r"\\") || raw_str.starts_with("//") {
        return Err(GitdudaError::OperationFailed(format!(
            "UNC SSH key paths are not allowed: {}",
            key_path.display()
        )));
    } else {
        raw_str
    };

    #[cfg(not(windows))]
    let cleaned = raw_str;

    if let Some(bad_char) = cleaned.chars().find(|&c| is_forbidden_ssh_path_char(c)) {
        return Err(GitdudaError::OperationFailed(format!(
            "SSH key path contains forbidden character {:?}: {}",
            bad_char,
            key_path.display()
        )));
    }

    let meta = std::fs::metadata(key_path).map_err(|e| {
        GitdudaError::OperationFailed(format!(
            "Cannot access SSH key '{}': {}",
            key_path.display(),
            e
        ))
    })?;
    if !meta.is_file() {
        return Err(GitdudaError::OperationFailed(format!(
            "SSH key path is not a regular file: {}",
            key_path.display()
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        if mode & 0o077 != 0 {
            return Err(GitdudaError::OperationFailed(format!(
                "SSH private key '{}' has overly permissive permissions ({:03o}); run `chmod 600`",
                key_path.display(),
                mode & 0o777
            )));
        }
    }

    #[cfg(windows)]
    let normalized = cleaned.replace('\\', "/");
    #[cfg(not(windows))]
    let normalized = cleaned.to_string();

    Ok(format!(
        "ssh -i '{}' -o IdentitiesOnly=yes -o BatchMode=yes",
        normalized
    ))
}

fn is_forbidden_ssh_path_char(c: char) -> bool {
    if c.is_control() {
        return true;
    }
    #[cfg(not(windows))]
    if c == '\\' {
        return true;
    }
    matches!(
        c,
        '`' | '$'
            | ';'
            | '&'
            | '|'
            | '<'
            | '>'
            | '"'
            | '\''
            | '('
            | ')'
            | '{'
            | '}'
            | '*'
            | '?'
            | '['
            | ']'
            | '!'
    )
}

/// Performs a lightweight header inspection (reading at most 256 bytes) to
/// detect whether `key_path` is a passphrase-protected private key (encrypted
/// PEM or OpenSSH `PROTOCOL.key` with `ciphername`/`kdfname != "none"`).
///
/// All temporary buffers are zeroed before returning so no key fragments remain
/// in heap allocations.
pub fn is_ssh_key_encrypted(key_path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(key_path) else {
        return false;
    };

    let mut buf = Vec::with_capacity(256);
    if file.take(256).read_to_end(&mut buf).is_err() {
        buf.fill(0);
        return false;
    }

    let encrypted = if slice_contains(&buf, b"ENCRYPTED") {
        true
    } else {
        inspect_openssh_header_encrypted(&buf)
    };

    buf.fill(0);
    encrypted
}

fn inspect_openssh_header_encrypted(buf: &[u8]) -> bool {
    const OPENSSH_HEADER: &[u8] = b"-----BEGIN OPENSSH PRIVATE KEY-----";
    let Some(hdr_pos) = slice_find(buf, OPENSSH_HEADER) else {
        return false;
    };
    let after_hdr = &buf[hdr_pos + OPENSSH_HEADER.len()..];
    let Some(nl_pos) = after_hdr.iter().position(|&b| b == b'\n') else {
        return false;
    };
    let body = &after_hdr[nl_pos + 1..];

    let mut b64_buf = Vec::with_capacity(96);
    for &b in body {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'-' {
            break;
        }
        b64_buf.push(b);
        if b64_buf.len() == 96 {
            break;
        }
    }

    let usable_len = b64_buf.len() - (b64_buf.len() % 4);
    let encrypted = if usable_len > 0 {
        match base64::engine::general_purpose::STANDARD.decode(&b64_buf[..usable_len]) {
            Ok(mut decoded) => {
                let res = parse_openssh_protocol_key_encrypted(&decoded).unwrap_or(false);
                decoded.fill(0);
                res
            }
            Err(_) => false,
        }
    } else {
        false
    };

    b64_buf.fill(0);
    encrypted
}

fn parse_openssh_protocol_key_encrypted(decoded: &[u8]) -> Option<bool> {
    const MAGIC: &[u8] = b"openssh-key-v1\0";
    let rest = decoded.strip_prefix(MAGIC)?;
    let (cipher, rest) = read_ssh_length_prefixed(rest)?;
    if cipher != b"none" {
        return Some(true);
    }
    let (kdf, _) = read_ssh_length_prefixed(rest)?;
    Some(kdf != b"none")
}

fn read_ssh_length_prefixed(input: &[u8]) -> Option<(&[u8], &[u8])> {
    if input.len() < 4 {
        return None;
    }
    let len = u32::from_be_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let end = 4usize.checked_add(len)?;
    let body = input.get(4..end)?;
    let rest = input.get(end..)?;
    Some((body, rest))
}

fn slice_find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn slice_contains(haystack: &[u8], needle: &[u8]) -> bool {
    slice_find(haystack, needle).is_some()
}

/// Returns `true` when an SSH agent is available on the current platform
/// without spawning subprocesses or blocking on network/IPC I/O.
///
/// - On Windows: returns `true` when `SSH_AUTH_SOCK` is non-empty (Git Bash,
///   Pageant, or WSL relay) or when the native Windows OpenSSH Agent named pipe
///   (`\\.\pipe\openssh-ssh-agent`) exists.
/// - On Unix: returns `true` when `SSH_AUTH_SOCK` is non-empty and points to an
///   existing path on the filesystem.
pub fn is_ssh_agent_available() -> bool {
    let ssh_auth_sock = std::env::var_os("SSH_AUTH_SOCK");

    #[cfg(windows)]
    {
        is_ssh_agent_available_with_probe(ssh_auth_sock.as_deref(), || {
            windows_named_pipe_exists(Path::new(WINDOWS_OPENSSH_AGENT_PIPE))
        })
    }

    #[cfg(not(windows))]
    {
        is_ssh_agent_available_with_probe(ssh_auth_sock.as_deref(), || false)
    }
}

fn is_ssh_agent_available_with_probe(
    ssh_auth_sock: Option<&std::ffi::OsStr>,
    windows_pipe_probe: impl FnOnce() -> bool,
) -> bool {
    #[cfg(windows)]
    {
        let has_sock = ssh_auth_sock.is_some_and(|v| !v.is_empty());
        has_sock || windows_pipe_probe()
    }

    #[cfg(not(windows))]
    {
        let _ = windows_pipe_probe;
        ssh_auth_sock
            .filter(|v| !v.is_empty())
            .is_some_and(|sock| std::fs::metadata(Path::new(sock)).is_ok())
    }
}

#[cfg(windows)]
fn windows_named_pipe_exists(pipe_path: &Path) -> bool {
    match std::fs::metadata(pipe_path) {
        Ok(_) => true,
        Err(e) => {
            // ERROR_PIPE_BUSY (231) and PermissionDenied both indicate the pipe exists and is active.
            e.raw_os_error() == Some(231) || e.kind() == std::io::ErrorKind::PermissionDenied
        }
    }
}

/// Returns `true` when an SSH key or custom SSH command is available for
/// `remote_url`, checking in order:
/// 1. `core.sshCommand` in local or global Git config
/// 2. Matching `~/.ssh/config` block with at least one existing `IdentityFile` or
///    `CertificateFile` on disk
/// 3. Active SSH agent (`SSH_AUTH_SOCK` or native Windows OpenSSH Agent named pipe
///    `\\.\pipe\openssh-ssh-agent`) or a default key (`id_ed25519`, `id_rsa`, `id_ecdsa`)
///    in `~/.ssh/`, unless `IdentitiesOnly yes` blocks default keys.
pub fn has_configured_ssh_key(repo_path: Option<&Path>, remote_url: &str) -> bool {
    let has_core_ssh_cmd = has_core_ssh_command(repo_path);
    let home_dir = dirs::home_dir();
    let has_ssh_agent = is_ssh_agent_available();
    has_configured_ssh_key_with_env(
        has_core_ssh_cmd,
        remote_url,
        home_dir.as_deref(),
        has_ssh_agent,
    )
}

/// Fail-closed classification of `git`/OpenSSH stderr failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SshFailureClass {
    PublicKeyDenied,
    PassphraseRequired,
    BadKeyPermissions,
    HostKeyVerificationFailed,
    NetworkOrDns,
    Other,
}

impl SshFailureClass {
    /// Fail-closed: only an explicit public-key rejection may fall back to
    /// Profile HTTPS in `Auto` mode.
    pub fn allows_https_fallback(self) -> bool {
        matches!(self, Self::PublicKeyDenied)
    }
}

/// Classifies `git`/OpenSSH `stderr` output with strict fail-closed precedence:
/// MITM / host-key errors, insecure key permissions, passphrase prompts and
/// network/DNS failures always outrank secondary `Permission denied` or
/// `Could not read from remote repository` lines.
pub fn classify_ssh_failure(stderr: &str) -> SshFailureClass {
    let lower = stderr.to_lowercase();

    // 1. Anti-MITM / host key verification (highest priority)
    if lower.contains("host key verification failed")
        || lower.contains("remote host identification has changed")
        || lower.contains("possible dns spoofing")
        || lower.contains("man-in-the-middle attack")
        || lower.contains("are you sure you want to continue connecting")
        || (lower.contains("offending ") && lower.contains("key in "))
        || (lower.contains("host key for ") && lower.contains("has changed"))
    {
        return SshFailureClass::HostKeyVerificationFailed;
    }

    // 2. Local private-key permissions too open
    if lower.contains("unprotected private key file")
        || lower.contains("bad permissions")
        || (lower.contains("permissions ") && lower.contains("are too open"))
    {
        return SshFailureClass::BadKeyPermissions;
    }

    // 3. Key requires passphrase or agent refused operation
    if lower.contains("enter passphrase for key")
        || (lower.contains("passphrase")
            && (lower.contains("load key")
                || lower.contains("protected")
                || lower.contains("incorrect")
                || lower.contains("invalid format")
                || lower.contains("batchmode")))
        || lower.contains("agent refused operation")
    {
        return SshFailureClass::PassphraseRequired;
    }

    // 4. Network / DNS / transport failures
    if lower.contains("could not resolve hostname")
        || lower.contains("name or service not known")
        || lower.contains("no such host")
        || lower.contains("connection timed out")
        || lower.contains("operation timed out")
        || lower.contains("connection refused")
        || lower.contains("network is unreachable")
        || lower.contains("connection reset by peer")
        || lower.contains("kex_exchange_identification")
    {
        return SshFailureClass::NetworkOrDns;
    }

    // 5. Explicit public-key rejection
    if lower.contains("permission denied (publickey")
        || lower.contains("no such identity")
        || (lower.contains("could not read from remote repository")
            && (lower.contains("publickey")
                || lower.contains("permission denied")
                || lower.contains("authentication failed")))
    {
        return SshFailureClass::PublicKeyDenied;
    }

    // 6. Default fallback
    SshFailureClass::Other
}

/// Returns `true` when `stderr` from a `git`/OpenSSH invocation indicates an
/// explicit SSH key or public-key authentication failure (making a Profile HTTPS
/// fallback appropriate), as opposed to DNS/network/host-key errors.
pub fn is_ssh_auth_failure(stderr: &str) -> bool {
    classify_ssh_failure(stderr).allows_https_fallback()
}

fn has_configured_ssh_key_with_env(
    has_core_ssh_cmd: bool,
    remote_url: &str,
    home_dir: Option<&Path>,
    has_ssh_agent: bool,
) -> bool {
    if has_core_ssh_cmd {
        return true;
    }

    detect_ssh_config_or_default_credential(remote_url, home_dir, has_ssh_agent).is_some()
}

fn detect_ssh_config_or_default_credential(
    remote_url: &str,
    home_dir: Option<&Path>,
    has_ssh_agent: bool,
) -> Option<TransportDecisionReason> {
    let config = resolve_ssh_host_for_remote(remote_url, home_dir)?;

    if config.identity_files.iter().any(|path| path.is_file())
        || config.certificate_files.iter().any(|path| path.is_file())
    {
        return Some(TransportDecisionReason::SshConfigIdentityFile);
    }

    if config.identities_only {
        return None;
    }

    if has_ssh_agent {
        return Some(TransportDecisionReason::SshAgentAvailable);
    }

    if let Some(home) = home_dir {
        let ssh_dir = home.join(".ssh");
        if DEFAULT_SSH_KEY_NAMES
            .iter()
            .any(|name| ssh_dir.join(name).is_file())
        {
            return Some(TransportDecisionReason::DefaultSshKeyFound);
        }
    }

    None
}

/// Fail-closed unified planner deciding between SSH and Profile HTTPS transport.
pub fn resolve_transport_plan(
    repo_path: Option<&Path>,
    remote_url: &str,
    policy: RemoteTransportPolicy,
    explicit_ssh_key: Option<&Path>,
    has_token: bool,
) -> Result<(TransportPlan, TransportDecisionReason)> {
    let home_dir = dirs::home_dir();
    let has_env_git_ssh_command = std::env::var_os("GIT_SSH_COMMAND")
        .is_some_and(|val| !val.to_string_lossy().trim().is_empty());
    let has_core_ssh_cmd = has_core_ssh_command(repo_path);
    let has_ssh_agent = is_ssh_agent_available();

    resolve_transport_plan_with_env(
        remote_url,
        policy,
        explicit_ssh_key,
        has_token,
        home_dir.as_deref(),
        has_env_git_ssh_command,
        has_core_ssh_cmd,
        has_ssh_agent,
        crate::services::security::guard_remote_url,
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_transport_plan_with_env(
    remote_url: &str,
    policy: RemoteTransportPolicy,
    explicit_ssh_key: Option<&Path>,
    has_token: bool,
    home_dir: Option<&Path>,
    has_env_git_ssh_command: bool,
    has_core_ssh_cmd: bool,
    has_ssh_agent: bool,
    validate_security: impl FnOnce(&str) -> Result<()>,
) -> Result<(TransportPlan, TransportDecisionReason)> {
    match policy {
        RemoteTransportPolicy::SshOnly => {
            if let Some(key_path) = explicit_ssh_key {
                build_safe_ssh_command(key_path)?;
            }
            Ok((
                TransportPlan::SshOnly {
                    ssh_key_path: explicit_ssh_key.map(Path::to_path_buf),
                },
                TransportDecisionReason::ExplicitSshOnlyPolicy,
            ))
        }
        RemoteTransportPolicy::HttpsProfile => {
            if !has_token {
                return Err(GitdudaError::OperationFailed(
                    "Repository transport policy is set to HTTPS Profile, but no integration account token is available for this remote."
                        .to_string(),
                ));
            }
            let canonical_https_url = resolve_canonical_https_url(remote_url, home_dir).ok_or_else(
                || {
                    GitdudaError::OperationFailed(
                        "Repository transport policy is set to HTTPS Profile, but this remote URL cannot be mapped to a canonical HTTPS URL."
                            .to_string(),
                    )
                },
            )?;
            validate_security(&canonical_https_url)?;
            Ok((
                TransportPlan::HttpsProfileDirect {
                    canonical_https_url,
                },
                TransportDecisionReason::ExplicitHttpsProfilePolicy,
            ))
        }
        RemoteTransportPolicy::Auto => {
            let ssh_credential = if has_env_git_ssh_command {
                Some((None, TransportDecisionReason::UserEnvGitSshCommand))
            } else if has_core_ssh_cmd {
                Some((None, TransportDecisionReason::UserCoreSshCommand))
            } else if let Some(key_path) = explicit_ssh_key {
                build_safe_ssh_command(key_path)?;
                Some((
                    Some(key_path.to_path_buf()),
                    TransportDecisionReason::ProfileSshKey,
                ))
            } else {
                detect_ssh_config_or_default_credential(remote_url, home_dir, has_ssh_agent)
                    .map(|reason| (None, reason))
            };

            let canonical_https_url = if has_token {
                resolve_canonical_https_url(remote_url, home_dir)
            } else {
                None
            };

            match ssh_credential {
                Some((ssh_key_path, reason)) => match canonical_https_url {
                    Some(canonical) => Ok((
                        TransportPlan::SshFirstWithHttpsFallback {
                            ssh_key_path,
                            canonical_https_url: canonical,
                        },
                        reason,
                    )),
                    None => Ok((TransportPlan::SshOnly { ssh_key_path }, reason)),
                },
                None => match canonical_https_url {
                    Some(canonical) => Ok((
                        TransportPlan::HttpsProfileDirect {
                            canonical_https_url: canonical,
                        },
                        TransportDecisionReason::NoSshCredentialsUsingHttpsFallback,
                    )),
                    None => Ok((
                        TransportPlan::SshOnly { ssh_key_path: None },
                        TransportDecisionReason::MissingTokenOrCanonicalUrl,
                    )),
                },
            }
        }
    }
}

/// Resolves the effective [`TransportPlan`], decision reason, and [`RemoteTransportPolicy`]
/// for `repo_path` and `remote_url` from `unified_profiles.json`.
pub fn resolve_repo_transport_plan(
    repo_path: Option<&Path>,
    remote_url: &str,
    has_token: bool,
) -> Result<(
    TransportPlan,
    TransportDecisionReason,
    RemoteTransportPolicy,
)> {
    let config =
        crate::commands::unified_profiles::load_unified_profiles_config().unwrap_or_default();
    let home_dir = dirs::home_dir();
    let has_env_git_ssh_command = std::env::var_os("GIT_SSH_COMMAND")
        .is_some_and(|val| !val.to_string_lossy().trim().is_empty());
    let has_core_ssh_cmd = has_core_ssh_command(repo_path);
    let has_ssh_agent = is_ssh_agent_available();

    resolve_repo_transport_plan_with_env(
        &config,
        repo_path,
        remote_url,
        has_token,
        home_dir.as_deref(),
        has_env_git_ssh_command,
        has_core_ssh_cmd,
        has_ssh_agent,
        crate::services::security::guard_remote_url,
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_repo_transport_plan_with_env(
    config: &UnifiedProfilesConfig,
    repo_path: Option<&Path>,
    remote_url: &str,
    has_token: bool,
    home_dir: Option<&Path>,
    has_env_git_ssh_command: bool,
    has_core_ssh_cmd: bool,
    has_ssh_agent: bool,
    validate_security: impl FnOnce(&str) -> Result<()>,
) -> Result<(
    TransportPlan,
    TransportDecisionReason,
    RemoteTransportPolicy,
)> {
    let repo_str = repo_path.and_then(|p| p.to_str());
    let (policy, explicit_key_str) = config.resolve_effective_transport(repo_str, Some(remote_url));
    let has_repo_override_key = repo_str
        .and_then(|p| config.get_repo_transport_override(p))
        .and_then(|o| o.ssh_key_path.as_deref())
        .is_some_and(|s| !s.trim().is_empty());

    let expanded_key = explicit_key_str
        .as_deref()
        .map(|raw| expand_tilde(raw, home_dir));

    let (plan, mut reason) = resolve_transport_plan_with_env(
        remote_url,
        policy,
        expanded_key.as_deref(),
        has_token,
        home_dir,
        has_env_git_ssh_command,
        has_core_ssh_cmd,
        has_ssh_agent,
        validate_security,
    )?;

    if reason == TransportDecisionReason::ProfileSshKey && has_repo_override_key {
        reason = TransportDecisionReason::RepoOverrideSshKey;
    }

    Ok((plan, reason, policy))
}

/// Fail-closed guard ensuring non-SSH (e.g. `https://`) remotes cannot execute
/// when the effective repository/profile policy is `RemoteTransportPolicy::SshOnly`.
pub fn ensure_https_allowed_for_repo(repo_path: Option<&Path>, remote_url: &str) -> Result<()> {
    let config =
        crate::commands::unified_profiles::load_unified_profiles_config().unwrap_or_default();
    ensure_https_allowed_with_config(&config, repo_path, remote_url)
}

fn ensure_https_allowed_with_config(
    config: &UnifiedProfilesConfig,
    repo_path: Option<&Path>,
    remote_url: &str,
) -> Result<()> {
    let (policy, _) =
        config.resolve_effective_transport(repo_path.and_then(|p| p.to_str()), Some(remote_url));
    if policy == RemoteTransportPolicy::SshOnly && !is_ssh_remote(remote_url) {
        return Err(GitdudaError::OperationFailed(
            "Repository transport policy is set to SSH Only, so HTTPS remotes are blocked. Convert the remote URL to SSH or change the transport policy."
                .to_string(),
        ));
    }
    Ok(())
}

/// Inspects the effective transport, credential source, `~/.ssh/config` host
/// metadata, and safe SSH/HTTPS conversion URLs for a repository remote.
///
/// This operation is strictly read-only and local: it never spawns external
/// subprocesses or performs network traffic.
pub fn inspect_remote_transport_plan(
    repo_path: &Path,
    remote_name: &str,
    remote_url: &str,
    push_url: Option<&str>,
    has_profile_token: bool,
) -> RemoteTransportResolution {
    let config =
        crate::commands::unified_profiles::load_unified_profiles_config().unwrap_or_default();
    let home_dir = dirs::home_dir();
    let has_env_git_ssh_command = std::env::var_os("GIT_SSH_COMMAND")
        .is_some_and(|val| !val.to_string_lossy().trim().is_empty());
    let has_core_ssh_cmd = has_core_ssh_command(Some(repo_path));
    let has_ssh_agent = is_ssh_agent_available();

    inspect_remote_transport_plan_with_env(
        &config,
        repo_path,
        remote_name,
        remote_url,
        push_url,
        has_profile_token,
        home_dir.as_deref(),
        has_env_git_ssh_command,
        has_core_ssh_cmd,
        has_ssh_agent,
        crate::services::security::guard_remote_url,
    )
}

/// Variant of [`inspect_remote_transport_plan`] that reuses pre-loaded shared
/// config and host-level environment flags across a batch of repositories.
///
/// Accepts `has_global_core_ssh_command: bool` (pre-computed once via
/// `has_core_ssh_command(None)`) instead of a `git2::Config` handle so callers
/// can move the shared inputs safely across `.await` and `spawn_blocking`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_remote_transport_plan_with_shared_env(
    config: &UnifiedProfilesConfig,
    repo_path: &Path,
    remote_name: &str,
    remote_url: &str,
    push_url: Option<&str>,
    has_profile_token: bool,
    home_dir: Option<&Path>,
    has_env_git_ssh_command: bool,
    has_global_core_ssh_command: bool,
    has_ssh_agent: bool,
) -> RemoteTransportResolution {
    let has_local_core_ssh_command = git2::Repository::open(repo_path)
        .ok()
        .and_then(|repo| repo.config().ok())
        .and_then(|cfg| cfg.get_string("core.sshCommand").ok())
        .is_some_and(|val| !val.trim().is_empty());
    let has_core_ssh_cmd = has_local_core_ssh_command || has_global_core_ssh_command;

    inspect_remote_transport_plan_with_env(
        config,
        repo_path,
        remote_name,
        remote_url,
        push_url,
        has_profile_token,
        home_dir,
        has_env_git_ssh_command,
        has_core_ssh_cmd,
        has_ssh_agent,
        crate::services::security::guard_remote_url,
    )
}

#[allow(clippy::too_many_arguments)]
fn inspect_remote_transport_plan_with_env(
    config: &UnifiedProfilesConfig,
    repo_path: &Path,
    remote_name: &str,
    remote_url: &str,
    push_url: Option<&str>,
    has_profile_token: bool,
    home_dir: Option<&Path>,
    has_env_git_ssh_command: bool,
    has_core_ssh_cmd: bool,
    has_ssh_agent: bool,
    validate_security: impl FnOnce(&str) -> Result<()>,
) -> RemoteTransportResolution {
    let protocol = if is_ssh_remote(remote_url) {
        "ssh"
    } else if remote_url
        .trim()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
    {
        "https"
    } else {
        "other"
    };

    let repo_str = repo_path.to_str();
    let effective_profile = repo_str
        .and_then(|p| config.get_assigned_profile(p))
        .or_else(|| config.find_matching_profile(remote_url))
        .or_else(|| config.get_default_profile());
    let profile_ssh_host_alias = effective_profile
        .and_then(|p| p.ssh_host_alias.as_deref())
        .map(str::trim)
        .filter(|alias| !alias.is_empty())
        .map(str::to_string);
    let (policy, explicit_key_str) = config.resolve_effective_transport(repo_str, Some(remote_url));
    let has_repo_override_key = repo_str
        .and_then(|p| config.get_repo_transport_override(p))
        .and_then(|o| o.ssh_key_path.as_deref())
        .is_some_and(|s| !s.trim().is_empty());

    let normalized_push_url = push_url.filter(|p| !p.is_empty()).map(str::to_string);
    let has_separate_push_url = push_url.is_some_and(|p| !p.is_empty() && p != remote_url);

    if protocol == "ssh" {
        let ssh_host_details = crate::services::security::parse_remote_target(remote_url)
            .filter(|target| target.is_ssh)
            .map(|target| {
                let blocks = load_ssh_config(home_dir);
                let resolved = resolve_ssh_host(&blocks, &target.host);
                ResolvedSshHostDetails {
                    alias: target.host,
                    hostname: resolved.hostname,
                    port: resolved.port,
                    user: resolved.user,
                    proxy_jump: resolved.proxy_jump,
                }
            });
        let canonical_https_url = resolve_canonical_https_url(remote_url, home_dir);

        match resolve_repo_transport_plan_with_env(
            config,
            Some(repo_path),
            remote_url,
            has_profile_token,
            home_dir,
            has_env_git_ssh_command,
            has_core_ssh_cmd,
            has_ssh_agent,
            validate_security,
        ) {
            Ok((plan, reason, effective_policy)) => {
                let fallback_available =
                    matches!(plan, TransportPlan::SshFirstWithHttpsFallback { .. });
                let (effective_transport, effective_ssh_key_path) = match &plan {
                    TransportPlan::SshOnly { ssh_key_path }
                    | TransportPlan::SshFirstWithHttpsFallback { ssh_key_path, .. } => (
                        "ssh".to_string(),
                        ssh_key_path
                            .as_ref()
                            .map(|p| p.to_string_lossy().into_owned()),
                    ),
                    TransportPlan::HttpsProfileDirect { .. } => ("https".to_string(), None),
                };

                let credential_source = match reason {
                    TransportDecisionReason::UserEnvGitSshCommand
                    | TransportDecisionReason::UserCoreSshCommand => {
                        EffectiveCredentialSource::ManualCoreSshCommand
                    }
                    TransportDecisionReason::RepoOverrideSshKey => {
                        EffectiveCredentialSource::RepoOverrideKey
                    }
                    TransportDecisionReason::ProfileSshKey => {
                        EffectiveCredentialSource::ProfileSshKey
                    }
                    TransportDecisionReason::SshConfigIdentityFile => {
                        EffectiveCredentialSource::SshConfig
                    }
                    TransportDecisionReason::SshAgentAvailable => {
                        EffectiveCredentialSource::SshAgent
                    }
                    TransportDecisionReason::DefaultSshKeyFound => {
                        EffectiveCredentialSource::DefaultKey
                    }
                    TransportDecisionReason::ExplicitHttpsProfilePolicy
                    | TransportDecisionReason::NoSshCredentialsUsingHttpsFallback => {
                        EffectiveCredentialSource::HttpsProfileToken
                    }
                    TransportDecisionReason::MissingTokenOrCanonicalUrl => {
                        EffectiveCredentialSource::None
                    }
                    TransportDecisionReason::ExplicitSshOnlyPolicy => {
                        if has_env_git_ssh_command || has_core_ssh_cmd {
                            EffectiveCredentialSource::ManualCoreSshCommand
                        } else if explicit_key_str.is_some() {
                            if has_repo_override_key {
                                EffectiveCredentialSource::RepoOverrideKey
                            } else {
                                EffectiveCredentialSource::ProfileSshKey
                            }
                        } else {
                            match detect_ssh_config_or_default_credential(
                                remote_url,
                                home_dir,
                                has_ssh_agent,
                            ) {
                                Some(TransportDecisionReason::SshConfigIdentityFile) => {
                                    EffectiveCredentialSource::SshConfig
                                }
                                Some(TransportDecisionReason::SshAgentAvailable) => {
                                    EffectiveCredentialSource::SshAgent
                                }
                                Some(TransportDecisionReason::DefaultSshKeyFound) => {
                                    EffectiveCredentialSource::DefaultKey
                                }
                                _ => EffectiveCredentialSource::None,
                            }
                        }
                    }
                };

                RemoteTransportResolution {
                    remote_name: remote_name.to_string(),
                    remote_url: remote_url.to_string(),
                    push_url: normalized_push_url,
                    has_separate_push_url,
                    protocol: protocol.to_string(),
                    effective_transport,
                    policy: effective_policy,
                    credential_source,
                    decision_reason: Some(reason),
                    ssh_host_details,
                    effective_ssh_key_path,
                    canonical_https_url,
                    suggested_ssh_url: None,
                    profile_ssh_host_alias,
                    fallback_available,
                    blocking_error: None,
                }
            }
            Err(err) => RemoteTransportResolution {
                remote_name: remote_name.to_string(),
                remote_url: remote_url.to_string(),
                push_url: normalized_push_url,
                has_separate_push_url,
                protocol: protocol.to_string(),
                effective_transport: "unknown".to_string(),
                policy,
                credential_source: EffectiveCredentialSource::None,
                decision_reason: None,
                ssh_host_details,
                effective_ssh_key_path: None,
                canonical_https_url,
                suggested_ssh_url: None,
                profile_ssh_host_alias,
                fallback_available: false,
                blocking_error: Some(err.to_string()),
            },
        }
    } else if protocol == "https" {
        let blocking_error = ensure_https_allowed_with_config(config, Some(repo_path), remote_url)
            .err()
            .map(|e| e.to_string());
        RemoteTransportResolution {
            remote_name: remote_name.to_string(),
            remote_url: remote_url.to_string(),
            push_url: normalized_push_url,
            has_separate_push_url,
            protocol: protocol.to_string(),
            effective_transport: "https".to_string(),
            policy,
            credential_source: if has_profile_token {
                EffectiveCredentialSource::HttpsProfileToken
            } else {
                EffectiveCredentialSource::None
            },
            decision_reason: None,
            ssh_host_details: None,
            effective_ssh_key_path: None,
            canonical_https_url: Some(remote_url.to_string()),
            suggested_ssh_url: build_suggested_ssh_url(
                remote_url,
                profile_ssh_host_alias.as_deref(),
            ),
            profile_ssh_host_alias,
            fallback_available: false,
            blocking_error,
        }
    } else {
        let blocking_error = ensure_https_allowed_with_config(config, Some(repo_path), remote_url)
            .err()
            .map(|e| e.to_string());
        RemoteTransportResolution {
            remote_name: remote_name.to_string(),
            remote_url: remote_url.to_string(),
            push_url: normalized_push_url,
            has_separate_push_url,
            protocol: protocol.to_string(),
            effective_transport: "unknown".to_string(),
            policy,
            credential_source: EffectiveCredentialSource::None,
            decision_reason: None,
            ssh_host_details: None,
            effective_ssh_key_path: None,
            canonical_https_url: None,
            suggested_ssh_url: None,
            profile_ssh_host_alias,
            fallback_available: false,
            blocking_error,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    path: PathBuf,
    modified: Option<SystemTime>,
    len: u64,
}

impl FileFingerprint {
    fn capture(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        Some(Self {
            path: path.to_path_buf(),
            modified: meta.modified().ok(),
            len: meta.len(),
        })
    }

    fn matches_disk(&self) -> bool {
        let Ok(meta) = std::fs::metadata(&self.path) else {
            return false;
        };
        meta.modified().ok() == self.modified && meta.len() == self.len
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DirFingerprint {
    path: PathBuf,
    modified: Option<SystemTime>,
    entries: Vec<OsString>,
}

impl DirFingerprint {
    fn read_sorted_entries(path: &Path) -> Option<Vec<OsString>> {
        let dir = std::fs::read_dir(path).ok()?;
        let mut entries = Vec::new();
        for entry in dir {
            let entry = entry.ok()?;
            entries.push(entry.file_name());
        }
        entries.sort_unstable();
        Some(entries)
    }

    fn capture(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        let entries = Self::read_sorted_entries(path)?;
        Some(Self {
            path: path.to_path_buf(),
            modified: meta.modified().ok(),
            entries,
        })
    }

    fn matches_disk(&self) -> bool {
        let Ok(meta) = std::fs::metadata(&self.path) else {
            return false;
        };
        if meta.modified().ok() != self.modified {
            return false;
        }
        // Directory mtime on Linux has coarse kernel tick granularity and ext4 keeps st_size
        // constant within a block, so compare sorted entry names to catch fast creates/deletes.
        Self::read_sorted_entries(&self.path).is_some_and(|entries| entries == self.entries)
    }
}

#[derive(Debug, Default)]
struct LoadedSshConfig {
    config_path: PathBuf,
    root_existed: bool,
    blocks: Vec<SshHostBlock>,
    file_fingerprints: Vec<FileFingerprint>,
    watched_dirs: Vec<DirFingerprint>,
    missing_paths: Vec<PathBuf>,
}

#[derive(Debug, Clone)]
struct CachedSshConfig {
    config_path: PathBuf,
    root_existed: bool,
    file_fingerprints: Vec<FileFingerprint>,
    watched_dirs: Vec<DirFingerprint>,
    missing_paths: Vec<PathBuf>,
    blocks: Vec<SshHostBlock>,
}

impl CachedSshConfig {
    fn is_valid(&self) -> bool {
        if !self.root_existed {
            return !self.config_path.exists();
        }
        self.file_fingerprints
            .iter()
            .all(FileFingerprint::matches_disk)
            && self.watched_dirs.iter().all(DirFingerprint::matches_disk)
            && self.missing_paths.iter().all(|p| !p.exists())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CacheLookupStatus {
    Hit,
    Miss,
}

#[derive(Default)]
struct SshConfigCache(RwLock<HashMap<PathBuf, CachedSshConfig>>);

impl SshConfigCache {
    fn load(&self, home: &Path) -> Vec<SshHostBlock> {
        self.load_with_status(home).0
    }

    fn load_with_status(&self, home: &Path) -> (Vec<SshHostBlock>, CacheLookupStatus) {
        {
            let guard = match self.0.read() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Some(entry) = guard.get(home) {
                if entry.is_valid() {
                    return (entry.blocks.clone(), CacheLookupStatus::Hit);
                }
            }
        }

        let loaded = load_ssh_config_uncached(Some(home));
        let blocks = loaded.blocks;
        let cached = CachedSshConfig {
            config_path: loaded.config_path,
            root_existed: loaded.root_existed,
            file_fingerprints: loaded.file_fingerprints,
            watched_dirs: loaded.watched_dirs,
            missing_paths: loaded.missing_paths,
            blocks: blocks.clone(),
        };

        let mut guard = match self.0.write() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.retain(|h, _| h.exists());
        if guard.len() >= MAX_CACHED_HOMES && !guard.contains_key(home) {
            if let Some(k) = guard.keys().next().cloned() {
                guard.remove(&k);
            }
        }
        guard.insert(home.to_path_buf(), cached);

        (blocks, CacheLookupStatus::Miss)
    }

    fn invalidate(&self) {
        let mut guard = match self.0.write() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clear();
    }
}

fn load_ssh_config(home_dir: Option<&Path>) -> Vec<SshHostBlock> {
    let Some(home) = home_dir else {
        return Vec::new();
    };
    SSH_CONFIG_CACHE
        .get_or_init(SshConfigCache::default)
        .load(home)
}

/// Pre-warms [`SSH_CONFIG_CACHE`] once before inspecting a batch of repositories.
pub(crate) fn warm_ssh_config_cache(home_dir: Option<&Path>) {
    let _ = load_ssh_config(home_dir);
}

/// Lists concrete (non-wildcard, non-negated) `Host` aliases declared in
/// `~/.ssh/config`, preserving declaration order without duplicates.
pub(crate) fn list_ssh_host_aliases(home_dir: Option<&Path>) -> Vec<String> {
    let blocks = load_ssh_config(home_dir);
    let mut aliases = Vec::new();
    let mut seen = HashSet::new();

    for block in blocks {
        for pattern in block.patterns {
            let trimmed = pattern.trim();
            if trimmed.is_empty()
                || trimmed.contains('*')
                || trimmed.contains('?')
                || trimmed.contains('!')
            {
                continue;
            }
            if seen.insert(trimmed.to_string()) {
                aliases.push(trimmed.to_string());
            }
        }
    }

    aliases
}

fn load_ssh_config_uncached(home_dir: Option<&Path>) -> LoadedSshConfig {
    let Some(home) = home_dir else {
        return LoadedSshConfig::default();
    };
    let config_path = home.join(".ssh").join("config");
    if !config_path.is_file() {
        return LoadedSshConfig {
            config_path,
            root_existed: false,
            ..LoadedSshConfig::default()
        };
    }

    let mut loaded = LoadedSshConfig {
        config_path: config_path.clone(),
        root_existed: true,
        ..LoadedSshConfig::default()
    };
    let mut visited = HashSet::new();
    let default_patterns = vec!["*".to_string()];
    loaded.blocks = load_ssh_file_recursive(
        &config_path,
        home,
        0,
        &default_patterns,
        &mut visited,
        &mut loaded.file_fingerprints,
        &mut loaded.watched_dirs,
        &mut loaded.missing_paths,
    );
    loaded
}

#[allow(clippy::too_many_arguments)]
fn load_ssh_file_recursive(
    file_path: &Path,
    home: &Path,
    depth: usize,
    default_patterns: &[String],
    visited: &mut HashSet<PathBuf>,
    file_fingerprints: &mut Vec<FileFingerprint>,
    watched_dirs: &mut Vec<DirFingerprint>,
    missing_paths: &mut Vec<PathBuf>,
) -> Vec<SshHostBlock> {
    if depth > MAX_INCLUDE_DEPTH {
        tracing::warn!(
            "SSH config Include depth exceeded {} at {}",
            MAX_INCLUDE_DEPTH,
            file_path.display()
        );
        return Vec::new();
    }

    let canonical = std::fs::canonicalize(file_path).unwrap_or_else(|_| file_path.to_path_buf());
    if !visited.insert(canonical.clone()) {
        tracing::warn!(
            "Cyclic SSH config Include detected at {}",
            file_path.display()
        );
        return Vec::new();
    }

    let blocks = if let Ok(content) = std::fs::read_to_string(file_path) {
        if let Some(fp) = FileFingerprint::capture(file_path) {
            push_unique_fingerprint(file_fingerprints, fp);
        }
        parse_ssh_config_with_includes(
            &content,
            Some(home),
            default_patterns,
            &mut |pattern, active_patterns| {
                let resolved = resolve_include_path(pattern, home);
                let matched_files = expand_include_path(&resolved, watched_dirs, missing_paths);
                let mut included_blocks = Vec::new();
                for inc_path in matched_files {
                    included_blocks.extend(load_ssh_file_recursive(
                        &inc_path,
                        home,
                        depth + 1,
                        active_patterns,
                        visited,
                        file_fingerprints,
                        watched_dirs,
                        missing_paths,
                    ));
                }
                included_blocks
            },
        )
    } else {
        Vec::new()
    };

    visited.remove(&canonical);
    blocks
}

fn resolve_include_path(pattern: &str, home: &Path) -> PathBuf {
    let expanded = expand_tilde(pattern, Some(home));
    if !expanded.has_root()
        && !matches!(
            expanded.components().next(),
            Some(std::path::Component::Prefix(_))
        )
    {
        home.join(".ssh").join(expanded)
    } else {
        expanded
    }
}

fn has_wildcard(segment: &str) -> bool {
    segment.contains('*') || segment.contains('?')
}

fn expand_include_path(
    resolved_path: &Path,
    watched_dirs: &mut Vec<DirFingerprint>,
    missing_paths: &mut Vec<PathBuf>,
) -> Vec<PathBuf> {
    let components: Vec<std::path::Component<'_>> = resolved_path.components().collect();
    let first_wildcard_idx = components.iter().position(|c| match c {
        std::path::Component::Normal(s) => s.to_str().is_some_and(has_wildcard),
        _ => false,
    });

    let Some(idx) = first_wildcard_idx else {
        if resolved_path.is_file() {
            return vec![resolved_path.to_path_buf()];
        }
        if !resolved_path.exists() {
            push_unique_path(missing_paths, resolved_path.to_path_buf());
        }
        return Vec::new();
    };

    let mut fixed_prefix = PathBuf::new();
    for component in &components[..idx] {
        fixed_prefix.push(component.as_os_str());
    }
    if fixed_prefix.as_os_str().is_empty() {
        fixed_prefix.push(".");
    }

    if !fixed_prefix.exists() {
        push_unique_path(missing_paths, fixed_prefix);
        return Vec::new();
    }
    if !fixed_prefix.is_dir() {
        return Vec::new();
    }

    let mut results = Vec::new();
    expand_glob_components(
        &fixed_prefix,
        &components[idx..],
        watched_dirs,
        missing_paths,
        &mut results,
    );
    results.sort();
    results
}

fn expand_glob_components(
    current_dir: &Path,
    remaining: &[std::path::Component<'_>],
    watched_dirs: &mut Vec<DirFingerprint>,
    missing_paths: &mut Vec<PathBuf>,
    results: &mut Vec<PathBuf>,
) {
    let Some((head, tail)) = remaining.split_first() else {
        return;
    };

    match head {
        std::path::Component::Normal(seg) => {
            if let Some(pattern) = seg.to_str().filter(|s| has_wildcard(s)) {
                if !watched_dirs
                    .iter()
                    .any(|existing| existing.path == current_dir)
                {
                    if let Some(fp) = DirFingerprint::capture(current_dir) {
                        watched_dirs.push(fp);
                    }
                }
                let Ok(entries) = std::fs::read_dir(current_dir) else {
                    return;
                };

                let mut matched_paths = Vec::new();
                for entry in entries.flatten() {
                    let file_name = entry.file_name();
                    let Some(name_str) = file_name.to_str() else {
                        continue;
                    };
                    let is_match = {
                        #[cfg(windows)]
                        {
                            wildcard_match(
                                &pattern.to_ascii_lowercase(),
                                &name_str.to_ascii_lowercase(),
                            )
                        }
                        #[cfg(not(windows))]
                        {
                            wildcard_match(pattern, name_str)
                        }
                    };
                    if !is_match {
                        continue;
                    }
                    let entry_path = entry.path();
                    if tail.is_empty() {
                        if entry_path.is_file() {
                            matched_paths.push(entry_path);
                        }
                    } else if entry_path.is_dir() {
                        matched_paths.push(entry_path);
                    }
                }

                matched_paths.sort();
                if tail.is_empty() {
                    results.extend(matched_paths);
                } else {
                    for subdir in matched_paths {
                        expand_glob_components(&subdir, tail, watched_dirs, missing_paths, results);
                    }
                }
            } else {
                let next = current_dir.join(seg);
                if tail.is_empty() {
                    if next.is_file() {
                        results.push(next);
                    } else if !next.exists() {
                        push_unique_path(missing_paths, next);
                    }
                } else if next.is_dir() {
                    expand_glob_components(&next, tail, watched_dirs, missing_paths, results);
                } else if !next.exists() {
                    push_unique_path(missing_paths, next);
                }
            }
        }
        std::path::Component::CurDir => {
            if !tail.is_empty() {
                expand_glob_components(current_dir, tail, watched_dirs, missing_paths, results);
            }
        }
        std::path::Component::ParentDir => {
            let next = current_dir.join("..");
            if !tail.is_empty() && next.is_dir() {
                expand_glob_components(&next, tail, watched_dirs, missing_paths, results);
            }
        }
        std::path::Component::RootDir | std::path::Component::Prefix(_) => {}
    }
}

fn push_unique_fingerprint(list: &mut Vec<FileFingerprint>, fp: FileFingerprint) {
    if !list.iter().any(|existing| existing.path == fp.path) {
        list.push(fp);
    }
}

fn push_unique_path(list: &mut Vec<PathBuf>, path: PathBuf) {
    if !list.contains(&path) {
        list.push(path);
    }
}

fn apply_directive(block: &mut SshHostBlock, kw: &str, value: &str, home_dir: Option<&Path>) {
    let cleaned = unquote(value.trim());
    if cleaned.is_empty() {
        return;
    }

    match kw {
        "hostname" => {
            if block.hostname.is_none() {
                block.hostname = Some(cleaned.to_string());
            }
        }
        "user" => {
            if block.user.is_none() {
                block.user = Some(cleaned.to_string());
            }
        }
        "port" => {
            if block.port.is_none() {
                if let Ok(port) = cleaned.parse::<u16>() {
                    block.port = Some(port);
                }
            }
        }
        "identityfile" => {
            block.identity_files.push(expand_tilde(cleaned, home_dir));
        }
        "certificatefile" => {
            block
                .certificate_files
                .push(expand_tilde(cleaned, home_dir));
        }
        "identitiesonly" if block.identities_only.is_none() => {
            match cleaned.to_ascii_lowercase().as_str() {
                "yes" => block.identities_only = Some(true),
                "no" => block.identities_only = Some(false),
                _ => {}
            }
        }
        "proxyjump" if block.proxy_jump.is_none() => {
            block.proxy_jump = Some(cleaned.to_string());
        }
        _ => {}
    }
}

/// Strips `#` comments outside double-quoted strings.
fn strip_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '#' if !in_quotes => return &line[..idx],
            _ => {}
        }
    }
    line
}

/// Splits an `ssh_config` line into `(keyword, value)` supporting both
/// whitespace and `=` separators (`Keyword value`, `Keyword=value`, `Keyword = value`).
fn split_directive(line: &str) -> Option<(&str, &str)> {
    let sep_idx = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let keyword = &line[..sep_idx];
    if keyword.is_empty() {
        return None;
    }
    let rest = line[sep_idx..].trim_start();
    let value = rest.strip_prefix('=').unwrap_or(rest).trim();
    if value.is_empty() {
        return None;
    }
    Some((keyword, value))
}

/// Splits whitespace-separated tokens while preserving double-quoted segments.
fn split_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in input.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn unquote(value: &str) -> &str {
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

fn expand_tilde(path_str: &str, home_dir: Option<&Path>) -> PathBuf {
    if let Some(home) = home_dir {
        if path_str == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = path_str
            .strip_prefix("~/")
            .or_else(|| path_str.strip_prefix("~\\"))
        {
            return home.join(rest);
        }
    }
    PathBuf::from(path_str)
}

/// Evaluates whether a `Host` directive's pattern list matches `host_alias`.
///
/// OpenSSH requires at least one positive pattern match and zero negated (`!`)
/// pattern matches.
fn host_block_matches(patterns: &[String], host_alias: &str) -> bool {
    let target = host_alias.to_ascii_lowercase();
    let mut matched_positive = false;

    for raw_pattern in patterns {
        if let Some(negated) = raw_pattern.strip_prefix('!') {
            if wildcard_match(&negated.to_ascii_lowercase(), &target) {
                return false;
            }
        } else if wildcard_match(&raw_pattern.to_ascii_lowercase(), &target) {
            matched_positive = true;
        }
    }

    matched_positive
}

/// Glob-style wildcard matching supporting `*` (0+ chars) and `?` (1 char).
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();

    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }

    pi == p.len()
}

/// Extracts the repository path from an SSH remote URL (`ssh://...` or
/// `[user@]host:path`), stripped of any leading `/`.
fn extract_ssh_repo_path(remote_url: &str) -> Option<String> {
    let trimmed = remote_url.trim();
    if trimmed.contains("://") {
        let parsed = url::Url::parse(trimmed).ok()?;
        let path = parsed.path().trim_start_matches('/');
        if path.is_empty() {
            return None;
        }
        return Some(path.to_string());
    }

    let rest = match trimmed.find(['@', ':', '/']) {
        Some(at) if trimmed.as_bytes()[at] == b'@' => &trimmed[at + 1..],
        _ => trimmed,
    };

    let colon = if rest.starts_with('[') {
        let end = rest.find(']')?;
        rest[end..].find(':').map(|i| end + i)?
    } else {
        rest.find(':')?
    };

    let path = rest[colon + 1..].trim_start_matches('/');
    if path.is_empty() {
        return None;
    }
    Some(path.to_string())
}

/// Normalizes known alternate SSH hostnames into their canonical HTTPS equivalents.
fn normalize_canonical_https_url(hostname: &str, repo_path: &str) -> String {
    match hostname {
        "ssh.github.com" => format!("https://github.com/{}", repo_path),
        "altssh.gitlab.com" => format!("https://gitlab.com/{}", repo_path),
        "altssh.bitbucket.org" => format!("https://bitbucket.org/{}", repo_path),
        "ssh.dev.azure.com" => {
            if let Some(rest) = repo_path.strip_prefix("v3/") {
                let mut parts = rest.splitn(3, '/');
                if let (Some(org), Some(project), Some(repo)) =
                    (parts.next(), parts.next(), parts.next())
                {
                    if !org.is_empty() && !project.is_empty() && !repo.is_empty() {
                        return format!("https://dev.azure.com/{}/{}/_git/{}", org, project, repo);
                    }
                }
            }
            format!("https://{}/{}", hostname, repo_path)
        }
        _ => format!("https://{}/{}", hostname, repo_path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn write_ssh_config(home: &Path, content: &str) {
        let ssh_dir = home.join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create .ssh dir");
        fs::write(ssh_dir.join("config"), content).expect("write ssh config");
    }

    #[test]
    fn test_is_ssh_remote_delegates_to_security_parser() {
        assert!(is_ssh_remote("git@github-rdias612:rdias612/racha.git"));
        assert!(is_ssh_remote("github-rdias612:rdias612/racha.git"));
        assert!(is_ssh_remote(
            "ssh://git@github-rdias612/rdias612/racha.git"
        ));
        assert!(is_ssh_remote(
            "ssh://git@ssh.github.com:443/rdias612/racha.git"
        ));
        assert!(is_ssh_remote("git+ssh://git@github.com/rdias612/racha.git"));

        assert!(!is_ssh_remote("https://github.com/rdias612/racha.git"));
        assert!(!is_ssh_remote("http://github.com/rdias612/racha.git"));
        assert!(!is_ssh_remote("file:///tmp/repo.git"));
        assert!(!is_ssh_remote("C:\\repos\\app.git"));
    }

    #[test]
    fn test_parse_and_resolve_real_world_github_alias() {
        let home = PathBuf::from("/fake/home");
        let cfg = r#"
# Personal GitHub account
Host github-rdias612
    HostName github.com
    User git
    Port 22
    IdentityFile ~/.ssh/id_ed25519_rdias612
    IdentitiesOnly yes

Host *
    HostName fallback.example.com
    IdentityFile ~/.ssh/id_default
    IdentitiesOnly no
"#;

        let blocks = parse_ssh_config(cfg, Some(&home));
        assert_eq!(blocks.len(), 2);

        let resolved = resolve_ssh_host(&blocks, "github-rdias612");
        assert_eq!(resolved.hostname.as_deref(), Some("github.com"));
        assert_eq!(resolved.user.as_deref(), Some("git"));
        assert_eq!(resolved.port, Some(22));
        assert!(resolved.identities_only);
        assert_eq!(
            resolved.identity_files,
            vec![
                home.join(".ssh/id_ed25519_rdias612"),
                home.join(".ssh/id_default"),
            ]
        );
    }

    #[test]
    fn test_parse_wildcards_negation_quotes_and_equals_syntax() {
        let home = PathBuf::from("/fake/home");
        let cfg = r#"
Host *.corp.example.com !bastion.corp.example.com
    HostName = git.corp.internal
    User=deploy
    IdentityFile "~/.ssh/corp key"

Host git-?
    HostName single-char.example.com

Match host ignored.example.com
    HostName should-not-leak.example.com
"#;

        let blocks = parse_ssh_config(cfg, Some(&home));
        assert_eq!(blocks.len(), 2);

        let corp = resolve_ssh_host(&blocks, "app.corp.example.com");
        assert_eq!(corp.hostname.as_deref(), Some("git.corp.internal"));
        assert_eq!(corp.user.as_deref(), Some("deploy"));
        assert_eq!(corp.identity_files, vec![home.join(".ssh/corp key")]);

        // Negated pattern must prevent matching the first block
        let bastion = resolve_ssh_host(&blocks, "bastion.corp.example.com");
        assert_eq!(bastion.hostname, None);

        // `?` matches exactly one character
        let single = resolve_ssh_host(&blocks, "git-1");
        assert_eq!(single.hostname.as_deref(), Some("single-char.example.com"));
        let multi = resolve_ssh_host(&blocks, "git-12");
        assert_eq!(multi.hostname, None);
    }

    #[test]
    fn test_resolve_canonical_https_url_with_alias_and_loginless_url() {
        let temp = TempDir::new().expect("temp dir");
        write_ssh_config(
            temp.path(),
            r#"
Host github-rdias612
    HostName github.com
    User git
    IdentityFile ~/.ssh/id_ed25519_rdias612
"#,
        );

        assert_eq!(
            resolve_canonical_https_url(
                "git@github-rdias612:rdias612/racha.git",
                Some(temp.path())
            ),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
        assert_eq!(
            resolve_canonical_https_url(
                "ssh://git@github-rdias612/rdias612/racha.git",
                Some(temp.path())
            ),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
        // Login-less scp-like form
        assert_eq!(
            resolve_canonical_https_url("github-rdias612:rdias612/racha.git", Some(temp.path())),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
        // Non-SSH URL returns None
        assert_eq!(
            resolve_canonical_https_url("https://github.com/rdias612/racha.git", Some(temp.path())),
            None
        );
    }

    #[test]
    fn test_resolve_canonical_https_url_without_ssh_config() {
        let temp = TempDir::new().expect("temp dir");
        // No ~/.ssh/config present: keeps original host
        assert_eq!(
            resolve_canonical_https_url("git@github.com:rdias612/racha.git", Some(temp.path())),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
        assert_eq!(
            resolve_canonical_https_url("git@github.com:rdias612/racha.git", None),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
    }

    #[test]
    fn test_resolve_canonical_https_url_alternate_ssh_endpoints() {
        let temp = TempDir::new().expect("temp dir");
        write_ssh_config(
            temp.path(),
            r#"
Host gh-443
    HostName ssh.github.com
    Port 443
"#,
        );

        // 1. ssh.github.com (direct and via Host alias)
        assert_eq!(
            resolve_canonical_https_url(
                "ssh://git@ssh.github.com:443/rdias612/racha.git",
                Some(temp.path())
            ),
            Some("https://github.com/rdias612/racha.git".to_string())
        );
        assert_eq!(
            resolve_canonical_https_url("git@gh-443:rdias612/racha.git", Some(temp.path())),
            Some("https://github.com/rdias612/racha.git".to_string())
        );

        // 2. altssh.gitlab.com
        assert_eq!(
            resolve_canonical_https_url(
                "ssh://git@altssh.gitlab.com:443/group/sub/repo.git",
                Some(temp.path())
            ),
            Some("https://gitlab.com/group/sub/repo.git".to_string())
        );

        // 3. altssh.bitbucket.org
        assert_eq!(
            resolve_canonical_https_url(
                "git@altssh.bitbucket.org:team/project.git",
                Some(temp.path())
            ),
            Some("https://bitbucket.org/team/project.git".to_string())
        );

        // 4. ssh.dev.azure.com/v3/{org}/{project}/{repo}
        assert_eq!(
            resolve_canonical_https_url(
                "git@ssh.dev.azure.com:v3/myorg/myproject/myrepo",
                Some(temp.path())
            ),
            Some("https://dev.azure.com/myorg/myproject/_git/myrepo".to_string())
        );
        assert_eq!(
            resolve_canonical_https_url(
                "ssh://git@ssh.dev.azure.com/v3/myorg/myproject/myrepo",
                Some(temp.path())
            ),
            Some("https://dev.azure.com/myorg/myproject/_git/myrepo".to_string())
        );
    }

    #[test]
    fn test_has_configured_ssh_key_respects_identity_file_and_identities_only() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create .ssh dir");

        // Create a default key so we can test IdentitiesOnly blocking it
        fs::write(ssh_dir.join("id_ed25519"), "fake-default-key").expect("write default key");

        write_ssh_config(
            temp.path(),
            r#"
Host github-with-key
    HostName github.com
    IdentityFile ~/.ssh/id_ed25519_custom
    IdentitiesOnly yes

Host github-missing-key
    HostName github.com
    IdentityFile ~/.ssh/id_ed25519_missing
    IdentitiesOnly yes

Host github-fallback-default
    HostName github.com
    IdentityFile ~/.ssh/id_ed25519_missing
"#,
        );

        fs::write(ssh_dir.join("id_ed25519_custom"), "fake-custom-key").expect("write custom key");

        // Explicit existing IdentityFile -> true
        assert!(has_configured_ssh_key_with_env(
            false,
            "git@github-with-key:rdias612/racha.git",
            Some(temp.path()),
            false,
        ));

        // Missing IdentityFile + IdentitiesOnly yes -> false even with default key & SSH_AUTH_SOCK
        assert!(!has_configured_ssh_key_with_env(
            false,
            "git@github-missing-key:rdias612/racha.git",
            Some(temp.path()),
            true,
        ));

        // Missing IdentityFile without IdentitiesOnly -> falls back to default key in ~/.ssh/
        assert!(has_configured_ssh_key_with_env(
            false,
            "git@github-fallback-default:rdias612/racha.git",
            Some(temp.path()),
            false,
        ));
    }

    #[test]
    fn test_has_configured_ssh_key_detects_agent_and_core_ssh_command() {
        let temp = TempDir::new().expect("temp dir");
        let empty_home = temp.path().join("home");
        fs::create_dir_all(&empty_home).expect("create home");

        // No config, no default keys, no agent -> false
        assert!(!has_configured_ssh_key_with_env(
            false,
            "git@github.com:rdias612/racha.git",
            Some(&empty_home),
            false,
        ));

        // With SSH_AUTH_SOCK active -> true
        assert!(has_configured_ssh_key_with_env(
            false,
            "git@github.com:rdias612/racha.git",
            Some(&empty_home),
            true,
        ));

        // With local repo core.sshCommand -> true even without keys or agent
        let repo_dir = temp.path().join("repo");
        let repo = git2::Repository::init(&repo_dir).expect("init repo");
        repo.config()
            .expect("repo config")
            .set_str("core.sshCommand", "ssh -i /custom/key")
            .expect("set core.sshCommand");

        let has_cmd = has_core_ssh_command(Some(&repo_dir));
        assert!(has_cmd);
        assert!(has_configured_ssh_key_with_env(
            has_cmd,
            "git@github.com:rdias612/racha.git",
            Some(&empty_home),
            false,
        ));
    }

    #[test]
    fn test_is_ssh_agent_available_with_probe_and_identities_only_precedence() {
        #[cfg(windows)]
        {
            use std::ffi::OsStr;

            // Native Windows OpenSSH Agent pipe present without SSH_AUTH_SOCK -> true
            assert!(is_ssh_agent_available_with_probe(None, || true));
            assert!(is_ssh_agent_available_with_probe(
                Some(OsStr::new("")),
                || true
            ));

            // Non-empty SSH_AUTH_SOCK without pipe -> true
            assert!(is_ssh_agent_available_with_probe(
                Some(OsStr::new(r"\\.\pipe\custom-ssh-agent")),
                || false
            ));

            // Neither SSH_AUTH_SOCK nor pipe -> false
            assert!(!is_ssh_agent_available_with_probe(None, || false));
            assert!(!windows_named_pipe_exists(Path::new(
                r"\\.\pipe\gitduda-nonexistent-test-pipe-0000"
            )));
        }

        #[cfg(not(windows))]
        {
            use std::ffi::OsStr;

            let temp = TempDir::new().expect("temp dir");
            let missing_sock = temp.path().join("missing.sock");
            let existing_non_file = temp.path().join("agent.sock");
            fs::create_dir_all(&existing_non_file).expect("create existing non-file path");
            assert!(!existing_non_file.is_file());

            assert!(!is_ssh_agent_available_with_probe(None, || true));
            assert!(!is_ssh_agent_available_with_probe(
                Some(OsStr::new("")),
                || true
            ));
            assert!(!is_ssh_agent_available_with_probe(
                Some(missing_sock.as_os_str()),
                || true
            ));
            assert!(is_ssh_agent_available_with_probe(
                Some(existing_non_file.as_os_str()),
                || false
            ));
        }

        // IdentitiesOnly yes without valid IdentityFile/CertificateFile must return false
        // even when an SSH agent is active.
        let temp = TempDir::new().expect("temp dir");
        write_ssh_config(
            temp.path(),
            r#"
Host github-strict
    HostName github.com
    IdentitiesOnly yes
"#,
        );
        assert!(!has_configured_ssh_key_with_env(
            false,
            "git@github-strict:rdias612/racha.git",
            Some(temp.path()),
            true,
        ));
    }

    #[test]
    fn test_is_ssh_auth_failure_classification() {
        assert!(is_ssh_auth_failure(
            "git@github.com: Permission denied (publickey).\r\nfatal: Could not read from remote repository."
        ));
        assert!(is_ssh_auth_failure(
            "no such identity: /home/user/.ssh/id_missing: No such file or directory"
        ));
        assert!(is_ssh_auth_failure(
            "Permission denied, please try again.\nfatal: Could not read from remote repository."
        ));

        // Non-auth errors must NOT trigger auth fallback
        assert!(!is_ssh_auth_failure(
            "ssh: Could not resolve hostname github-rdias612: Name or service not known"
        ));
        assert!(!is_ssh_auth_failure(
            "Host key verification failed.\nfatal: Could not read from remote repository."
        ));
        assert!(!is_ssh_auth_failure(
            "ERROR: Repository not found.\nfatal: Could not read from remote repository."
        ));
        assert!(!is_ssh_auth_failure(
            "ssh: connect to host github.com port 22: Connection timed out"
        ));
    }

    #[test]
    fn test_classify_ssh_failure_anti_mitm_and_all_variants() {
        // 1. HostKeyVerificationFailed (highest precedence, even with secondary lines)
        let mitm_composite = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
            @    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n\
            @@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
            Permission denied (publickey).\n\
            fatal: Could not read from remote repository.";
        assert_eq!(
            classify_ssh_failure(mitm_composite),
            SshFailureClass::HostKeyVerificationFailed
        );
        assert!(!SshFailureClass::HostKeyVerificationFailed.allows_https_fallback());
        assert!(!is_ssh_auth_failure(mitm_composite));

        for msg in [
            "Host key verification failed.\nfatal: Could not read from remote repository.",
            "WARNING: POSSIBLE DNS SPOOFING DETECTED!",
            "Someone could be eavesdropping on you right now (man-in-the-middle attack)!",
            "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
            "Offending ED25519 key in /home/u/.ssh/known_hosts:4\nPermission denied (publickey).",
            "Host key for github.com has changed and you have requested strict checking.",
        ] {
            assert_eq!(
                classify_ssh_failure(msg),
                SshFailureClass::HostKeyVerificationFailed,
                "expected HostKeyVerificationFailed for: {msg}"
            );
        }

        // 2. BadKeyPermissions (beats secondary Permission denied (publickey))
        let bad_perms_composite = "Permissions 0644 for '/home/u/.ssh/id_ed25519' are too open.\n\
            It is required that your private key files are NOT accessible by others.\n\
            Permission denied (publickey).";
        assert_eq!(
            classify_ssh_failure(bad_perms_composite),
            SshFailureClass::BadKeyPermissions
        );
        assert!(!SshFailureClass::BadKeyPermissions.allows_https_fallback());

        for msg in [
            "WARNING: UNPROTECTED PRIVATE KEY FILE!",
            "Bad permissions on '/home/u/.ssh/id_ed25519'.",
        ] {
            assert_eq!(
                classify_ssh_failure(msg),
                SshFailureClass::BadKeyPermissions,
                "expected BadKeyPermissions for: {msg}"
            );
        }

        // 3. PassphraseRequired
        for msg in [
            "Enter passphrase for key '/home/u/.ssh/id_ed25519':",
            "Load key \"/home/u/.ssh/id_ed25519\": invalid format (passphrase)",
            "Passphrase required under BatchMode=yes\nPermission denied (publickey).",
            "Key is protected by passphrase; incorrect passphrase supplied",
            "sign_and_send_pubkey: agent refused operation",
        ] {
            let class = classify_ssh_failure(msg);
            assert_eq!(
                class,
                SshFailureClass::PassphraseRequired,
                "expected PassphraseRequired for: {msg}"
            );
            assert!(!class.allows_https_fallback());
        }

        // 4. NetworkOrDns
        for msg in [
            "ssh: Could not resolve hostname github.com: Name or service not known",
            "ssh: connect to host github.com port 22: Connection timed out",
            "ssh: connect to host github.com port 22: Operation timed out",
            "ssh: connect to host github.com port 22: Connection refused",
            "ssh: connect to host github.com port 22: Network is unreachable",
            "kex_exchange_identification: read: Connection reset by peer",
            "ssh: no such host",
        ] {
            let class = classify_ssh_failure(msg);
            assert_eq!(
                class,
                SshFailureClass::NetworkOrDns,
                "expected NetworkOrDns for: {msg}"
            );
            assert!(!class.allows_https_fallback());
        }

        // 5. PublicKeyDenied (the ONLY variant allowing HTTPS fallback)
        for msg in [
            "git@github.com: Permission denied (publickey).\r\nfatal: Could not read from remote repository.",
            "no such identity: /home/user/.ssh/id_missing: No such file or directory",
            "Authentication failed\nfatal: Could not read from remote repository.",
        ] {
            let class = classify_ssh_failure(msg);
            assert_eq!(
                class,
                SshFailureClass::PublicKeyDenied,
                "expected PublicKeyDenied for: {msg}"
            );
            assert!(class.allows_https_fallback());
        }

        // 6. Other
        for msg in [
            "ERROR: Repository not found.\nfatal: Could not read from remote repository.",
            "remote: User does not have write permission to this repository.",
        ] {
            let class = classify_ssh_failure(msg);
            assert_eq!(class, SshFailureClass::Other, "expected Other for: {msg}");
            assert!(!class.allows_https_fallback());
        }
    }

    #[test]
    fn test_certificate_file_satisfies_identities_only_without_identity_file() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create .ssh dir");
        fs::write(ssh_dir.join("id_ed25519-cert.pub"), "fake-cert").expect("write cert");

        write_ssh_config(
            temp.path(),
            r#"
Host github-cert
    HostName github.com
    CertificateFile ~/.ssh/id_ed25519-cert.pub
    IdentitiesOnly yes

Host github-cert-missing
    HostName github.com
    CertificateFile ~/.ssh/missing-cert.pub
    IdentitiesOnly yes
"#,
        );

        let resolved =
            resolve_ssh_host_for_remote("git@github-cert:rdias612/racha.git", Some(temp.path()))
                .expect("resolved ssh config");
        assert_eq!(
            resolved.certificate_files,
            vec![ssh_dir.join("id_ed25519-cert.pub")]
        );
        assert!(resolved.identities_only);

        assert!(has_configured_ssh_key_with_env(
            false,
            "git@github-cert:rdias612/racha.git",
            Some(temp.path()),
            false,
        ));
        assert!(!has_configured_ssh_key_with_env(
            false,
            "git@github-cert-missing:rdias612/racha.git",
            Some(temp.path()),
            true,
        ));
    }

    #[test]
    fn test_proxy_jump_first_match_wins_and_none_override() {
        let cfg = r#"
Host bastion-override
    HostName internal.example.com
    ProxyJump none

Host multi-jump
    HostName target.example.com
    ProxyJump jump1.example.com
    ProxyJump jump2.example.com

Host *
    ProxyJump default-bastion.example.com
"#;

        let blocks = parse_ssh_config(cfg, None);

        let override_cfg = resolve_ssh_host(&blocks, "bastion-override");
        assert_eq!(override_cfg.proxy_jump, None);

        let multi_cfg = resolve_ssh_host(&blocks, "multi-jump");
        assert_eq!(multi_cfg.proxy_jump.as_deref(), Some("jump1.example.com"));

        let fallback_cfg = resolve_ssh_host(&blocks, "other-host");
        assert_eq!(
            fallback_cfg.proxy_jump.as_deref(),
            Some("default-bastion.example.com")
        );

        // HTTPS remote returns None from resolve_ssh_host_for_remote
        assert_eq!(
            resolve_ssh_host_for_remote("https://github.com/rdias612/racha.git", None),
            None
        );
    }

    #[test]
    fn test_include_globs_ordering_and_precedence() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        let config_d = ssh_dir.join("config.d");
        let extra_dir = temp.path().join("extra");
        fs::create_dir_all(&config_d).expect("create config.d");
        fs::create_dir_all(config_d.join("subdir.conf")).expect("create dir matching *.conf");
        fs::create_dir_all(&extra_dir).expect("create extra");

        fs::write(
            config_d.join("01-first.conf"),
            r#"
Host corp-git
    HostName first.corp.example.com
    User first-user
"#,
        )
        .expect("write 01-first.conf");
        fs::write(
            config_d.join("02-second.conf"),
            r#"
Host corp-git
    HostName second.corp.example.com
    Port 2222
"#,
        )
        .expect("write 02-second.conf");
        fs::write(
            extra_dir.join("work.conf"),
            r#"
Host work-git
    HostName work.example.com
    ProxyJump jump.work.example.com
"#,
        )
        .expect("write work.conf");

        write_ssh_config(
            temp.path(),
            r#"
Include config.d/*.conf ~/extra/*.conf

Host corp-git
    HostName should-lose.example.com
    User fallback-user
"#,
        );

        let corp = resolve_ssh_host_for_remote("git@corp-git:org/repo.git", Some(temp.path()))
            .expect("resolve corp-git");
        // 01-first.conf wins over 02-second.conf and main config
        assert_eq!(corp.hostname.as_deref(), Some("first.corp.example.com"));
        assert_eq!(corp.user.as_deref(), Some("first-user"));
        // Port comes from 02-second.conf since 01-first.conf did not set it
        assert_eq!(corp.port, Some(2222));

        let work =
            resolve_ssh_host_for_remote("ssh://git@work-git/team/repo.git", Some(temp.path()))
                .expect("resolve work-git");
        assert_eq!(work.hostname.as_deref(), Some("work.example.com"));
        assert_eq!(work.proxy_jump.as_deref(), Some("jump.work.example.com"));
    }

    #[test]
    fn test_include_inside_host_block_preserves_scope_without_leaking() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create .ssh dir");

        fs::write(
            ssh_dir.join("scoped.conf"),
            r#"
User scoped-user

Host other-host
    HostName other.example.com
"#,
        )
        .expect("write scoped.conf");

        write_ssh_config(
            temp.path(),
            r#"
Host my-alias
    Include scoped.conf
    HostName alias-target.example.com
"#,
        );

        let alias_cfg =
            resolve_ssh_host_for_remote("git@my-alias:owner/repo.git", Some(temp.path()))
                .expect("resolve my-alias");
        assert_eq!(alias_cfg.user.as_deref(), Some("scoped-user"));
        assert_eq!(
            alias_cfg.hostname.as_deref(),
            Some("alias-target.example.com")
        );

        let unrelated =
            resolve_ssh_host_for_remote("git@unrelated:owner/repo.git", Some(temp.path()))
                .expect("resolve unrelated");
        assert_eq!(unrelated.user, None);
        assert_eq!(unrelated.hostname, None);
    }

    #[test]
    fn test_include_handles_missing_cycles_and_max_depth() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create .ssh dir");

        // Cycle: a.conf -> b.conf -> a.conf
        fs::write(
            ssh_dir.join("a.conf"),
            r#"
Include b.conf
Host cycle-host
    HostName from-a.example.com
"#,
        )
        .expect("write a.conf");
        fs::write(
            ssh_dir.join("b.conf"),
            r#"
Include a.conf
Host cycle-host
    User from-b
"#,
        )
        .expect("write b.conf");

        // Depth chain: d1 (depth 1) -> ... -> d8 (depth 8) -> d9 (depth 9, truncated)
        for level in 1..=9 {
            let next_line = if level < 9 {
                format!("Include d{}.conf\n", level + 1)
            } else {
                String::new()
            };
            let content = format!(
                "{}Host depth-{}\n    HostName level-{}.example.com\n",
                next_line, level, level
            );
            fs::write(ssh_dir.join(format!("d{}.conf", level)), content).expect("write depth file");
        }

        write_ssh_config(
            temp.path(),
            r#"
Include missing.conf missing_dir/*.conf
Include a.conf
Include d1.conf
"#,
        );

        let cycle_cfg =
            resolve_ssh_host_for_remote("git@cycle-host:owner/repo.git", Some(temp.path()))
                .expect("resolve cycle-host");
        assert_eq!(cycle_cfg.hostname.as_deref(), Some("from-a.example.com"));
        assert_eq!(cycle_cfg.user.as_deref(), Some("from-b"));

        let depth_8 = resolve_ssh_host_for_remote("git@depth-8:owner/repo.git", Some(temp.path()))
            .expect("resolve depth-8");
        assert_eq!(depth_8.hostname.as_deref(), Some("level-8.example.com"));

        let depth_9 = resolve_ssh_host_for_remote("git@depth-9:owner/repo.git", Some(temp.path()))
            .expect("resolve depth-9");
        assert_eq!(depth_9.hostname, None);

        // Verify missing_paths metadata was captured for cache preparation
        let loaded = load_ssh_config_uncached(Some(temp.path()));
        assert!(loaded.missing_paths.contains(&ssh_dir.join("missing.conf")));
        assert!(loaded.missing_paths.contains(&ssh_dir.join("missing_dir")));
    }

    #[test]
    fn test_ssh_config_cache_hit_and_manual_invalidation() {
        let temp = TempDir::new().expect("temp dir");
        write_ssh_config(
            temp.path(),
            r#"
Host cached-host
    HostName cached.example.com
"#,
        );

        let cache = SshConfigCache::default();
        let (first_blocks, first_status) = cache.load_with_status(temp.path());
        assert_eq!(first_status, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host(&first_blocks, "cached-host")
                .hostname
                .as_deref(),
            Some("cached.example.com")
        );

        let (second_blocks, second_status) = cache.load_with_status(temp.path());
        assert_eq!(second_status, CacheLookupStatus::Hit);
        assert_eq!(second_blocks, first_blocks);

        cache.invalidate();
        let (third_blocks, third_status) = cache.load_with_status(temp.path());
        assert_eq!(third_status, CacheLookupStatus::Miss);
        assert_eq!(third_blocks, first_blocks);
    }

    #[test]
    fn test_ssh_config_cache_invalidates_on_root_edit_and_initial_creation() {
        let temp = TempDir::new().expect("temp dir");
        let cache = SshConfigCache::default();

        // Initially absent -> negative cache hit on second read
        let (missing_first, status1) = cache.load_with_status(temp.path());
        assert_eq!(status1, CacheLookupStatus::Miss);
        assert!(missing_first.is_empty());

        let (missing_second, status2) = cache.load_with_status(temp.path());
        assert_eq!(status2, CacheLookupStatus::Hit);
        assert!(missing_second.is_empty());

        assert_eq!(
            resolve_ssh_host_for_remote("git@dynamic-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname),
            None
        );

        // Creating ~/.ssh/config invalidates the negative cache
        write_ssh_config(
            temp.path(),
            r#"
Host dynamic-host
    HostName v1.example.com
"#,
        );

        let (created_blocks, status3) = cache.load_with_status(temp.path());
        assert_eq!(status3, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host(&created_blocks, "dynamic-host")
                .hostname
                .as_deref(),
            Some("v1.example.com")
        );
        assert_eq!(
            resolve_ssh_host_for_remote("git@dynamic-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("v1.example.com")
        );

        // Editing ~/.ssh/config invalidates the cache immediately
        write_ssh_config(
            temp.path(),
            r#"
Host dynamic-host
    HostName v2-updated-hostname.example.com
"#,
        );

        let (updated_blocks, status4) = cache.load_with_status(temp.path());
        assert_eq!(status4, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host(&updated_blocks, "dynamic-host")
                .hostname
                .as_deref(),
            Some("v2-updated-hostname.example.com")
        );
        assert_eq!(
            resolve_ssh_host_for_remote("git@dynamic-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("v2-updated-hostname.example.com")
        );
    }

    #[test]
    fn test_ssh_config_cache_invalidates_on_include_changes_and_creations() {
        let temp = TempDir::new().expect("temp dir");
        let ssh_dir = temp.path().join(".ssh");
        let config_d = ssh_dir.join("config.d");
        fs::create_dir_all(&config_d).expect("create config.d");

        fs::write(
            config_d.join("work.conf"),
            r#"
Host work-host
    HostName work-v1.example.com
"#,
        )
        .expect("write work.conf");

        write_ssh_config(
            temp.path(),
            r#"
Include config.d/*.conf
Include missing.conf
Include missing_dir/*.conf
"#,
        );

        let cache = SshConfigCache::default();

        // Warm both isolated and global caches
        let (_, status) = cache.load_with_status(temp.path());
        assert_eq!(status, CacheLookupStatus::Miss);
        let (_, status_hit) = cache.load_with_status(temp.path());
        assert_eq!(status_hit, CacheLookupStatus::Hit);

        assert_eq!(
            resolve_ssh_host_for_remote("git@work-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("work-v1.example.com")
        );

        // 1. Edit existing included file
        fs::write(
            config_d.join("work.conf"),
            r#"
Host work-host
    HostName work-v2-modified.example.com
"#,
        )
        .expect("update work.conf");

        let (_, status_after_edit) = cache.load_with_status(temp.path());
        assert_eq!(status_after_edit, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host_for_remote("git@work-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("work-v2-modified.example.com")
        );

        // 2. Create new file in watched glob directory config.d/
        fs::write(
            config_d.join("extra.conf"),
            r#"
Host extra-host
    HostName extra.example.com
"#,
        )
        .expect("write extra.conf");

        let (_, status_after_extra) = cache.load_with_status(temp.path());
        assert_eq!(status_after_extra, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host_for_remote("git@extra-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("extra.example.com")
        );

        // 3. Create literal missing Include target
        fs::write(
            ssh_dir.join("missing.conf"),
            r#"
Host literal-host
    HostName literal.example.com
"#,
        )
        .expect("write missing.conf");

        let (_, status_after_literal) = cache.load_with_status(temp.path());
        assert_eq!(status_after_literal, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host_for_remote("git@literal-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("literal.example.com")
        );

        // 4. Create missing base directory for glob Include with a .conf file
        let missing_dir = ssh_dir.join("missing_dir");
        fs::create_dir_all(&missing_dir).expect("create missing_dir");
        fs::write(
            missing_dir.join("new.conf"),
            r#"
Host dir-host
    HostName dir-created.example.com
"#,
        )
        .expect("write new.conf");

        let (_, status_after_dir) = cache.load_with_status(temp.path());
        assert_eq!(status_after_dir, CacheLookupStatus::Miss);
        assert_eq!(
            resolve_ssh_host_for_remote("git@dir-host:org/repo.git", Some(temp.path()))
                .and_then(|c| c.hostname)
                .as_deref(),
            Some("dir-created.example.com")
        );
    }

    #[test]
    fn test_dir_fingerprint_detects_entry_change_even_with_same_mtime() {
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("config.d");
        fs::create_dir_all(&dir).expect("create config.d");
        fs::write(dir.join("work.conf"), "Host work\n").expect("write work.conf");

        let mut fp = DirFingerprint::capture(&dir).expect("capture dir fingerprint");
        assert!(fp.matches_disk());

        fs::write(dir.join("extra.conf"), "Host extra\n").expect("write extra.conf");
        // Simulate coarse filesystem mtime (e.g. Linux kernel tick) staying equal across fast writes
        fp.modified = fs::metadata(&dir).expect("dir metadata").modified().ok();
        assert!(!fp.matches_disk());
    }

    fn write_test_private_key(path: &Path, content: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create key parent dir");
        }
        fs::write(path, content).expect("write key file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .expect("set 0600 permissions");
        }
    }

    fn encode_openssh_key_fixture(ciphername: &str, kdfname: &str) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"openssh-key-v1\0");
        for field in [ciphername.as_bytes(), kdfname.as_bytes()] {
            raw.extend_from_slice(&(field.len() as u32).to_be_bytes());
            raw.extend_from_slice(field);
        }
        // Pad with kdfoptions + nkeys + dummy key material to resemble a real key > 96 b64 chars
        raw.extend_from_slice(&[0u8; 64]);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
        let mut pem = String::from("-----BEGIN OPENSSH PRIVATE KEY-----\n");
        for chunk in b64.as_bytes().chunks(70) {
            pem.push_str(std::str::from_utf8(chunk).expect("ascii base64"));
            pem.push('\n');
        }
        pem.push_str("-----END OPENSSH PRIVATE KEY-----\n");
        pem.into_bytes()
    }

    #[test]
    fn test_build_safe_ssh_command_accepts_valid_absolute_path_with_spaces() {
        let temp = TempDir::new().expect("temp dir");
        let key_path = temp.path().join("Ana Silva").join("id_ed25519");
        write_test_private_key(&key_path, b"dummy-key");

        let cmd = build_safe_ssh_command(&key_path).expect("valid key path should succeed");
        let expected_path = key_path.to_str().unwrap().replace('\\', "/");
        assert_eq!(
            cmd,
            format!(
                "ssh -i '{}' -o IdentitiesOnly=yes -o BatchMode=yes",
                expected_path
            )
        );
    }

    #[test]
    fn test_build_safe_ssh_command_rejects_relative_missing_and_directory() {
        assert!(build_safe_ssh_command(Path::new(".ssh/id_ed25519")).is_err());

        let temp = TempDir::new().expect("temp dir");
        assert!(build_safe_ssh_command(&temp.path().join("does_not_exist")).is_err());
        assert!(build_safe_ssh_command(temp.path()).is_err());
    }

    #[test]
    fn test_build_safe_ssh_command_rejects_control_chars_and_shell_metacharacters() {
        let temp = TempDir::new().expect("temp dir");
        let payloads = [
            "id\0key",
            "id\nkey",
            "id\rkey",
            "id\tkey",
            "id;whoami",
            "id$(whoami)",
            "id`id`",
            "id'key",
            "id\"key",
            "id|cat",
            "id&cat",
            "id>out",
            "id<in",
            "id(sub)",
            "id{a,b}",
            "id*key",
            "id?key",
            "id[0]",
            "id!hist",
        ];

        for name in payloads {
            let candidate = temp.path().join(name);
            assert!(
                build_safe_ssh_command(&candidate).is_err(),
                "payload {:?} must be rejected",
                name
            );
        }

        #[cfg(not(windows))]
        {
            assert!(build_safe_ssh_command(Path::new("/tmp/id\\key")).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_build_safe_ssh_command_windows_verbatim_and_unc_handling() {
        let temp = TempDir::new().expect("temp dir");
        let key_path = temp.path().join("id_ed25519");
        write_test_private_key(&key_path, b"dummy-key");

        let verbatim = std::fs::canonicalize(&key_path).expect("canonicalize key");
        let verbatim_str = verbatim.to_str().expect("utf-8 canonical path");
        assert!(
            verbatim_str.starts_with(r"\\?\"),
            "expected canonicalized Windows path to have verbatim prefix: {}",
            verbatim_str
        );

        let cmd = build_safe_ssh_command(&verbatim).expect("verbatim drive path should succeed");
        let expected_path = verbatim_str
            .strip_prefix(r"\\?\")
            .unwrap()
            .replace('\\', "/");
        assert_eq!(
            cmd,
            format!(
                "ssh -i '{}' -o IdentitiesOnly=yes -o BatchMode=yes",
                expected_path
            )
        );
        assert!(!cmd.contains(r"\\?\"));

        assert!(build_safe_ssh_command(Path::new(r"\\?\UNC\server\share\id_ed25519")).is_err());
        assert!(build_safe_ssh_command(Path::new(r"\\server\share\id_ed25519")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_build_safe_ssh_command_unix_permissions_enforcement() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new().expect("temp dir");
        let key_path = temp.path().join("id_ed25519");
        fs::write(&key_path, b"dummy-key").expect("write key");

        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).expect("chmod 644");
        assert!(
            build_safe_ssh_command(&key_path).is_err(),
            "0o644 key must be rejected on Unix"
        );

        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).expect("chmod 600");
        assert!(
            build_safe_ssh_command(&key_path).is_ok(),
            "0o600 key must be accepted on Unix"
        );
    }

    #[test]
    fn test_is_ssh_key_encrypted_detects_pem_and_openssh_headers() {
        let temp = TempDir::new().expect("temp dir");

        let pkcs8_enc = temp.path().join("pkcs8_enc");
        write_test_private_key(
            &pkcs8_enc,
            b"-----BEGIN ENCRYPTED PRIVATE KEY-----\nMII...\n-----END ENCRYPTED PRIVATE KEY-----\n",
        );
        assert!(is_ssh_key_encrypted(&pkcs8_enc));

        let pem_enc = temp.path().join("pem_enc");
        write_test_private_key(
            &pem_enc,
            b"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123\n",
        );
        assert!(is_ssh_key_encrypted(&pem_enc));

        let openssh_enc = temp.path().join("openssh_enc");
        write_test_private_key(
            &openssh_enc,
            &encode_openssh_key_fixture("aes256-ctr", "bcrypt"),
        );
        assert!(is_ssh_key_encrypted(&openssh_enc));

        let openssh_plain = temp.path().join("openssh_plain");
        write_test_private_key(&openssh_plain, &encode_openssh_key_fixture("none", "none"));
        assert!(!is_ssh_key_encrypted(&openssh_plain));

        assert!(!is_ssh_key_encrypted(&temp.path().join("missing_key")));
    }

    #[test]
    fn test_transport_decision_reason_serializes_camel_case() {
        let expected = [
            (
                TransportDecisionReason::ExplicitSshOnlyPolicy,
                "\"explicitSshOnlyPolicy\"",
            ),
            (
                TransportDecisionReason::ExplicitHttpsProfilePolicy,
                "\"explicitHttpsProfilePolicy\"",
            ),
            (
                TransportDecisionReason::RepoOverrideSshKey,
                "\"repoOverrideSshKey\"",
            ),
            (TransportDecisionReason::ProfileSshKey, "\"profileSshKey\""),
            (
                TransportDecisionReason::UserEnvGitSshCommand,
                "\"userEnvGitSshCommand\"",
            ),
            (
                TransportDecisionReason::UserCoreSshCommand,
                "\"userCoreSshCommand\"",
            ),
            (
                TransportDecisionReason::SshConfigIdentityFile,
                "\"sshConfigIdentityFile\"",
            ),
            (
                TransportDecisionReason::SshAgentAvailable,
                "\"sshAgentAvailable\"",
            ),
            (
                TransportDecisionReason::DefaultSshKeyFound,
                "\"defaultSshKeyFound\"",
            ),
            (
                TransportDecisionReason::NoSshCredentialsUsingHttpsFallback,
                "\"noSshCredentialsUsingHttpsFallback\"",
            ),
            (
                TransportDecisionReason::MissingTokenOrCanonicalUrl,
                "\"missingTokenOrCanonicalUrl\"",
            ),
        ];

        for (variant, json_literal) in expected {
            let serialized = serde_json::to_string(&variant).expect("serialize decision reason");
            assert_eq!(serialized, json_literal);
            let round_trip: TransportDecisionReason =
                serde_json::from_str(&serialized).expect("deserialize decision reason");
            assert_eq!(round_trip, variant);
        }
    }

    #[test]
    fn test_resolve_transport_plan_ssh_only_fail_closed_matrix() {
        let temp = TempDir::new().expect("temp dir");
        let home = temp.path();
        let valid_key = home.join(".ssh").join("id_work");
        write_test_private_key(&valid_key, b"dummy-key");

        // Never returns HttpsProfileDirect or SshFirstWithHttpsFallback even when has_token == true
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@github.com:org/repo.git",
            RemoteTransportPolicy::SshOnly,
            None,
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("SshOnly without explicit key should succeed");
        assert_eq!(plan, TransportPlan::SshOnly { ssh_key_path: None });
        assert_eq!(reason, TransportDecisionReason::ExplicitSshOnlyPolicy);

        // SshOnly with valid explicit key returns that key and succeeds even without token/canonical URL
        let (plan, reason) = resolve_transport_plan_with_env(
            "https://github.com/org/repo.git",
            RemoteTransportPolicy::SshOnly,
            Some(&valid_key),
            false,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("SshOnly with valid explicit key should succeed");
        assert_eq!(
            plan,
            TransportPlan::SshOnly {
                ssh_key_path: Some(valid_key.clone())
            }
        );
        assert_eq!(reason, TransportDecisionReason::ExplicitSshOnlyPolicy);

        // Missing or unsafe explicit key fails closed in SshOnly
        let missing_key = home.join(".ssh").join("deleted_key");
        assert!(resolve_transport_plan_with_env(
            "git@github.com:org/repo.git",
            RemoteTransportPolicy::SshOnly,
            Some(&missing_key),
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .is_err());

        let unsafe_key = home.join(".ssh").join("bad;key");
        assert!(resolve_transport_plan_with_env(
            "git@github.com:org/repo.git",
            RemoteTransportPolicy::SshOnly,
            Some(&unsafe_key),
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .is_err());
    }

    #[test]
    fn test_resolve_transport_plan_https_profile_fail_closed_matrix() {
        let temp = TempDir::new().expect("temp dir");
        let home = temp.path();
        write_ssh_config(
            home,
            "Host gh-work\n    HostName github.com\n    IdentityFile ~/.ssh/id_work\n",
        );
        let key_path = home.join(".ssh").join("id_work");
        write_test_private_key(&key_path, b"dummy-key");

        // Missing token -> explicit error even with SSH key & agent present
        let err = resolve_transport_plan_with_env(
            "git@gh-work:org/repo.git",
            RemoteTransportPolicy::HttpsProfile,
            Some(&key_path),
            false,
            Some(home),
            true,
            true,
            true,
            |_| Ok(()),
        )
        .expect_err("HttpsProfile without token must fail closed");
        assert!(err.to_string().contains("no integration account token"));

        // Unmappable/non-SSH URL -> explicit error
        let err = resolve_transport_plan_with_env(
            "https://github.com/org/repo.git",
            RemoteTransportPolicy::HttpsProfile,
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect_err("HttpsProfile with non-canonicalizable URL must fail closed");
        assert!(err.to_string().contains("canonical HTTPS URL"));

        // Blocked by security gate (offline_mode / allowlist) -> NetworkBlocked propagated
        let err = resolve_transport_plan_with_env(
            "git@gh-work:org/repo.git",
            RemoteTransportPolicy::HttpsProfile,
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |url| {
                assert_eq!(url, "https://github.com/org/repo.git");
                Err(GitdudaError::NetworkBlocked(
                    "Offline mode is enabled".to_string(),
                ))
            },
        )
        .expect_err("HttpsProfile blocked by security gate must fail closed");
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));

        // Valid token + canonical URL + security approval -> HttpsProfileDirect
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-work:org/repo.git",
            RemoteTransportPolicy::HttpsProfile,
            Some(&key_path),
            true,
            Some(home),
            false,
            false,
            false,
            |url| {
                assert_eq!(url, "https://github.com/org/repo.git");
                Ok(())
            },
        )
        .expect("HttpsProfile with token, canonical URL, and security approval should succeed");
        assert_eq!(
            plan,
            TransportPlan::HttpsProfileDirect {
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(reason, TransportDecisionReason::ExplicitHttpsProfilePolicy);
    }

    #[test]
    fn test_resolve_transport_plan_auto_precedence_and_token_matrix() {
        let temp = TempDir::new().expect("temp dir");
        let home = temp.path();
        let explicit_key = home.join(".ssh").join("id_explicit");
        let config_key = home.join(".ssh").join("id_config");
        let default_key = home.join(".ssh").join("id_ed25519");
        write_test_private_key(&explicit_key, b"explicit");
        write_test_private_key(&config_key, b"config");
        write_test_private_key(&default_key, b"default");
        write_ssh_config(
            home,
            "Host gh-cfg\n    HostName github.com\n    IdentityFile ~/.ssh/id_config\nHost gh-only\n    HostName github.com\n    IdentitiesOnly yes\n",
        );

        // 1. GIT_SSH_COMMAND in env outranks core.sshCommand, explicit key, config, agent, default
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-cfg:org/repo.git",
            RemoteTransportPolicy::Auto,
            Some(&explicit_key),
            true,
            Some(home),
            true,
            true,
            true,
            |_| Ok(()),
        )
        .expect("env GIT_SSH_COMMAND");
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: None,
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(reason, TransportDecisionReason::UserEnvGitSshCommand);

        // 2. core.sshCommand outranks explicit key, config, agent, default
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-cfg:org/repo.git",
            RemoteTransportPolicy::Auto,
            Some(&explicit_key),
            false,
            Some(home),
            false,
            true,
            true,
            |_| Ok(()),
        )
        .expect("core.sshCommand without token");
        assert_eq!(plan, TransportPlan::SshOnly { ssh_key_path: None });
        assert_eq!(reason, TransportDecisionReason::UserCoreSshCommand);

        // 3. explicit_ssh_key outranks ~/.ssh/config, agent, default
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-cfg:org/repo.git",
            RemoteTransportPolicy::Auto,
            Some(&explicit_key),
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("explicit key");
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: Some(explicit_key.clone()),
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(reason, TransportDecisionReason::ProfileSshKey);

        // Missing explicit_ssh_key fails closed in Auto when env/core are unset
        let missing_key = home.join(".ssh").join("missing");
        assert!(resolve_transport_plan_with_env(
            "git@gh-cfg:org/repo.git",
            RemoteTransportPolicy::Auto,
            Some(&missing_key),
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .is_err());

        // 4. ~/.ssh/config IdentityFile outranks agent and default keys
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-cfg:org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("ssh config identity file");
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: None,
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(reason, TransportDecisionReason::SshConfigIdentityFile);

        // 5a. IdentitiesOnly yes blocks agent and default keys -> HTTPS direct when token exists
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-only:org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("identitiesOnly blocks defaults and uses HTTPS fallback");
        assert_eq!(
            plan,
            TransportPlan::HttpsProfileDirect {
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(
            reason,
            TransportDecisionReason::NoSshCredentialsUsingHttpsFallback
        );

        // 5b. No SSH credentials and no token -> SshOnly with MissingTokenOrCanonicalUrl
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@gh-only:org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            false,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("identitiesOnly without token");
        assert_eq!(plan, TransportPlan::SshOnly { ssh_key_path: None });
        assert_eq!(reason, TransportDecisionReason::MissingTokenOrCanonicalUrl);

        // 5c. Agent available when IdentitiesOnly is false
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@github.com:org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            true,
            Some(home),
            false,
            false,
            true,
            |_| Ok(()),
        )
        .expect("ssh agent");
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: None,
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );
        assert_eq!(reason, TransportDecisionReason::SshAgentAvailable);

        // 5d. Default key in ~/.ssh/ when no agent
        let (plan, reason) = resolve_transport_plan_with_env(
            "git@github.com:org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            false,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("default key");
        assert_eq!(plan, TransportPlan::SshOnly { ssh_key_path: None });
        assert_eq!(reason, TransportDecisionReason::DefaultSshKeyFound);

        // 5e. Non-canonicalizable URL without SSH credentials -> MissingTokenOrCanonicalUrl
        let (plan, reason) = resolve_transport_plan_with_env(
            "https://github.com/org/repo.git",
            RemoteTransportPolicy::Auto,
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("non-SSH URL without canonical SSH->HTTPS mapping");
        assert_eq!(plan, TransportPlan::SshOnly { ssh_key_path: None });
        assert_eq!(reason, TransportDecisionReason::MissingTokenOrCanonicalUrl);
    }

    #[test]
    fn test_resolve_repo_transport_plan_distinguishes_repo_override_and_profile_keys() {
        use crate::models::{RepoTransportOverride, UnifiedProfile};

        let temp = TempDir::new().expect("temp dir");
        let home = temp.path();
        let profile_key = home.join(".ssh").join("id_profile");
        let repo_key = home.join(".ssh").join("id_repo");
        write_test_private_key(&profile_key, b"profile");
        write_test_private_key(&repo_key, b"repo");

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Work".to_string(),
            "work@example.com".to_string(),
        );
        profile.ssh_key_path = Some("~/.ssh/id_profile".to_string());
        profile.default_transport_mode = Some(RemoteTransportPolicy::Auto);

        let mut cfg = UnifiedProfilesConfig::default();
        let profile_id = profile.id.clone();
        cfg.profiles.push(profile);
        cfg.repository_assignments
            .insert("/repos/inherited".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/override".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/ssh-only".to_string(), profile_id);

        cfg.set_repo_transport_override(
            "/repos/override".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some("~/.ssh/id_repo".to_string()),
            }),
        );
        cfg.set_repo_transport_override(
            "/repos/ssh-only".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: None,
            }),
        );

        let (plan, reason, policy) = resolve_repo_transport_plan_with_env(
            &cfg,
            Some(Path::new("/repos/override")),
            "git@github.com:org/repo.git",
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("repo override key");
        assert_eq!(policy, RemoteTransportPolicy::Auto);
        assert_eq!(reason, TransportDecisionReason::RepoOverrideSshKey);
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: Some(repo_key),
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );

        let (plan, reason, policy) = resolve_repo_transport_plan_with_env(
            &cfg,
            Some(Path::new("/repos/inherited")),
            "git@github.com:org/repo.git",
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("profile key");
        assert_eq!(policy, RemoteTransportPolicy::Auto);
        assert_eq!(reason, TransportDecisionReason::ProfileSshKey);
        assert_eq!(
            plan,
            TransportPlan::SshFirstWithHttpsFallback {
                ssh_key_path: Some(profile_key.clone()),
                canonical_https_url: "https://github.com/org/repo.git".to_string(),
            }
        );

        let (plan, reason, policy) = resolve_repo_transport_plan_with_env(
            &cfg,
            Some(Path::new("/repos/ssh-only")),
            "git@github.com:org/repo.git",
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        )
        .expect("ssh-only override");
        assert_eq!(policy, RemoteTransportPolicy::SshOnly);
        assert_eq!(reason, TransportDecisionReason::ExplicitSshOnlyPolicy);
        assert_eq!(
            plan,
            TransportPlan::SshOnly {
                ssh_key_path: Some(profile_key),
            }
        );
    }

    #[test]
    fn test_ensure_https_allowed_for_repo_blocks_ssh_only_on_non_ssh() {
        use crate::models::{RepoTransportOverride, UnifiedProfile};

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Work".to_string(),
            "work@example.com".to_string(),
        );
        profile.default_transport_mode = Some(RemoteTransportPolicy::SshOnly);

        let mut cfg = UnifiedProfilesConfig::default();
        let profile_id = profile.id.clone();
        cfg.profiles.push(profile);
        cfg.repository_assignments
            .insert("/repos/ssh-only".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/auto-override".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/https-override".to_string(), profile_id);

        cfg.set_repo_transport_override(
            "/repos/auto-override".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::Auto),
                ssh_key_path: None,
            }),
        );
        cfg.set_repo_transport_override(
            "/repos/https-override".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::HttpsProfile),
                ssh_key_path: None,
            }),
        );

        let err = ensure_https_allowed_with_config(
            &cfg,
            Some(Path::new("/repos/ssh-only")),
            "https://github.com/org/repo.git",
        )
        .expect_err("SshOnly must block HTTPS remotes");
        assert!(err.to_string().contains("SSH Only"));

        assert!(ensure_https_allowed_with_config(
            &cfg,
            Some(Path::new("/repos/ssh-only")),
            "git@github.com:org/repo.git",
        )
        .is_ok());

        assert!(ensure_https_allowed_with_config(
            &cfg,
            Some(Path::new("/repos/auto-override")),
            "https://github.com/org/repo.git",
        )
        .is_ok());

        assert!(ensure_https_allowed_with_config(
            &cfg,
            Some(Path::new("/repos/https-override")),
            "https://github.com/org/repo.git",
        )
        .is_ok());
    }

    #[test]
    fn test_build_suggested_ssh_url_providers_aliases_and_rejections() {
        assert_eq!(
            build_suggested_ssh_url("https://github.com/rdias612/gitduda", None).as_deref(),
            Some("git@github.com:rdias612/gitduda.git")
        );
        assert_eq!(
            build_suggested_ssh_url(
                "https://github.com/rdias612/gitduda.git?tab=readme#top",
                None
            )
            .as_deref(),
            Some("git@github.com:rdias612/gitduda.git")
        );
        assert_eq!(
            build_suggested_ssh_url(
                "https://github.com/rdias612/gitduda.git",
                Some("github-work")
            )
            .as_deref(),
            Some("git@github-work:rdias612/gitduda.git")
        );
        assert_eq!(
            build_suggested_ssh_url("https://gitlab.com/group/sub/project", None).as_deref(),
            Some("git@gitlab.com:group/sub/project.git")
        );
        assert_eq!(
            build_suggested_ssh_url("https://bitbucket.org/team/repo", None).as_deref(),
            Some("git@bitbucket.org:team/repo.git")
        );
        assert_eq!(
            build_suggested_ssh_url("https://git.corp.example.com/platform/core", None).as_deref(),
            Some("git@git.corp.example.com:platform/core.git")
        );
        assert_eq!(
            build_suggested_ssh_url("https://dev.azure.com/myorg/myproj/_git/myrepo", None)
                .as_deref(),
            Some("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo")
        );
        assert_eq!(
            build_suggested_ssh_url(
                "https://dev.azure.com/myorg/myproj/_git/myrepo",
                Some("azure-work")
            )
            .as_deref(),
            Some("git@azure-work:v3/myorg/myproj/myrepo")
        );

        // Invalid aliases fall back to canonical host
        assert_eq!(
            build_suggested_ssh_url("https://github.com/org/repo", Some("bad alias")).as_deref(),
            Some("git@github.com:org/repo.git")
        );
        assert_eq!(
            build_suggested_ssh_url("https://github.com/org/repo", Some("bad\nalias")).as_deref(),
            Some("git@github.com:org/repo.git")
        );

        // Reject http://, empty paths, control/whitespace, and existing SSH remotes
        assert_eq!(
            build_suggested_ssh_url("http://github.com/org/repo.git", None),
            None
        );
        assert_eq!(build_suggested_ssh_url("https://github.com/", None), None);
        assert_eq!(build_suggested_ssh_url("https://github.com", None), None);
        assert_eq!(
            build_suggested_ssh_url("https://github.com/org/repo name", None),
            None
        );
        assert_eq!(
            build_suggested_ssh_url("https://github.com/org/repo\n", None),
            None
        );
        assert_eq!(
            build_suggested_ssh_url("git@github.com:org/repo.git", None),
            None
        );
        assert_eq!(
            build_suggested_ssh_url("ssh://git@github.com/org/repo.git", None),
            None
        );
    }

    #[test]
    fn test_inspect_remote_transport_plan_policies_and_sources() {
        use crate::models::{RepoTransportOverride, UnifiedProfile};

        let temp = TempDir::new().expect("temp dir");
        let home = temp.path();
        write_ssh_config(
            home,
            "Host github-work\n  HostName github.com\n  User git\n  Port 2222\n  ProxyJump bastion.example\n",
        );

        let profile_key = home.join("profile_ed25519");
        let override_key = home.join("override_ed25519");
        fs::write(&profile_key, "dummy-key").expect("write profile key");
        fs::write(&override_key, "dummy-key").expect("write override key");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&profile_key, fs::Permissions::from_mode(0o600)).unwrap();
            fs::set_permissions(&override_key, fs::Permissions::from_mode(0o600)).unwrap();
        }

        let mut profile = UnifiedProfile::new(
            "Work".to_string(),
            "Work".to_string(),
            "work@example.com".to_string(),
        );
        profile.ssh_key_path = Some(profile_key.to_string_lossy().into_owned());
        profile.ssh_host_alias = Some("github-work".to_string());
        profile.default_transport_mode = Some(RemoteTransportPolicy::Auto);

        let mut cfg = UnifiedProfilesConfig::default();
        let profile_id = profile.id.clone();
        cfg.profiles.push(profile);
        cfg.repository_assignments
            .insert("/repos/auto".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/override-key".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/ssh-only".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/https-profile".to_string(), profile_id.clone());
        cfg.repository_assignments
            .insert("/repos/broken-key".to_string(), profile_id);

        cfg.set_repo_transport_override(
            "/repos/override-key".to_string(),
            Some(RepoTransportOverride {
                policy: None,
                ssh_key_path: Some(override_key.to_string_lossy().into_owned()),
            }),
        );
        cfg.set_repo_transport_override(
            "/repos/ssh-only".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: None,
            }),
        );
        cfg.set_repo_transport_override(
            "/repos/https-profile".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::HttpsProfile),
                ssh_key_path: None,
            }),
        );
        cfg.set_repo_transport_override(
            "/repos/broken-key".to_string(),
            Some(RepoTransportOverride {
                policy: Some(RemoteTransportPolicy::SshOnly),
                ssh_key_path: Some(home.join("missing_key").to_string_lossy().into_owned()),
            }),
        );

        // 1. Auto mode with profile SSH key + SSH alias + separate pushUrl
        let res = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/auto"),
            "origin",
            "git@github-work:org/repo.git",
            Some("git@github-work:org/push-mirror.git"),
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res.protocol, "ssh");
        assert_eq!(res.effective_transport, "ssh");
        assert_eq!(res.policy, RemoteTransportPolicy::Auto);
        assert_eq!(
            res.credential_source,
            EffectiveCredentialSource::ProfileSshKey
        );
        assert_eq!(
            res.decision_reason,
            Some(TransportDecisionReason::ProfileSshKey)
        );
        assert!(res.fallback_available);
        assert!(res.has_separate_push_url);
        assert_eq!(
            res.canonical_https_url.as_deref(),
            Some("https://github.com/org/repo.git")
        );
        assert_eq!(res.profile_ssh_host_alias.as_deref(), Some("github-work"));
        assert_eq!(
            res.ssh_host_details,
            Some(ResolvedSshHostDetails {
                alias: "github-work".to_string(),
                hostname: Some("github.com".to_string()),
                port: Some(2222),
                user: Some("git".to_string()),
                proxy_jump: Some("bastion.example".to_string()),
            })
        );
        assert_eq!(res.blocking_error, None);

        // 2. Repo override SSH key takes precedence and pushUrl equal to url is not separate
        let res_override = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/override-key"),
            "origin",
            "git@github-work:org/repo.git",
            Some("git@github-work:org/repo.git"),
            false,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(
            res_override.credential_source,
            EffectiveCredentialSource::RepoOverrideKey
        );
        assert!(!res_override.fallback_available);
        assert!(!res_override.has_separate_push_url);

        // 3. Explicit SshOnly preserves decision_reason while resolving ProfileSshKey
        let res_ssh_only = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/ssh-only"),
            "origin",
            "git@github-work:org/repo.git",
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res_ssh_only.policy, RemoteTransportPolicy::SshOnly);
        assert_eq!(
            res_ssh_only.decision_reason,
            Some(TransportDecisionReason::ExplicitSshOnlyPolicy)
        );
        assert_eq!(
            res_ssh_only.credential_source,
            EffectiveCredentialSource::ProfileSshKey
        );
        assert!(!res_ssh_only.fallback_available);

        // 4. HttpsProfile with token vs fail-closed without token
        let res_https_ok = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/https-profile"),
            "origin",
            "git@github-work:org/repo.git",
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res_https_ok.effective_transport, "https");
        assert_eq!(
            res_https_ok.credential_source,
            EffectiveCredentialSource::HttpsProfileToken
        );
        assert_eq!(res_https_ok.blocking_error, None);

        let res_https_err = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/https-profile"),
            "origin",
            "git@github-work:org/repo.git",
            None,
            false,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res_https_err.effective_transport, "unknown");
        assert_eq!(
            res_https_err.credential_source,
            EffectiveCredentialSource::None
        );
        assert!(res_https_err.blocking_error.is_some());

        // 5. Fail-closed when explicit SSH key is missing on disk
        let res_broken_key = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/broken-key"),
            "origin",
            "git@github-work:org/repo.git",
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res_broken_key.effective_transport, "unknown");
        assert_eq!(
            res_broken_key.credential_source,
            EffectiveCredentialSource::None
        );
        assert!(res_broken_key.blocking_error.is_some());

        // 6. HTTPS remote suggests SSH URL using profile ssh_host_alias
        let res_https_remote = inspect_remote_transport_plan_with_env(
            &cfg,
            Path::new("/repos/auto"),
            "origin",
            "https://github.com/org/repo.git",
            None,
            true,
            Some(home),
            false,
            false,
            false,
            |_| Ok(()),
        );
        assert_eq!(res_https_remote.protocol, "https");
        assert_eq!(res_https_remote.effective_transport, "https");
        assert_eq!(
            res_https_remote.credential_source,
            EffectiveCredentialSource::HttpsProfileToken
        );
        assert_eq!(
            res_https_remote.suggested_ssh_url.as_deref(),
            Some("git@github-work:org/repo.git")
        );
    }

    #[test]
    fn test_list_ssh_host_aliases_filters_wildcards_negations_and_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let ssh_dir = home.join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::write(
            ssh_dir.join("config"),
            "\
Host github-work github-work-alt
    HostName github.com

Host *.corp.example !bastion.corp.example github-personal ?short
    HostName gitlab.corp.example

Host github-work
    User git

Host *
    AddKeysToAgent yes
",
        )
        .unwrap();

        let aliases = list_ssh_host_aliases(Some(home));
        assert_eq!(
            aliases,
            vec![
                "github-work".to_string(),
                "github-work-alt".to_string(),
                "github-personal".to_string(),
            ]
        );
        assert!(list_ssh_host_aliases(None).is_empty());
    }
}
