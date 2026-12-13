//! Provider-agnostic service for managing system Git CLI accounts (e.g. `gh`).
//!
//! Designed around [`SystemCliProvider`] and [`SystemCliRegistry`] so future
//! CLI providers (`glab`, `az`, etc.) can be registered without changing IPC
//! contracts or UI components.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use crate::error::{GitdudaError, Result};
use crate::services::security;
use crate::utils::cli_safety::reject_flag_like;
use crate::utils::{create_command, redact_secrets};

/// Tauri event name emitted during interactive CLI web/device-flow logins.
pub const SYSTEM_CLI_LOGIN_EVENT: &str = "system-cli-login-event";

const GH_INSTALL_URL: &str = "https://cli.github.com/";
const GH_DEFAULT_HOST: &str = "github.com";

/// Identifier for a supported system Git CLI provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SystemCliProviderId {
    #[serde(rename = "github")]
    GitHub,
}

impl SystemCliProviderId {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::GitHub => "github",
        }
    }
}

impl std::fmt::Display for SystemCliProviderId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Static capabilities and metadata describing a system CLI provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemCliProviderInfo {
    pub id: SystemCliProviderId,
    pub display_name: String,
    pub cli_name: String,
    pub install_url: String,
    pub default_host: String,
    pub supports_web_login: bool,
    pub supports_token_login: bool,
    pub supports_switch_active: bool,
    pub integration_type: Option<String>,
}

/// A single authenticated (or invalid) account reported by a system CLI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemCliAccount {
    pub host: String,
    pub username: String,
    pub active: bool,
    pub git_protocol: Option<String>,
    pub token_source: Option<String>,
    /// Masked token preview provided by the CLI; never a raw secret.
    pub token_preview: Option<String>,
    pub scopes: Vec<String>,
    /// `"authenticated"` | `"invalid"`
    pub state: String,
    pub error_message: Option<String>,
}

/// Detection status and accounts list for a single system CLI provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemCliProviderStatus {
    pub info: SystemCliProviderInfo,
    pub installed: bool,
    pub version: Option<String>,
    pub accounts: Vec<SystemCliAccount>,
    pub error: Option<String>,
}

/// Response returned when a background web/device-flow login session starts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemCliWebLoginStarted {
    pub session_id: String,
    pub provider_id: SystemCliProviderId,
    pub host: String,
    pub git_protocol: String,
}

/// Progress/completion event emitted on [`SYSTEM_CLI_LOGIN_EVENT`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemCliLoginEvent {
    pub session_id: String,
    pub provider_id: SystemCliProviderId,
    pub host: String,
    /// `"code_ready"` | `"completed"` | `"failed"` | `"cancelled"`
    pub status: String,
    pub one_time_code: Option<String>,
    pub verification_url: Option<String>,
    pub message: Option<String>,
}

struct ActiveLoginSession {
    child: Arc<Mutex<Option<Child>>>,
    cancelled: Arc<AtomicBool>,
}

type SessionMap = HashMap<String, ActiveLoginSession>;

/// Registry of active web/device-flow CLI login subprocesses.
///
/// Dropping the registry (e.g. on application shutdown) terminates any still-running
/// child login processes so orphaned CLI prompts are never left behind.
#[derive(Default)]
pub struct SystemCliLoginRegistry {
    sessions: Arc<Mutex<SessionMap>>,
}

