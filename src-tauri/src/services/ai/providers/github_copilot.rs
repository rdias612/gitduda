//! GitHub Copilot CLI provider.
//!
//! The legacy HTTP implementation is retained only until the ACP transport is
//! wired in the next implementation step.

use crate::services::ai::{
    AiProvider, AiProviderType, GeneratedCommitMessage, COMMIT_MESSAGE_PROMPT,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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

/// OpenAI-style chat completion request
#[derive(Serialize)]
struct ChatCompletionRequest {
    model: String,
    messages: Vec<ChatMessage>,
    max_tokens: u32,
    temperature: f32,
}

/// Chat message
#[derive(Serialize)]
struct ChatMessage {
    role: String,
    content: String,
}

/// Chat completion response
#[derive(Deserialize)]
struct ChatCompletionResponse {
    choices: Vec<ChatChoice>,
}

/// Chat choice
#[derive(Deserialize)]
struct ChatChoice {
    message: ResponseMessage,
}

/// Response message
#[derive(Deserialize)]
struct ResponseMessage {
    content: String,
}

/// GitHub Copilot available models (subset of what's available)
const COPILOT_MODELS: &[&str] = &["gpt-4o", "gpt-4o-mini", "o1-mini", "o1-preview"];

/// GitHub Models provider implementation
pub struct GithubCopilotProvider {
    endpoint: String,
    api_key: Option<String>,
    client: reqwest::Client,
    executable_path: Option<String>,
}

impl GithubCopilotProvider {
    /// Create a new GitHub Models provider
    pub fn new(endpoint: String, api_key: Option<String>) -> Self {
        Self {
            endpoint,
            api_key,
            client: reqwest::Client::new(),
            executable_path: None,
        }
    }

    pub fn with_executable_path(mut self, executable_path: Option<String>) -> Self {
        self.executable_path = executable_path;
        self
    }

    /// Build the chat completions endpoint URL
    fn chat_url(&self) -> String {
        format!("{}/chat/completions", self.endpoint.trim_end_matches('/'))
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
        // GitHub Models requires a token
        self.api_key.is_some()
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        // Return static list of known models
        Ok(COPILOT_MODELS.iter().map(|s| s.to_string()).collect())
    }

    async fn generate_commit_message(
        &self,
        diff: &str,
        model: Option<&str>,
    ) -> Result<GeneratedCommitMessage, String> {
        let api_key = self
            .api_key
            .as_ref()
            .ok_or("GitHub token not configured. Create a token at github.com/settings/tokens")?;

        let model_name = model.unwrap_or(AiProviderType::GithubCopilot.default_model());

        let messages = vec![
            ChatMessage {
                role: "system".to_string(),
                content: "You are a helpful assistant that generates concise git commit messages. Follow conventional commit format.".to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: format!("{}{}", COMMIT_MESSAGE_PROMPT, diff),
            },
        ];

        let request_body = ChatCompletionRequest {
            model: model_name.to_string(),
            messages,
            max_tokens: 256,
            temperature: 0.3,
        };

        let response = self
            .client
            .post(self.chat_url())
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&request_body)
            .timeout(std::time::Duration::from_secs(60))
            .send()
            .await
            .map_err(|e| format!("Failed to connect to GitHub Models: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("GitHub Models API error ({}): {}", status, body));
        }

        let result: ChatCompletionResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse GitHub Models response: {}", e))?;

        let content = result
            .choices
            .first()
            .map(|c| c.message.content.clone())
            .ok_or("No response from GitHub Models")?;

        // Parse the response
        parse_commit_message(&content)
    }

    async fn generate_text(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
    ) -> Result<String, String> {
        let api_key = self
            .api_key
            .as_ref()
            .ok_or("GitHub token not configured. Create a token at github.com/settings/tokens")?;

        let model_name = model.unwrap_or(AiProviderType::GithubCopilot.default_model());

        let messages = vec![
            ChatMessage {
                role: "system".to_string(),
                content: system_prompt.to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: user_prompt.to_string(),
            },
        ];

        let request_body = ChatCompletionRequest {
            model: model_name.to_string(),
            messages,
            max_tokens: max_tokens.unwrap_or(2048),
            temperature: 0.2,
        };

        let response = self
            .client
            .post(self.chat_url())
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&request_body)
            .timeout(std::time::Duration::from_secs(120))
            .send()
            .await
            .map_err(|e| format!("Failed to connect to GitHub Models: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("GitHub Models API error ({}): {}", status, body));
        }

        let result: ChatCompletionResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse GitHub Models response: {}", e))?;

        result
            .choices
            .first()
            .map(|c| c.message.content.trim().to_string())
            .ok_or_else(|| "No response from GitHub Models".to_string())
    }
}

/// Parse raw AI response into structured commit message
fn parse_commit_message(text: &str) -> Result<GeneratedCommitMessage, String> {
    let text = text.trim();

    // Remove any markdown code blocks if present
    let text = text
        .strip_prefix("```")
        .and_then(|s| s.strip_suffix("```"))
        .unwrap_or(text)
        .trim();

    let lines: Vec<&str> = text.lines().collect();

    if lines.is_empty() {
        return Err("Empty response from AI".to_string());
    }

    // First non-empty line is the summary
    let summary = lines
        .iter()
        .find(|l| !l.trim().is_empty())
        .map(|s| s.trim().to_string())
        .ok_or("No commit message generated")?;

    // Rest becomes the body (if there's content after a blank line)
    let body = if lines.len() > 2 {
        let body_start = lines
            .iter()
            .position(|l| l.trim().is_empty())
            .map(|i| i + 1)
            .unwrap_or(lines.len());

        if body_start < lines.len() {
            let body_text: String = lines[body_start..]
                .iter()
                .map(|s| s.trim())
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();

            if !body_text.is_empty() {
                Some(body_text)
            } else {
                None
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
