//! JSON-RPC transport for GitHub Copilot CLI ACP mode.

use crate::services::ai::{AcpConfigChoice, AcpModelCapabilities};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch, Mutex};

const STDERR_BUFFER_CAP: usize = 8192;
const PER_MODEL_CAPABILITY_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub(crate) struct AcpConfig {
    pub executable_path: PathBuf,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub context_tier: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AcpAuthStatus {
    Authenticated,
    NeedsAuth,
}

#[derive(Debug, Clone)]
pub(crate) struct AcpProbeResult {
    pub auth_status: AcpAuthStatus,
    pub account_label: Option<String>,
    pub models: Vec<String>,
    pub default_model: Option<String>,
    pub model_capabilities: HashMap<String, AcpModelCapabilities>,
}

#[derive(Debug, Clone)]
pub(crate) struct AcpPromptResult {
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AcpError {
    NotInstalled,
    AuthRequired,
    Timeout,
    Cancelled,
    Process(String),
    Malformed(String),
}

impl std::fmt::Display for AcpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotInstalled => write!(f, "GitHub Copilot CLI is not installed"),
            Self::AuthRequired => write!(
                f,
                "GitHub Copilot CLI authentication is required. Run `copilot login`."
            ),
            Self::Timeout => write!(f, "GitHub Copilot CLI timed out"),
            Self::Cancelled => write!(f, "GitHub Copilot CLI request was cancelled"),
            Self::Process(message) => write!(f, "{}", sanitize_error(message)),
            Self::Malformed(message) => write!(f, "{}", sanitize_error(message)),
        }
    }
}

pub(crate) fn sanitize_error(message: &str) -> String {
    let mut safe = message.to_string();
    for prefix in ["gho_", "ghp_", "github_pat_"] {
        let mut start = 0;
        while let Some(relative) = safe[start..].find(prefix) {
            let token_start = start + relative;
            let token_end = safe[token_start..]
                .find(char::is_whitespace)
                .map(|offset| token_start + offset)
                .unwrap_or(safe.len());
            safe.replace_range(token_start..token_end, "[REDACTED]");
            start = token_start + "[REDACTED]".len();
        }
    }
    let mut start = 0;
    while let Some(relative) = safe[start..].find("Bearer ") {
        let bearer_start = start + relative;
        let after_bearer = bearer_start + "Bearer ".len();
        let token_start = safe[after_bearer..]
            .find(|ch: char| !ch.is_whitespace())
            .map(|offset| after_bearer + offset)
            .unwrap_or(safe.len());
        let token_end = safe[token_start..]
            .find(char::is_whitespace)
            .map(|offset| token_start + offset)
            .unwrap_or(safe.len());
        if token_end > token_start {
            safe.replace_range(bearer_start..token_end, "Bearer [REDACTED]");
            start = bearer_start + "Bearer [REDACTED]".len();
        } else {
            start = after_bearer;
        }
    }
    safe
}

struct AcpTransport {
    child: Child,
    stdin: tokio::process::ChildStdin,
    receiver: mpsc::UnboundedReceiver<Value>,
    stderr_buf: Arc<Mutex<Vec<u8>>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    next_id: u64,
    session_id: Option<String>,
}

impl AcpTransport {
    async fn start(config: &AcpConfig) -> Result<Self, AcpError> {
        if !config.executable_path.is_file() {
            return Err(AcpError::NotInstalled);
        }

        let mut command = if is_windows_wrapper(&config.executable_path) {
            let mut command = Command::new("cmd.exe");
            command.arg("/D").arg("/S").arg("/C");
            command.arg(config.executable_path.to_string_lossy().to_string());
            command
        } else {
            Command::new(&config.executable_path)
        };

        #[cfg(windows)]
        {
            command.creation_flags(0x08000000);
        }

        let mut model_args = Vec::new();
        if let Some(model) = &config.model {
            model_args.push("--model".to_string());
            model_args.push(model.clone());
        }

        command
            .arg("--acp")
            .arg("--stdio")
            .arg("--available-tools=")
            .args(model_args)
            .current_dir(&config.cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = command
            .spawn()
            .map_err(|error| AcpError::Process(error.to_string()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AcpError::Process("ACP stdin unavailable".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AcpError::Process("ACP stdout unavailable".to_string()))?;
        let stderr_buf = Arc::new(Mutex::new(Vec::new()));
        let stderr_task = child.stderr.take().map(|stderr| {
            let buffer = Arc::clone(&stderr_buf);
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut stderr = stderr;
                let mut chunk = [0u8; 1024];
                loop {
                    match stderr.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            let mut guard = buffer.lock().await;
                            if guard.len() < STDERR_BUFFER_CAP {
                                let remaining = STDERR_BUFFER_CAP - guard.len();
                                guard.extend_from_slice(&chunk[..read.min(remaining)]);
                            }
                        }
                    }
                }
            })
        });

        let (sender, receiver) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                match serde_json::from_str::<Value>(&line) {
                    Ok(value) => {
                        if sender.send(value).is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = sender.send(json!({"__gitduda_malformed": true}));
                    }
                }
            }
        });

        Ok(Self {
            child,
            stdin,
            receiver,
            stderr_buf,
            stderr_task,
            next_id: 0,
            session_id: None,
        })
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        self.next_id += 1;
        let id = self.next_id;
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.stdin
            .write_all(
                format!("{}\n", serde_json::to_string(&request).unwrap_or_default()).as_bytes(),
            )
            .await
            .map_err(|error| AcpError::Process(error.to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|error| AcpError::Process(error.to_string()))?;

        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => return Err(AcpError::Timeout),
                message = self.receiver.recv() => {
                    let Some(message) = message else {
                        return Err(AcpError::Process("ACP process exited unexpectedly".to_string()));
                    };
                    if message.get("__gitduda_malformed").and_then(Value::as_bool) == Some(true) {
                        return Err(AcpError::Malformed("Malformed JSON received from Copilot CLI".to_string()));
                    }

                    if let Some(method) = message.get("method").and_then(Value::as_str) {
                        if let Some(request_id) = message.get("id").and_then(Value::as_u64) {
                            if method == "session/request_permission" {
                                let denial = json!({
                                    "jsonrpc": "2.0",
                                    "id": request_id,
                                    "error": {
                                        "code": -32001,
                                        "message": "Permission denied by Gitduda"
                                    }
                                });
                                self.stdin
                                    .write_all(format!("{}\n", denial).as_bytes())
                                    .await
                                    .map_err(|error| AcpError::Process(error.to_string()))?;
                                self.stdin.flush().await.ok();
                            }
                        }
                        continue;
                    }

                    if message.get("id").and_then(Value::as_u64) == Some(id) {
                        if let Some(error) = message.get("error") {
                            return Err(classify_jsonrpc_error(error));
                        }
                        return Ok(message.get("result").cloned().unwrap_or(Value::Null));
                    }
                }
            }
        }
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), AcpError> {
        let notification = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.stdin
            .write_all(
                format!(
                    "{}\n",
                    serde_json::to_string(&notification).unwrap_or_default()
                )
                .as_bytes(),
            )
            .await
            .map_err(|error| AcpError::Process(error.to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|error| AcpError::Process(error.to_string()))
    }

    async fn stderr_summary(&self) -> Option<String> {
        let guard = self.stderr_buf.lock().await;
        if guard.is_empty() {
            return None;
        }
        let text = String::from_utf8_lossy(&guard);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(sanitize_error(trimmed))
        }
    }

    async fn shutdown(&mut self) {
        if let Some(session_id) = self.session_id.take() {
            let _ = tokio::time::timeout(
                Duration::from_millis(200),
                self.notify("session/cancel", json!({"sessionId": session_id})),
            )
            .await;
        }
        let _ = self.stdin.shutdown().await;
        terminate_child_tree(&mut self.child).await;
        if let Some(task) = self.stderr_task.take() {
            let _ = tokio::time::timeout(Duration::from_millis(500), task).await;
        }
    }
}