impl SystemCliLoginRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn insert(&self, session_id: String, session: ActiveLoginSession) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.insert(session_id, session);
    }

    fn downgrade(&self) -> Weak<Mutex<SessionMap>> {
        Arc::downgrade(&self.sessions)
    }

    /// Cancel an active login session by ID and terminate its child process.
    pub fn cancel(&self, session_id: &str) -> bool {
        let session = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            sessions.remove(session_id)
        };
        let Some(session) = session else {
            return false;
        };
        session.cancelled.store(true, Ordering::SeqCst);
        let mut child_guard = session.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut child) = *child_guard {
            let _ = child.kill();
        }
        true
    }

    pub fn len(&self) -> usize {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl Drop for SystemCliLoginRegistry {
    fn drop(&mut self) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for (_, session) in sessions.drain() {
            session.cancelled.store(true, Ordering::SeqCst);
            let mut child_guard = session.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut child) = *child_guard {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn remove_session_weak(sessions: &Weak<Mutex<SessionMap>>, session_id: &str) {
    if let Some(map) = sessions.upgrade() {
        let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(session_id);
    }
}

/// Abstraction implemented by each supported system Git CLI provider.
#[async_trait]
pub trait SystemCliProvider: Send + Sync {
    fn info(&self) -> SystemCliProviderInfo;

    async fn detect_and_list(&self) -> SystemCliProviderStatus;

    async fn switch_active(&self, host: &str, username: &str) -> Result<()>;

    async fn login_with_token(&self, host: &str, git_protocol: &str, token: &str) -> Result<()>;

    async fn start_web_login(
        &self,
        app: AppHandle,
        login_registry: &SystemCliLoginRegistry,
        host: &str,
        git_protocol: &str,
    ) -> Result<SystemCliWebLoginStarted>;

    async fn logout(&self, host: &str, username: &str) -> Result<()>;
}

/// Dynamic registry of available system Git CLI providers.
pub struct SystemCliRegistry {
    providers: Vec<Box<dyn SystemCliProvider>>,
}

impl Default for SystemCliRegistry {
    fn default() -> Self {
        Self {
            providers: vec![Box::new(GhCliProvider)],
        }
    }
}

impl SystemCliRegistry {
    pub fn new(providers: Vec<Box<dyn SystemCliProvider>>) -> Self {
        Self { providers }
    }

    pub fn providers(&self) -> &[Box<dyn SystemCliProvider>] {
        &self.providers
    }

    pub fn get(&self, id: SystemCliProviderId) -> Option<&dyn SystemCliProvider> {
        self.providers
            .iter()
            .find(|provider| provider.info().id == id)
            .map(AsRef::as_ref)
    }

    pub async fn detect_all(&self) -> Vec<SystemCliProviderStatus> {
        let mut statuses = Vec::with_capacity(self.providers.len());
        for provider in &self.providers {
            statuses.push(provider.detect_and_list().await);
        }
        statuses
    }
}

/// Validate a CLI `--hostname` argument against flag injection, whitespace, and
/// URL/path separators.
pub fn validate_cli_host(host: &str) -> Result<String> {
    if host.is_empty() {
        return Err(GitdudaError::OperationFailed(
            "Host cannot be empty".to_string(),
        ));
    }
    if host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(GitdudaError::OperationFailed(
            "Host must not contain whitespace or control characters".to_string(),
        ));
    }
    reject_flag_like(host, "Host")?;
    if host.contains('/')
        || host.contains('\\')
        || host.contains('@')
        || host.contains('?')
        || host.contains('#')
    {
        return Err(GitdudaError::OperationFailed(
            "Host must be a valid hostname without scheme or path".to_string(),
        ));
    }
    Ok(host.to_string())
}

/// Validate a CLI `--user` argument against flag injection, whitespace, and
/// control characters.
pub fn validate_cli_username(username: &str) -> Result<String> {
    if username.is_empty() {
        return Err(GitdudaError::OperationFailed(
            "Username cannot be empty".to_string(),
        ));
    }
    if username
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(GitdudaError::OperationFailed(
            "Username must not contain whitespace or control characters".to_string(),
        ));
    }
    reject_flag_like(username, "Username")?;
    Ok(username.to_string())
}

fn validate_git_protocol(protocol: &str) -> Result<String> {
    match protocol.trim().to_ascii_lowercase().as_str() {
        "https" => Ok("https".to_string()),
        "ssh" => Ok("ssh".to_string()),
        _ => Err(GitdudaError::OperationFailed(format!(
            "Unsupported git protocol '{}': expected 'https' or 'ssh'",
            protocol.trim()
        ))),
    }
}

fn strip_ansi(input: &str) -> String {
    static ANSI_RE: OnceLock<Regex> = OnceLock::new();
    let re = ANSI_RE
        .get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid ANSI escape regex"));
    re.replace_all(input, "").into_owned()
}

fn sanitize_token_preview(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains('*') {
        return Some(trimmed.to_string());
    }
    // Defense in depth: never return an unmasked token even if a CLI prints one.
    let prefix_len = trimmed
        .char_indices()
        .nth(4)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    if prefix_len > 0 && trimmed.len() > 8 {
        Some(format!("{}****", &trimmed[..prefix_len]))
    } else {
        Some("****".to_string())
    }
}

#[derive(Debug, Default)]
struct PendingGhAccount {
    host: String,
    username: String,
    active: Option<bool>,
    git_protocol: Option<String>,
    token_source: Option<String>,
    token_preview: Option<String>,
    scopes: Vec<String>,
    state: String,
    error_lines: Vec<String>,
}

impl PendingGhAccount {
    fn into_account(self) -> SystemCliAccount {
        let error_message = if self.error_lines.is_empty() {
            None
        } else {
            Some(self.error_lines.join(" "))
        };
        SystemCliAccount {
            host: self.host,
            username: self.username,
            active: self.active.unwrap_or(self.state == "authenticated"),
            git_protocol: self.git_protocol,
            token_source: self.token_source,
            token_preview: self.token_preview,
            scopes: self.scopes,
            state: self.state,
            error_message,
        }
    }
}

fn parse_account_header(trimmed: &str, fallback_host: Option<&str>) -> Option<PendingGhAccount> {
    let (marker_phrase, state) = if let Some(idx) = trimmed.find("Logged in to ") {
        (&trimmed[idx + "Logged in to ".len()..], "authenticated")
    } else {
        let idx = trimmed.find("Failed to log in to ")?;
        (&trimmed[idx + "Failed to log in to ".len()..], "invalid")
    };

    let mut parts = marker_phrase.split_whitespace();
    let parsed_host = parts.next()?.trim_end_matches(':').to_string();
    let host = if parsed_host.is_empty() {
        fallback_host?.to_string()
    } else {
        parsed_host
    };

    let keyword = parts.next()?;
    if keyword != "account" && keyword != "as" {
        return None;
    }

    let rest = marker_phrase
        .split_once(&format!(" {keyword} "))
        .map(|(_, after)| after.trim())?;
    if rest.is_empty() {
        return None;
    }

    let (username, token_source) = if let Some(open_idx) = rest.find(" (") {
        let user = rest[..open_idx].trim();
        let after_open = &rest[open_idx + 2..];
        let source = after_open
            .rfind(')')
            .map(|close_idx| after_open[..close_idx].trim())
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        (user, source)
    } else {
        let user = rest.split_whitespace().next().unwrap_or("");
        (user, None)
    };

    if username.is_empty() {
        return None;
    }

    Some(PendingGhAccount {
        host,
        username: username.to_string(),
        active: None,
        git_protocol: None,
        token_source,
        token_preview: None,
        scopes: Vec::new(),
        state: state.to_string(),
        error_lines: Vec::new(),
    })
}

fn looks_like_host_header(raw_line: &str, trimmed: &str) -> bool {
    if trimmed.is_empty() || raw_line.starts_with(char::is_whitespace) {
        return false;
    }
    if trimmed.contains(char::is_whitespace) {
        return false;
    }
    !trimmed.starts_with(['-', '*', '!', '✓', 'X', '✗', '✕'])
}

fn parse_scopes_list(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|item| item.trim().trim_matches(|c| c == '\'' || c == '"').trim())
        .filter(|item| !item.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// Parse `gh auth status` output across multiple hosts, multiple accounts per
/// host, invalid tokens, and empty-login states.
pub fn parse_gh_auth_status_output(output: &str) -> Vec<SystemCliAccount> {
    let cleaned = strip_ansi(output).replace("\r\n", "\n");
    let mut accounts = Vec::new();
    let mut current_host: Option<String> = None;
    let mut current_account: Option<PendingGhAccount> = None;

    let flush = |pending: &mut Option<PendingGhAccount>, out: &mut Vec<SystemCliAccount>| {
        if let Some(acc) = pending.take() {
            out.push(acc.into_account());
        }
    };

    for raw_line in cleaned.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if let Some(header) = parse_account_header(trimmed, current_host.as_deref()) {
            flush(&mut current_account, &mut accounts);
            current_host = Some(header.host.clone());
            current_account = Some(header);
            continue;
        }

        if looks_like_host_header(raw_line, trimmed) {
            flush(&mut current_account, &mut accounts);
            current_host = Some(trimmed.trim_end_matches(':').to_string());
            continue;
        }

        let Some(ref mut acc) = current_account else {
            continue;
        };

        let detail = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .unwrap_or(trimmed)
            .trim();

        if let Some(val) = detail.strip_prefix("Active account:") {
            let v = val.trim();
            if v.eq_ignore_ascii_case("true") {
                acc.active = Some(true);
            } else if v.eq_ignore_ascii_case("false") {
                acc.active = Some(false);
            }
        } else if let Some(val) = detail
            .strip_prefix("Git operations protocol:")
            .or_else(|| detail.strip_prefix("Git operations:"))
        {
            let proto = val.trim();
            if !proto.is_empty() {
                acc.git_protocol = Some(proto.to_string());
            }
        } else if let Some(val) = detail.strip_prefix("Token:") {
            acc.token_preview = sanitize_token_preview(val);
        } else if let Some(val) = detail.strip_prefix("Token scopes:") {
            acc.scopes = parse_scopes_list(val);
        } else if acc.state == "invalid" {
            let lower = detail.to_ascii_lowercase();
            let is_hint = lower.starts_with("to re-authenticate")
                || lower.starts_with("to forget about")
                || lower.starts_with("try ");
            if !is_hint && !detail.is_empty() {
                acc.error_lines.push(detail.to_string());
            }
        }
    }

    flush(&mut current_account, &mut accounts);
    accounts
}

/// Information extracted from a single line of `gh auth login --web` output.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GhWebLoginLineInfo {
    pub one_time_code: Option<String>,
    pub verification_url: Option<String>,
    pub press_enter_prompt: bool,
}

