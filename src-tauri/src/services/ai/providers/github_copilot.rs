//! GitHub Copilot CLI provider implemented through ACP stdio.

use super::acp_client::{self, AcpAuthStatus, AcpConfig, AcpError};
use crate::services::ai::{
    AcpCapabilitiesSnapshot, AcpModelCapabilities, AiProvider, AiProviderType, AiReasoningEffort,
    AiRequestOptions, CliAvailabilityState, CliProviderStatus, GeneratedCommitMessage,
    AI_CANCELLED_ERROR, COMMIT_MESSAGE_PROMPT,
};
use crate::services::cancellation::CancellationToken;
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch, Mutex};

const COPILOT_MODELS: &[&str] = &["gpt-4o", "gpt-6-luna", "o1-mini", "o1-preview"];
const PROBE_TTL: Duration = Duration::from_secs(60);
const PROBE_TIMEOUT: Duration = Duration::from_secs(25);

fn resolve_from_path_entries(entries: &[PathBuf]) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        for directory in entries {
            let candidate = directory.join("copilot.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        for directory in entries {
            for name in ["copilot.cmd", "copilot.bat"] {
                let candidate = directory.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }

    #[cfg(not(windows))]
    {
        for directory in entries {
            let candidate = directory.join("copilot");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }
}

pub(crate) fn resolve_copilot_executable(custom_path: Option<&str>) -> Option<PathBuf> {
    if let Some(custom) = custom_path.map(str::trim).filter(|path| !path.is_empty()) {
        let direct = PathBuf::from(custom);
        if direct.is_file() {
            return Some(direct);
        }

        #[cfg(windows)]
        for extension in ["exe", "cmd", "bat"] {
            let candidate = PathBuf::from(format!("{custom}.{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if let Some(path_value) = std::env::var_os("PATH") {
        let entries: Vec<PathBuf> = std::env::split_paths(&path_value).collect();
        if let Some(found) = resolve_from_path_entries(&entries) {
            return Some(found);
        }
    }

    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let winget_link = Path::new(&local_app_data)
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join("copilot.exe");
            if winget_link.is_file() {
                return Some(winget_link);
            }
        }

        if let Ok(app_data) = std::env::var("APPDATA") {
            let npm_wrapper = Path::new(&app_data).join("npm").join("copilot.cmd");
            if npm_wrapper.is_file() {
                return Some(npm_wrapper);
            }
        }
    }

    None
}

#[derive(Debug, Clone)]
struct CopilotProbeSnapshot {
    available: bool,
    models: Vec<String>,
    default_model: Option<String>,
    model_capabilities: HashMap<String, AcpModelCapabilities>,
    status: CliProviderStatus,
}

fn normalize_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn reasoning_effort_value(effort: AiReasoningEffort) -> &'static str {
    match effort {
        AiReasoningEffort::None => "none",
        AiReasoningEffort::Minimal => "minimal",
        AiReasoningEffort::Low => "low",
        AiReasoningEffort::Medium => "medium",
        AiReasoningEffort::High => "high",
        AiReasoningEffort::Xhigh => "xhigh",
        AiReasoningEffort::Max => "max",
    }
}

fn not_installed_status() -> CliProviderStatus {
    CliProviderStatus {
        state: CliAvailabilityState::NotInstalled,
        resolved_path: None,
        account_label: None,
        message: Some(
            "Install GitHub Copilot CLI with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                .to_string(),
        ),
    }
}

fn needs_auth_status(executable: &Path) -> CliProviderStatus {
    CliProviderStatus {
        state: CliAvailabilityState::NeedsAuth,
        resolved_path: Some(executable.to_string_lossy().to_string()),
        account_label: None,
        message: Some("Run `copilot login` in a terminal to authenticate.".to_string()),
    }
}

pub struct GithubCopilotProvider {
    custom_executable_path: Option<String>,
    probe_cache: Mutex<Option<(Instant, CopilotProbeSnapshot)>>,
    probe_in_flight: Mutex<()>,
    #[cfg(test)]
    disable_system_lookup: bool,
}

impl GithubCopilotProvider {
    pub fn new(_endpoint: String, _api_key: Option<String>) -> Self {
        Self {
            custom_executable_path: None,
            probe_cache: Mutex::new(None),
            probe_in_flight: Mutex::new(()),
            #[cfg(test)]
            disable_system_lookup: false,
        }
    }

    pub fn with_executable_path(mut self, executable_path: Option<String>) -> Self {
        self.custom_executable_path = executable_path;
        self
    }

    fn resolved_executable(&self) -> Option<PathBuf> {
        #[cfg(test)]
        if self.disable_system_lookup {
            return self
                .custom_executable_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(PathBuf::from)
                .filter(|path| path.is_file());
        }
        resolve_copilot_executable(self.custom_executable_path.as_deref())
    }

    fn cwd(cwd: Option<&Path>) -> PathBuf {
        cwd.map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(std::env::temp_dir)
    }

    async fn cached_snapshot(&self) -> Option<CopilotProbeSnapshot> {
        let cache = self.probe_cache.lock().await;
        cache.as_ref().and_then(|(cached_at, snapshot)| {
            if cached_at.elapsed() < PROBE_TTL {
                Some(snapshot.clone())
            } else {
                None
            }
        })
    }

    pub(crate) async fn cached_probe_snapshot(&self) -> Option<(bool, Vec<String>)> {
        self.cached_snapshot()
            .await
            .map(|snapshot| (snapshot.available, snapshot.models))
    }

    async fn probe(&self) -> CopilotProbeSnapshot {
        if let Some(snapshot) = self.cached_snapshot().await {
            return snapshot;
        }

        let _in_flight = self.probe_in_flight.lock().await;
        if let Some(snapshot) = self.cached_snapshot().await {
            return snapshot;
        }

        let snapshot = match self.resolved_executable() {
            None => CopilotProbeSnapshot {
                available: false,
                models: Vec::new(),
                default_model: None,
                model_capabilities: HashMap::new(),
                status: not_installed_status(),
            },
            Some(executable) => {
                let config = AcpConfig {
                    executable_path: executable.clone(),
                    cwd: Self::cwd(None),
                    model: None,
                    reasoning_effort: None,
                    context_tier: None,
                    timeout: PROBE_TIMEOUT,
                };
                match acp_client::probe(config).await {
                    Ok(result) => {
                        let models = if result.models.is_empty() {
                            COPILOT_MODELS
                                .iter()
                                .map(|model| model.to_string())
                                .collect()
                        } else {
                            result.models
                        };
                        let (available, status) = match result.auth_status {
                            AcpAuthStatus::Authenticated => (
                                true,
                                CliProviderStatus {
                                    state: CliAvailabilityState::Authenticated,
                                    resolved_path: Some(executable.to_string_lossy().to_string()),
                                    account_label: result.account_label,
                                    message: Some("GitHub Copilot CLI authenticated".to_string()),
                                },
                            ),
                            AcpAuthStatus::NeedsAuth => (false, needs_auth_status(&executable)),
                        };
                        CopilotProbeSnapshot {
                            available,
                            models,
                            default_model: result.default_model,
                            model_capabilities: result.model_capabilities,
                            status,
                        }
                    }
                    Err(AcpError::NotInstalled) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
                        default_model: None,
                        model_capabilities: HashMap::new(),
                        status: not_installed_status(),
                    },
                    Err(AcpError::AuthRequired) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
                        default_model: None,
                        model_capabilities: HashMap::new(),
                        status: needs_auth_status(&executable),
                    },
                    Err(error) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
                        default_model: None,
                        model_capabilities: HashMap::new(),
                        status: CliProviderStatus {
                            state: CliAvailabilityState::Error,
                            resolved_path: Some(executable.to_string_lossy().to_string()),
                            account_label: None,
                            message: Some(error.to_string()),
                        },
                    },
                }
            }
        };

        let mut cache = self.probe_cache.lock().await;
        *cache = Some((Instant::now(), snapshot.clone()));
        snapshot
    }

    fn build_prompt_config(
        &self,
        options: AiRequestOptions<'_>,
        timeout: Duration,
    ) -> Result<AcpConfig, String> {
        let executable = self.resolved_executable().ok_or_else(|| {
            "GitHub Copilot CLI is not installed. Install it with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                .to_string()
        })?;
        Ok(AcpConfig {
            executable_path: executable,
            cwd: Self::cwd(options.cwd),
            model: normalize_non_empty(options.model),
            reasoning_effort: options
                .reasoning_effort
                .map(|effort| reasoning_effort_value(effort).to_string()),
            context_tier: normalize_non_empty(options.context_tier),
            timeout,
        })
    }
}

