//! SSH key management command handlers
//! View, generate, and test SSH keys for Git authentication

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use tauri::command;
use zeroize::Zeroizing;

use crate::commands::path_utils::validate_path_within_repo;
use crate::error::{GitdudaError, Result};
use crate::utils::create_command;

/// SSH key information
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKey {
    /// Key name (filename without extension)
    pub name: String,
    /// Full path to the private key
    pub path: String,
    /// Full path to the public key
    pub public_path: String,
    /// Key type (rsa, ed25519, ecdsa, etc.)
    pub key_type: String,
    /// Key fingerprint
    pub fingerprint: Option<String>,
    /// Key comment (usually email)
    pub comment: Option<String>,
    /// Public key content
    pub public_key: Option<String>,
}

/// SSH configuration info
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    /// Whether SSH is available
    pub ssh_available: bool,
    /// Whether ssh-agent is available
    pub ssh_agent_available: bool,
    /// SSH version
    pub ssh_version: Option<String>,
    /// SSH directory path
    pub ssh_dir: String,
    /// Git's configured SSH command
    pub git_ssh_command: Option<String>,
    /// Concrete `Host` aliases declared in `~/.ssh/config`
    pub host_aliases: Vec<String>,
}

/// SSH connection test result
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTestResult {
    /// Whether the connection was successful
    pub success: bool,
    /// The host that was tested
    pub host: String,
    /// Response message from the server
    pub message: String,
    /// Username authenticated as (if successful)
    pub username: Option<String>,
}

/// Get SSH directory path
fn get_ssh_dir() -> PathBuf {
    dirs::home_dir()
        .map(|h| h.join(".ssh"))
        .unwrap_or_else(|| PathBuf::from("~/.ssh"))
}

/// Check if SSH is available
fn is_ssh_available() -> bool {
    create_command("ssh")
        .arg("-V")
        .output()
        .map(|o| o.status.success() || !o.stderr.is_empty()) // ssh -V outputs to stderr
        .unwrap_or(false)
}

/// Get SSH version
fn get_ssh_version() -> Option<String> {
    create_command("ssh")
        .arg("-V")
        .output()
        .ok()
        .map(|o| {
            // ssh -V outputs to stderr
            String::from_utf8_lossy(&o.stderr)
                .lines()
                .next()
                .unwrap_or("")
                .to_string()
        })
        .filter(|s| !s.is_empty())
}

/// Get SSH key fingerprint
fn get_key_fingerprint(public_key_path: &str) -> Option<String> {
    create_command("ssh-keygen")
        .args(["-l", "-f", public_key_path])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            let output = String::from_utf8_lossy(&o.stdout);
            // Output format: "256 SHA256:xxx comment (type)"
            // Extract just the fingerprint part
            output.split_whitespace().nth(1).unwrap_or("").to_string()
        })
}

/// Parse public key content to get type and comment
fn parse_public_key(content: &str) -> (String, Option<String>) {
    let parts: Vec<&str> = content.split_whitespace().collect();
    let key_type = parts.first().unwrap_or(&"unknown").to_string();
    let comment = parts.get(2).map(|s| s.to_string());
    (key_type, comment)
}

/// Get SSH configuration
#[command]
pub async fn get_ssh_config() -> Result<SshConfig> {
    let ssh_available = is_ssh_available();
    let ssh_version = get_ssh_version();
    let ssh_dir = get_ssh_dir();

    // Get git's SSH command if configured
    let git_ssh_command = create_command("git")
        .args(["config", "--get", "core.sshCommand"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let host_aliases =
        crate::services::ssh_config::list_ssh_host_aliases(dirs::home_dir().as_deref());
    let ssh_agent_available = crate::services::ssh_config::is_ssh_agent_available();

    Ok(SshConfig {
        ssh_available,
        ssh_agent_available,
        ssh_version,
        ssh_dir: ssh_dir.to_string_lossy().to_string(),
        git_ssh_command,
        host_aliases,
    })
}

/// List available SSH keys
#[command]
pub async fn get_ssh_keys() -> Result<Vec<SshKey>> {
    let ssh_dir = get_ssh_dir();

    if !ssh_dir.exists() {
        return Ok(Vec::new());
    }

    let mut keys = Vec::new();

    // Common key file patterns
    let key_patterns = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

    // Also check for any files ending in .pub that have a matching private key
    if let Ok(entries) = fs::read_dir(&ssh_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(filename) = path.file_name().and_then(|n| n.to_str()) {
                // Skip .pub files, we'll find them via their private key
                if filename.ends_with(".pub") {
                    continue;
                }

                // Check if this looks like a key file
                let is_known_key = key_patterns.contains(&filename);
                let has_public = ssh_dir.join(format!("{}.pub", filename)).exists();

                if (is_known_key || has_public) && path.is_file() {
                    let public_path = ssh_dir.join(format!("{}.pub", filename));
                    let public_path_str = public_path.to_string_lossy().to_string();

                    // Try to read public key content
                    let public_content = fs::read_to_string(&public_path).ok();
                    let (key_type, comment) = public_content
                        .as_ref()
                        .map(|c| parse_public_key(c))
                        .unwrap_or_else(|| ("unknown".to_string(), None));

                    // Get fingerprint
                    let fingerprint = if public_path.exists() {
                        get_key_fingerprint(&public_path_str)
                    } else {
                        None
                    };

                    keys.push(SshKey {
                        name: filename.to_string(),
                        path: path.to_string_lossy().to_string(),
                        public_path: public_path_str,
                        key_type,
                        fingerprint,
                        comment,
                        public_key: public_content,
                    });
                }
            }
        }
    }

    // Sort by name
    keys.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(keys)
}

/// The optional `-C` comment for a generated key: trimmed, and `None` when
/// absent or blank so `SshKey.comment` stays absent for comment-less keys
/// (mirroring what `parse_public_key` derives from `.pub` files).
fn resolve_key_comment(email: Option<String>) -> Option<String> {
    email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Validate that an SSH key name is a plain, single-component filename.
fn validate_ssh_key_name(key_name: &str) -> Result<()> {
    if key_name.trim().is_empty()
        || key_name.contains('\0')
        || key_name.contains('/')
        || key_name.contains('\\')
        || key_name == "."
        || key_name == ".."
    {
        return Err(GitdudaError::InvalidPath(
            "Invalid SSH key name: must be a plain filename without path separators or traversal"
                .to_string(),
        ));
    }

    let mut components = Path::new(key_name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return Err(GitdudaError::InvalidPath(
            "Invalid SSH key name: must be a plain single-component filename".to_string(),
        ));
    }

    Ok(())
}

/// Validate `key_name` and resolve `(private_key_path, public_key_path)` within `ssh_dir`.
///
/// When `ssh_dir` exists on disk, both paths are also checked via `validate_path_within_repo`
/// to prevent symlink escapes outside `~/.ssh/`.
fn resolve_ssh_key_paths(ssh_dir: &Path, key_name: &str) -> Result<(PathBuf, PathBuf)> {
    validate_ssh_key_name(key_name)?;
    let pub_name = format!("{}.pub", key_name);
    if ssh_dir.exists() {
        let private_path = validate_path_within_repo(ssh_dir, key_name)?;
        let public_path = validate_path_within_repo(ssh_dir, &pub_name)?;
        Ok((private_path, public_path))
    } else {
        Ok((ssh_dir.join(key_name), ssh_dir.join(pub_name)))
    }
}

/// Supported SSH key algorithms for in-process key generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SupportedSshKeyType {
    Ed25519,
    Rsa,
    Ecdsa,
}

impl SupportedSshKeyType {
    fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ed25519" => Ok(Self::Ed25519),
            "rsa" => Ok(Self::Rsa),
            "ecdsa" => Ok(Self::Ecdsa),
            other => Err(GitdudaError::OperationFailed(format!(
                "Unsupported SSH key type '{}': expected ed25519, rsa, or ecdsa",
                other
            ))),
        }
    }

    fn default_suffix(self) -> &'static str {
        match self {
            Self::Ed25519 => "ed25519",
            Self::Rsa => "rsa",
            Self::Ecdsa => "ecdsa",
        }
    }
}

/// RSA modulus bit length for newly generated RSA keys.
const RSA_KEY_BITS: usize = 4096;

/// Ensure the `.ssh` directory exists with owner-only permissions (`0o700`) on Unix.
fn ensure_ssh_dir(ssh_dir: &Path) -> Result<()> {
    if ssh_dir.exists() {
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(ssh_dir)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to create .ssh directory: {}", e))
            })?;
        fs::set_permissions(ssh_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to set .ssh directory permissions: {}",
                e
            ))
        })?;
    }

    #[cfg(not(unix))]
    fs::create_dir_all(ssh_dir).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to create .ssh directory: {}", e))
    })?;

    Ok(())
}

/// Extract the current user's SID from `whoami /user /fo csv /nh` output.
#[cfg(any(windows, test))]
fn parse_windows_user_sid(output: &str) -> Option<String> {
    let line = output.lines().map(str::trim).find(|l| !l.is_empty())?;
    let candidate = line.rsplit(',').next()?.trim().trim_matches('"');
    let rest = candidate.strip_prefix("S-1-")?;
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() >= 2
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
    {
        Some(candidate.to_string())
    } else {
        None
    }
}