/// Extract a GitHub device-flow one-time code (`XXXX-XXXX`), verification URL,
/// and `Press Enter` prompt from a CLI output line.
pub fn parse_gh_web_login_line(line: &str) -> GhWebLoginLineInfo {
    static CODE_RE: OnceLock<Regex> = OnceLock::new();
    static URL_RE: OnceLock<Regex> = OnceLock::new();

    let cleaned = strip_ansi(line);

    let code_re = CODE_RE.get_or_init(|| {
        Regex::new(r"(?:^|[^A-Za-z0-9-])([A-Z0-9]{4}-[A-Z0-9]{4})(?:$|[^A-Za-z0-9-])")
            .expect("valid one-time code regex")
    });
    let url_re = URL_RE
        .get_or_init(|| Regex::new(r"https?://[^\s]+").expect("valid verification URL regex"));

    let one_time_code = code_re
        .captures(&cleaned)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string());

    let verification_url = url_re.find(&cleaned).map(|m| {
        m.as_str()
            .trim_end_matches(['.', ',', ';', ')', ']', '\'', '"'])
            .to_string()
    });

    let press_enter_prompt = cleaned.to_ascii_lowercase().contains("press enter");

    GhWebLoginLineInfo {
        one_time_code,
        verification_url,
        press_enter_prompt,
    }
}

/// GitHub CLI (`gh`) provider implementation.
pub struct GhCliProvider;

impl GhCliProvider {
    fn provider_info() -> SystemCliProviderInfo {
        SystemCliProviderInfo {
            id: SystemCliProviderId::GitHub,
            display_name: "GitHub CLI (gh)".to_string(),
            cli_name: "gh".to_string(),
            install_url: GH_INSTALL_URL.to_string(),
            default_host: GH_DEFAULT_HOST.to_string(),
            supports_web_login: true,
            supports_token_login: true,
            supports_switch_active: true,
            integration_type: Some("github".to_string()),
        }
    }

