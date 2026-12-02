//! GitHub Copilot CLI provider implemented through ACP stdio.

use super::acp_client::{self, AcpAuthStatus, AcpConfig, AcpError};
use crate::services::ai::{
    AiProvider, AiProviderType, CliAvailabilityState, CliProviderStatus, GeneratedCommitMessage,
    COMMIT_MESSAGE_PROMPT,
};
use async_trait::async_trait;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const COPILOT_MODELS: &[&str] = &["gpt-4o", "gpt-4o-mini", "o1-mini", "o1-preview"];
const PROBE_TTL: Duration = Duration::from_secs(15);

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

    if let Some(path_value) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path_value) {
            #[cfg(windows)]
            for name in ["copilot.exe", "copilot.cmd", "copilot.bat"] {
                let candidate = directory.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }

            #[cfg(not(windows))]
            {
                let candidate = directory.join("copilot");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

#[derive(Debug, Clone)]
struct CopilotProbeSnapshot {
    available: bool,
    models: Vec<String>,
    status: CliProviderStatus,
}

pub struct GithubCopilotProvider {
    custom_executable_path: Option<String>,
    probe_cache: Mutex<Option<(Instant, CopilotProbeSnapshot)>>,
}

impl GithubCopilotProvider {
    pub fn new(_endpoint: String, _api_key: Option<String>) -> Self {
        Self {
            custom_executable_path: None,
            probe_cache: Mutex::new(None),
        }
    }

    pub fn with_executable_path(mut self, executable_path: Option<String>) -> Self {
        self.custom_executable_path = executable_path;
        self
    }

    fn resolved_executable(&self) -> Option<PathBuf> {
        resolve_copilot_executable(self.custom_executable_path.as_deref())
    }

    fn cwd(cwd: Option<&Path>) -> PathBuf {
        cwd.map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(std::env::temp_dir)
    }

    async fn probe(&self) -> CopilotProbeSnapshot {
        {
            let cache = self.probe_cache.lock().await;
            if let Some((cached_at, snapshot)) = cache.as_ref() {
                if cached_at.elapsed() < PROBE_TTL {
                    return snapshot.clone();
                }
            }
        }

        let snapshot = match self.resolved_executable() {
            None => CopilotProbeSnapshot {
                available: false,
                models: Vec::new(),
                status: CliProviderStatus {
                    state: CliAvailabilityState::NotInstalled,
                    resolved_path: None,
                    account_label: None,
                    message: Some(
                        "Install GitHub Copilot CLI with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                            .to_string(),
                    ),
                },
            },
            Some(executable) => {
                let config = AcpConfig {
                    executable_path: executable.clone(),
                    cwd: std::env::current_dir()
                        .unwrap_or_else(|_| std::env::temp_dir()),
                    model: None,
                    timeout: Duration::from_secs(20),
                };
                match acp_client::probe(config).await {
                    Ok(result) => {
                        let (available, state, message) = match result.auth_status {
                            AcpAuthStatus::Authenticated => (
                                true,
                                CliAvailabilityState::Authenticated,
                                Some("GitHub Copilot CLI authenticated".to_string()),
                            ),
                            AcpAuthStatus::NeedsAuth => (
                                false,
                                CliAvailabilityState::NeedsAuth,
                                Some(
                                    "Run `copilot login` in a terminal to authenticate."
                                        .to_string(),
                                ),
                            ),
                            AcpAuthStatus::Error => (
                                false,
                                CliAvailabilityState::Error,
                                Some("Unable to query GitHub Copilot CLI authentication.".to_string()),
                            ),
                        };
                        let models = if result.models.is_empty() {
                            COPILOT_MODELS.iter().map(|model| model.to_string()).collect()
                        } else {
                            result.models
                        };
                        CopilotProbeSnapshot {
                            available,
                            models,
                            status: CliProviderStatus {
                                state,
                                resolved_path: Some(executable.to_string_lossy().to_string()),
                                account_label: result.account_label,
                                message,
                            },
                        }
                    }
                    Err(AcpError::NotInstalled) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
                        status: CliProviderStatus {
                            state: CliAvailabilityState::NotInstalled,
                            resolved_path: None,
                            account_label: None,
                            message: Some(
                                "Install GitHub Copilot CLI with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                                    .to_string(),
                            ),
                        },
                    },
                    Err(AcpError::AuthRequired) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
                        status: CliProviderStatus {
                            state: CliAvailabilityState::NeedsAuth,
                            resolved_path: Some(executable.to_string_lossy().to_string()),
                            account_label: None,
                            message: Some(
                                "Run `copilot login` in a terminal to authenticate."
                                    .to_string(),
                            ),
                        },
                    },
                    Err(error) => CopilotProbeSnapshot {
                        available: false,
                        models: Vec::new(),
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
        self.probe().await.available
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        let snapshot = self.probe().await;
        if snapshot.available {
            Ok(snapshot.models)
        } else {
            Ok(COPILOT_MODELS
                .iter()
                .map(|model| model.to_string())
                .collect())
        }
    }

    async fn cli_status(&self) -> Option<CliProviderStatus> {
        {
            let cache = self.probe_cache.lock().await;
            if let Some((cached_at, snapshot)) = cache.as_ref() {
                if cached_at.elapsed() < PROBE_TTL {
                    return Some(snapshot.status.clone());
                }
            }
        }

        match self.resolved_executable() {
            Some(executable) => Some(CliProviderStatus {
                state: CliAvailabilityState::NeedsAuth,
                resolved_path: Some(executable.to_string_lossy().to_string()),
                account_label: None,
                message: Some(
                    "Run `copilot login` in a terminal to authenticate.".to_string(),
                ),
            }),
            None => Some(CliProviderStatus {
                state: CliAvailabilityState::NotInstalled,
                resolved_path: None,
                account_label: None,
                message: Some(
                    "Install GitHub Copilot CLI with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                        .to_string(),
                ),
            }),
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
        let executable = self.resolved_executable().ok_or_else(|| {
            "GitHub Copilot CLI is not installed. Install it with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                .to_string()
        })?;
        let config = AcpConfig {
            executable_path: executable,
            cwd: Self::cwd(cwd),
            model: model.map(str::to_string),
            timeout: Duration::from_secs(60),
        };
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
        _max_tokens: Option<u32>,
        cwd: Option<&Path>,
    ) -> Result<String, String> {
        let executable = self.resolved_executable().ok_or_else(|| {
            "GitHub Copilot CLI is not installed. Install it with `winget install GitHub.Copilot` or `npm install -g @github/copilot`."
                .to_string()
        })?;
        let config = AcpConfig {
            executable_path: executable,
            cwd: Self::cwd(cwd),
            model: model.map(str::to_string),
            timeout: Duration::from_secs(120),
        };
        acp_client::prompt(config, system_prompt, user_prompt, None)
            .await
            .map(|result| result.text.trim().to_string())
            .map_err(|error| error.to_string())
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

    #[test]
    fn test_copilot_models() {
        assert!(COPILOT_MODELS.contains(&"gpt-4o"));
        assert!(COPILOT_MODELS.contains(&"gpt-4o-mini"));
    }

    #[test]
    fn test_parse_commit_message() {
        let result = parse_commit_message("fix: correct typo").unwrap();
        assert_eq!(result.summary, "fix: correct typo");
        assert!(result.body.is_none());
    }
}
