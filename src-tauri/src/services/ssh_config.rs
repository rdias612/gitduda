//! Parsing of `~/.ssh/config`, SSH key detection, and canonical HTTPS URL expansion.
//!
//! This module enables Gitduda to coexist cleanly with OpenSSH configurations
//! (`Host` aliases, custom `IdentityFile`, `IdentitiesOnly`, `core.sshCommand`,
//! and `ssh-agent`) while still allowing Profile-based HTTPS fallback and
//! automatic provider/profile detection when needed.

use std::path::{Path, PathBuf};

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
    /// `IdentitiesOnly` directive, if explicitly set in this block.
    pub identities_only: Option<bool>,
}

/// Effective OpenSSH configuration resolved for a specific host alias using
/// OpenSSH's *first-match-wins* semantics.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SshHostConfig {
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_files: Vec<PathBuf>,
    pub identities_only: bool,
}

/// Default SSH private key filenames checked under `~/.ssh/` when no explicit
/// `IdentityFile` is configured and `IdentitiesOnly` does not disable defaults.
const DEFAULT_SSH_KEY_NAMES: &[&str] = &["id_ed25519", "id_rsa", "id_ecdsa"];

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
/// ordered list of [`SshHostBlock`]s.
///
/// Supports:
/// - `Host` with multiple whitespace-separated patterns, wildcards (`*`, `?`),
///   and negated patterns (`!pattern`)
/// - Comments (`# ...`) and blank lines
/// - `HostName`, `User`, `Port`, `IdentityFile` (with quotes and `~` expansion),
///   and `IdentitiesOnly`
/// - `Match` blocks (ignored cleanly so their directives do not leak into the
///   preceding `Host` block)
pub fn parse_ssh_config(content: &str, home_dir: Option<&Path>) -> Vec<SshHostBlock> {
    let mut blocks: Vec<SshHostBlock> = Vec::new();
    let mut current: Option<SshHostBlock> = None;
    let mut in_match_block = false;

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
            _ => {
                if in_match_block {
                    continue;
                }
                let block = current.get_or_insert_with(|| SshHostBlock {
                    patterns: vec!["*".to_string()],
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
/// `User`, `Port`, `IdentitiesOnly`) and accumulating `IdentityFile` entries in
/// declaration order.
pub fn resolve_ssh_host(blocks: &[SshHostBlock], host_alias: &str) -> SshHostConfig {
    let mut resolved = SshHostConfig::default();
    let mut identities_only: Option<bool> = None;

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
        for identity in &block.identity_files {
            if !resolved.identity_files.contains(identity) {
                resolved.identity_files.push(identity.clone());
            }
        }
    }

    resolved.identities_only = identities_only.unwrap_or(false);
    resolved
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
    let blocks = load_ssh_config(home_dir);
    let ssh_cfg = resolve_ssh_host(&blocks, &target.host);

    let effective_host = ssh_cfg
        .hostname
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(str::to_lowercase)
        .unwrap_or(target.host);

    Some(normalize_canonical_https_url(&effective_host, &repo_path))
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
/// 2. Matching `~/.ssh/config` block with at least one existing `IdentityFile` on disk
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

/// Returns `true` when `stderr` from a `git`/OpenSSH invocation indicates an
/// explicit SSH key or public-key authentication failure (making a Profile HTTPS
/// fallback appropriate), as opposed to DNS/network/host-key errors.
pub fn is_ssh_auth_failure(stderr: &str) -> bool {
    let lower = stderr.to_lowercase();

    if lower.contains("permission denied (publickey") || lower.contains("no such identity") {
        return true;
    }

    if lower.contains("could not read from remote repository")
        && (lower.contains("publickey")
            || lower.contains("permission denied")
            || lower.contains("authentication failed"))
    {
        return true;
    }

    false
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

    let Some(target) = crate::services::security::parse_remote_target(remote_url) else {
        return false;
    };
    if !target.is_ssh {
        return false;
    }

    let blocks = load_ssh_config(home_dir);
    let config = resolve_ssh_host(&blocks, &target.host);

    if config.identity_files.iter().any(|path| path.is_file()) {
        return true;
    }

    if config.identities_only {
        return false;
    }

    if has_ssh_agent {
        return true;
    }

    if let Some(home) = home_dir {
        let ssh_dir = home.join(".ssh");
        if DEFAULT_SSH_KEY_NAMES
            .iter()
            .any(|name| ssh_dir.join(name).is_file())
        {
            return true;
        }
    }

    false
}

fn load_ssh_config(home_dir: Option<&Path>) -> Vec<SshHostBlock> {
    let Some(home) = home_dir else {
        return Vec::new();
    };
    let config_path = home.join(".ssh").join("config");
    let Ok(content) = std::fs::read_to_string(config_path) else {
        return Vec::new();
    };
    parse_ssh_config(&content, Some(home))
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
        "identitiesonly" if block.identities_only.is_none() => {
            match cleaned.to_ascii_lowercase().as_str() {
                "yes" => block.identities_only = Some(true),
                "no" => block.identities_only = Some(false),
                _ => {}
            }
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
}