    fn detect_and_list_sync() -> SystemCliProviderStatus {
        let info = Self::provider_info();
        let version_output = match create_command("gh").arg("--version").output() {
            Ok(out) => out,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return SystemCliProviderStatus {
                    info,
                    installed: false,
                    version: None,
                    accounts: Vec::new(),
                    error: None,
                };
            }
            Err(err) => {
                return SystemCliProviderStatus {
                    info,
                    installed: false,
                    version: None,
                    accounts: Vec::new(),
                    error: Some(err.to_string()),
                };
            }
        };

        let version = String::from_utf8_lossy(&version_output.stdout)
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(ToString::to_string);

        if let Err(err) = security::guard_url("https://github.com") {
            return SystemCliProviderStatus {
                info,
                installed: true,
                version,
                accounts: Vec::new(),
                error: Some(err.to_string()),
            };
        }

        let status_output = match create_command("gh")
            .args(["auth", "status"])
            .env("NO_COLOR", "1")
            .env("CLICOLOR", "0")
            .env("GH_PROMPT_DISABLED", "1")
            .output()
        {
            Ok(out) => out,
            Err(err) => {
                return SystemCliProviderStatus {
                    info,
                    installed: true,
                    version,
                    accounts: Vec::new(),
                    error: Some(err.to_string()),
                };
            }
        };

        let combined = combine_output(&status_output.stdout, &status_output.stderr);
        let accounts = parse_gh_auth_status_output(&combined);
        let lower = combined.to_ascii_lowercase();
        let not_logged_in = lower.contains("not logged into any");

        let error = if !status_output.status.success() && accounts.is_empty() && !not_logged_in {
            let trimmed = redact_secrets(combined.trim());
            if trimmed.is_empty() {
                Some(format!(
                    "gh auth status exited with status {}",
                    status_output.status
                ))
            } else {
                Some(trimmed)
            }
        } else {
            None
        };