#[async_trait]
impl AiProvider for GithubCopilotProvider {
    fn provider_type(&self) -> AiProviderType {
        AiProviderType::GithubCopilot
    }

    fn name(&self) -> &str {
        "GitHub Copilot CLI"
    }

    async fn is_available(&self) -> bool {
        GithubCopilotProvider::probe(self).await.available
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        let snapshot = GithubCopilotProvider::probe(self).await;
        if snapshot.available {
            Ok(snapshot.models)
        } else {
            Ok(COPILOT_MODELS
                .iter()
                .map(|model| model.to_string())
                .collect())
        }
    }

    async fn probe(&self) -> (bool, Vec<String>) {
        let snapshot = GithubCopilotProvider::probe(self).await;
        (snapshot.available, snapshot.models)
    }

    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        if let Some(cached) = self.cached_probe_snapshot().await {
            return Some(cached);
        }
        if self.resolved_executable().is_none() {
            return Some((false, Vec::new()));
        }
        None
    }

    async fn cached_capabilities(&self) -> Option<AcpCapabilitiesSnapshot> {
        self.cached_snapshot()
            .await
            .map(|snapshot| AcpCapabilitiesSnapshot {
                default_model: snapshot.default_model,
                model_capabilities: snapshot.model_capabilities,
            })
    }

    async fn cli_status(&self) -> Option<CliProviderStatus> {
        if let Some(snapshot) = self.cached_snapshot().await {
            return Some(snapshot.status);
        }

        match self.resolved_executable() {
            Some(executable) => Some(CliProviderStatus {
                state: CliAvailabilityState::Unchecked,
                resolved_path: Some(executable.to_string_lossy().to_string()),
                account_label: None,
                message: None,
            }),
            None => Some(not_installed_status()),
        }
    }

    async fn invalidate_cache(&self) {
        *self.probe_cache.lock().await = None;
    }

    async fn generate_commit_message(
        &self,
        diff: &str,
        model: Option<&str>,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message_in_dir(diff, model, None).await
    }

    async fn generate_commit_message_in_dir(
        &self,
        diff: &str,
        model: Option<&str>,
        cwd: Option<&Path>,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message_with_options(
            diff,
            AiRequestOptions {
                model,
                cwd,
                ..Default::default()
            },
        )
        .await
    }

    async fn generate_commit_message_with_options(
        &self,
        diff: &str,
        options: AiRequestOptions<'_>,
    ) -> Result<GeneratedCommitMessage, String> {
        let config = self.build_prompt_config(options, Duration::from_secs(60))?;
        let prompt = acp_client::prompt(
            config,
            "You are a helpful assistant that generates concise git commit messages. Follow conventional commit format.",
            &format!("{COMMIT_MESSAGE_PROMPT}{diff}"),
            None,
        )
        .await
        .map_err(|error| error.to_string())?;
        parse_commit_message(&prompt.text)
    }

    async fn generate_text(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
    ) -> Result<String, String> {
        self.generate_text_in_dir(system_prompt, user_prompt, model, max_tokens, None)
            .await
    }

    async fn generate_text_in_dir(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
        cwd: Option<&Path>,
    ) -> Result<String, String> {
        self.generate_text_with_options(
            system_prompt,
            user_prompt,
            AiRequestOptions {
                model,
                max_tokens,
                cwd,
                ..Default::default()
            },
        )
        .await
    }

    async fn generate_text_with_options(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        options: AiRequestOptions<'_>,
    ) -> Result<String, String> {
        let config = self.build_prompt_config(options, Duration::from_secs(120))?;
        acp_client::prompt(config, system_prompt, user_prompt, None)
            .await
            .map(|result| result.text.trim().to_string())
            .map_err(|error| error.to_string())
    }

    async fn generate_text_stream_with_options(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        options: AiRequestOptions<'_>,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        if cancel_token.is_cancelled() {
            return Err(AI_CANCELLED_ERROR.to_string());
        }

        let config = self.build_prompt_config(options, Duration::from_secs(120))?;
        let (acp_cancel_tx, acp_cancel_rx) = watch::channel(false);
        let cancel_bridge = {
            let token = cancel_token.clone();
            tokio::spawn(async move {
                token.cancelled().await;
                let _ = acp_cancel_tx.send(true);
            })
        };

        let (unbounded_tx, mut unbounded_rx) = mpsc::unbounded_channel::<String>();
        let forward_task = {
            let token = cancel_token.clone();
            tokio::spawn(async move {
                while let Some(chunk) = unbounded_rx.recv().await {
                    tokio::select! {
                        biased;
                        _ = token.cancelled() => break,
                        res = chunk_tx.send(chunk) => {
                            if res.is_err() {
                                break;
                            }
                        }
                    }
                }
            })
        };

        let result = acp_client::prompt_stream(
            config,
            system_prompt,
            user_prompt,
            Some(acp_cancel_rx),
            Some(unbounded_tx),
        )
        .await;

        cancel_bridge.abort();
        let _ = forward_task.await;

        result
            .map(|res| res.text.trim().to_string())
            .map_err(|error| match error {
                AcpError::Cancelled => AI_CANCELLED_ERROR.to_string(),
                other => other.to_string(),
            })
    }
}