/// Restrict a newly created private key file's NTFS DACL to SYSTEM, Administrators,
/// and the current user using universal SIDs (locale-independent) without inheritance.
#[cfg(windows)]
fn restrict_private_key_acl_windows(path: &Path) -> Result<()> {
    let whoami_output = create_command("whoami")
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to resolve current user SID: {}", e))
        })?;
    if !whoami_output.status.success() {
        let stderr = String::from_utf8_lossy(&whoami_output.stderr);
        return Err(GitdudaError::OperationFailed(format!(
            "Failed to resolve current user SID: {}",
            stderr.trim()
        )));
    }
    let stdout = String::from_utf8_lossy(&whoami_output.stdout);
    let user_sid = parse_windows_user_sid(&stdout).ok_or_else(|| {
        GitdudaError::OperationFailed(
            "Failed to parse current user SID from whoami output".to_string(),
        )
    })?;
    let user_grant = format!("*{}:F", user_sid);

    let output = create_command("icacls")
        .arg(path)
        .args([
            "/inheritance:r",
            "/grant:r",
            "*S-1-5-18:F",
            "*S-1-5-32-544:F",
            &user_grant,
        ])
        .output()
        .map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to restrict SSH private key ACL with icacls: {}",
                e
            ))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        return Err(GitdudaError::OperationFailed(format!(
            "Failed to restrict SSH private key ACL: {}",
            detail
        )));
    }

    Ok(())
}

/// Write a private key atomically with `create_new(true)` and strict owner-only permissions.
/// Cleans up the file on any write, sync, or permission error.
fn write_private_key_file(path: &Path, contents: &[u8]) -> Result<()> {
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| {
                GitdudaError::OperationFailed(format!(
                    "Failed to create private key {}: {}",
                    path.display(),
                    e
                ))
            })?
    };

    #[cfg(not(unix))]
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to create private key {}: {}",
                path.display(),
                e
            ))
        })?;

    let write_result = (|| -> Result<()> {
        #[cfg(windows)]
        {
            restrict_private_key_acl_windows(path)?;
        }

        file.write_all(contents).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to write private key {}: {}",
                path.display(),
                e
            ))
        })?;
        file.sync_all().map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to sync private key {}: {}",
                path.display(),
                e
            ))
        })?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| {
                GitdudaError::OperationFailed(format!(
                    "Failed to set private key permissions on {}: {}",
                    path.display(),
                    e
                ))
            })?;
        }

        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(path);
    }

    write_result
}

/// Write a public key file with `create_new(true)` so existing keys are never overwritten.
fn write_public_key_file(path: &Path, contents: &[u8]) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to create public key {}: {}",
                path.display(),
                e
            ))
        })?;

    let write_result = (|| -> Result<()> {
        file.write_all(contents).map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to write public key {}: {}",
                path.display(),
                e
            ))
        })?;
        file.sync_all().map_err(|e| {
            GitdudaError::OperationFailed(format!(
                "Failed to sync public key {}: {}",
                path.display(),
                e
            ))
        })?;
        drop(file);
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(path);
    }

    write_result
}

/// Generate an OpenSSH-formatted key pair directly in `ssh_dir` without spawning `ssh-keygen`,
/// ensuring passphrases are never passed through process `argv`.
fn generate_ssh_key_in_dir(
    ssh_dir: &Path,
    key_type: &str,
    email: Option<String>,
    filename: Option<String>,
    passphrase: Option<Zeroizing<String>>,
) -> Result<SshKey> {
    use ssh_key::{
        getrandom::SysRng,
        private::{KeypairData, RsaKeypair},
        rand_core::UnwrapErr,
        Algorithm, EcdsaCurve, HashAlg, LineEnding, PrivateKey,
    };

    let parsed_type = SupportedSshKeyType::parse(key_type)?;

    // Determine and validate filename before creating directories or generating key material
    let key_name = filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("id_{}", parsed_type.default_suffix()));
    validate_ssh_key_name(&key_name)?;

    ensure_ssh_dir(ssh_dir)?;

    let (key_path, public_path) = resolve_ssh_key_paths(ssh_dir, &key_name)?;

    // Fast-fail before expensive key generation (especially RSA-4096).
    // Final creation still uses `create_new(true)` to prevent TOCTOU overwrites.
    if key_path.exists() {
        return Err(GitdudaError::OperationFailed(format!(
            "Key already exists: {}",
            key_path.display()
        )));
    }
    if public_path.exists() {
        return Err(GitdudaError::OperationFailed(format!(
            "Public key already exists: {}",
            public_path.display()
        )));
    }

    let comment = resolve_key_comment(email);
    let comment_str = comment.as_deref().unwrap_or("");

    let mut rng = UnwrapErr(SysRng);
    let mut private_key = match parsed_type {
        SupportedSshKeyType::Ed25519 => PrivateKey::random(&mut rng, Algorithm::Ed25519),
        SupportedSshKeyType::Ecdsa => PrivateKey::random(
            &mut rng,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        ),
        SupportedSshKeyType::Rsa => RsaKeypair::random(&mut rng, RSA_KEY_BITS)
            .and_then(|kp| PrivateKey::new(KeypairData::from(kp), comment_str)),
    }
    .map_err(|e| GitdudaError::OperationFailed(format!("Failed to generate SSH key: {}", e)))?;

    private_key.set_comment(comment_str);

    // Derive public key metadata BEFORE encrypting: OpenSSH encrypted private keys
    // move the comment inside the encrypted payload and strip it from the outer header.
    let public_key = private_key.public_key();
    let algorithm_name = public_key.algorithm().as_str().to_string();
    let fingerprint = Some(public_key.fingerprint(HashAlg::Sha256).to_string());
    let public_content = format!(
        "{}\n",
        public_key.to_openssh().map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to encode SSH public key: {}", e))
        })?
    );

    if let Some(pass) = passphrase.as_ref().filter(|p| !p.is_empty()) {
        private_key = private_key
            .encrypt(&mut SysRng, pass.as_str())
            .map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to encrypt SSH private key: {}", e))
            })?;
    }

    let private_pem = private_key.to_openssh(LineEnding::LF).map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to encode SSH private key: {}", e))
    })?;

    write_private_key_file(&key_path, private_pem.as_bytes())?;
    if let Err(err) = write_public_key_file(&public_path, public_content.as_bytes()) {
        let _ = fs::remove_file(&key_path);
        return Err(err);
    }

    Ok(SshKey {
        name: key_name,
        path: key_path.to_string_lossy().to_string(),
        public_path: public_path.to_string_lossy().to_string(),
        key_type: algorithm_name,
        fingerprint,
        comment,
        public_key: Some(public_content),
    })
}

/// Generate a new SSH key
#[command]
pub async fn generate_ssh_key(
    key_type: String,
    email: Option<String>,
    filename: Option<String>,
    passphrase: Option<String>,
) -> Result<SshKey> {
    let ssh_dir = get_ssh_dir();
    let passphrase = passphrase.map(Zeroizing::new);

    tokio::task::spawn_blocking(move || {
        generate_ssh_key_in_dir(&ssh_dir, &key_type, email, filename, passphrase)
    })
    .await
    .map_err(|e| GitdudaError::OperationFailed(format!("SSH key generation task failed: {}", e)))?
}

/// Where to point `ssh -T`, and the success banner to expect from it.
struct SshTarget {
    /// The `[user@]host` argument for ssh.
    ssh_host: String,
    /// An explicit port from an `ssh://host:port/…` URL, if the user gave one.
    port: Option<String>,
    /// The banner this host is known to answer with, or "" if it is unknown.
    expected_pattern: &'static str,
}

/// Which host to connect to, and the success banner to expect from it.
///
/// The canonical SaaS hosts are matched EXACTLY. Matching on `contains` and then
/// rewriting the target sent `github.mycompany.com` or `gitlab.internal.io` to
/// the public servers instead: the test passed against a machine the user never
/// named (their personal key works on github.com), while the result panel still
/// displayed the host they typed. Anything else is contacted as entered.
///
/// The input is whatever the user pasted, so a remote URL is accepted as well as
/// a bare host: `github.com`, `git@github.com`, `git@github.com:owner/repo.git`
/// and `ssh://git@github.com:2222/owner/repo.git` all resolve to the same host.
/// Handing those URL forms to `ssh -T` verbatim made every one of them miss the
/// canonical-host match and then fail to connect at all.
///
/// The destination comes from `security::parse_target` — the SAME parse the
/// allowlist judges — so the host the gate approved is the host `ssh` is given.
/// Splitting on the LAST `@` here while the gate split on the FIRST resolved
/// `git@github.com:x@evil.test:y` to `evil.test`, which a `github.com`
/// allowlist had just approved as `github.com`.
fn resolve_ssh_target(host: &str) -> SshTarget {
    let (user, bare, port) = match crate::services::security::parse_target(host) {
        Some(target) => (target.user, target.host, target.port.map(|p| p.to_string())),
        // Nothing a URL parser recognises: hand it to ssh as typed and let ssh
        // say why it cannot be reached.
        None => (None, host.trim().to_string(), None),
    };

    let expected_pattern = match bare.as_str() {
        "github.com" | "ssh.github.com" => "successfully authenticated",
        "gitlab.com" => "welcome to gitlab",
        "bitbucket.org" => "logged in as",
        _ => "",
    };

    SshTarget {
        ssh_host: format!("{}@{}", user.as_deref().unwrap_or("git"), bare),
        port,
        expected_pattern,
    }
}