        SystemCliProviderStatus {
            info,
            installed: true,
            version,
            accounts,
            error,
        }
    }

    fn switch_active_sync(host: &str, username: &str) -> Result<()> {
        let host = validate_cli_host(host)?;
        let username = validate_cli_username(username)?;

        let output = create_command("gh")
            .args(["auth", "switch", "--hostname", &host, "--user", &username])
            .env("NO_COLOR", "1")
            .env("GH_PROMPT_DISABLED", "1")
            .output()
            .map_err(|e| map_gh_spawn_error("switch active account", e))?;

        if !output.status.success() {
            let msg = format_cli_failure("gh auth switch", &output);
            return Err(GitdudaError::OperationFailed(msg));
        }

        Ok(())
    }

    fn login_with_token_sync(host: &str, git_protocol: &str, token: &str) -> Result<()> {
        let host = validate_cli_host(host)?;
        let protocol = validate_git_protocol(git_protocol)?;
        let trimmed_token = token.trim();
        if trimmed_token.is_empty() {
            return Err(GitdudaError::OperationFailed(
                "Token cannot be empty".to_string(),
            ));
        }
        if trimmed_token.contains(['\n', '\r', '\0']) {
            return Err(GitdudaError::OperationFailed(
                "Token contains invalid control characters".to_string(),
            ));
        }

        security::guard_url(&format!("https://{host}"))?;

        let mut child = create_command("gh")
            .args([
                "auth",
                "login",
                "--hostname",
                &host,
                "--git-protocol",
                &protocol,
                "--with-token",
            ])
            .env("NO_COLOR", "1")
            .env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| map_gh_spawn_error("login with token", e))?;

        {
            use std::io::Write;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(format!("{trimmed_token}\n").as_bytes())?;
                stdin.flush()?;
            }
        }

        let output = child.wait_with_output()?;
        if !output.status.success() {
            let msg = format_cli_failure("gh auth login --with-token", &output);
            return Err(GitdudaError::OperationFailed(msg));
        }

        Ok(())
    }

    fn logout_sync(host: &str, username: &str) -> Result<()> {
        let host = validate_cli_host(host)?;
        let username = validate_cli_username(username)?;

        security::guard_url(&format!("https://{host}"))?;

        let mut child = create_command("gh")
            .args(["auth", "logout", "--hostname", &host, "--user", &username])
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| map_gh_spawn_error("logout", e))?;

        {
            use std::io::Write;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(b"y\n")?;
                stdin.flush()?;
            }
        }

        let output = child.wait_with_output()?;
        if !output.status.success() {
            let msg = format_cli_failure("gh auth logout", &output);
            return Err(GitdudaError::OperationFailed(msg));
        }

        Ok(())
    }

    fn start_web_login_with_emitter<F>(
        login_registry: &SystemCliLoginRegistry,
        host: &str,
        git_protocol: &str,
        emit: F,
    ) -> Result<SystemCliWebLoginStarted>
    where
        F: Fn(SystemCliLoginEvent) + Send + Sync + 'static,
    {
        let host = validate_cli_host(host)?;
        let protocol = validate_git_protocol(git_protocol)?;
        security::guard_url(&format!("https://{host}"))?;

        let mut args = vec![
            "auth".to_string(),
            "login".to_string(),
            "--hostname".to_string(),
            host.clone(),
            "--git-protocol".to_string(),
            protocol.clone(),
            "--web".to_string(),
        ];
        if protocol == "ssh" {
            args.push("--skip-ssh-key".to_string());
        }

        let mut child = create_command("gh")
            .args(&args)
            .env("NO_COLOR", "1")
            .env("CLICOLOR", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| map_gh_spawn_error("start web login", e))?;

        let session_id = Uuid::new_v4().to_string();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdin_arc = Arc::new(Mutex::new(child.stdin.take()));

        let cancelled = Arc::new(AtomicBool::new(false));
        let child_arc = Arc::new(Mutex::new(Some(child)));

        login_registry.insert(
            session_id.clone(),
            ActiveLoginSession {
                child: Arc::clone(&child_arc),
                cancelled: Arc::clone(&cancelled),
            },
        );

        let sessions_weak = login_registry.downgrade();
        let emit: Arc<dyn Fn(SystemCliLoginEvent) + Send + Sync> = Arc::new(emit);
        let state = Arc::new(Mutex::new(WebLoginPromptState::default()));
        let output_lines = Arc::new(Mutex::new(Vec::<String>::new()));

        let stdout_handle = stdout.map(|stream| {
            let ctx = StreamReaderContext {
                session_id: session_id.clone(),
                host: host.clone(),
                stdin: Arc::clone(&stdin_arc),
                state: Arc::clone(&state),
                output_lines: Arc::clone(&output_lines),
                emit: Arc::clone(&emit),
            };
            std::thread::spawn(move || read_web_login_stream(stream, ctx))
        });

        let stderr_handle = stderr.map(|stream| {
            let ctx = StreamReaderContext {
                session_id: session_id.clone(),
                host: host.clone(),
                stdin: Arc::clone(&stdin_arc),
                state: Arc::clone(&state),
                output_lines: Arc::clone(&output_lines),
                emit: Arc::clone(&emit),
            };
            std::thread::spawn(move || read_web_login_stream(stream, ctx))
        });

        let wait_session_id = session_id.clone();
        let wait_host = host.clone();
        std::thread::spawn(move || {
            let exit_result = loop {
                if cancelled.load(Ordering::SeqCst) {
                    let mut guard = child_arc.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref mut child) = *guard {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    break Ok(None);
                }

                // Flush `code_ready` if a code arrived without a separate URL line.
                maybe_emit_pending_code(&wait_session_id, &wait_host, &state, &*emit);

                let status_res = {
                    let mut guard = child_arc.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.as_mut() {
                        Some(child) => child.try_wait(),
                        None => break Ok(None),
                    }
                };

                match status_res {
                    Ok(Some(status)) => break Ok(Some(status)),
                    Ok(None) => std::thread::sleep(Duration::from_millis(80)),
                    Err(err) => break Err(err),
                }
            };

            if let Some(handle) = stdout_handle {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }

            // Ensure any buffered code is emitted before final state if not cancelled.
            if !cancelled.load(Ordering::SeqCst) {
                force_emit_pending_code(&wait_session_id, &wait_host, &state, &*emit);
            }

            remove_session_weak(&sessions_weak, &wait_session_id);

            let event = if cancelled.load(Ordering::SeqCst) {
                SystemCliLoginEvent {
                    session_id: wait_session_id,
                    provider_id: SystemCliProviderId::GitHub,
                    host: wait_host,
                    status: "cancelled".to_string(),
                    one_time_code: None,
                    verification_url: None,
                    message: Some("Login cancelled".to_string()),
                }
            } else {
                match exit_result {
                    Ok(Some(status)) if status.success() => SystemCliLoginEvent {
                        session_id: wait_session_id,
                        provider_id: SystemCliProviderId::GitHub,
                        host: wait_host,
                        status: "completed".to_string(),
                        one_time_code: None,
                        verification_url: None,
                        message: None,
                    },
                    Ok(Some(status)) => {
                        let lines = output_lines.lock().unwrap_or_else(|e| e.into_inner());
                        let joined = redact_secrets(lines.join("\n").trim());
                        let message = if joined.is_empty() {
                            format!("gh auth login exited with status {status}")
                        } else {
                            joined
                        };
                        SystemCliLoginEvent {
                            session_id: wait_session_id,
                            provider_id: SystemCliProviderId::GitHub,
                            host: wait_host,
                            status: "failed".to_string(),
                            one_time_code: None,
                            verification_url: None,
                            message: Some(message),
                        }
                    }
                    Ok(None) => SystemCliLoginEvent {
                        session_id: wait_session_id,
                        provider_id: SystemCliProviderId::GitHub,
                        host: wait_host,
                        status: "cancelled".to_string(),
                        one_time_code: None,
                        verification_url: None,
                        message: Some("Login cancelled".to_string()),
                    },
                    Err(err) => SystemCliLoginEvent {
                        session_id: wait_session_id,
                        provider_id: SystemCliProviderId::GitHub,
                        host: wait_host,
                        status: "failed".to_string(),
                        one_time_code: None,
                        verification_url: None,
                        message: Some(err.to_string()),
                    },
                }
            };

            emit(event);
        });

        Ok(SystemCliWebLoginStarted {
            session_id,
            provider_id: SystemCliProviderId::GitHub,
            host,
            git_protocol: protocol,
        })
    }
}

#[async_trait]
impl SystemCliProvider for GhCliProvider {
    fn info(&self) -> SystemCliProviderInfo {
        Self::provider_info()
    }