impl Drop for AcpTransport {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

async fn terminate_child_tree(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let mut command = Command::new("taskkill");
        command
            .arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(0x08000000);
        let _ = tokio::time::timeout(Duration::from_secs(2), command.status()).await;
    }
    let _ = child.kill().await;
}

fn is_windows_wrapper(path: &Path) -> bool {
    #[cfg(windows)]
    {
        matches!(
            path.extension()
                .and_then(|value| value.to_str())
                .map(|v| v.to_ascii_lowercase())
                .as_deref(),
            Some("cmd") | Some("bat")
        )
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

fn remaining_timeout(deadline: tokio::time::Instant) -> Result<Duration, AcpError> {
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        Err(AcpError::Timeout)
    } else {
        Ok(remaining)
    }
}

fn finalize_outcome<T>(
    outcome: Result<T, AcpError>,
    operation: &'static str,
    stderr: Option<&str>,
) -> Result<T, AcpError> {
    match outcome {
        Ok(value) => Ok(value),
        Err(AcpError::Timeout) => {
            if let Some(stderr_text) = stderr {
                tracing::warn!(operation, stderr = %stderr_text, "ACP {} timed out", operation);
            } else {
                tracing::warn!(operation, "ACP {} timed out", operation);
            }
            Err(AcpError::Timeout)
        }
        Err(AcpError::Process(message)) => {
            let safe_message = sanitize_error(&message);
            if let Some(stderr_text) = stderr {
                tracing::warn!(
                    operation,
                    error = %safe_message,
                    stderr = %stderr_text,
                    "ACP {} failed with process error",
                    operation
                );
                let combined = if safe_message.is_empty() {
                    stderr_text.to_string()
                } else if safe_message.contains(stderr_text) {
                    safe_message
                } else {
                    format!("{safe_message}: {stderr_text}")
                };
                Err(AcpError::Process(combined))
            } else {
                tracing::warn!(
                    operation,
                    error = %safe_message,
                    "ACP {} failed with process error",
                    operation
                );
                Err(AcpError::Process(safe_message))
            }
        }
        Err(other) => Err(other),
    }
}

pub(crate) async fn probe(config: AcpConfig) -> Result<AcpProbeResult, AcpError> {
    let deadline = tokio::time::Instant::now() + config.timeout;
    let mut transport = AcpTransport::start(&config).await?;
    let outcome = run_probe(&mut transport, &config, deadline).await;
    transport.shutdown().await;
    let stderr = transport.stderr_summary().await;
    finalize_outcome(outcome, "probe", stderr.as_deref())
}

async fn run_probe(
    transport: &mut AcpTransport,
    config: &AcpConfig,
    deadline: tokio::time::Instant,
) -> Result<AcpProbeResult, AcpError> {
    let init_timeout = remaining_timeout(deadline)?;
    let initialize = transport
        .request(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
            init_timeout,
        )
        .await?;
    let account_label = extract_account_label(&initialize);
    let models = extract_models(&initialize);

    let session_timeout = remaining_timeout(deadline)?;
    let session = transport
        .request(
            "session/new",
            json!({"cwd": config.cwd.to_string_lossy(), "mcpServers": []}),
            session_timeout,
        )
        .await;

    match session {
        Ok(value) => {
            let session_id = value
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string);
            transport.session_id = session_id.clone();

            let account_label = extract_account_label(&value).or(account_label);
            let models = merge_models(extract_models(&value), models);
            let has_model_config = has_model_config_option(&value);
            let default_model = extract_default_model(&value);
            let mut model_capabilities = HashMap::new();

            if has_model_config {
                if let Some(ref active_model) = default_model {
                    model_capabilities
                        .insert(active_model.clone(), extract_model_capabilities(&value));
                }

                if let Some(session_id) = session_id {
                    for model_id in &models {
                        if default_model.as_deref() == Some(model_id.as_str())
                            || model_capabilities.contains_key(model_id)
                        {
                            continue;
                        }
                        let Ok(remaining) = remaining_timeout(deadline) else {
                            break;
                        };
                        let step_timeout = remaining.min(PER_MODEL_CAPABILITY_TIMEOUT);
                        match transport
                            .request(
                                "session/set_config_option",
                                json!({
                                    "sessionId": session_id,
                                    "configId": "model",
                                    "value": model_id,
                                }),
                                step_timeout,
                            )
                            .await
                        {
                            Ok(config_result) => {
                                model_capabilities.insert(
                                    model_id.clone(),
                                    extract_model_capabilities(&config_result),
                                );
                            }
                            Err(error) => {
                                tracing::debug!(
                                    model = %model_id,
                                    error = %error,
                                    "Stopping ACP model capability discovery early"
                                );
                                break;
                            }
                        }
                    }
                }
            }

            Ok(AcpProbeResult {
                auth_status: AcpAuthStatus::Authenticated,
                account_label,
                models,
                default_model,
                model_capabilities,
            })
        }
        Err(AcpError::AuthRequired) => Ok(AcpProbeResult {
            auth_status: AcpAuthStatus::NeedsAuth,
            account_label: None,
            models: Vec::new(),
            default_model: None,
            model_capabilities: HashMap::new(),
        }),
        Err(error) => Err(error),
    }
}

async fn wait_for_cancel(cancel: &mut Option<watch::Receiver<bool>>) {
    let Some(receiver) = cancel.as_mut() else {
        std::future::pending::<()>().await;
        return;
    };
    if *receiver.borrow() {
        return;
    }
    loop {
        if receiver.changed().await.is_err() {
            std::future::pending::<()>().await;
            return;
        }
        if *receiver.borrow() {
            return;
        }
    }
}

