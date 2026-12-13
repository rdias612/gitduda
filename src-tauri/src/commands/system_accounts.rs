//! Tauri command handlers for system Git CLI accounts and global HTTPS credentials.

use std::collections::HashSet;
use std::io::Read;
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{command, AppHandle, State};

use crate::error::{GitdudaError, Result};
use crate::services::security;
use crate::services::system_cli_accounts::{
    validate_cli_host, validate_cli_username, SystemCliProvider, SystemCliProviderId,
    SystemCliProviderStatus, SystemCliRegistry, SystemCliWebLoginStarted,
};
use crate::services::SystemCliLoginRegistry;
use crate::utils::{create_command, redact_secrets};

const DEFAULT_CREDENTIAL_HOSTS: [&str; 4] =
    ["github.com", "gitlab.com", "bitbucket.org", "dev.azure.com"];

const CREDENTIAL_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

/// Inspection result for a single host in the system Git credential store.
///
/// Secrets (`password`) are deliberately omitted and never serialized.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemGitCredentialEntry {
    pub host: String,
    pub protocol: String,
    pub username: Option<String>,
    pub has_credential: bool,
    pub error: Option<String>,
}

/// Overview of global Git credential helpers and stored host credentials.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemGitCredentialOverview {
    pub configured_helpers: Vec<String>,
    pub gcm_available: bool,
    pub gcm_version: Option<String>,
    pub entries: Vec<SystemGitCredentialEntry>,
}

fn resolve_provider(
    registry: &SystemCliRegistry,
    provider_id: SystemCliProviderId,
) -> Result<&dyn SystemCliProvider> {
    registry.get(provider_id).ok_or_else(|| {
        GitdudaError::OperationFailed(format!("Unsupported system CLI provider: {provider_id}"))
    })
}

/// Detect installed system Git CLI providers and list their accounts.
#[command]
pub async fn list_system_cli_providers() -> Result<Vec<SystemCliProviderStatus>> {
    Ok(SystemCliRegistry::default().detect_all().await)
}

/// Switch the active account for a system Git CLI provider.
#[command]
pub async fn switch_system_cli_account(
    provider_id: SystemCliProviderId,
    host: String,
    username: String,
) -> Result<()> {
    let registry = SystemCliRegistry::default();
    let provider = resolve_provider(&registry, provider_id)?;
    provider.switch_active(&host, &username).await
}

/// Authenticate a system Git CLI provider using a personal access token via stdin.
#[command]
pub async fn login_system_cli_with_token(
    provider_id: SystemCliProviderId,
    host: String,
    git_protocol: String,
    token: String,
) -> Result<()> {
    let registry = SystemCliRegistry::default();
    let provider = resolve_provider(&registry, provider_id)?;
    provider
        .login_with_token(&host, &git_protocol, &token)
        .await
}

/// Start an interactive browser/device-flow login session for a system Git CLI provider.
#[command]
pub async fn start_system_cli_web_login(
    app: AppHandle,
    login_registry: State<'_, SystemCliLoginRegistry>,
    provider_id: SystemCliProviderId,
    host: String,
    git_protocol: String,
) -> Result<SystemCliWebLoginStarted> {
    let registry = SystemCliRegistry::default();
    let provider = resolve_provider(&registry, provider_id)?;
    provider
        .start_web_login(app, &login_registry, &host, &git_protocol)
        .await
}

/// Cancel an active system CLI web/device-flow login session.
#[command]
pub async fn cancel_system_cli_login(
    login_registry: State<'_, SystemCliLoginRegistry>,
    session_id: String,
) -> Result<bool> {
    Ok(login_registry.cancel(&session_id))
}

/// Log out an account from a system Git CLI provider.
#[command]
pub async fn logout_system_cli_account(
    provider_id: SystemCliProviderId,
    host: String,
    username: String,
) -> Result<()> {
    let registry = SystemCliRegistry::default();
    let provider = resolve_provider(&registry, provider_id)?;
    provider.logout(&host, &username).await
}