    async fn detect_and_list(&self) -> SystemCliProviderStatus {
        tokio::task::spawn_blocking(Self::detect_and_list_sync)
            .await
            .unwrap_or_else(|err| SystemCliProviderStatus {
                info: Self::provider_info(),
                installed: false,
                version: None,
                accounts: Vec::new(),
                error: Some(format!("Failed to probe gh CLI: {err}")),
            })
    }

    async fn switch_active(&self, host: &str, username: &str) -> Result<()> {
        let host = host.to_string();
        let username = username.to_string();
        tokio::task::spawn_blocking(move || Self::switch_active_sync(&host, &username))
            .await
            .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
    }

    async fn login_with_token(&self, host: &str, git_protocol: &str, token: &str) -> Result<()> {
        let host = host.to_string();
        let git_protocol = git_protocol.to_string();
        let token = token.to_string();
        tokio::task::spawn_blocking(move || {
            Self::login_with_token_sync(&host, &git_protocol, &token)
        })
        .await
        .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
    }

    async fn start_web_login(
        &self,
        app: AppHandle,
        login_registry: &SystemCliLoginRegistry,
        host: &str,
        git_protocol: &str,
    ) -> Result<SystemCliWebLoginStarted> {
        Self::start_web_login_with_emitter(login_registry, host, git_protocol, move |event| {
            let _ = app.emit(SYSTEM_CLI_LOGIN_EVENT, event);
        })
    }

    async fn logout(&self, host: &str, username: &str) -> Result<()> {
        let host = host.to_string();
        let username = username.to_string();
        tokio::task::spawn_blocking(move || Self::logout_sync(&host, &username))
            .await
            .map_err(|e| GitdudaError::OperationFailed(format!("Task join error: {e}")))?
    }
}

#[derive(Default)]
struct WebLoginPromptState {
    code: Option<String>,
    code_seen_at: Option<Instant>,
    url: Option<String>,
    emitted: bool,
}

struct StreamReaderContext {
    session_id: String,
    host: String,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    state: Arc<Mutex<WebLoginPromptState>>,
    output_lines: Arc<Mutex<Vec<String>>>,
    emit: Arc<dyn Fn(SystemCliLoginEvent) + Send + Sync>,
}

fn send_enter_and_close_stdin(stdin_arc: &Mutex<Option<ChildStdin>>) {
    use std::io::Write;
    let mut guard = stdin_arc.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut stdin) = guard.take() {
        let _ = stdin.write_all(b"\n");
        let _ = stdin.flush();
        drop(stdin);
    }
}

fn maybe_emit_pending_code(
    session_id: &str,
    host: &str,
    state_arc: &Mutex<WebLoginPromptState>,
    emit: &(dyn Fn(SystemCliLoginEvent) + Send + Sync),
) {
    let event = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        if state.emitted {
            return;
        }
        let Some(code) = state.code.clone() else {
            return;
        };
        let url_ready = state.url.is_some();
        let timed_out = state
            .code_seen_at
            .map(|t| t.elapsed() >= Duration::from_millis(200))
            .unwrap_or(false);
        if !url_ready && !timed_out {
            return;
        }
        state.emitted = true;
        SystemCliLoginEvent {
            session_id: session_id.to_string(),
            provider_id: SystemCliProviderId::GitHub,
            host: host.to_string(),
            status: "code_ready".to_string(),
            one_time_code: Some(code),
            verification_url: Some(
                state
                    .url
                    .clone()
                    .unwrap_or_else(|| format!("https://{host}/login/device")),
            ),
            message: None,
        }
    };
    emit(event);
}

fn force_emit_pending_code(
    session_id: &str,
    host: &str,
    state_arc: &Mutex<WebLoginPromptState>,
    emit: &(dyn Fn(SystemCliLoginEvent) + Send + Sync),
) {
    let event = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        if state.emitted {
            return;
        }
        let Some(code) = state.code.clone() else {
            return;
        };
        state.emitted = true;
        SystemCliLoginEvent {
            session_id: session_id.to_string(),
            provider_id: SystemCliProviderId::GitHub,
            host: host.to_string(),
            status: "code_ready".to_string(),
            one_time_code: Some(code),
            verification_url: Some(
                state
                    .url
                    .clone()
                    .unwrap_or_else(|| format!("https://{host}/login/device")),
            ),
            message: None,
        }
    };
    emit(event);
}

fn process_web_login_segment(segment: &str, ctx: &StreamReaderContext) {
    let trimmed = strip_ansi(segment).trim().to_string();
    if trimmed.is_empty() {
        return;
    }

    {
        let mut lines = ctx.output_lines.lock().unwrap_or_else(|e| e.into_inner());
        lines.push(trimmed.clone());
    }

    let parsed = parse_gh_web_login_line(&trimmed);
    if parsed.one_time_code.is_some() || parsed.press_enter_prompt {
        send_enter_and_close_stdin(&ctx.stdin);
    }

    let emit_now = {
        let mut state = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(code) = parsed.one_time_code {
            state.code = Some(code);
            if state.code_seen_at.is_none() {
                state.code_seen_at = Some(Instant::now());
            }
        }
        if let Some(url) = parsed.verification_url {
            state.url = Some(url);
        }

        if !state.emitted && state.code.is_some() && state.url.is_some() {
            state.emitted = true;
            Some(SystemCliLoginEvent {
                session_id: ctx.session_id.clone(),
                provider_id: SystemCliProviderId::GitHub,
                host: ctx.host.clone(),
                status: "code_ready".to_string(),
                one_time_code: state.code.clone(),
                verification_url: state.url.clone(),
                message: None,
            })
        } else {
            None
        }
    };

    if let Some(event) = emit_now {
        (ctx.emit)(event);
    }
}