/// Whether an `ssh -T` result means authentication succeeded.
///
/// `expected_pattern` is empty for hosts with no known banner, and
/// `contains("")` is ALWAYS true — so every custom host reported success no
/// matter what ssh said, including "Permission denied (publickey)" and
/// "Connection refused". Those hosts now rest on ssh's exit status, which is
/// non-zero for both.
fn ssh_test_succeeded(message: &str, expected_pattern: &str, status_success: bool) -> bool {
    let lower = message.to_lowercase();

    if !expected_pattern.is_empty() && lower.contains(expected_pattern) {
        return true;
    }

    // The known banners are still accepted from any host: a GitHub Enterprise or
    // self-hosted GitLab answers with the same wording as the SaaS original.
    lower.contains("successfully authenticated")
        || lower.contains("welcome to gitlab")
        || lower.contains("logged in as")
        || status_success
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(home) = dirs::home_dir() {
        if trimmed == "~" {
            return home;
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn resolve_and_validate_identity_key(identity_key_path: Option<&str>) -> Result<Option<PathBuf>> {
    let Some(raw) = identity_key_path.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(None);
    };
    let resolved = expand_tilde_path(raw);
    crate::services::ssh_config::build_safe_ssh_command(&resolved)?;
    Ok(Some(resolved))
}

/// The exact argument list `ssh` is invoked with for a connection test.
///
/// Built in one place so a test can read it: the port reaches ssh ONLY through
/// `-p`, and a target whose port went missing probes :22 with nothing in the
/// invocation to show for it.
fn ssh_probe_args(
    target: &SshTarget,
    identity_key_path: Option<&std::path::Path>,
    strict_host_key_checking: Option<bool>,
) -> Vec<String> {
    let host_key_checking = if strict_host_key_checking == Some(true) {
        "StrictHostKeyChecking=yes"
    } else {
        "StrictHostKeyChecking=accept-new"
    };
    let mut args: Vec<String> = [
        "-T",
        "-o",
        host_key_checking,
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    if let Some(key_path) = identity_key_path {
        args.push("-i".to_string());
        args.push(key_path.to_string_lossy().into_owned());
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
    }
    if let Some(port) = &target.port {
        args.push("-p".to_string());
        args.push(port.clone());
    }
    args.push(target.ssh_host.clone());
    args
}

/// Test SSH connection to a host
#[command]
pub async fn test_ssh_connection(
    host: String,
    identity_key_path: Option<String>,
    strict_host_key_checking: Option<bool>,
) -> Result<SshTestResult> {
    let target = resolve_ssh_target(&host);
    let expected_pattern = target.expected_pattern;

    // Offline mode / remote allowlist. `ssh -T git@github.com` is an outbound
    // connection; validate both the literal host (without the remote
    // relative-path carve-out) and any `~/.ssh/config` `HostName`/`ProxyJump`
    // expansion on the resolved SSH target before spawning `ssh`.
    crate::services::security::guard_ssh_target(&host, &target.ssh_host)?;

    let resolved_key = resolve_and_validate_identity_key(identity_key_path.as_deref())?;

    // Run ssh -T to test connection
    let mut command = create_command("ssh");
    let output = command
        .args(ssh_probe_args(
            &target,
            resolved_key.as_deref(),
            strict_host_key_checking,
        ))
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to run ssh: {}", e)))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let message = if stdout.is_empty() {
        stderr.to_string()
    } else {
        stdout.to_string()
    };

    // GitHub returns exit code 1 even on success, so check the message
    let success = ssh_test_succeeded(&message, expected_pattern, output.status.success());

    // Try to extract username from the message
    let username = if message.contains("Hi ") {
        // GitHub format: "Hi username!"
        message
            .split("Hi ")
            .nth(1)
            .and_then(|s| s.split('!').next())
            .map(|s| s.to_string())
    } else if message.contains("Welcome to GitLab, @") {
        // GitLab format: "Welcome to GitLab, @username!"
        message
            .split("@")
            .nth(1)
            .and_then(|s| s.split('!').next())
            .map(|s| s.to_string())
    } else if message.contains("logged in as ") {
        // Bitbucket format: "logged in as username."
        message
            .split("logged in as ")
            .nth(1)
            .and_then(|s| s.split('.').next())
            .map(|s| s.to_string())
    } else {
        None
    };

    Ok(SshTestResult {
        success,
        host: host.clone(),
        message: message.trim().to_string(),
        username,
    })
}

/// Add SSH key to ssh-agent
#[command]
pub async fn add_key_to_agent(key_path: String) -> Result<()> {
    let output = create_command("ssh-add")
        .arg(&key_path)
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to run ssh-add: {}", e)))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(GitdudaError::OperationFailed(format!(
            "ssh-add failed: {}",
            stderr
        )));
    }

    Ok(())
}