fn validate_credential_host(host: &str) -> Result<String> {
    let validated = validate_cli_host(host)?;
    if validated.contains('=') {
        return Err(GitdudaError::OperationFailed(
            "Host must not contain '='".to_string(),
        ));
    }
    Ok(validated)
}

fn validate_credential_protocol(protocol: &str) -> Result<String> {
    let normalized = protocol.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "https" | "http" => Ok(normalized),
        _ => Err(GitdudaError::OperationFailed(format!(
            "Unsupported credential protocol '{}': expected 'https' or 'http'",
            protocol.trim()
        ))),
    }
}

fn validate_credential_secret(password: &str) -> Result<()> {
    if password.is_empty() {
        return Err(GitdudaError::OperationFailed(
            "Password or token cannot be empty".to_string(),
        ));
    }
    if password.contains('\n') || password.contains('\r') || password.contains('\0') {
        return Err(GitdudaError::OperationFailed(
            "Password or token must not contain line breaks or NUL characters".to_string(),
        ));
    }
    Ok(())
}

fn normalize_known_hosts(known_hosts: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut hosts = Vec::new();

    for default_host in DEFAULT_CREDENTIAL_HOSTS {
        let host = default_host.to_string();
        if seen.insert(host.clone()) {
            hosts.push(host);
        }
    }

    for raw in known_hosts {
        let candidate = raw.trim().to_ascii_lowercase();
        if candidate.is_empty() {
            continue;
        }
        if validate_credential_host(&candidate).is_ok() && seen.insert(candidate.clone()) {
            hosts.push(candidate);
        }
    }

    hosts
}

fn build_credential_fill_payload(protocol: &str, host: &str) -> String {
    format!("protocol={protocol}\nhost={host}\n\n")
}

fn build_credential_approve_payload(
    protocol: &str,
    host: &str,
    username: &str,
    password: &str,
) -> String {
    format!("protocol={protocol}\nhost={host}\nusername={username}\npassword={password}\n\n")
}

fn build_credential_reject_payload(protocol: &str, host: &str, username: Option<&str>) -> String {
    match username.filter(|u| !u.is_empty()) {
        Some(user) => format!("protocol={protocol}\nhost={host}\nusername={user}\n\n"),
        None => format!("protocol={protocol}\nhost={host}\n\n"),
    }
}

fn read_pipe<R: Read>(pipe: Option<R>) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut buf = Vec::new();
    let _ = reader.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn run_git_credential_action(action: &str, payload: &str) -> Result<(ExitStatus, String, String)> {
    let mut cmd = create_command("git");
    cmd.args(["credential", action]);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GCM_INTERACTIVE", "never");
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to run git credential {action}: {e}"))
    })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || read_pipe(stdout_pipe));
    let stderr_handle = std::thread::spawn(move || read_pipe(stderr_pipe));

    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        if let Err(err) = stdin.write_all(payload.as_bytes()) {
            if err.kind() != std::io::ErrorKind::BrokenPipe {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(GitdudaError::OperationFailed(format!(
                    "Failed to send credential payload to git credential {action}: {err}"
                )));
            }
        }
        let _ = stdin.flush();
        drop(stdin);
    }

    let deadline = Instant::now() + CREDENTIAL_ACTION_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(GitdudaError::OperationFailed(format!(
                        "Timed out waiting for git credential {action} after {}s",
                        CREDENTIAL_ACTION_TIMEOUT.as_secs()
                    )));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(GitdudaError::OperationFailed(format!(
                    "Failed waiting for git credential {action}: {err}"
                )));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok((status, stdout, stderr))
}

fn is_non_interactive_missing_credential_stderr(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("terminal prompts disabled")
        || lower.contains("could not read username")
        || lower.contains("could not read password")
        || lower.contains("no such device or address")
}