pub(crate) async fn prompt(
    config: AcpConfig,
    system_prompt: &str,
    user_prompt: &str,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<AcpPromptResult, AcpError> {
    prompt_stream(config, system_prompt, user_prompt, cancel, None).await
}

pub(crate) async fn prompt_stream(
    config: AcpConfig,
    system_prompt: &str,
    user_prompt: &str,
    mut cancel: Option<watch::Receiver<bool>>,
    on_chunk: Option<mpsc::UnboundedSender<String>>,
) -> Result<AcpPromptResult, AcpError> {
    if cancel.as_ref().is_some_and(|r| *r.borrow()) {
        return Err(AcpError::Cancelled);
    }
    let deadline = tokio::time::Instant::now() + config.timeout;
    let mut transport = tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel) => return Err(AcpError::Cancelled),
        started = AcpTransport::start(&config) => started?,
    };
    let outcome = run_prompt(
        &mut transport,
        &config,
        system_prompt,
        user_prompt,
        cancel,
        on_chunk,
        deadline,
    )
    .await;
    transport.shutdown().await;
    let stderr = transport.stderr_summary().await;
    finalize_outcome(outcome, "prompt", stderr.as_deref())
}

async fn run_prompt(
    transport: &mut AcpTransport,
    config: &AcpConfig,
    system_prompt: &str,
    user_prompt: &str,
    mut cancel: Option<watch::Receiver<bool>>,
    on_chunk: Option<mpsc::UnboundedSender<String>>,
    deadline: tokio::time::Instant,
) -> Result<AcpPromptResult, AcpError> {
    let init_timeout = remaining_timeout(deadline)?;
    tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel) => return Err(AcpError::Cancelled),
        res = transport.request(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
            init_timeout,
        ) => res?,
    };

    let session_timeout = remaining_timeout(deadline)?;
    let session = tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel) => return Err(AcpError::Cancelled),
        res = transport.request(
            "session/new",
            json!({"cwd": config.cwd.to_string_lossy(), "mcpServers": []}),
            session_timeout,
        ) => res?,
    };
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AcpError::Malformed("ACP session/new omitted sessionId".to_string()))?;
    transport.session_id = Some(session_id.clone());

    let config_updates = [
        (
            "reasoning_effort",
            config
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ),
        (
            "contextTier",
            config
                .context_tier
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ),
    ];
    for (config_id, maybe_value) in config_updates {
        if let Some(target_value) = maybe_value {
            if config_option_supports_value(&session, config_id, target_value) {
                let option_timeout = remaining_timeout(deadline)?;
                tokio::select! {
                    biased;
                    _ = wait_for_cancel(&mut cancel) => return Err(AcpError::Cancelled),
                    res = transport.request(
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": config_id,
                            "value": target_value,
                        }),
                        option_timeout,
                    ) => res?,
                };
            }
        }
    }

    transport.next_id += 1;
    let id = transport.next_id;
    let prompt_text = if system_prompt.is_empty() {
        user_prompt.to_string()
    } else {
        format!("{system_prompt}\n\n{user_prompt}")
    };
    let request = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": [{"type": "text", "text": prompt_text}],
        }
    });
    transport
        .stdin
        .write_all(format!("{}\n", serde_json::to_string(&request).unwrap_or_default()).as_bytes())
        .await
        .map_err(|error| AcpError::Process(error.to_string()))?;
    transport.stdin.flush().await.ok();

    let mut chunks = Vec::new();
    let prompt_timeout = remaining_timeout(deadline)?;
    let sleep = tokio::time::sleep(prompt_timeout);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            biased;
            _ = wait_for_cancel(&mut cancel) => {
                return Err(AcpError::Cancelled);
            }
            _ = &mut sleep => {
                return Err(AcpError::Timeout);
            }
            message = transport.receiver.recv() => {
                let Some(message) = message else {
                    return Err(AcpError::Process("ACP process exited unexpectedly".to_string()));
                };
                if message.get("__gitduda_malformed").and_then(Value::as_bool) == Some(true) {
                    return Err(AcpError::Malformed("Malformed JSON received from Copilot CLI".to_string()));
                }
                if let Some(method) = message.get("method").and_then(Value::as_str) {
                    if let Some(request_id) = message.get("id").and_then(Value::as_u64) {
                        if method == "session/request_permission" {
                            let denial = json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32001,"message":"Permission denied by Gitduda"}});
                            transport.stdin.write_all(format!("{}\n", denial).as_bytes()).await.ok();
                            transport.stdin.flush().await.ok();
                        }
                    }
                    if let Some(params) = message.get("params") {
                        if let Some(text) = extract_agent_message_chunk(params) {
                            if !text.is_empty() {
                                if let Some(tx) = &on_chunk {
                                    let _ = tx.send(text.clone());
                                }
                                chunks.push(text);
                            }
                        }
                    }
                    continue;
                }
                if message.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(error) = message.get("error") {
                        return Err(classify_jsonrpc_error(error));
                    }
                    let result_text = extract_result_text(&message);
                    if !result_text.is_empty() && chunks.is_empty() {
                        if let Some(tx) = &on_chunk {
                            let _ = tx.send(result_text.clone());
                        }
                        chunks.push(result_text);
                    }
                    return Ok(AcpPromptResult {
                        text: chunks.join(""),
                    });
                }
            }
        }
    }
}

fn classify_jsonrpc_error(error: &Value) -> AcpError {
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
    let text = error.get("message").and_then(Value::as_str).unwrap_or("");
    let lower = text.to_lowercase();
    let status = error.pointer("/data/status").and_then(Value::as_u64);
    let category = error
        .pointer("/data/category")
        .and_then(Value::as_str)
        .unwrap_or("");

    let is_permission_denied = status == Some(403)
        || category.eq_ignore_ascii_case("permission_denied")
        || lower.contains("not authorized to use");

    if is_permission_denied {
        return AcpError::Process(sanitize_error(text.trim()));
    }

    if code == -32000 || lower.contains("auth") || lower.contains("login") {
        return AcpError::AuthRequired;
    }

    AcpError::Process(sanitize_error(text.trim()))
}

fn extract_account_label(value: &Value) -> Option<String> {
    value
        .get("account")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            value
                .pointer("/account/login")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            value
                .get("accountLabel")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
}

fn push_unique_model(out: &mut Vec<String>, candidate: Option<&str>) {
    if let Some(trimmed) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
}