fn read_web_login_stream<R: Read>(mut reader: R, ctx: StreamReaderContext) {
    let mut buf = [0u8; 1024];
    let mut pending = String::new();

    loop {
        match reader.read(&mut buf) {
            Ok(0) => {
                if !pending.is_empty() {
                    process_web_login_segment(&pending, &ctx);
                }
                break;
            }
            Ok(n) => {
                pending.push_str(&String::from_utf8_lossy(&buf[..n]));
                while let Some(pos) = pending.find(['\n', '\r']) {
                    let segment: String = pending.drain(..=pos).collect();
                    process_web_login_segment(&segment, &ctx);
                }
                // `gh` can print `Press Enter to open ...` without a trailing newline.
                if pending.to_ascii_lowercase().contains("press enter") {
                    send_enter_and_close_stdin(&ctx.stdin);
                    let segment = std::mem::take(&mut pending);
                    process_web_login_segment(&segment, &ctx);
                }
            }
            Err(_) => break,
        }
    }
}

fn combine_output(stdout: &[u8], stderr: &[u8]) -> String {
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    match (out.trim().is_empty(), err.trim().is_empty()) {
        (true, true) => String::new(),
        (false, true) => out.into_owned(),
        (true, false) => err.into_owned(),
        (false, false) => format!("{}\n{}", out.trim_end(), err.trim_start()),
    }
}

fn format_cli_failure(action: &str, output: &std::process::Output) -> String {
    let combined = combine_output(&output.stdout, &output.stderr);
    let redacted = redact_secrets(combined.trim());
    if redacted.is_empty() {
        format!("{action} failed with status {}", output.status)
    } else {
        redacted
    }
}

