//! JSON-RPC transport for GitHub Copilot CLI ACP mode.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::sync::watch;

#[derive(Debug, Clone)]
pub(crate) struct AcpConfig {
    pub executable_path: PathBuf,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AcpAuthStatus {
    Authenticated,
    NeedsAuth,
    Error,
}

#[derive(Debug, Clone)]
pub(crate) struct AcpProbeResult {
    pub auth_status: AcpAuthStatus,
    pub account_label: Option<String>,
    pub models: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct AcpSessionResult {
    pub session_id: String,
    pub account_label: Option<String>,
    pub models: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct AcpPromptResult {
    pub chunks: Vec<String>,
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
    if let Some(relative) = safe.find("Bearer ") {
        let token_start = relative;
        let token_end = safe[token_start..]
            .find(char::is_whitespace)
            .map(|offset| token_start + offset)
            .unwrap_or(safe.len());
        safe.replace_range(token_start..token_end, "Bearer [REDACTED]");
    }
    safe
}

struct AcpTransport {
    child: Child,
    stdin: tokio::process::ChildStdin,
    receiver: mpsc::UnboundedReceiver<Value>,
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
            #[cfg(windows)]
            {
                command.creation_flags(0x08000000);
            }
            command.arg("/D").arg("/S").arg("/C");
            command.arg(config.executable_path.to_string_lossy().to_string());
            command
        } else {
            let mut command = Command::new(&config.executable_path);
            #[cfg(windows)]
            {
                command.creation_flags(0x08000000);
            }
            command
        };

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
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut stderr = stderr;
                let mut bytes = Vec::new();
                let _ = stderr.read_to_end(&mut bytes).await;
            });
        }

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
                            let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
                            let text = error.get("message").and_then(Value::as_str).unwrap_or("");
                            let auth_hint = code == -32000
                                || text.to_lowercase().contains("auth")
                                || text.to_lowercase().contains("login");
                            if auth_hint {
                                return Err(AcpError::AuthRequired);
                            }
                            return Err(AcpError::Process(text.to_string()));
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

    async fn shutdown(&mut self) {
        if let Some(session_id) = self.session_id.take() {
            let _ = self
                .notify("session/cancel", json!({"sessionId": session_id}))
                .await;
        }
        let _ = self.stdin.shutdown().await;
        terminate_child_tree(&mut self.child).await;
    }
}