fn parse_commit_message(text: &str) -> Result<GeneratedCommitMessage, String> {
    let text = text.trim();
    let text = text
        .strip_prefix("```")
        .and_then(|text| text.strip_suffix("```"))
        .unwrap_or(text)
        .trim();
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return Err("Empty response from AI".to_string());
    }
    let summary = lines
        .iter()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
        .ok_or("No commit message generated")?;
    let body = if lines.len() > 2 {
        let body_start = lines
            .iter()
            .position(|line| line.trim().is_empty())
            .map(|index| index + 1)
            .unwrap_or(lines.len());
        if body_start < lines.len() {
            let body_text = lines[body_start..]
                .iter()
                .map(|line| line.trim())
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();
            if body_text.is_empty() {
                None
            } else {
                Some(body_text)
            }
        } else {
            None
        }
    } else {
        None
    };
    Ok(GeneratedCommitMessage { summary, body })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use tempfile::TempDir;

    fn mock_probe_executable(temp: &TempDir, invocations_log: &Path) -> PathBuf {
        let script = temp.path().join("mock_copilot_provider.js");
        let log_json = serde_json::to_string(&invocations_log.to_string_lossy().as_ref()).unwrap();
        let script_source = r#"
const fs = require('fs');
const readline = require('readline');
const logPath = __LOG_PATH__;
fs.appendFileSync(logPath, '1\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, models:['gpt-4o'], account:{login:'octocat'}}}) + '\n');
    }, 100);
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'session-1', models:['gpt-4o'], accountLabel:'octocat'}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#;
        fs::write(&script, script_source.replace("__LOG_PATH__", &log_json)).unwrap();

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

    #[test]
    fn test_copilot_models() {
        assert!(COPILOT_MODELS.contains(&"gpt-4o"));
        assert!(COPILOT_MODELS.contains(&"gpt-6-luna"));
    }

    #[test]
    fn test_parse_commit_message() {
        let result = parse_commit_message("fix: correct typo").unwrap();
        assert_eq!(result.summary, "fix: correct typo");
        assert!(result.body.is_none());
    }

    #[tokio::test]
    async fn concurrent_probes_deduplicate_via_single_flight() {
        let temp = TempDir::new().unwrap();
        let invocations_log = temp.path().join("invocations.log");
        let executable = mock_probe_executable(&temp, &invocations_log);
        let provider = GithubCopilotProvider::new(String::new(), None)
            .with_executable_path(Some(executable.to_string_lossy().to_string()));

        assert!(provider.cached_probe_snapshot().await.is_none());

        let (first, second) = tokio::join!(provider.probe(), provider.probe());

        assert!(first.available);
        assert!(second.available);
        assert_eq!(first.status.state, CliAvailabilityState::Authenticated);
        assert_eq!(second.status.state, CliAvailabilityState::Authenticated);

        let invocations = fs::read_to_string(&invocations_log).unwrap();
        assert_eq!(invocations.lines().count(), 1);
        assert_eq!(
            provider.cached_probe_snapshot().await,
            Some((true, vec!["gpt-4o".to_string()]))
        );
    }

    #[tokio::test]
    async fn cli_status_returns_unchecked_when_binary_exists_without_cache() {
        let temp = TempDir::new().unwrap();
        let executable = temp.path().join("copilot.cmd");
        fs::write(&executable, "@echo off\r\n").unwrap();
        let provider = GithubCopilotProvider::new(String::new(), None)
            .with_executable_path(Some(executable.to_string_lossy().to_string()));

        let status = provider.cli_status().await.unwrap();
        assert_eq!(status.state, CliAvailabilityState::Unchecked);
        assert_eq!(
            status.resolved_path.as_deref(),
            Some(executable.to_string_lossy().as_ref())
        );
        assert!(status.message.is_none());
        assert!(status.account_label.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn resolve_from_path_entries_prefers_native_exe_over_cmd_wrapper() {
        let temp = TempDir::new().unwrap();
        let npm_dir = temp.path().join("npm");
        let winget_dir = temp.path().join("winget");
        fs::create_dir_all(&npm_dir).unwrap();
        fs::create_dir_all(&winget_dir).unwrap();

        let cmd_path = npm_dir.join("copilot.cmd");
        let exe_path = winget_dir.join("copilot.exe");
        fs::write(&cmd_path, "@echo off\r\n").unwrap();
        fs::write(&exe_path, b"MZ").unwrap();

        let resolved = resolve_from_path_entries(&[npm_dir, winget_dir]);
        assert_eq!(resolved, Some(exe_path));
    }

    #[test]
    fn probe_timeout_allows_copilot_cli_cold_start() {
        assert!(PROBE_TIMEOUT >= Duration::from_secs(25));
    }

    #[tokio::test]
    async fn cli_status_returns_not_installed_when_binary_is_absent() {
        let mut provider = GithubCopilotProvider::new(String::new(), None);
        provider.disable_system_lookup = true;

        let status = provider.cli_status().await.unwrap();
        assert_eq!(status.state, CliAvailabilityState::NotInstalled);
        assert!(status.resolved_path.is_none());
        assert!(status.message.is_some());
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
    async fn cached_capabilities_populated_after_probe_and_options_forwarded() {
        let temp = TempDir::new().unwrap();
        let invocations_log = temp.path().join("cap-invocations.log");
        let applied_log = temp.path().join("cap-applied.log");
        let inv_json = serde_json::to_string(&invocations_log.to_string_lossy().as_ref()).unwrap();
        let app_json = serde_json::to_string(&applied_log.to_string_lossy().as_ref()).unwrap();
        let script_source = r#"
const fs = require('fs');
const readline = require('readline');
fs.appendFileSync(__INV_LOG__, '1\n');
const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const activeModel = modelIdx >= 0 ? args[modelIdx + 1] : 'claude-sonnet-5.5';
const applied = [];
const rl = readline.createInterface({ input: process.stdin });

function optionsFor(model) {
  const modelOpt = {
    id: 'model',
    category: 'model',
    currentValue: 'claude-sonnet-5.5',
    options: [
      { value: 'auto', name: 'Auto' },
      { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' }
    ]
  };
  if (model === 'auto') {
    return [modelOpt];
  }
  return [
    modelOpt,
    {
      id: 'reasoning_effort',
      category: 'thought_level',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'xhigh', name: 'Extra High' }
      ]
    },
    {
      id: 'contextTier',
      name: 'Context Size',
      currentValue: '200K',
      options: [
        { value: '200K', name: '200K' },
        { value: '936K', name: '936K' }
      ]
    }
  ];
}

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch (_) { return; }
  if (!message.method) return;
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{protocolVersion:1, account:{login:'octocat'}}}) + '\n');
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{sessionId:'s-gp', configOptions: optionsFor(activeModel)}}) + '\n');
  } else if (message.method === 'session/set_config_option') {
    if (message.params.configId === 'model') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{configOptions: optionsFor(message.params.value)}}) + '\n');
    } else {
      applied.push(message.params.configId + '=' + message.params.value);
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{configOptions: optionsFor(activeModel)}}) + '\n');
    }
  } else if (message.method === 'session/prompt') {
    fs.appendFileSync(__APP_LOG__, JSON.stringify({args, applied}) + '\n');
    const prompt = message.params && message.params.prompt && message.params.prompt[0] ? message.params.prompt[0].text : '';
    const text = prompt.includes('Generate a concise git commit message')
      ? 'feat(ai): forward effort and context'
      : JSON.stringify({args, applied});
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{content:[{type:'text', text}]}}) + '\n');
  } else if (message.method === 'session/cancel') {
    process.exit(0);
  }
});
"#
        .replace("__INV_LOG__", &inv_json)
        .replace("__APP_LOG__", &app_json);

        let executable = write_mock_js_executable(&temp, "mock-gp-caps", &script_source);
        let provider = GithubCopilotProvider::new(String::new(), None)
            .with_executable_path(Some(executable.to_string_lossy().to_string()));

        assert!(provider.cached_capabilities().await.is_none());

        let (available, models) = AiProvider::probe(&provider).await;
        assert!(available);
        assert_eq!(models, vec!["auto", "claude-sonnet-5.5"]);

        let invocations_after_probe = fs::read_to_string(&invocations_log)
            .unwrap()
            .lines()
            .count();
        assert_eq!(invocations_after_probe, 1);

        let caps = provider.cached_capabilities().await.unwrap();
        assert_eq!(caps.default_model.as_deref(), Some("claude-sonnet-5.5"));
        assert_eq!(
            caps.model_capabilities["claude-sonnet-5.5"]
                .effort_levels
                .iter()
                .map(|c| c.value.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "xhigh"]
        );
        assert_eq!(
            caps.model_capabilities["claude-sonnet-5.5"]
                .context_tiers
                .iter()
                .map(|c| c.value.as_str())
                .collect::<Vec<_>>(),
            vec!["200K", "936K"]
        );
        assert!(caps.model_capabilities["auto"].effort_levels.is_empty());
        assert_eq!(
            fs::read_to_string(&invocations_log)
                .unwrap()
                .lines()
                .count(),
            invocations_after_probe
        );

        let text_out = provider
            .generate_text_with_options(
                "sys",
                "usr",
                AiRequestOptions {
                    model: Some("claude-sonnet-5.5"),
                    reasoning_effort: Some(AiReasoningEffort::Xhigh),
                    context_tier: Some("936K"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let text_json: serde_json::Value = serde_json::from_str(&text_out).unwrap();
        let text_args = text_json["args"].as_array().unwrap();
        assert!(!text_args
            .iter()
            .any(|arg| arg.as_str() == Some("--reasoning-effort")
                || arg.as_str() == Some("--context")));
        assert_eq!(
            text_json["applied"],
            serde_json::json!(["reasoning_effort=xhigh", "contextTier=936K"])
        );

        let commit = provider
            .generate_commit_message_with_options(
                "diff --git a/a b/a",
                AiRequestOptions {
                    model: Some("claude-sonnet-5.5"),
                    reasoning_effort: Some(AiReasoningEffort::Low),
                    context_tier: Some("200K"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(commit.summary, "feat(ai): forward effort and context");

        let applied_lines: Vec<String> = fs::read_to_string(&applied_log)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(applied_lines.len(), 2);
        let commit_log: serde_json::Value = serde_json::from_str(&applied_lines[1]).unwrap();
        assert_eq!(
            commit_log["applied"],
            serde_json::json!(["reasoning_effort=low", "contextTier=200K"])
        );
    }

    #[tokio::test]
    async fn generate_text_stream_pre_cancelled_maps_to_ai_cancelled_error() {
        let provider = GithubCopilotProvider::new(String::new(), None);
        let (tx, _rx) = mpsc::channel(8);
        let cancel = CancellationToken::new();
        cancel.cancel();

        let err = provider
            .generate_text_stream_with_options(
                "sys",
                "usr",
                AiRequestOptions::default(),
                tx,
                cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err, AI_CANCELLED_ERROR);
    }
}