fn map_gh_spawn_error(action: &str, err: std::io::Error) -> GitdudaError {
    if err.kind() == std::io::ErrorKind::NotFound {
        GitdudaError::OperationFailed("GitHub CLI (gh) is not installed or not in PATH".to_string())
    } else {
        GitdudaError::OperationFailed(format!("Failed to {action}: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multiple_accounts_with_exact_gh_format() {
        let output = r#"github.com
  ✓ Logged in to github.com account rdias612 (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

  ✓ Logged in to github.com account rian-d-moreira-opl (keyring)
  - Active account: false
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'
"#;

        let accounts = parse_gh_auth_status_output(output);
        assert_eq!(accounts.len(), 2);

        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[0].username, "rdias612");
        assert!(accounts[0].active);
        assert_eq!(accounts[0].git_protocol.as_deref(), Some("https"));
        assert_eq!(accounts[0].token_source.as_deref(), Some("keyring"));
        assert_eq!(
            accounts[0].token_preview.as_deref(),
            Some("gho_************************************")
        );
        assert_eq!(
            accounts[0].scopes,
            vec!["gist", "read:org", "repo", "workflow"]
        );
        assert_eq!(accounts[0].state, "authenticated");
        assert_eq!(accounts[0].error_message, None);

        assert_eq!(accounts[1].host, "github.com");
        assert_eq!(accounts[1].username, "rian-d-moreira-opl");
        assert!(!accounts[1].active);
        assert_eq!(accounts[1].git_protocol.as_deref(), Some("https"));
        assert_eq!(accounts[1].token_source.as_deref(), Some("keyring"));
        assert_eq!(accounts[1].state, "authenticated");
    }

    #[test]
    fn parses_multiple_hosts_and_legacy_single_account_format() {
        let output = r#"github.com
  ✓ Logged in to github.com as alice (/home/alice/.config/gh/hosts.yml)
  - Git operations protocol: ssh
  - Token: gho_****************
  - Token scopes: 'repo', 'read:org'

ghe.company.internal
  ✓ Logged in to ghe.company.internal account bob (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: ghe_****************
  - Token scopes: 'repo'
"#;

        let accounts = parse_gh_auth_status_output(output);
        assert_eq!(accounts.len(), 2);

        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[0].username, "alice");
        assert!(accounts[0].active);
        assert_eq!(accounts[0].git_protocol.as_deref(), Some("ssh"));
        assert_eq!(
            accounts[0].token_source.as_deref(),
            Some("/home/alice/.config/gh/hosts.yml")
        );
        assert_eq!(accounts[0].scopes, vec!["repo", "read:org"]);

        assert_eq!(accounts[1].host, "ghe.company.internal");
        assert_eq!(accounts[1].username, "bob");
        assert!(accounts[1].active);
        assert_eq!(accounts[1].token_source.as_deref(), Some("keyring"));
    }

    #[test]
    fn parses_invalid_token_account() {
        let output = r#"github.com
  X Failed to log in to github.com account expired-user (keyring)
  - Active account: false
  - The token in keyring is invalid.
  - To re-authenticate, run: gh auth login -h github.com
  - To forget about this account, run: gh auth logout -h github.com -u expired-user
"#;

        let accounts = parse_gh_auth_status_output(output);
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[0].username, "expired-user");
        assert!(!accounts[0].active);
        assert_eq!(accounts[0].state, "invalid");
        assert_eq!(
            accounts[0].error_message.as_deref(),
            Some("The token in keyring is invalid.")
        );
    }

    #[test]
    fn parses_empty_login_output_as_no_accounts() {
        let output = "You are not logged into any GitHub hosts. To log in, run: gh auth login\n";
        let accounts = parse_gh_auth_status_output(output);
        assert!(accounts.is_empty());
    }

    #[test]
    fn masks_unmasked_token_in_preview() {
        let output = r#"github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
  - Token: ghp_1234567890abcdef1234567890abcdef1234
"#;
        let accounts = parse_gh_auth_status_output(output);
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].token_preview.as_deref(), Some("ghp_****"));
    }

    #[test]
    fn parses_web_login_one_time_code_and_url() {
        let line1 = "! First copy your one-time code: A1B2-C3D4";
        let parsed1 = parse_gh_web_login_line(line1);
        assert_eq!(parsed1.one_time_code.as_deref(), Some("A1B2-C3D4"));
        assert_eq!(parsed1.verification_url, None);
        assert!(!parsed1.press_enter_prompt);

        let line2 = "Press Enter to open https://github.com/login/device in your browser...";
        let parsed2 = parse_gh_web_login_line(line2);
        assert_eq!(parsed2.one_time_code, None);
        assert_eq!(
            parsed2.verification_url.as_deref(),
            Some("https://github.com/login/device")
        );
        assert!(parsed2.press_enter_prompt);
    }

    #[test]
    fn validates_cli_host_and_username_against_injection() {
        assert_eq!(validate_cli_host("github.com").unwrap(), "github.com");
        assert_eq!(
            validate_cli_host("ghe.example.com:8443").unwrap(),
            "ghe.example.com:8443"
        );
        assert!(validate_cli_host("").is_err());
        assert!(validate_cli_host("-h").is_err());
        assert!(validate_cli_host("--hostname=evil").is_err());
        assert!(validate_cli_host("github.com\n--evil").is_err());
        assert!(validate_cli_host("github.com --evil").is_err());
        assert!(validate_cli_host("https://github.com").is_err());

        assert_eq!(validate_cli_username("rdias612").unwrap(), "rdias612");
        assert_eq!(
            validate_cli_username("rian-d-moreira-opl").unwrap(),
            "rian-d-moreira-opl"
        );
        assert!(validate_cli_username("").is_err());
        assert!(validate_cli_username("-u").is_err());
        assert!(validate_cli_username("--user=evil").is_err());
        assert!(validate_cli_username("alice\nbob").is_err());
        assert!(validate_cli_username("alice bob").is_err());
    }

    #[test]
    fn registry_registers_and_looks_up_github_provider() {
        let registry = SystemCliRegistry::default();
        assert_eq!(registry.providers().len(), 1);
        let provider = registry
            .get(SystemCliProviderId::GitHub)
            .expect("GitHub CLI provider must be registered");
        let info = provider.info();
        assert_eq!(info.id, SystemCliProviderId::GitHub);
        assert_eq!(info.cli_name, "gh");
        assert_eq!(info.default_host, "github.com");
        assert_eq!(info.integration_type.as_deref(), Some("github"));
    }

    #[test]
    fn security_guard_blocks_network_operations_in_offline_mode() {
        let _offline = security::test_support::offline();
        let err = GhCliProvider::login_with_token_sync("github.com", "https", "ghp_testtoken123")
            .unwrap_err();
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));

        let err_logout = GhCliProvider::logout_sync("github.com", "rdias612").unwrap_err();
        assert!(matches!(err_logout, GitdudaError::NetworkBlocked(_)));

        let reg = SystemCliLoginRegistry::new();
        let err_web =
            GhCliProvider::start_web_login_with_emitter(&reg, "github.com", "https", |_| {})
                .unwrap_err();
        assert!(matches!(err_web, GitdudaError::NetworkBlocked(_)));
    }

    #[test]
    fn security_guard_allows_allowed_host_or_no_policy() {
        {
            let _guard = security::test_support::no_policy();
            assert!(security::guard_url("https://github.com").is_ok());
        }

        let _allow = security::test_support::allowlist(&["gitlab.com"]);
        let err = GhCliProvider::login_with_token_sync("github.com", "https", "ghp_testtoken123")
            .unwrap_err();
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
    }

    #[test]
    fn login_registry_cancel_and_drop_work_cleanly() {
        let reg = SystemCliLoginRegistry::new();
        assert!(reg.is_empty());
        assert!(!reg.cancel("nonexistent"));

        let cancelled = Arc::new(AtomicBool::new(false));
        reg.insert(
            "s1".to_string(),
            ActiveLoginSession {
                child: Arc::new(Mutex::new(None)),
                cancelled: Arc::clone(&cancelled),
            },
        );
        assert_eq!(reg.len(), 1);
        assert!(reg.cancel("s1"));
        assert!(cancelled.load(Ordering::SeqCst));
        assert!(reg.is_empty());

        let cancelled_on_drop = Arc::new(AtomicBool::new(false));
        reg.insert(
            "s2".to_string(),
            ActiveLoginSession {
                child: Arc::new(Mutex::new(None)),
                cancelled: Arc::clone(&cancelled_on_drop),
            },
        );
        drop(reg);
        assert!(cancelled_on_drop.load(Ordering::SeqCst));
    }
}