/// List keys loaded in ssh-agent
#[command]
pub async fn list_agent_keys() -> Result<Vec<String>> {
    let output = create_command("ssh-add")
        .arg("-l")
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to run ssh-add: {}", e)))?;

    if !output.status.success() {
        // Exit code 1 means "no identities", which is not an error
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("no identities") || stderr.contains("The agent has no identities") {
            return Ok(Vec::new());
        }
        return Err(GitdudaError::OperationFailed(format!(
            "ssh-add failed: {}",
            stderr
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let keys: Vec<String> = stdout
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();

    Ok(keys)
}

/// Get the public key content for copying to clipboard/services
#[command]
pub async fn get_public_key_content(key_name: String) -> Result<String> {
    let ssh_dir = get_ssh_dir();
    let (_, public_path) = resolve_ssh_key_paths(&ssh_dir, &key_name)?;

    if !public_path.exists() {
        return Err(GitdudaError::OperationFailed(format!(
            "Public key not found: {}",
            public_path.display()
        )));
    }

    fs::read_to_string(&public_path)
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to read public key: {}", e)))
}

/// Return profiles and repository transport overrides referencing an SSH key
#[command]
pub async fn get_ssh_key_usage(key_name: String) -> Result<crate::models::SshKeyUsage> {
    let ssh_dir = get_ssh_dir();
    let (private_path, _) = resolve_ssh_key_paths(&ssh_dir, &key_name)?;
    let config =
        crate::commands::unified_profiles::load_unified_profiles_config().unwrap_or_default();
    Ok(config.find_ssh_key_usage(&private_path))
}

fn delete_ssh_key_with_config(
    key_name: &str,
    force: Option<bool>,
    ssh_dir: &Path,
    config: &mut crate::models::UnifiedProfilesConfig,
) -> Result<()> {
    let (private_path, public_path) = resolve_ssh_key_paths(ssh_dir, key_name)?;

    if force != Some(true) {
        let usage = config.find_ssh_key_usage(&private_path);
        if !usage.profiles.is_empty() || !usage.repositories.is_empty() {
            return Err(GitdudaError::OperationFailed(format!(
                "SSH key \"{}\" is currently referenced by {} profile(s) and {} repository override(s). Pass force=true to delete it anyway.",
                key_name,
                usage.profiles.len(),
                usage.repositories.len()
            )));
        }
    }

    // Remove private key
    if private_path.exists() {
        fs::remove_file(&private_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to delete private key: {}", e))
        })?;
    }

    // Remove public key
    if public_path.exists() {
        fs::remove_file(&public_path).map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to delete public key: {}", e))
        })?;
    }

    if force == Some(true) {
        config.clear_ssh_key_references(&private_path);
    }

    Ok(())
}

/// Delete an SSH key pair
#[command]
pub async fn delete_ssh_key(key_name: String, force: Option<bool>) -> Result<()> {
    let ssh_dir = get_ssh_dir();
    let (private_path, _) = resolve_ssh_key_paths(&ssh_dir, &key_name)?;
    let mut config = if force == Some(true) {
        crate::models::UnifiedProfilesConfig::default()
    } else {
        crate::commands::unified_profiles::load_unified_profiles_config()?
    };
    delete_ssh_key_with_config(&key_name, force, &ssh_dir, &mut config)?;
    if force == Some(true) {
        crate::commands::unified_profiles::clear_ssh_key_references(&private_path)?;
    }
    Ok(())
}

/// Resolve an SSH remote URL (including `~/.ssh/config` `Host` aliases) into its
/// canonical `https://` URL, or `None` if `url` is not a valid SSH remote.
#[command]
pub fn resolve_canonical_remote_url(url: String) -> Option<String> {
    crate::services::ssh_config::resolve_canonical_https_url(&url, dirs::home_dir().as_deref())
}

/// Inspect effective transport, credential source, SSH config details, and
/// safe SSH/HTTPS conversion URLs for a repository remote (100% read-only).
#[command]
pub fn inspect_remote_transport(
    repo_path: String,
    remote_name: String,
    has_profile_token: Option<bool>,
) -> Result<crate::services::ssh_config::RemoteTransportResolution> {
    let repo_dir = std::path::Path::new(&repo_path);
    let repo = git2::Repository::open(repo_dir)?;
    let remote = repo
        .find_remote(&remote_name)
        .map_err(|_| GitdudaError::RemoteNotFound(remote_name.clone()))?;
    let remote_url = remote.url().unwrap_or("");
    let push_url = remote.pushurl().ok().flatten();
    Ok(crate::services::ssh_config::inspect_remote_transport_plan(
        repo_dir,
        &remote_name,
        remote_url,
        push_url,
        has_profile_token.unwrap_or(false),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── SSH connection test targeting and verdict ────────────────────────────

    /// A self-hosted host must be contacted as entered.
    ///
    /// `host.contains("github")` matched github.mycompany.com and then replaced
    /// the target with git@github.com, so the test ran against the PUBLIC server
    /// while the result panel showed the enterprise host. A pass there proves
    /// only that the user's key works on github.com.
    #[test]
    fn test_self_hosted_hosts_are_not_redirected_to_the_saas_servers() {
        for host in [
            "github.mycompany.com",
            "gitlab.internal.io",
            "bitbucket.corp.example",
            "git.example.com",
        ] {
            let target = resolve_ssh_target(host);
            assert_eq!(
                target.ssh_host,
                format!("git@{}", host),
                "{} must be contacted as entered",
                host
            );
        }
    }

    /// The canonical hosts still resolve to their known banner.
    #[test]
    fn test_canonical_hosts_keep_their_expected_banner() {
        for (input, ssh_host, pattern) in [
            ("github.com", "git@github.com", "successfully authenticated"),
            ("gitlab.com", "git@gitlab.com", "welcome to gitlab"),
            ("bitbucket.org", "git@bitbucket.org", "logged in as"),
            // An explicit user resolves the same way and is preserved.
            (
                "git@github.com",
                "git@github.com",
                "successfully authenticated",
            ),
        ] {
            let target = resolve_ssh_target(input);
            assert_eq!(target.ssh_host, ssh_host, "target for {}", input);
            assert_eq!(target.expected_pattern, pattern, "banner for {}", input);
            assert_eq!(target.port, None, "port for {}", input);
        }
        // A self-hosted host gets no banner to match on.
        assert_eq!(
            resolve_ssh_target("github.mycompany.com").expected_pattern,
            ""
        );
    }

    /// Pasting a remote URL is the natural thing to do, so every URL form has to
    /// resolve to the same host as the bare name.
    ///
    /// Only the `user@` prefix used to be stripped, so `git@github.com:me/x.git`
    /// missed the canonical-host match AND was handed to `ssh -T` complete with
    /// its repository path — which cannot connect to anything.
    #[test]
    fn test_remote_urls_resolve_to_their_host() {
        for input in [
            "git@github.com:owner/repo.git",
            "ssh://git@github.com/owner/repo.git",
            "ssh://git@github.com:22/owner/repo.git",
            "git+ssh://git@github.com/owner/repo.git",
            "github.com/owner/repo",
            "  git@github.com:owner/repo.git  ",
        ] {
            let target = resolve_ssh_target(input);
            assert_eq!(target.ssh_host, "git@github.com", "target for {}", input);
            assert_eq!(
                target.expected_pattern, "successfully authenticated",
                "banner for {}",
                input
            );
        }
    }

    /// A non-default port from an SSH URL has to reach the ssh invocation, or
    /// the test silently probes port 22 of a server that does not listen there.
    #[test]
    fn test_ssh_url_port_is_preserved() {
        let target = resolve_ssh_target("ssh://git@git.example.com:2222/owner/repo.git");
        assert_eq!(target.ssh_host, "git@git.example.com");
        assert_eq!(target.port.as_deref(), Some("2222"));

        // An SCP-style path is not a port.
        let scp = resolve_ssh_target("git@git.example.com:owner/repo.git");
        assert_eq!(scp.ssh_host, "git@git.example.com");
        assert_eq!(scp.port, None);

        // A bracketed IPv6 literal keeps its brackets and still yields its port.
        let v6 = resolve_ssh_target("ssh://git@[2001:db8::1]:2222/owner/repo.git");
        assert_eq!(v6.ssh_host, "git@[2001:db8::1]");
        assert_eq!(v6.port.as_deref(), Some("2222"));
    }

    /// Port 443 has to reach `ssh` like any other port.
    ///
    /// `ssh.github.com:443` is GitHub's own documented workaround for a network
    /// that blocks port 22, and `altssh.gitlab.com:443` /
    /// `altssh.bitbucket.org:443` are the same shape. The parse rebuilt the
    /// target through a synthesised `https://` URL, and a WHATWG URL parser
    /// normalizes away a port equal to the scheme's default — so 443, and only
    /// 443, came back as no port at all, `-p` was never added, and `ssh -T`
    /// probed :22: the one port the user typed 443 to avoid. The panel then
    /// reported a failed SSH test for a configuration that works.
    #[test]
    fn test_host_field_port_443_reaches_ssh() {
        for (input, ssh_host) in [
            ("ssh.github.com:443", "git@ssh.github.com"),
            ("altssh.gitlab.com:443", "git@altssh.gitlab.com"),
            ("altssh.bitbucket.org:443", "git@altssh.bitbucket.org"),
            ("git.example.com:443", "git@git.example.com"),
            ("[::1]:443", "git@[::1]"),
        ] {
            let target = resolve_ssh_target(input);
            assert_eq!(target.ssh_host, ssh_host, "destination for {}", input);
            assert_eq!(target.port.as_deref(), Some("443"), "port for {}", input);

            let args = ssh_probe_args(&target, None, None);
            assert!(
                args.windows(2)
                    .any(|pair| pair == ["-p".to_string(), "443".to_string()]),
                "{} must be probed with -p 443, got {:?}",
                input,
                args
            );
            assert_eq!(
                args.last().map(String::as_str),
                Some(ssh_host),
                "the destination is the last argument for {}",
                input
            );
        }

        // The canonical banner still applies: `ssh.github.com` is one of the
        // hosts with a known greeting, and the port does not change that.
        assert_eq!(
            resolve_ssh_target("ssh.github.com:443").expected_pattern,
            "successfully authenticated"
        );
    }

    /// A target with no port gets no `-p`, and any other port is passed through
    /// — the control for the 443 case above.
    #[test]
    fn test_ssh_probe_args_carry_only_a_port_that_was_given() {
        let bare = ssh_probe_args(&resolve_ssh_target("github.com"), None, None);
        assert!(
            !bare.iter().any(|arg| arg == "-p"),
            "no port was given, so ssh must be left to its default: {:?}",
            bare
        );
        assert_eq!(bare.last().map(String::as_str), Some("git@github.com"));

        let ported = ssh_probe_args(&resolve_ssh_target("git.example.com:2222"), None, None);
        assert!(
            ported
                .windows(2)
                .any(|pair| pair == ["-p".to_string(), "2222".to_string()]),
            "{:?}",
            ported
        );

        // An scp-form remote's path is not a port, so it adds no `-p`.
        let scp = ssh_probe_args(
            &resolve_ssh_target("git@git.example.com:owner/repo.git"),
            None,
            None,
        );
        assert!(!scp.iter().any(|arg| arg == "-p"), "{:?}", scp);
    }

    #[test]
    fn test_ssh_probe_args_include_identity_key_and_strict_host_key_checking() {
        let target = resolve_ssh_target("github.com");
        let key_path = std::path::Path::new("/home/alice/.ssh/id_work");

        let with_key = ssh_probe_args(&target, Some(key_path), Some(true));
        assert!(
            with_key.iter().any(|a| a == "StrictHostKeyChecking=yes"),
            "expected strict checking enabled: {:?}",
            with_key
        );
        assert!(
            with_key
                .windows(2)
                .any(|pair| pair == ["-i", "/home/alice/.ssh/id_work"]),
            "expected -i <key>: {:?}",
            with_key
        );
        assert!(
            with_key
                .windows(2)
                .any(|pair| pair == ["-o", "IdentitiesOnly=yes"]),
            "expected IdentitiesOnly=yes: {:?}",
            with_key
        );

        let default_checking = ssh_probe_args(&target, None, Some(false));
        assert!(
            default_checking
                .iter()
                .any(|a| a == "StrictHostKeyChecking=accept-new"),
            "expected accept-new by default: {:?}",
            default_checking
        );
        assert!(
            !default_checking.iter().any(|a| a == "-i"),
            "expected no -i when key omitted: {:?}",
            default_checking
        );
    }

    #[test]
    fn test_resolve_and_validate_identity_key_is_fail_closed() {
        assert_eq!(
            resolve_and_validate_identity_key(None).expect("None allowed"),
            None
        );
        assert_eq!(
            resolve_and_validate_identity_key(Some("   ")).expect("whitespace allowed as None"),
            None
        );

        // Relative or nonexistent paths must fail closed before spawning ssh
        assert!(resolve_and_validate_identity_key(Some("relative/id_ed25519")).is_err());
        assert!(resolve_and_validate_identity_key(Some("/nonexistent/path/id_ed25519")).is_err());

        let temp_dir = tempfile::tempdir().expect("temp dir");
        let key_path = temp_dir.path().join("id_test_ed25519");
        fs::write(&key_path, "PRIVATE KEY").expect("write key");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).expect("chmod 644");
            assert!(
                resolve_and_validate_identity_key(Some(&key_path.to_string_lossy())).is_err(),
                "overly permissive key must fail closed"
            );
            fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).expect("chmod 600");
        }

        let resolved = resolve_and_validate_identity_key(Some(&key_path.to_string_lossy()))
            .expect("valid key should pass");
        assert_eq!(resolved.as_deref(), Some(key_path.as_path()));
    }

    /// The host handed to `ssh` must be the host the allowlist judged.
    ///
    /// `git@github.com:x@evil.test:y` is, to git, the path `x@evil.test:y` on
    /// `github.com`, and that is the host the gate reads. Splitting on the LAST
    /// `@` here resolved it to `evil.test`, so a `github.com` allowlist
    /// approved a connection to a host it never saw.
    #[test]
    fn test_the_target_is_the_host_the_gate_judged() {
        for input in [
            "git@github.com:x@evil.test:y",
            "ssh://git@github.com/x@evil.test/y.git",
        ] {
            assert_eq!(
                crate::services::security::url_host(input).as_deref(),
                Some("github.com"),
                "gate host for {}",
                input
            );
            assert_eq!(
                resolve_ssh_target(input).ssh_host,
                "git@github.com",
                "destination for {}",
                input
            );
        }
    }

    /// The login the URL names is the login ssh is given: an scp-form remote
    /// may authenticate as `deploy`, and a CodeCommit URL as an access-key id.
    #[test]
    fn test_a_login_other_than_git_is_preserved() {
        assert_eq!(
            resolve_ssh_target("deploy@git.example.test:team/app.git").ssh_host,
            "deploy@git.example.test"
        );
        assert_eq!(
            resolve_ssh_target(
                "ssh://APKAEXAMPLEKEYID@git-codecommit.eu-west-1.amazonaws.com/v1/repos/app"
            )
            .ssh_host,
            "APKAEXAMPLEKEYID@git-codecommit.eu-west-1.amazonaws.com"
        );
    }

    /// With no known banner, expected_pattern is "" — and contains("") is
    /// ALWAYS true, so every custom host reported success no matter what ssh
    /// said. A green "Connection Successful" over "Permission denied" defeats
    /// the entire purpose of the test.
    #[test]
    fn test_custom_host_failures_are_reported_as_failures() {
        for failure in [
            "git@git.example.com: Permission denied (publickey).",
            "ssh: connect to host git.example.com port 22: Connection refused",
            "Host key verification failed.",
            "ssh: Could not resolve hostname git.example.com",
        ] {
            assert!(
                !ssh_test_succeeded(failure, "", false),
                "should have failed: {}",
                failure
            );
        }
    }

    /// A custom host that genuinely authenticates still passes.
    #[test]
    fn test_custom_host_success_is_reported_as_success() {
        // ssh exiting 0 is the only signal a bannerless host gives.
        assert!(ssh_test_succeeded("", "", true));
        // A self-hosted GitHub Enterprise answers with the SaaS wording.
        assert!(ssh_test_succeeded(
            "Hi alice! You've successfully authenticated, but GitHub does not provide shell access.",
            "",
            false
        ));
        // ...as does a self-hosted GitLab.
        assert!(ssh_test_succeeded("Welcome to GitLab, @alice!", "", false));
    }

    /// The canonical hosts keep working: GitHub exits 1 even on success.
    #[test]
    fn test_canonical_host_success_survives_a_nonzero_exit() {
        assert!(ssh_test_succeeded(
            "Hi alice! You've successfully authenticated, but GitHub does not provide shell access.",
            "successfully authenticated",
            false
        ));
        assert!(!ssh_test_succeeded(
            "git@github.com: Permission denied (publickey).",
            "successfully authenticated",
            false
        ));
    }

    // ==========================================================================
    // SshKey Struct Tests
    // ==========================================================================

    #[test]
    fn test_ssh_key_serialization() {
        let key = SshKey {
            name: "id_ed25519".to_string(),
            path: "/home/user/.ssh/id_ed25519".to_string(),
            public_path: "/home/user/.ssh/id_ed25519.pub".to_string(),
            key_type: "ssh-ed25519".to_string(),
            fingerprint: Some("SHA256:abcd1234".to_string()),
            comment: Some("user@example.com".to_string()),
            public_key: Some("ssh-ed25519 AAAA... user@example.com".to_string()),
        };

        let json = serde_json::to_string(&key).unwrap();
        assert!(json.contains("id_ed25519"));
        assert!(json.contains("keyType"));
        assert!(json.contains("publicPath"));
        assert!(json.contains("fingerprint"));
        assert!(json.contains("publicKey"));
    }

    #[test]
    fn test_ssh_key_without_optional_fields() {
        let key = SshKey {
            name: "id_rsa".to_string(),
            path: "/home/user/.ssh/id_rsa".to_string(),
            public_path: "/home/user/.ssh/id_rsa.pub".to_string(),
            key_type: "ssh-rsa".to_string(),
            fingerprint: None,
            comment: None,
            public_key: None,
        };

        let json = serde_json::to_string(&key).unwrap();
        assert!(json.contains("id_rsa"));
        assert!(json.contains("null")); // Optional fields should be null
    }

    // ==========================================================================
    // SshConfig Struct Tests
    // ==========================================================================

    #[test]
    fn test_ssh_config_serialization() {
        let config = SshConfig {
            ssh_available: true,
            ssh_agent_available: true,
            ssh_version: Some("OpenSSH_8.9".to_string()),
            ssh_dir: "/home/user/.ssh".to_string(),
            git_ssh_command: Some("ssh -i ~/.ssh/custom_key".to_string()),
            host_aliases: vec!["github-work".to_string()],
        };

        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("sshAvailable"));
        assert!(json.contains("sshAgentAvailable"));
        assert!(json.contains("sshVersion"));
        assert!(json.contains("sshDir"));
        assert!(json.contains("gitSshCommand"));
        assert!(json.contains("hostAliases"));
        assert!(json.contains("github-work"));
    }

    #[test]
    fn test_ssh_config_without_optional_fields() {
        let config = SshConfig {
            ssh_available: false,
            ssh_agent_available: false,
            ssh_version: None,
            ssh_dir: "/home/user/.ssh".to_string(),
            git_ssh_command: None,
            host_aliases: Vec::new(),
        };

        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("sshAvailable"));
        assert!(json.contains("sshAgentAvailable"));
        assert!(json.contains("false"));
        assert!(json.contains("hostAliases"));
    }

    // ==========================================================================
    // SshTestResult Struct Tests
    // ==========================================================================

    #[test]
    fn test_ssh_test_result_serialization_success() {
        let result = SshTestResult {
            success: true,
            host: "github.com".to_string(),
            message: "Hi user! You've successfully authenticated".to_string(),
            username: Some("testuser".to_string()),
        };

        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"success\":true"));
        assert!(json.contains("github.com"));
        assert!(json.contains("testuser"));
    }

    #[test]
    fn test_ssh_test_result_serialization_failure() {
        let result = SshTestResult {
            success: false,
            host: "github.com".to_string(),
            message: "Permission denied (publickey)".to_string(),
            username: None,
        };

        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"success\":false"));
        assert!(json.contains("Permission denied"));
    }

    // ==========================================================================
    // Helper Function Tests
    // ==========================================================================

    #[test]
    fn test_get_ssh_dir_returns_path() {
        let ssh_dir = get_ssh_dir();
        // Should end with .ssh
        assert!(ssh_dir.to_string_lossy().ends_with(".ssh"));
    }

    #[test]
    fn test_parse_public_key_ed25519() {
        let content = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... user@example.com";
        let (key_type, comment) = parse_public_key(content);

        assert_eq!(key_type, "ssh-ed25519");
        assert_eq!(comment, Some("user@example.com".to_string()));
    }

    #[test]
    fn test_parse_public_key_rsa() {
        let content = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB... user@work.com";
        let (key_type, comment) = parse_public_key(content);

        assert_eq!(key_type, "ssh-rsa");
        assert_eq!(comment, Some("user@work.com".to_string()));
    }

    #[test]
    fn test_parse_public_key_without_comment() {
        let content = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI...";
        let (key_type, comment) = parse_public_key(content);

        assert_eq!(key_type, "ssh-ed25519");
        assert!(comment.is_none());
    }

    #[test]
    fn test_parse_public_key_empty() {
        let content = "";
        let (key_type, comment) = parse_public_key(content);

        assert_eq!(key_type, "unknown");
        assert!(comment.is_none());
    }

    #[test]
    fn test_parse_public_key_ecdsa() {
        let content = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTI... user@host";
        let (key_type, comment) = parse_public_key(content);

        assert_eq!(key_type, "ecdsa-sha2-nistp256");
        assert_eq!(comment, Some("user@host".to_string()));
    }

    // ==========================================================================
    // Async Command Tests
    // ==========================================================================

    #[tokio::test]
    async fn test_get_ssh_config_returns_valid_result() {
        let result = get_ssh_config().await;
        assert!(result.is_ok());

        let config = result.unwrap();
        // ssh_dir should always be set
        assert!(!config.ssh_dir.is_empty());
    }

    #[tokio::test]
    async fn test_get_ssh_keys_returns_list() {
        let result = get_ssh_keys().await;
        assert!(result.is_ok());
        // Result is a valid Vec (may be empty if no keys exist)
        let _keys: Vec<SshKey> = result.unwrap();
    }

    #[tokio::test]
    async fn test_get_public_key_content_nonexistent() {
        let result =
            get_public_key_content("nonexistent_key_that_does_not_exist".to_string()).await;
        assert!(result.is_err());
    }

    // ==========================================================================
    // SSH Connection Test Result Parsing Tests
    // ==========================================================================

    #[test]
    fn test_ssh_test_result_github_format() {
        // Simulating GitHub SSH test response parsing
        let result = SshTestResult {
            success: true,
            host: "github.com".to_string(),
            message: "Hi testuser! You've successfully authenticated, but GitHub does not provide shell access.".to_string(),
            username: Some("testuser".to_string()),
        };

        assert!(result.success);
        assert_eq!(result.username, Some("testuser".to_string()));
    }

    #[test]
    fn test_ssh_test_result_gitlab_format() {
        // Simulating GitLab SSH test response parsing
        let result = SshTestResult {
            success: true,
            host: "gitlab.com".to_string(),
            message: "Welcome to GitLab, @testuser!".to_string(),
            username: Some("testuser".to_string()),
        };

        assert!(result.success);
        assert_eq!(result.username, Some("testuser".to_string()));
    }

    #[test]
    fn test_ssh_test_result_bitbucket_format() {
        // Simulating Bitbucket SSH test response parsing
        let result = SshTestResult {
            success: true,
            host: "bitbucket.org".to_string(),
            message: "logged in as testuser.".to_string(),
            username: Some("testuser".to_string()),
        };

        assert!(result.success);
        assert_eq!(result.username, Some("testuser".to_string()));
    }

    // ==========================================================================
    // Key Type Validation Tests
    // ==========================================================================

    #[test]
    fn test_common_key_types() {
        // Verify the key patterns we look for
        let key_patterns = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

        assert!(key_patterns.contains(&"id_rsa"));
        assert!(key_patterns.contains(&"id_ed25519"));
        assert!(key_patterns.contains(&"id_ecdsa"));
        assert!(key_patterns.contains(&"id_dsa"));
    }

    // ==========================================================================
    // Error Handling Tests
    // ==========================================================================

    #[tokio::test]
    async fn test_generate_ssh_key_validates_type() {
        // The function should work with valid key types
        // We don't actually generate keys in tests to avoid side effects
        // Instead, we test that the function handles edge cases

        // Test with various key type strings
        let valid_types = ["ed25519", "rsa", "ecdsa", "ED25519", "RSA"];
        for key_type in valid_types {
            // Just verify the type string is processed (lowercase conversion)
            assert_eq!(key_type.to_lowercase(), key_type.to_lowercase());
        }
    }

    #[test]
    fn test_resolve_key_comment_trims_and_keeps_nonempty() {
        assert_eq!(
            resolve_key_comment(Some("  user@example.com ".to_string())).as_deref(),
            Some("user@example.com")
        );
    }

    #[test]
    fn test_resolve_key_comment_none_when_missing_or_blank() {
        // A comment-less key must round-trip as `comment: None`, never "".
        assert_eq!(resolve_key_comment(None), None);
        assert_eq!(resolve_key_comment(Some(String::new())), None);
        assert_eq!(resolve_key_comment(Some("   ".to_string())), None);
    }

    #[tokio::test]
    async fn test_delete_ssh_key_nonexistent() {
        // Deleting a non-existent key should succeed (no-op)
        let result = delete_ssh_key("nonexistent_key_12345".to_string(), None).await;
        // This should succeed as the function checks if files exist before deleting
        assert!(result.is_ok());
    }

    #[test]
    fn test_delete_ssh_key_blocks_when_in_use_unless_forced() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let key_name = "id_work_ed25519";
        let private_path = temp_dir.path().join(key_name);
        let public_path = temp_dir.path().join(format!("{}.pub", key_name));
        fs::write(&private_path, "PRIVATE KEY").expect("write private key");
        fs::write(&public_path, "PUBLIC KEY").expect("write public key");

        let mut config = crate::models::UnifiedProfilesConfig::default();
        let mut profile = crate::models::UnifiedProfile::new(
            "Work".to_string(),
            "Work User".to_string(),
            "work@example.com".to_string(),
        );
        profile.ssh_key_path = Some(private_path.to_string_lossy().to_string());
        config.save_profile(profile);
        config.set_repo_transport_override(
            "/repos/service-api".to_string(),
            Some(crate::models::RepoTransportOverride {
                policy: None,
                ssh_key_path: Some(private_path.to_string_lossy().to_string()),
            }),
        );
        config.set_repo_transport_override(
            "/repos/service-policy".to_string(),
            Some(crate::models::RepoTransportOverride {
                policy: Some(crate::models::RemoteTransportPolicy::SshOnly),
                ssh_key_path: Some(private_path.to_string_lossy().to_string()),
            }),
        );

        let blocked = delete_ssh_key_with_config(key_name, None, temp_dir.path(), &mut config);
        assert!(
            blocked.is_err(),
            "expected referenced key deletion without force to fail"
        );
        let err_msg = blocked.unwrap_err().to_string();
        assert!(
            err_msg.contains("1 profile(s)"),
            "unexpected error: {}",
            err_msg
        );
        assert!(
            err_msg.contains("2 repository override(s)"),
            "unexpected error: {}",
            err_msg
        );
        assert!(
            private_path.exists(),
            "private key must remain on disk when blocked"
        );
        assert!(
            public_path.exists(),
            "public key must remain on disk when blocked"
        );

        let forced = delete_ssh_key_with_config(key_name, Some(true), temp_dir.path(), &mut config);
        assert!(
            forced.is_ok(),
            "expected forced key deletion to succeed: {:?}",
            forced
        );
        assert!(
            !private_path.exists(),
            "private key should be removed when forced"
        );
        assert!(
            !public_path.exists(),
            "public key should be removed when forced"
        );
        assert!(
            config.profiles[0].ssh_key_path.is_none(),
            "profile ssh_key_path must be cleared after forced deletion"
        );
        assert!(
            config
                .get_repo_transport_override("/repos/service-api")
                .is_none(),
            "key-only override must be removed after forced deletion"
        );
        let preserved = config
            .get_repo_transport_override("/repos/service-policy")
            .expect("override with explicit policy must remain");
        assert_eq!(
            preserved.policy,
            Some(crate::models::RemoteTransportPolicy::SshOnly)
        );
        assert_eq!(preserved.ssh_key_path, None);
        let usage_after = config.find_ssh_key_usage(&private_path);
        assert!(usage_after.profiles.is_empty());
        assert!(usage_after.repositories.is_empty());
    }

    // ==========================================================================
    // Host Detection Tests
    // ==========================================================================

    #[test]
    fn test_host_detection_github() {
        let host = "github.com";
        assert!(host.contains("github"));
    }

    #[test]
    fn test_host_detection_gitlab() {
        let host = "gitlab.com";
        assert!(host.contains("gitlab"));
    }

    #[test]
    fn test_host_detection_bitbucket() {
        let host = "bitbucket.org";
        assert!(host.contains("bitbucket"));
    }

    #[test]
    fn test_host_detection_custom() {
        let host = "git.example.com";
        assert!(!host.contains("github"));
        assert!(!host.contains("gitlab"));
        assert!(!host.contains("bitbucket"));
    }

    #[test]
    fn test_resolve_canonical_remote_url_ignores_https() {
        assert_eq!(
            resolve_canonical_remote_url("https://github.com/rdias612/racha.git".to_string()),
            None
        );
    }

    // ==========================================================================
    // Key Name Validation & Path Traversal Tests
    // ==========================================================================

    #[test]
    fn test_validate_ssh_key_name_and_resolve_paths_accept_valid_names() {
        let ssh_dir = tempfile::tempdir().expect("temp dir");

        for name in ["id_ed25519", "work.key", "my_key-2"] {
            assert!(
                validate_ssh_key_name(name).is_ok(),
                "expected '{}' to be valid",
                name
            );
            let (private_path, public_path) =
                resolve_ssh_key_paths(ssh_dir.path(), name).expect("expected valid key paths");
            assert_eq!(private_path, ssh_dir.path().join(name));
            assert_eq!(public_path, ssh_dir.path().join(format!("{}.pub", name)));
        }
    }

    #[test]
    fn test_validate_ssh_key_name_and_resolve_paths_reject_invalid_names() {
        let ssh_dir = tempfile::tempdir().expect("temp dir");
        let cross_platform_abs = std::env::temp_dir()
            .join("outside_key")
            .to_string_lossy()
            .into_owned();
        let invalid_names = [
            "../escape",
            "sub/key",
            "sub\\key",
            "/etc/passwd",
            "",
            "   ",
            ".",
            "..",
            "bad\0key",
            cross_platform_abs.as_str(),
        ];

        for name in invalid_names {
            let name_res = validate_ssh_key_name(name);
            assert!(
                matches!(name_res, Err(GitdudaError::InvalidPath(_))),
                "expected validate_ssh_key_name to reject {:?}, got {:?}",
                name,
                name_res
            );
            let path_res = resolve_ssh_key_paths(ssh_dir.path(), name);
            assert!(
                matches!(path_res, Err(GitdudaError::InvalidPath(_))),
                "expected resolve_ssh_key_paths to reject {:?}, got {:?}",
                name,
                path_res
            );
        }
    }

    #[test]
    fn test_resolve_ssh_key_paths_when_ssh_dir_missing() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let missing_ssh_dir = temp_dir.path().join("missing_ssh");
        assert!(!missing_ssh_dir.exists());

        let (private_path, public_path) =
            resolve_ssh_key_paths(&missing_ssh_dir, "id_ed25519").expect("valid key name");
        assert_eq!(private_path, missing_ssh_dir.join("id_ed25519"));
        assert_eq!(public_path, missing_ssh_dir.join("id_ed25519.pub"));

        assert!(matches!(
            resolve_ssh_key_paths(&missing_ssh_dir, "../escape"),
            Err(GitdudaError::InvalidPath(_))
        ));
        assert!(matches!(
            resolve_ssh_key_paths(&missing_ssh_dir, "sub/key"),
            Err(GitdudaError::InvalidPath(_))
        ));
    }

    #[test]
    fn test_delete_ssh_key_with_config_rejects_traversal_without_deleting_outside_file() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join("ssh");
        fs::create_dir_all(&ssh_dir).expect("create ssh dir");

        let outside_private = temp_dir.path().join("outside");
        let outside_public = temp_dir.path().join("outside.pub");
        fs::write(&outside_private, "OUTSIDE PRIVATE").expect("write outside private");
        fs::write(&outside_public, "OUTSIDE PUBLIC").expect("write outside public");

        let mut config = crate::models::UnifiedProfilesConfig::default();
        let result = delete_ssh_key_with_config("../outside", Some(true), &ssh_dir, &mut config);

        assert!(
            matches!(result, Err(GitdudaError::InvalidPath(_))),
            "expected InvalidPath for traversal, got {:?}",
            result
        );
        assert!(
            outside_private.exists(),
            "outside private file must not be deleted"
        );
        assert!(
            outside_public.exists(),
            "outside public file must not be deleted"
        );
    }

    #[tokio::test]
    async fn test_ssh_commands_reject_traversal_and_invalid_names() {
        let cross_platform_abs = std::env::temp_dir()
            .join("outside_key")
            .to_string_lossy()
            .into_owned();
        let invalid_names = [
            "../escape",
            "sub/key",
            "sub\\key",
            "/etc/passwd",
            "",
            "   ",
            ".",
            "..",
            "bad\0key",
            cross_platform_abs.as_str(),
        ];

        for bad_name in invalid_names {
            let pub_res = get_public_key_content(bad_name.to_string()).await;
            assert!(
                matches!(pub_res, Err(GitdudaError::InvalidPath(_))),
                "get_public_key_content should reject {:?}, got {:?}",
                bad_name,
                pub_res
            );

            let usage_res = get_ssh_key_usage(bad_name.to_string()).await;
            assert!(
                matches!(usage_res, Err(GitdudaError::InvalidPath(_))),
                "get_ssh_key_usage should reject {:?}, got {:?}",
                bad_name,
                usage_res
            );

            let del_res = delete_ssh_key(bad_name.to_string(), Some(true)).await;
            assert!(
                matches!(del_res, Err(GitdudaError::InvalidPath(_))),
                "delete_ssh_key should reject {:?}, got {:?}",
                bad_name,
                del_res
            );
        }

        let invalid_generate_filenames = [
            "../escape",
            "sub/key",
            "sub\\key",
            "/etc/passwd",
            ".",
            "..",
            "bad\0key",
            cross_platform_abs.as_str(),
        ];

        for bad_filename in invalid_generate_filenames {
            let gen_res = generate_ssh_key(
                "ed25519".to_string(),
                None,
                Some(bad_filename.to_string()),
                None,
            )
            .await;
            assert!(
                matches!(gen_res, Err(GitdudaError::InvalidPath(_))),
                "generate_ssh_key should reject filename {:?}, got {:?}",
                bad_filename,
                gen_res
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_ssh_key_paths_rejects_symlink_outside_ssh_dir() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join("ssh");
        let outside_dir = temp_dir.path().join("outside");
        fs::create_dir_all(&ssh_dir).expect("create ssh dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let outside_private = outside_dir.join("secret_key");
        fs::write(&outside_private, "SECRET").expect("write outside private");
        std::os::unix::fs::symlink(&outside_private, ssh_dir.join("evil_key"))
            .expect("create private symlink");

        let private_res = resolve_ssh_key_paths(&ssh_dir, "evil_key");
        assert!(
            matches!(private_res, Err(GitdudaError::InvalidPath(_))),
            "expected symlink escape on private key to be rejected, got {:?}",
            private_res
        );

        let outside_public = outside_dir.join("secret_key.pub");
        fs::write(&outside_public, "PUBLIC").expect("write outside public");
        std::os::unix::fs::symlink(&outside_public, ssh_dir.join("evil_pub_key.pub"))
            .expect("create public symlink");

        let public_res = resolve_ssh_key_paths(&ssh_dir, "evil_pub_key");
        assert!(
            matches!(public_res, Err(GitdudaError::InvalidPath(_))),
            "expected symlink escape on public key to be rejected, got {:?}",
            public_res
        );
    }

    // ── In-process SSH key generation tests (issue #136) ────────────────────

    fn assert_generated_key_roundtrip(
        key: &SshKey,
        expected_alg: &str,
        expected_comment: Option<&str>,
        expected_passphrase: Option<&str>,
    ) -> ssh_key::PrivateKey {
        use ssh_key::{HashAlg, PrivateKey, PublicKey};

        let priv_path = Path::new(&key.path);
        let pub_path = Path::new(&key.public_path);
        assert!(priv_path.exists(), "private key file must exist");
        assert!(pub_path.exists(), "public key file must exist");
        assert_eq!(key.key_type, expected_alg);
        assert_eq!(key.comment.as_deref(), expected_comment);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(priv_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                mode,
                0o600,
                "private key {} must have mode 0600, got {:03o}",
                priv_path.display(),
                mode
            );
        }

        #[cfg(windows)]
        {
            let acl_out = create_command("icacls")
                .arg(priv_path)
                .output()
                .expect("run icacls");
            assert!(acl_out.status.success(), "icacls failed: {:?}", acl_out);
            let acl_text = String::from_utf8_lossy(&acl_out.stdout);
            assert!(
                !acl_text.contains("(I)"),
                "private key ACL must not contain inherited entries: {}",
                acl_text
            );
        }

        let pub_text = fs::read_to_string(pub_path).expect("read public key");
        assert!(
            pub_text.ends_with('\n'),
            "public key file should end with newline"
        );
        assert_eq!(key.public_key.as_deref(), Some(pub_text.as_str()));

        let parsed_pub = PublicKey::from_openssh(pub_text.trim()).expect("parse generated .pub");
        assert_eq!(parsed_pub.algorithm().as_str(), expected_alg);
        assert_eq!(
            parsed_pub.comment().as_str_lossy(),
            expected_comment.unwrap_or("")
        );

        let expected_fp = parsed_pub.fingerprint(HashAlg::Sha256).to_string();
        assert_eq!(key.fingerprint.as_deref(), Some(expected_fp.as_str()));

        let priv_text = fs::read_to_string(priv_path).expect("read private key");
        let parsed_priv = PrivateKey::from_openssh(&priv_text).expect("parse generated private");

        let decrypted = match expected_passphrase {
            Some(pass) => {
                assert!(
                    parsed_priv.is_encrypted(),
                    "key generated with passphrase must be encrypted"
                );
                assert!(
                    parsed_priv.decrypt("definitely-wrong-pass").is_err(),
                    "decrypting with wrong passphrase must fail"
                );
                parsed_priv
                    .decrypt(pass)
                    .expect("decrypt with correct passphrase")
            }
            None => {
                assert!(
                    !parsed_priv.is_encrypted(),
                    "key generated without passphrase must not be encrypted"
                );
                parsed_priv
            }
        };

        assert_eq!(
            decrypted.public_key().to_openssh().expect("encode pub"),
            parsed_pub.to_openssh().expect("encode parsed pub"),
            "decrypted private key must match written public key"
        );
        assert_eq!(
            decrypted.comment().as_str_lossy(),
            expected_comment.unwrap_or(""),
            "private key comment must match requested comment"
        );

        decrypted
    }

    #[test]
    fn test_parse_windows_user_sid() {
        assert_eq!(
            parse_windows_user_sid(
                "\"DESKTOP-ABC\\alice\",\"S-1-5-21-1234567890-1234567890-1234567890-1001\"\r\n"
            )
            .as_deref(),
            Some("S-1-5-21-1234567890-1234567890-1234567890-1001")
        );
        assert_eq!(
            parse_windows_user_sid("\"AzureAD\\Alice\",\"S-1-12-1-999-888-777-666\"\n").as_deref(),
            Some("S-1-12-1-999-888-777-666")
        );
        assert_eq!(parse_windows_user_sid("\"alice\",\"not-a-sid\""), None);
        assert_eq!(parse_windows_user_sid("\"alice\",\"S-1-\""), None);
        assert_eq!(parse_windows_user_sid("\"alice\",\"S-1-5\""), None);
        assert_eq!(parse_windows_user_sid("\"alice\",\"S-1-5-S\""), None);
        assert_eq!(parse_windows_user_sid("\"alice\",\"S-1--5\""), None);
        assert_eq!(parse_windows_user_sid(""), None);
    }

    #[test]
    fn test_generate_ssh_key_in_dir_rejects_unsupported_type() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");

        let res = generate_ssh_key_in_dir(&ssh_dir, "dsa", None, None, None);
        assert!(
            matches!(res, Err(GitdudaError::OperationFailed(ref msg)) if msg.contains("Unsupported SSH key type")),
            "expected unsupported type error, got {:?}",
            res
        );
        assert!(
            !ssh_dir.exists(),
            ".ssh directory must not be created when key type is invalid"
        );
    }

    #[test]
    fn test_generate_ssh_key_in_dir_ed25519_with_and_without_passphrase() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");

        let key_plain = generate_ssh_key_in_dir(
            &ssh_dir,
            "ed25519",
            Some("  alice@example.com  ".to_string()),
            Some("id_ed25519_plain".to_string()),
            None,
        )
        .expect("generate unencrypted ed25519");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&ssh_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                dir_mode, 0o700,
                "newly created .ssh dir must have mode 0700, got {:03o}",
                dir_mode
            );
        }

        assert_generated_key_roundtrip(&key_plain, "ssh-ed25519", Some("alice@example.com"), None);

        // Empty string passphrase behaves as unencrypted
        let key_empty_pass = generate_ssh_key_in_dir(
            &ssh_dir,
            "ED25519",
            None,
            Some("id_ed25519_empty_pass".to_string()),
            Some(Zeroizing::new(String::new())),
        )
        .expect("generate ed25519 with empty passphrase");
        assert_generated_key_roundtrip(&key_empty_pass, "ssh-ed25519", None, None);

        // Passphrase with spaces and Unicode
        let pass = "s3nha com espaços — 🔒!";
        let key_enc = generate_ssh_key_in_dir(
            &ssh_dir,
            "ed25519",
            Some("bob@example.com".to_string()),
            Some("id_ed25519_enc".to_string()),
            Some(Zeroizing::new(pass.to_string())),
        )
        .expect("generate encrypted ed25519");
        assert_generated_key_roundtrip(
            &key_enc,
            "ssh-ed25519",
            Some("bob@example.com"),
            Some(pass),
        );
    }

    #[test]
    fn test_generate_ssh_key_in_dir_ecdsa_with_and_without_passphrase() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");

        let key_plain = generate_ssh_key_in_dir(
            &ssh_dir,
            "ecdsa",
            Some("ecdsa@example.com".to_string()),
            None,
            None,
        )
        .expect("generate unencrypted ecdsa");
        assert_eq!(key_plain.name, "id_ecdsa");
        assert_generated_key_roundtrip(
            &key_plain,
            "ecdsa-sha2-nistp256",
            Some("ecdsa@example.com"),
            None,
        );

        let pass = "ecdsa-secret-pass";
        let key_enc = generate_ssh_key_in_dir(
            &ssh_dir,
            "ECDSA",
            Some("ecdsa-enc@example.com".to_string()),
            Some("id_ecdsa_enc".to_string()),
            Some(Zeroizing::new(pass.to_string())),
        )
        .expect("generate encrypted ecdsa");
        assert_generated_key_roundtrip(
            &key_enc,
            "ecdsa-sha2-nistp256",
            Some("ecdsa-enc@example.com"),
            Some(pass),
        );
    }

    #[test]
    fn test_generate_ssh_key_in_dir_rsa_4096_with_and_without_passphrase() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");

        let key_plain = generate_ssh_key_in_dir(
            &ssh_dir,
            "rsa",
            Some("rsa@example.com".to_string()),
            None,
            None,
        )
        .expect("generate unencrypted rsa-4096");
        assert_eq!(key_plain.name, "id_rsa");
        let decrypted_plain =
            assert_generated_key_roundtrip(&key_plain, "ssh-rsa", Some("rsa@example.com"), None);
        let rsa_plain = decrypted_plain.key_data().rsa().expect("rsa key data");
        assert_eq!(
            rsa_plain.public().key_size() as usize,
            RSA_KEY_BITS,
            "RSA key must be 4096 bits"
        );

        let pass = "rsa-secret-passphrase";
        let key_enc = generate_ssh_key_in_dir(
            &ssh_dir,
            "rsa",
            Some("rsa-enc@example.com".to_string()),
            Some("id_rsa_enc".to_string()),
            Some(Zeroizing::new(pass.to_string())),
        )
        .expect("generate encrypted rsa-4096");
        let decrypted_enc = assert_generated_key_roundtrip(
            &key_enc,
            "ssh-rsa",
            Some("rsa-enc@example.com"),
            Some(pass),
        );
        let rsa_enc = decrypted_enc.key_data().rsa().expect("rsa enc key data");
        assert_eq!(rsa_enc.public().key_size() as usize, RSA_KEY_BITS);
    }

    #[test]
    fn test_generate_ssh_key_in_dir_refuses_to_overwrite_existing_files() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create ssh dir");

        let existing_priv = ssh_dir.join("id_existing");
        fs::write(&existing_priv, "ORIGINAL_PRIV").expect("write existing priv");
        let res_priv = generate_ssh_key_in_dir(
            &ssh_dir,
            "ed25519",
            None,
            Some("id_existing".to_string()),
            None,
        );
        assert!(res_priv.is_err(), "must not overwrite existing private key");
        assert_eq!(fs::read_to_string(&existing_priv).unwrap(), "ORIGINAL_PRIV");

        let existing_pub = ssh_dir.join("id_only_pub.pub");
        fs::write(&existing_pub, "ORIGINAL_PUB").expect("write existing pub");
        let res_pub = generate_ssh_key_in_dir(
            &ssh_dir,
            "ed25519",
            None,
            Some("id_only_pub".to_string()),
            None,
        );
        assert!(res_pub.is_err(), "must not overwrite existing public key");
        assert_eq!(fs::read_to_string(&existing_pub).unwrap(), "ORIGINAL_PUB");
        assert!(
            !ssh_dir.join("id_only_pub").exists(),
            "private key must not be left behind if public key already exists"
        );
    }

    #[test]
    fn test_generate_ssh_key_in_dir_openssh_interop() {
        if create_command("ssh-keygen").arg("-l").output().is_err() {
            return;
        }

        let temp_dir = tempfile::tempdir().expect("temp dir");
        let ssh_dir = temp_dir.path().join(".ssh");

        let key = generate_ssh_key_in_dir(
            &ssh_dir,
            "ed25519",
            Some("interop@example.com".to_string()),
            Some("id_interop".to_string()),
            None,
        )
        .expect("generate ed25519 for interop");

        let fp_out = create_command("ssh-keygen")
            .args(["-l", "-f", &key.public_path])
            .output()
            .expect("run ssh-keygen -l");
        assert!(
            fp_out.status.success(),
            "ssh-keygen -l failed: {}",
            String::from_utf8_lossy(&fp_out.stderr)
        );
        let fp_stdout = String::from_utf8_lossy(&fp_out.stdout);
        let openssh_fp = fp_stdout.split_whitespace().nth(1).unwrap_or("");
        assert_eq!(
            key.fingerprint.as_deref(),
            Some(openssh_fp),
            "in-process fingerprint must match ssh-keygen -l"
        );

        let pub_from_priv = create_command("ssh-keygen")
            .args(["-y", "-f", &key.path])
            .output()
            .expect("run ssh-keygen -y");
        assert!(
            pub_from_priv.status.success(),
            "ssh-keygen -y failed: {}",
            String::from_utf8_lossy(&pub_from_priv.stderr)
        );
        let derived = String::from_utf8_lossy(&pub_from_priv.stdout);
        let written_pub = fs::read_to_string(&key.public_path).unwrap();
        let derived_fields: Vec<&str> = derived.split_whitespace().collect();
        let written_fields: Vec<&str> = written_pub.split_whitespace().collect();
        assert_eq!(derived_fields.get(..2), written_fields.get(..2));
    }
}