fn extract_models_from_array(entries: &[Value], out: &mut Vec<String>, prefer_value: bool) {
    for entry in entries {
        let candidate = entry
            .as_str()
            .or_else(|| {
                if prefer_value {
                    entry.get("value").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .or_else(|| entry.get("modelId").and_then(Value::as_str))
            .or_else(|| entry.get("id").and_then(Value::as_str))
            .or_else(|| entry.get("value").and_then(Value::as_str))
            .or_else(|| entry.get("name").and_then(Value::as_str));
        push_unique_model(out, candidate);
    }
}

fn extract_models(value: &Value) -> Vec<String> {
    let mut models = Vec::new();

    if let Some(array) = value.get("models").and_then(Value::as_array) {
        extract_models_from_array(array, &mut models, false);
    }

    if let Some(array) = value
        .pointer("/models/availableModels")
        .and_then(Value::as_array)
    {
        extract_models_from_array(array, &mut models, false);
    }

    if let Some(options) = value.get("configOptions").and_then(Value::as_array) {
        for option in options {
            let is_model_option = option.get("id").and_then(Value::as_str) == Some("model")
                || option.get("category").and_then(Value::as_str) == Some("model");
            if is_model_option {
                if let Some(entries) = option.get("options").and_then(Value::as_array) {
                    extract_models_from_array(entries, &mut models, true);
                }
            }
        }
    }

    models
}

fn merge_models(primary: Vec<String>, fallback: Vec<String>) -> Vec<String> {
    let mut merged = primary;
    for model in fallback {
        if !merged.contains(&model) {
            merged.push(model);
        }
    }
    merged
}

fn has_model_config_option(value: &Value) -> bool {
    value
        .get("configOptions")
        .and_then(Value::as_array)
        .is_some_and(|options| {
            options
                .iter()
                .any(|option| option.get("id").and_then(Value::as_str) == Some("model"))
        })
}

fn extract_default_model(value: &Value) -> Option<String> {
    value
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|options| {
            options.iter().find_map(|option| {
                if option.get("id").and_then(Value::as_str) == Some("model") {
                    option
                        .get("currentValue")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                } else {
                    None
                }
            })
        })
}

fn push_config_choices_from_array(entries: &[Value], out: &mut Vec<AcpConfigChoice>) {
    for entry in entries {
        if let Some(nested) = entry.get("options").and_then(Value::as_array) {
            if entry.get("value").is_none() {
                push_config_choices_from_array(nested, out);
                continue;
            }
        }
        let Some(value) = entry
            .get("value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if out.iter().any(|existing| existing.value == value) {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(value)
            .to_string();
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(AcpConfigChoice {
            value: value.to_string(),
            name,
            description,
        });
    }
}

fn extract_config_choices(options_value: Option<&Value>) -> Vec<AcpConfigChoice> {
    let mut out = Vec::new();
    if let Some(entries) = options_value.and_then(Value::as_array) {
        push_config_choices_from_array(entries, &mut out);
    }
    out
}

fn extract_model_capabilities(value: &Value) -> AcpModelCapabilities {
    let mut capabilities = AcpModelCapabilities::default();
    let Some(options) = value.get("configOptions").and_then(Value::as_array) else {
        return capabilities;
    };
    for option in options {
        let id = option.get("id").and_then(Value::as_str);
        let category = option.get("category").and_then(Value::as_str);
        if id == Some("reasoning_effort") || category == Some("thought_level") {
            if capabilities.effort_levels.is_empty() {
                capabilities.effort_levels = extract_config_choices(option.get("options"));
            }
        } else if id == Some("contextTier") && capabilities.context_tiers.is_empty() {
            capabilities.context_tiers = extract_config_choices(option.get("options"));
        }
    }
    capabilities
}

fn config_option_supports_value(session: &Value, config_id: &str, target_value: &str) -> bool {
    let Some(options) = session.get("configOptions").and_then(Value::as_array) else {
        return false;
    };
    options.iter().any(|option| {
        option.get("id").and_then(Value::as_str) == Some(config_id)
            && extract_config_choices(option.get("options"))
                .iter()
                .any(|choice| choice.value == target_value)
    })
}

fn extract_text_from_content(content: &Value) -> Option<String> {
    if let Some(obj) = content.as_object() {
        return obj
            .get("text")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    if let Some(items) = content.as_array() {
        let joined: String = items
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect();
        if !joined.is_empty() {
            return Some(joined);
        }
    }
    None
}

fn extract_agent_message_chunk(params: &Value) -> Option<String> {
    let session_update = params
        .pointer("/update/sessionUpdate")
        .and_then(Value::as_str)
        .or_else(|| params.get("sessionUpdate").and_then(Value::as_str));
    if session_update != Some("agent_message_chunk") {
        return None;
    }

    let content = params
        .pointer("/update/content")
        .or_else(|| params.get("content"))?;
    let text = extract_text_from_content(content)?;

    // Copilot CLI emits a synthetic notice without messageId when --available-tools= disables tools.
    let has_message_id =
        params.pointer("/update/messageId").is_some() || params.get("messageId").is_some();
    if !has_message_id && text.trim_start().starts_with("Info: Disabled tools:") {
        return None;
    }

    Some(text)
}

fn extract_result_text(response: &Value) -> String {
    response
        .pointer("/result/content")
        .and_then(Value::as_array)
        .map(|content| {
            content
                .iter()
                .filter_map(|item| item.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .or_else(|| {
            response
                .pointer("/result/text")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use tempfile::TempDir;

    fn mock_executable(temp: &TempDir, mode: &str) -> PathBuf {
        let script = temp.path().join("mock_acp.js");
        let script_source = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const mode = "__MODE__";
rl.on('line', (line) => {
 let message;
 try { message = JSON.parse(line); } catch (_) { return; }
 if (!message.method) return;
 if (message.method === 'initialize') {
   if (mode === 'slow_handshake') {
     setTimeout(() => {
       process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, models:['gpt-4o'], account:{login:'octocat'}}}) + '\n');
     }, 600);
   } else if (mode === 'stderr_crash') {
     process.stderr.write('fatal auth failure with gho_supersecret123 and Bearer secret_bearer_456 and github_pat_789\n', () => {
       process.exit(2);
     });
   } else {
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, models:['gpt-4o'], account:{login:'octocat'}}}) + '\n');
   }
 } else if (message.method === 'session/new') {
   if (mode === 'slow_handshake') {
     setTimeout(() => {
       process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'session-1', models:['gpt-4o'], accountLabel:'octocat'}}) + '\n');
     }, 600);
   } else if (mode === 'auth') {
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, error:{code:-32000, message:'Authentication required. Run copilot login.'}}) + '\n');
   } else if (mode === 'malformed') {
     process.stdout.write('not-json\n');
   } else {
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'session-1', models:['gpt-4o'], accountLabel:'octocat'}}) + '\n');
   }
 } else if (message.method === 'session/prompt') {
   if (mode === 'crash') {
     process.exit(2);
   } else if (mode === 'timeout') {
     return;
   } else {
     if (mode === 'permission') {
       process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:9001, method:'session/request_permission', params:{toolName:'shell'}}) + '\n');
     }
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionUpdate:'agent_message_chunk', update:{content:[{type:'text', text:'hello '}]}}}) + '\n');
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionUpdate:'agent_message_chunk', update:{content:[{type:'text', text:'world'}]}}}) + '\n');
     process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{content:[{type:'text', text:'hello world'}]}}) + '\n');
   }
 } else if (message.method === 'session/cancel') {
   process.exit(0);
 }
});
"#;
        fs::write(&script, script_source.replace("__MODE__", mode)).unwrap();

        #[cfg(windows)]
        {
            let executable = temp.path().join("mock-copilot.cmd");
            let mut file = fs::File::create(&executable).unwrap();
            writeln!(file, "@echo off").unwrap();
            writeln!(
                file,
                "\"{}\" \"{}\" %*",
                std::env::var("NODE_EXE").unwrap_or_else(|_| "node.exe".to_string()),
                script.to_string_lossy()
            )
            .unwrap();
            executable
        }

        #[cfg(not(windows))]
        {
            let executable = temp.path().join("mock-copilot");
            let mut file = fs::File::create(&executable).unwrap();
            writeln!(file, "#!/bin/sh").unwrap();
            writeln!(
                file,
                "exec node '{}' \"$@\"",
                script.to_string_lossy().replace('\'', "'\\''")
            )
            .unwrap();
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
            }
            executable
        }
    }

    // Windows CI runners can take >5s to cold-start cmd.exe + node.exe under parallel cargo test load.
    const MOCK_PROCESS_TIMEOUT_MS: u64 = 25_000;

    fn config(executable: PathBuf, cwd: PathBuf, timeout_ms: u64) -> AcpConfig {
        AcpConfig {
            executable_path: executable,
            cwd,
            model: None,
            reasoning_effort: None,
            context_tier: None,
            timeout: Duration::from_millis(timeout_ms),
        }
    }

    fn write_mock_js_executable(temp: &TempDir, name: &str, script_source: &str) -> PathBuf {
        let script = temp.path().join(format!("{name}.js"));
        fs::write(&script, script_source).unwrap();

        #[cfg(windows)]
        {
            let executable = temp.path().join(format!("{name}.cmd"));
            let mut file = fs::File::create(&executable).unwrap();
            writeln!(file, "@echo off").unwrap();
            writeln!(
                file,
                "\"{}\" \"{}\" %*",
                std::env::var("NODE_EXE").unwrap_or_else(|_| "node.exe".to_string()),
                script.to_string_lossy()
            )
            .unwrap();
            executable
        }

        #[cfg(not(windows))]
        {
            let executable = temp.path().join(name);
            let mut file = fs::File::create(&executable).unwrap();
            writeln!(file, "#!/bin/sh").unwrap();
            writeln!(
                file,
                "exec node '{}' \"$@\"",
                script.to_string_lossy().replace('\'', "'\\''")
            )
            .unwrap();
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
            }
            executable
        }
    }

    #[tokio::test]
    async fn probe_reports_not_installed() {
        let temp = TempDir::new().unwrap();
        let missing = temp.path().join("missing-copilot");
        let error = probe(config(missing, temp.path().to_path_buf(), 100))
            .await
            .unwrap_err();
        assert_eq!(error, AcpError::NotInstalled);
    }

    #[tokio::test]
    async fn probe_and_prompt_stream_successfully() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "success");
        let config = config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );

        let probe = probe(config.clone()).await.unwrap();
        assert_eq!(probe.auth_status, AcpAuthStatus::Authenticated);
        assert_eq!(probe.account_label.as_deref(), Some("octocat"));

        let result = prompt(config, "Be concise", "Explain this diff", None)
            .await
            .unwrap();
        assert_eq!(result.text, "hello world");
    }

    #[tokio::test]
    async fn probe_maps_auth_error_without_exposing_tokens() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "auth");
        let result = probe(config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        ))
        .await
        .unwrap();
        assert_eq!(result.auth_status, AcpAuthStatus::NeedsAuth);
        assert!(result.account_label.is_none());
        assert!(result.models.is_empty());
    }

    #[tokio::test]
    async fn permission_requests_are_denied() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "permission");
        let result = prompt(
            config(
                executable,
                temp.path().to_path_buf(),
                MOCK_PROCESS_TIMEOUT_MS,
            ),
            "",
            "Review",
            None,
        )
        .await
        .unwrap();
        assert_eq!(result.text, "hello world");
    }

    #[tokio::test]
    async fn prompt_times_out_and_cancels() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "timeout");
        let error = prompt(
            config(executable, temp.path().to_path_buf(), 100),
            "",
            "Wait",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(error, AcpError::Timeout);
    }

    #[tokio::test]
    async fn prompt_honors_watch_cancellation() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "timeout");
        let (sender, receiver) = watch::channel(false);
        sender.send(true).unwrap();
        let error = prompt(
            config(
                executable,
                temp.path().to_path_buf(),
                MOCK_PROCESS_TIMEOUT_MS,
            ),
            "",
            "Cancel",
            Some(receiver),
        )
        .await
        .unwrap_err();
        assert_eq!(error, AcpError::Cancelled);
    }

    #[tokio::test]
    async fn process_crash_is_reported() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "crash");
        let error = prompt(
            config(
                executable,
                temp.path().to_path_buf(),
                MOCK_PROCESS_TIMEOUT_MS,
            ),
            "",
            "Crash",
            None,
        )
        .await
        .unwrap_err();
        assert!(matches!(
            error,
            AcpError::Process(_) | AcpError::Malformed(_)
        ));
    }

    #[tokio::test]
    async fn probe_shares_total_timeout_across_initialize_and_session() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "slow_handshake");
        let started = tokio::time::Instant::now();
        let error = probe(config(executable, temp.path().to_path_buf(), 900))
            .await
            .unwrap_err();
        let elapsed = started.elapsed();
        assert_eq!(error, AcpError::Timeout);
        assert!(
            elapsed < Duration::from_millis(4000),
            "probe exceeded shared timeout budget plus shutdown: {elapsed:?}"
        );
    }

    #[test]
    fn classify_jsonrpc_error_distinguishes_403_permission_denied_from_auth_required() {
        let forbidden = json!({
            "code": -32603,
            "message": "403 \"unauthorized: not authorized to use this Copilot feature\n\"",
            "data": { "category": "permission_denied", "status": 403 }
        });
        match classify_jsonrpc_error(&forbidden) {
            AcpError::Process(msg) => assert!(msg.contains("403")),
            other => panic!("expected Process error for 403 permission_denied, got {other:?}"),
        }

        let needs_login = json!({
            "code": -32000,
            "message": "Authentication required. Run copilot login."
        });
        assert_eq!(classify_jsonrpc_error(&needs_login), AcpError::AuthRequired);
    }

    #[tokio::test]
    async fn probe_captures_and_sanitizes_stderr_on_crash() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "stderr_crash");
        let error = probe(config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        ))
        .await
        .unwrap_err();
        assert!(matches!(error, AcpError::Process(_)));
        let message = error.to_string();
        assert!(message.contains("fatal auth failure"));
        assert!(!message.contains("gho_supersecret123"));
        assert!(!message.contains("secret_bearer_456"));
        assert!(!message.contains("github_pat_789"));
        assert!(message.contains("[REDACTED]"));
    }

    #[test]
    fn error_sanitization_removes_tokens() {
        let safe = sanitize_error("Bearer gho_123 and github_pat_456 and ghp_789");
        assert!(!safe.contains("gho_"));
        assert!(!safe.contains("github_pat_"));
        assert!(!safe.contains("ghp_"));
        assert!(safe.contains("[REDACTED]"));

        let bearer = sanitize_error("Authorization: Bearer secret_token_xyz");
        assert_eq!(bearer, "Authorization: Bearer [REDACTED]");
    }

    #[test]
    fn extract_models_parses_available_models_and_deduplicates() {
        let payload = json!({
            "models": {
                "currentModelId": "claude-sonnet-5.5",
                "availableModels": [
                    { "modelId": "auto", "name": "Auto" },
                    { "modelId": "auto", "name": "Auto" },
                    { "modelId": " claude-sonnet-5.5 ", "name": "Claude Sonnet 5.5" },
                    { "modelId": "   ", "name": "Ignored" },
                    { "modelId": "claude-haiku-5.5", "name": "Claude Haiku 5.5" }
                ]
            }
        });

        assert_eq!(
            extract_models(&payload),
            vec!["auto", "claude-sonnet-5.5", "claude-haiku-5.5"]
        );
    }

    #[test]
    fn extract_models_falls_back_to_config_options() {
        let payload = json!({
            "configOptions": [
                {
                    "id": "mode",
                    "category": "mode",
                    "options": [{ "value": "agent", "name": "Agent" }]
                },
                {
                    "id": "model",
                    "category": "model",
                    "options": [
                        { "value": "auto", "name": "Auto" },
                        { "value": "gpt-5.3-codex", "name": "GPT-5.3-Codex" }
                    ]
                }
            ]
        });

        assert_eq!(extract_models(&payload), vec!["auto", "gpt-5.3-codex"]);
    }

    #[test]
    fn extract_models_supports_legacy_flat_arrays() {
        let payload = json!({
            "models": [
                "gpt-4o",
                { "id": "gpt-6-luna", "name": "GPT-4o mini" },
                { "name": "o1-mini" },
                "gpt-4o"
            ]
        });

        assert_eq!(
            extract_models(&payload),
            vec!["gpt-4o", "gpt-6-luna", "o1-mini"]
        );
    }

    #[tokio::test]
    async fn prompt_forwards_model_flag_when_configured_and_omits_when_none() {
        let temp = TempDir::new().unwrap();
        let script = temp.path().join("mock_argv.js");
        let script_source = r#"
const readline = require('readline');
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s1'}}) + '\n');
  } else if (message.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{content:[{type:'text', text:JSON.stringify(args)}]}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        fs::write(&script, script_source).unwrap();

        #[cfg(windows)]
        let executable = {
            let exe = temp.path().join("mock-copilot-args.cmd");
            let mut file = fs::File::create(&exe).unwrap();
            writeln!(file, "@echo off").unwrap();
            writeln!(
                file,
                "\"{}\" \"{}\" %*",
                std::env::var("NODE_EXE").unwrap_or_else(|_| "node.exe".to_string()),
                script.to_string_lossy()
            )
            .unwrap();
            exe
        };

        #[cfg(not(windows))]
        let executable = {
            let exe = temp.path().join("mock-copilot-args");
            let mut file = fs::File::create(&exe).unwrap();
            writeln!(file, "#!/bin/sh").unwrap();
            writeln!(
                file,
                "exec node '{}' \"$@\"",
                script.to_string_lossy().replace('\'', "'\\''")
            )
            .unwrap();
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            }
            exe
        };

        let mut with_model = config(
            executable.clone(),
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        with_model.model = Some("claude-haiku-5.5".to_string());
        let with_model_res = prompt(with_model, "", "Hello", None).await.unwrap();
        let argv_with_model: Vec<String> = serde_json::from_str(&with_model_res.text).unwrap();
        assert!(argv_with_model
            .windows(2)
            .any(|pair| pair == ["--model", "claude-haiku-5.5"]));

        let without_model = config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        let without_model_res = prompt(without_model, "", "Hello", None).await.unwrap();
        let argv_without_model: Vec<String> =
            serde_json::from_str(&without_model_res.text).unwrap();
        assert!(!argv_without_model.iter().any(|arg| arg == "--model"));
    }

    #[test]
    fn extract_agent_message_chunk_parses_real_copilot_acp_object_chunks_and_skips_disabled_tools_notice(
    ) {
        let real_chunk = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "feat: add " },
                "messageId": "msg-1"
            }
        });
        assert_eq!(
            extract_agent_message_chunk(&real_chunk).as_deref(),
            Some("feat: add ")
        );

        let disabled_tools_notice = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Info: Disabled tools: powershell, view" }
            }
        });
        assert_eq!(extract_agent_message_chunk(&disabled_tools_notice), None);

        let usage_update = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "usage_update",
                "used": 100
            }
        });
        assert_eq!(extract_agent_message_chunk(&usage_update), None);

        let thought_chunk = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "thinking..." }
            }
        });
        assert_eq!(extract_agent_message_chunk(&thought_chunk), None);

        let legacy_array_chunk = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": [{ "type": "text", "text": "legacy chunk" }]
        });
        assert_eq!(
            extract_agent_message_chunk(&legacy_array_chunk).as_deref(),
            Some("legacy chunk")
        );
    }

    #[tokio::test]
    async fn prompt_streams_real_acp_nested_update_chunks() {
        let temp = TempDir::new().unwrap();
        let script = temp.path().join("mock_real_acp_stream.js");
        let script_source = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-real'}}) + '\n');
  } else if (message.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionId:'s-real', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'Info: Disabled tools: powershell, view'}}}}) + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionId:'s-real', update:{sessionUpdate:'usage_update', used:42, size:1000}}}) + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionId:'s-real', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'feat'}, messageId:'m-1'}}}) + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'session/update', params:{sessionId:'s-real', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:': fix parser'}, messageId:'m-1'}}}) + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{stopReason:'end_turn', usage:{inputTokens:42, outputTokens:4}}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        fs::write(&script, script_source).unwrap();

        #[cfg(windows)]
        let executable = {
            let exe = temp.path().join("mock-copilot-stream.cmd");
            let mut file = fs::File::create(&exe).unwrap();
            writeln!(file, "@echo off").unwrap();
            writeln!(
                file,
                "\"{}\" \"{}\" %*",
                std::env::var("NODE_EXE").unwrap_or_else(|_| "node.exe".to_string()),
                script.to_string_lossy()
            )
            .unwrap();
            exe
        };

        #[cfg(not(windows))]
        let executable = {
            let exe = temp.path().join("mock-copilot-stream");
            let mut file = fs::File::create(&exe).unwrap();
            writeln!(file, "#!/bin/sh").unwrap();
            writeln!(
                file,
                "exec node '{}' \"$@\"",
                script.to_string_lossy().replace('\'', "'\\''")
            )
            .unwrap();
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            }
            exe
        };

        let result = prompt(
            config(
                executable,
                temp.path().to_path_buf(),
                MOCK_PROCESS_TIMEOUT_MS,
            ),
            "System",
            "User",
            None,
        )
        .await
        .unwrap();
        assert_eq!(result.text, "feat: fix parser");
    }

    #[tokio::test]
    async fn probe_extracts_default_model_and_per_model_capabilities() {
        let temp = TempDir::new().unwrap();
        let set_calls_log = temp.path().join("set_calls.log");
        let log_json = serde_json::to_string(&set_calls_log.to_string_lossy().as_ref()).unwrap();
        let script_source = r#"
const fs = require('fs');
const readline = require('readline');
const logPath = __LOG_PATH__;
const rl = readline.createInterface({ input: process.stdin });
const modelOption = {
  id: 'model',
  category: 'model',
  currentValue: 'claude-sonnet-5.5',
  options: [
    { value: 'auto', name: 'Auto' },
    { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
    { value: 'kimi-k3', name: 'Kimi K3' }
  ]
};
function configFor(model) {
  if (model === 'claude-sonnet-5.5') {
    return [
      modelOption,
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low', description: 'Fast' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
          { value: 'max', name: 'Max' }
        ]
      },
      {
        id: 'contextTier',
        name: 'Context Size',
        currentValue: '200K',
        options: [
          { value: '200K', name: '200K' },
          { value: '1M', name: '1M' }
        ]
      }
    ];
  }
  if (model === 'kimi-k3') {
    return [
      modelOption,
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' }
        ]
      }
    ];
  }
  return [modelOption];
}
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, account:{login:'octocat'}}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-cap', configOptions: configFor('claude-sonnet-5.5')}}) + '\n');
  } else if (message.method === 'session/set_config_option') {
    fs.appendFileSync(logPath, message.params.value + '\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{configOptions: configFor(message.params.value)}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#.replace("__LOG_PATH__", &log_json);

        let executable = write_mock_js_executable(&temp, "mock-cap-probe", &script_source);
        let result = probe(config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        ))
        .await
        .unwrap();

        assert_eq!(result.auth_status, AcpAuthStatus::Authenticated);
        assert_eq!(result.default_model.as_deref(), Some("claude-sonnet-5.5"));
        assert_eq!(result.models, vec!["auto", "claude-sonnet-5.5", "kimi-k3"]);

        let sonnet = result.model_capabilities.get("claude-sonnet-5.5").unwrap();
        assert_eq!(
            sonnet
                .effort_levels
                .iter()
                .map(|c| c.value.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "medium", "high", "xhigh", "max"]
        );
        assert_eq!(sonnet.effort_levels[0].description.as_deref(), Some("Fast"));
        assert_eq!(
            sonnet
                .context_tiers
                .iter()
                .map(|c| c.value.as_str())
                .collect::<Vec<_>>(),
            vec!["200K", "1M"]
        );

        let kimi = result.model_capabilities.get("kimi-k3").unwrap();
        assert_eq!(
            kimi.effort_levels
                .iter()
                .map(|c| c.value.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "high", "max"]
        );
        assert!(kimi.context_tiers.is_empty());

        let auto = result.model_capabilities.get("auto").unwrap();
        assert!(auto.effort_levels.is_empty());
        assert!(auto.context_tiers.is_empty());

        let queried = fs::read_to_string(&set_calls_log).unwrap();
        let queried_lines: Vec<&str> = queried.lines().collect();
        assert_eq!(queried_lines, vec!["auto", "kimi-k3"]);
    }

    #[tokio::test]
    async fn probe_breaks_gracefully_on_partial_timeout_and_jsonrpc_error() {
        let temp = TempDir::new().unwrap();
        let timeout_script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const modelOption = {
  id: 'model',
  category: 'model',
  currentValue: 'claude-sonnet-5.5',
  options: [
    { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
    { value: 'kimi-k3', name: 'Kimi K3' },
    { value: 'slow-model', name: 'Slow Model' }
  ]
};
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-partial', configOptions:[
      modelOption,
      { id: 'reasoning_effort', options: [{ value: 'high', name: 'High' }] }
    ]}}) + '\n');
  } else if (message.method === 'session/set_config_option') {
    if (message.params.value === 'kimi-k3') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{configOptions:[
        modelOption,
        { id: 'reasoning_effort', options: [{ value: 'low', name: 'Low' }] }
      ]}}) + '\n');
    }
    // slow-model intentionally does not reply
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        let timeout_exe = write_mock_js_executable(&temp, "mock-partial-timeout", timeout_script);
        let timeout_result = probe(config(
            timeout_exe,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        ))
        .await
        .unwrap();
        assert_eq!(timeout_result.auth_status, AcpAuthStatus::Authenticated);
        assert_eq!(
            timeout_result.default_model.as_deref(),
            Some("claude-sonnet-5.5")
        );
        assert!(timeout_result
            .model_capabilities
            .contains_key("claude-sonnet-5.5"));
        assert!(timeout_result.model_capabilities.contains_key("kimi-k3"));
        assert!(!timeout_result.model_capabilities.contains_key("slow-model"));

        let error_script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const modelOption = {
  id: 'model',
  category: 'model',
  currentValue: 'claude-sonnet-5.5',
  options: [
    { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
    { value: 'broken-model', name: 'Broken Model' }
  ]
};
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-err', configOptions:[
      modelOption,
      { id: 'contextTier', options: [{ value: '200K', name: '200K' }] }
    ]}}) + '\n');
  } else if (message.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, error:{code:-32603, message:'Unsupported model switch'}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        let error_exe = write_mock_js_executable(&temp, "mock-partial-error", error_script);
        let error_result = probe(config(
            error_exe,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        ))
        .await
        .unwrap();
        assert_eq!(error_result.auth_status, AcpAuthStatus::Authenticated);
        assert_eq!(
            error_result.default_model.as_deref(),
            Some("claude-sonnet-5.5")
        );
        assert_eq!(
            error_result.model_capabilities["claude-sonnet-5.5"]
                .context_tiers
                .len(),
            1
        );
        assert!(!error_result.model_capabilities.contains_key("broken-model"));
    }

    #[tokio::test]
    async fn prompt_applies_supported_config_options_and_skips_unsupported_without_cli_flags() {
        let temp = TempDir::new().unwrap();
        let script = r#"
const readline = require('readline');
const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const activeModel = modelIdx >= 0 ? args[modelIdx + 1] : 'auto';
const applied = [];
const rl = readline.createInterface({ input: process.stdin });

function optionsFor(model) {
  if (model === 'claude-sonnet-5.5') {
    return [
      { id: 'model', currentValue: 'claude-sonnet-5.5', options: [{ value: 'claude-sonnet-5.5', name: 'Sonnet' }] },
      { id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      { id: 'contextTier', currentValue: '200K', options: [{ value: '200K', name: '200K' }, { value: '1M', name: '1M' }] }
    ];
  }
  if (model === 'kimi-k3') {
    return [
      { id: 'model', currentValue: 'kimi-k3', options: [{ value: 'kimi-k3', name: 'Kimi' }] },
      { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }
    ];
  }
  return [
    { id: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] }
  ];
}

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-opt', configOptions: optionsFor(activeModel)}}) + '\n');
  } else if (message.method === 'session/set_config_option') {
    const opts = optionsFor(activeModel);
    const entry = opts.find((o) => o.id === message.params.configId);
    const valid = entry && entry.options.some((c) => c.value === message.params.value);
    if (!valid) {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, error:{code:-32603, message:'Invalid config option'}}) + '\n');
      return;
    }
    applied.push({ configId: message.params.configId, value: message.params.value });
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{configOptions: opts}}) + '\n');
  } else if (message.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{content:[{type:'text', text:JSON.stringify({args, applied})}]}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        let executable = write_mock_js_executable(&temp, "mock-prompt-options", script);

        // Supported model applies both reasoning_effort and contextTier without CLI flags
        let mut sonnet_cfg = config(
            executable.clone(),
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        sonnet_cfg.model = Some("claude-sonnet-5.5".to_string());
        sonnet_cfg.reasoning_effort = Some("high".to_string());
        sonnet_cfg.context_tier = Some("1M".to_string());
        let sonnet_res = prompt(sonnet_cfg, "", "Hello", None).await.unwrap();
        let sonnet_json: Value = serde_json::from_str(&sonnet_res.text).unwrap();
        let sonnet_args = sonnet_json["args"].as_array().unwrap();
        assert!(!sonnet_args
            .iter()
            .any(|arg| arg.as_str() == Some("--reasoning-effort")
                || arg.as_str() == Some("--context")));
        assert_eq!(
            sonnet_json["applied"],
            json!([
                {"configId": "reasoning_effort", "value": "high"},
                {"configId": "contextTier", "value": "1M"}
            ])
        );

        // Model supporting only [low, high] skips unsupported "medium" and unsupported contextTier
        let mut kimi_cfg = config(
            executable.clone(),
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        kimi_cfg.model = Some("kimi-k3".to_string());
        kimi_cfg.reasoning_effort = Some("medium".to_string());
        kimi_cfg.context_tier = Some("1M".to_string());
        let kimi_res = prompt(kimi_cfg, "", "Hello", None).await.unwrap();
        let kimi_json: Value = serde_json::from_str(&kimi_res.text).unwrap();
        assert_eq!(kimi_json["applied"], json!([]));

        // "auto" without reasoning_effort/contextTier skips both and does not hit -32603
        let mut auto_cfg = config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        auto_cfg.model = Some("auto".to_string());
        auto_cfg.reasoning_effort = Some("high".to_string());
        auto_cfg.context_tier = Some("200K".to_string());
        let auto_res = prompt(auto_cfg, "", "Hello", None).await.unwrap();
        let auto_json: Value = serde_json::from_str(&auto_res.text).unwrap();
        assert_eq!(auto_json["applied"], json!([]));
    }

    #[tokio::test]
    async fn prompt_stream_emits_agent_message_chunks_incrementally_without_duplicating_result() {
        let temp = TempDir::new().unwrap();
        let script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-stream'}}) + '\n');
  } else if (message.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc:'2.0',
      method:'session/update',
      params:{ update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'Hello ' } } }
    }) + '\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc:'2.0',
        method:'session/update',
        params:{ update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'ACP!' } } }
      }) + '\n');
      process.stdout.write(JSON.stringify({
        jsonrpc:'2.0',
        id:message.id,
        result:{ content:[{ type:'text', text:'Hello ACP!' }] }
      }) + '\n');
    }, 60);
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        let executable = write_mock_js_executable(&temp, "mock-prompt-stream", script);
        let cfg = config(
            executable,
            temp.path().to_path_buf(),
            MOCK_PROCESS_TIMEOUT_MS,
        );
        let (chunk_tx, mut chunk_rx) = mpsc::unbounded_channel();

        let prompt_task = tokio::spawn(prompt_stream(cfg, "", "Hi", None, Some(chunk_tx)));

        let first = tokio::time::timeout(Duration::from_secs(3), chunk_rx.recv())
            .await
            .expect("first chunk should arrive before completion")
            .expect("first chunk present");
        assert_eq!(first, "Hello ");

        let second = tokio::time::timeout(Duration::from_secs(3), chunk_rx.recv())
            .await
            .expect("second chunk should arrive")
            .expect("second chunk present");
        assert_eq!(second, "ACP!");

        let result = prompt_task.await.unwrap().unwrap();
        assert_eq!(result.text, "Hello ACP!");
        // Final result text must not be re-emitted as a duplicate chunk
        assert!(chunk_rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn prompt_stream_cancels_during_handshake() {
        let temp = TempDir::new().unwrap();
        let script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (message.method === 'session/cancel') {
    process.exit(0);
  }
  // Intentionally stall during `initialize` handshake
});
"#;
        let executable = write_mock_js_executable(&temp, "mock-handshake-cancel", script);
        let cfg = config(executable, temp.path().to_path_buf(), 5_000);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let canceller = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let _ = cancel_tx.send(true);
        });

        let started = std::time::Instant::now();
        let err = prompt_stream(cfg, "", "Hi", Some(cancel_rx), None)
            .await
            .unwrap_err();
        canceller.await.unwrap();

        assert_eq!(err, AcpError::Cancelled);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "cancellation during handshake should return promptly"
        );
    }
}