fn parse_credential_fill_output(
    host: &str,
    protocol: &str,
    status_success: bool,
    stdout: &str,
    stderr: &str,
) -> SystemGitCredentialEntry {
    let mut username: Option<String> = None;
    let mut has_password = false;

    for raw_line in stdout.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(value) = line.strip_prefix("username=") {
            if !value.is_empty() {
                username = Some(value.to_string());
            }
        } else if let Some(value) = line.strip_prefix("password=") {
            if !value.is_empty() {
                has_password = true;
            }
        }
    }

    let error = if status_success || has_password {
        None
    } else {
        let trimmed_err = stderr.trim();
        if trimmed_err.is_empty() || is_non_interactive_missing_credential_stderr(trimmed_err) {
            None
        } else {
            Some(redact_secrets(trimmed_err))
        }
    };

    SystemGitCredentialEntry {
        host: host.to_string(),
        protocol: protocol.to_string(),
        username,
        has_credential: has_password,
        error,
    }
}

fn read_global_credential_helpers() -> Result<Vec<String>> {
    let output = create_command("git")
        .args(["config", "--global", "--get-all", "credential.helper"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to run git config: {e}")))?;

    if output.status.success() {
        let helpers = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();
        return Ok(helpers);
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.code() == Some(1) && stderr.is_empty() && stdout.is_empty() {
        return Ok(Vec::new());
    }

    Err(GitdudaError::OperationFailed(if stderr.is_empty() {
        stdout
    } else {
        stderr
    }))
}

fn detect_gcm_status() -> (bool, Option<String>) {
    let result = create_command("git")
        .args(["credential-manager", "--version"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .output();

    match result {
        Ok(output) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let version_opt = (!version.is_empty()).then_some(version);
            (true, version_opt)
        }
        _ => (false, None),
    }
}

fn inspect_credential_entry_sync(host: &str, protocol: &str) -> SystemGitCredentialEntry {
    if let Err(err) = security::guard_url(&format!("{protocol}://{host}")) {
        return SystemGitCredentialEntry {
            host: host.to_string(),
            protocol: protocol.to_string(),
            username: None,
            has_credential: false,
            error: Some(err.to_string()),
        };
    }

    let payload = build_credential_fill_payload(protocol, host);
    match run_git_credential_action("fill", &payload) {
        Ok((status, stdout, stderr)) => {
            parse_credential_fill_output(host, protocol, status.success(), &stdout, &stderr)
        }
        Err(err) => SystemGitCredentialEntry {
            host: host.to_string(),
            protocol: protocol.to_string(),
            username: None,
            has_credential: false,
            error: Some(err.to_string()),
        },
    }
}

fn get_credential_overview_sync(known_hosts: Vec<String>) -> Result<SystemGitCredentialOverview> {
    let configured_helpers = read_global_credential_helpers()?;
    let (gcm_available, gcm_version) = detect_gcm_status();
    let hosts = normalize_known_hosts(known_hosts);

    let entries = hosts
        .iter()
        .map(|host| inspect_credential_entry_sync(host, "https"))
        .collect();

    Ok(SystemGitCredentialOverview {
        configured_helpers,
        gcm_available,
        gcm_version,
        entries,
    })
}

/// Inspect global Git credential helpers and stored HTTPS credentials across known hosts.
#[command]
pub async fn get_system_git_credential_overview(
    known_hosts: Vec<String>,
) -> Result<SystemGitCredentialOverview> {
    tokio::task::spawn_blocking(move || get_credential_overview_sync(known_hosts))
        .await
        .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
}

/// Inspect stored credentials for a specific custom host and protocol without returning passwords.
#[command]
pub async fn inspect_system_git_credential(
    host: String,
    protocol: String,
) -> Result<SystemGitCredentialEntry> {
    let host = validate_credential_host(host.trim())?;
    let protocol = validate_credential_protocol(&protocol)?;
    security::guard_url(&format!("{protocol}://{host}"))?;

    tokio::task::spawn_blocking(move || {
        let payload = build_credential_fill_payload(&protocol, &host);
        let (status, stdout, stderr) = run_git_credential_action("fill", &payload)?;
        Ok(parse_credential_fill_output(
            &host,
            &protocol,
            status.success(),
            &stdout,
            &stderr,
        ))
    })
    .await
    .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
}

fn format_credential_action_failure(
    action: &str,
    status: ExitStatus,
    stdout: &str,
    stderr: &str,
) -> GitdudaError {
    let detail = if !stderr.trim().is_empty() {
        redact_secrets(stderr.trim())
    } else if !stdout.trim().is_empty() {
        redact_secrets(stdout.trim())
    } else {
        format!("exit status {status}")
    };
    GitdudaError::OperationFailed(format!("git credential {action} failed: {detail}"))
}

/// Save or update a global Git HTTPS credential via `git credential approve`.
#[command]
pub async fn save_system_git_credential(
    host: String,
    username: String,
    password: String,
    protocol: String,
) -> Result<()> {
    let host = validate_credential_host(host.trim())?;
    let username = validate_cli_username(username.trim())?;
    validate_credential_secret(&password)?;
    let protocol = validate_credential_protocol(&protocol)?;

    let payload = build_credential_approve_payload(&protocol, &host, &username, &password);
    tokio::task::spawn_blocking(move || {
        let (status, stdout, stderr) = run_git_credential_action("approve", &payload)?;
        if !status.success() {
            return Err(format_credential_action_failure(
                "approve", status, &stdout, &stderr,
            ));
        }
        Ok(())
    })
    .await
    .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
}

/// Erase a global Git HTTPS credential via `git credential reject`.
#[command]
pub async fn erase_system_git_credential(
    host: String,
    username: Option<String>,
    protocol: String,
) -> Result<()> {
    let host = validate_credential_host(host.trim())?;
    let protocol = validate_credential_protocol(&protocol)?;
    let username = match username {
        Some(raw) if !raw.is_empty() => Some(validate_cli_username(&raw)?),
        _ => None,
    };

    let payload = build_credential_reject_payload(&protocol, &host, username.as_deref());
    tokio::task::spawn_blocking(move || {
        let (status, stdout, stderr) = run_git_credential_action("reject", &payload)?;
        if !status.success() {
            return Err(format_credential_action_failure(
                "reject", status, &stdout, &stderr,
            ));
        }
        Ok(())
    })
    .await
    .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_known_hosts_keeps_defaults_deduplicates_and_filters_invalid() {
        let hosts = normalize_known_hosts(vec![
            "GitHub.com".to_string(),
            " git.company.local:8443 ".to_string(),
            "git.company.local:8443".to_string(),
            "".to_string(),
            "   ".to_string(),
            "-c".to_string(),
            "evil.test\nhost=other".to_string(),
            "https://gitlab.com".to_string(),
            "bad host".to_string(),
            "bad=host".to_string(),
        ]);

        assert_eq!(
            hosts,
            vec![
                "github.com",
                "gitlab.com",
                "bitbucket.org",
                "dev.azure.com",
                "git.company.local:8443",
            ]
        );
    }

    #[test]
    fn validate_credential_inputs_reject_dangerous_values() {
        assert!(validate_credential_host("github.com").is_ok());
        assert!(validate_credential_host("git.example.com:8443").is_ok());
        assert!(validate_credential_host("").is_err());
        assert!(validate_credential_host("-upload-pack").is_err());
        assert!(validate_credential_host("github.com\nevil").is_err());
        assert!(validate_credential_host("github.com evil").is_err());
        assert!(validate_credential_host("github.com=1").is_err());
        assert!(validate_credential_host("https://github.com").is_err());

        assert_eq!(validate_credential_protocol("HTTPS").unwrap(), "https");
        assert_eq!(validate_credential_protocol("http").unwrap(), "http");
        assert!(validate_credential_protocol("ssh").is_err());
        assert!(validate_credential_protocol("https\nevil").is_err());

        assert!(validate_credential_secret("ghp_secret_value").is_ok());
        assert!(validate_credential_secret("").is_err());
        assert!(validate_credential_secret("abc\ndef").is_err());
        assert!(validate_credential_secret("abc\rdef").is_err());
        assert!(validate_credential_secret("abc\0def").is_err());
    }

    #[test]
    fn parse_credential_fill_output_extracts_username_and_never_serializes_password() {
        let secret = "ghp_SuperSecretTokenValue123456";
        let stdout = format!(
            "protocol=https\r\nhost=github.com\r\nusername=octocat\r\npassword={secret}\r\n"
        );
        let entry = parse_credential_fill_output("github.com", "https", true, &stdout, "");

        assert_eq!(entry.host, "github.com");
        assert_eq!(entry.protocol, "https");
        assert_eq!(entry.username.as_deref(), Some("octocat"));
        assert!(entry.has_credential);
        assert!(entry.error.is_none());

        let json = serde_json::to_string(&entry).expect("entry must serialize");
        assert!(
            !json.contains(secret) && !json.contains("password"),
            "serialized credential entry must never expose password: {json}"
        );
    }

    #[test]
    fn parse_credential_fill_output_handles_missing_credential_without_false_error() {
        let entry = parse_credential_fill_output(
            "bitbucket.org",
            "https",
            false,
            "",
            "fatal: could not read Username for 'https://bitbucket.org': terminal prompts disabled",
        );

        assert!(!entry.has_credential);
        assert!(entry.username.is_none());
        assert!(entry.error.is_none());

        let errored = parse_credential_fill_output(
            "gitlab.com",
            "https",
            false,
            "",
            "fatal: credential helper crashed for https://token:ghp_secret1234567890123456@gitlab.com",
        );
        assert!(!errored.has_credential);
        let msg = errored
            .error
            .expect("unexpected failure should be surfaced");
        assert!(
            !msg.contains("ghp_secret1234567890123456"),
            "redacts secrets: {msg}"
        );
    }

    #[test]
    fn credential_stdin_payloads_are_formatted_safely() {
        assert_eq!(
            build_credential_fill_payload("https", "github.com"),
            "protocol=https\nhost=github.com\n\n"
        );
        assert_eq!(
            build_credential_approve_payload("https", "github.com", "alice", "s3cr3t"),
            "protocol=https\nhost=github.com\nusername=alice\npassword=s3cr3t\n\n"
        );
        assert_eq!(
            build_credential_reject_payload("https", "github.com", Some("alice")),
            "protocol=https\nhost=github.com\nusername=alice\n\n"
        );
        assert_eq!(
            build_credential_reject_payload("https", "github.com", None),
            "protocol=https\nhost=github.com\n\n"
        );
        assert_eq!(
            build_credential_reject_payload("https", "github.com", Some("")),
            "protocol=https\nhost=github.com\n\n"
        );
    }

    #[tokio::test]
    async fn inspect_system_git_credential_respects_security_policy() {
        let _offline = security::test_support::offline();
        let err = inspect_system_git_credential("github.com".to_string(), "https".to_string())
            .await
            .unwrap_err();
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
    }

    #[test]
    fn overview_marks_blocked_hosts_without_failing_local_helper_lookup() {
        let _allow = security::test_support::allowlist(&["github.com"]);
        let blocked = inspect_credential_entry_sync("gitlab.com", "https");
        assert!(!blocked.has_credential);
        assert!(blocked.username.is_none());
        assert!(blocked.error.is_some());
    }

    #[test]
    fn overview_helper_reads_local_config_under_no_policy_guard() {
        let _guard = security::test_support::no_policy();
        let overview = get_credential_overview_sync(vec!["custom.example.test".to_string()])
            .expect("overview should succeed when local git config is readable");
        assert_eq!(overview.entries.len(), 5);
        assert_eq!(overview.entries[0].host, "github.com");
        assert_eq!(overview.entries[4].host, "custom.example.test");
    }
}