impl Drop for AcpTransport {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

async fn terminate_child_tree(child: &mut Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("taskkill");
        command
            .arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .creation_flags(0x08000000);
        let _ = command.spawn();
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

pub(crate) async fn probe(config: AcpConfig) -> Result<AcpProbeResult, AcpError> {
    let mut transport = AcpTransport::start(&config).await?;
    let initialize = transport
        .request(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
            config.timeout,
        )
        .await?;
    let account_label = extract_account_label(&initialize);
    let models = extract_models(&initialize);

    let session = transport
        .request(
            "session/new",
            json!({"cwd": config.cwd.to_string_lossy(), "mcpServers": []}),
            config.timeout,
        )
        .await;

    let result = match session {
        Ok(value) => {
            transport.session_id = value
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string);
            AcpProbeResult {
                auth_status: AcpAuthStatus::Authenticated,
                account_label: extract_account_label(&value).or(account_label),
                models: merge_models(extract_models(&value), models),
            }
        }
        Err(AcpError::AuthRequired) => AcpProbeResult {
            auth_status: AcpAuthStatus::NeedsAuth,
            account_label: None,
            models: Vec::new(),
        },
        Err(error) => return Err(error),
    };
    transport.shutdown().await;
    Ok(result)
}

pub(crate) async fn prompt(
    config: AcpConfig,
    system_prompt: &str,
    user_prompt: &str,
    mut cancel: Option<watch::Receiver<bool>>,
) -> Result<AcpPromptResult, AcpError> {
    let mut transport = AcpTransport::start(&config).await?;
    transport
        .request(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
            config.timeout,
        )
        .await?;

    let session = transport
        .request(
            "session/new",
            json!({"cwd": config.cwd.to_string_lossy(), "mcpServers": []}),
            config.timeout,
        )
        .await?;
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AcpError::Malformed("ACP session/new omitted sessionId".to_string()))?;
    transport.session_id = Some(session_id.clone());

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
    let deadline = tokio::time::sleep(config.timeout);
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => {
                transport.notify("session/cancel", json!({"sessionId": transport.session_id.clone()})).await.ok();
                transport.shutdown().await;
                return Err(AcpError::Timeout);
            }
            cancelled = async {
                if let Some(receiver) = cancel.as_mut() {
                    receiver.changed().await.ok();
                    *receiver.borrow()
                } else {
                    std::future::pending::<bool>().await
                }
            } => {
                if cancelled {
                    transport.notify("session/cancel", json!({"sessionId": transport.session_id.clone()})).await.ok();
                    transport.shutdown().await;
                    return Err(AcpError::Cancelled);
                }
            }
            message = transport.receiver.recv() => {
                let Some(message) = message else {
                    transport.shutdown().await;
                    return Err(AcpError::Process("ACP process exited unexpectedly".to_string()));
                };
                if message.get("__gitduda_malformed").and_then(Value::as_bool) == Some(true) {
                    transport.shutdown().await;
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
                        if params.get("sessionUpdate").and_then(Value::as_str) == Some("agent_message_chunk") {
                            if let Some(text) = params.pointer("/update/content/0/text").and_then(Value::as_str) {
                                chunks.push(text.to_string());
                            } else if let Some(text) = params.pointer("/content/0/text").and_then(Value::as_str) {
                                chunks.push(text.to_string());
                            }
                        }
                    }
                    continue;
                }
                if message.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(error) = message.get("error") {
                        transport.shutdown().await;
                        let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
                        let text = error.get("message").and_then(Value::as_str).unwrap_or("");
                        if code == -32000 || text.to_lowercase().contains("auth") || text.to_lowercase().contains("login") {
                            return Err(AcpError::AuthRequired);
                        }
                        return Err(AcpError::Process(text.to_string()));
                    }
                    let result_text = extract_result_text(&message);
                    if !result_text.is_empty() && chunks.is_empty() {
                        chunks.push(result_text.clone());
                    }
                    transport.shutdown().await;
                    return Ok(AcpPromptResult {
                        text: chunks.join(""),
                        chunks,
                    });
                }
            }
        }
    }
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

fn extract_models(value: &Value) -> Vec<String> {
    value
        .get("models")
        .and_then(Value::as_array)
        .map(|models| {
            models
                .iter()
                .filter_map(|model| {
                    model
                        .as_str()
                        .or_else(|| model.get("id").and_then(Value::as_str))
                        .or_else(|| model.get("name").and_then(Value::as_str))
                })
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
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
   process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, models:['gpt-4o'], account:{login:'octocat'}}}) + '\n');
 } else if (message.method === 'session/new') {
   if (mode === 'auth') {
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

    fn config(executable: PathBuf, cwd: PathBuf, timeout_ms: u64) -> AcpConfig {
        AcpConfig {
            executable_path: executable,
            cwd,
            model: None,
            timeout: Duration::from_millis(timeout_ms),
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
        let config = config(executable, temp.path().to_path_buf(), 2000);

        let probe = probe(config.clone()).await.unwrap();
        assert_eq!(probe.auth_status, AcpAuthStatus::Authenticated);
        assert_eq!(probe.account_label.as_deref(), Some("octocat"));

        let result = prompt(config, "Be concise", "Explain this diff", None)
            .await
            .unwrap();
        assert_eq!(result.text, "hello world");
        assert_eq!(result.chunks.len(), 2);
    }

    #[tokio::test]
    async fn probe_maps_auth_error_without_exposing_tokens() {
        let temp = TempDir::new().unwrap();
        let executable = mock_executable(&temp, "auth");
        let result = probe(config(executable, temp.path().to_path_buf(), 2000))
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
            config(executable, temp.path().to_path_buf(), 2000),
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
            config(executable, temp.path().to_path_buf(), 2000),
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
            config(executable, temp.path().to_path_buf(), 2000),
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

    #[test]
    fn error_sanitization_removes_tokens() {
        let safe = sanitize_error("Bearer gho_123 and github_pat_456 and ghp_789");
        assert!(!safe.contains("gho_"));
        assert!(!safe.contains("github_pat_"));
        assert!(!safe.contains("ghp_"));
        assert!(safe.contains("[REDACTED]"));
    }
}
