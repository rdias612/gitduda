//! Ollama AI provider
//!
//! Supports locally running Ollama at localhost:11434

use crate::services::ai::providers::stream_parser::{parse_ndjson_line, NdjsonParser};
use crate::services::ai::{
    AiProvider, AiProviderType, AiRequestOptions, GeneratedCommitMessage, AI_CANCELLED_ERROR,
    COMMIT_MESSAGE_PROMPT,
};
use crate::services::cancellation::CancellationToken;
use async_trait::async_trait;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex};

const PROBE_TTL: Duration = Duration::from_secs(30);

/// Ollama API request for generation
#[derive(Serialize)]
struct OllamaGenerateRequest {
    model: String,
    prompt: String,
    stream: bool,
}

/// Ollama API response for generation
#[derive(Deserialize)]
struct OllamaGenerateResponse {
    response: String,
}

/// Ollama NDJSON streaming chunk (supports both `/api/generate` `response` and `/api/chat` `message.content`)
#[derive(Deserialize)]
struct OllamaStreamChunk {
    #[serde(default)]
    response: Option<String>,
    #[serde(default)]
    message: Option<OllamaStreamMessage>,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    error: Option<String>,
}

/// Chat message object inside an Ollama NDJSON chunk
#[derive(Deserialize)]
struct OllamaStreamMessage {
    #[serde(default)]
    content: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum OllamaNdjsonAction {
    Delta { text: String, done: bool },
    Done,
    Ignore,
}

/// Ollama API response for listing models
#[derive(Deserialize)]
struct OllamaModelsResponse {
    models: Vec<OllamaModel>,
}

/// Ollama model info
#[derive(Deserialize)]
struct OllamaModel {
    name: String,
}

/// Ollama provider implementation
pub struct OllamaProvider {
    endpoint: String,
    client: reqwest::Client,
    probe_cache: Mutex<Option<(Instant, bool, Vec<String>)>>,
}

impl OllamaProvider {
    /// Create a new Ollama provider
    pub fn new(endpoint: String) -> Self {
        Self {
            endpoint,
            client: crate::services::provider_http::shared_streaming_client(),
            probe_cache: Mutex::new(None),
        }
    }
}

#[async_trait]
impl AiProvider for OllamaProvider {
    fn provider_type(&self) -> AiProviderType {
        AiProviderType::Ollama
    }

    fn name(&self) -> &str {
        "Ollama"
    }

    async fn is_available(&self) -> bool {
        self.probe().await.0
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        let url = format!("{}/api/tags", self.endpoint);

        let response = self
            .client
            .get(&url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| format!("Failed to connect to Ollama: {}", e))?;

        if !response.status().is_success() {
            return Err(format!("Ollama returned error: {}", response.status()));
        }

        let models: OllamaModelsResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Ollama response: {}", e))?;

        Ok(models.models.into_iter().map(|m| m.name).collect())
    }

    async fn probe(&self) -> (bool, Vec<String>) {
        let url = format!("{}/api/tags", self.endpoint);

        let result = match self
            .client
            .get(&url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => {
                let models = response
                    .json::<OllamaModelsResponse>()
                    .await
                    .map(|body| body.models.into_iter().map(|m| m.name).collect())
                    .unwrap_or_default();
                (true, models)
            }
            _ => (false, Vec::new()),
        };

        *self.probe_cache.lock().await = Some((Instant::now(), result.0, result.1.clone()));
        result
    }

    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        let cache = self.probe_cache.lock().await;
        cache.as_ref().and_then(|(cached_at, available, models)| {
            if cached_at.elapsed() < PROBE_TTL {
                Some((*available, models.clone()))
            } else {
                None
            }
        })
    }

    async fn invalidate_cache(&self) {
        *self.probe_cache.lock().await = None;
    }

    async fn generate_commit_message(
        &self,
        diff: &str,
        model: Option<&str>,
    ) -> Result<GeneratedCommitMessage, String> {
        self.generate_commit_message_with_options(
            diff,
            AiRequestOptions {
                model,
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
        let model_name = options
            .model
            .unwrap_or(AiProviderType::Ollama.default_model());
        let prompt = format!("{}{}\n\nCommit message:", COMMIT_MESSAGE_PROMPT, diff);
        let text = self
            .send_generate(model_name, prompt, Duration::from_secs(60))
            .await?;
        parse_commit_message(text.trim())
    }

    async fn generate_text(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        model: Option<&str>,
        max_tokens: Option<u32>,
    ) -> Result<String, String> {
        self.generate_text_with_options(
            system_prompt,
            user_prompt,
            AiRequestOptions {
                model,
                max_tokens,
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
        let model_name = options
            .model
            .unwrap_or(AiProviderType::Ollama.default_model());
        let prompt = format!("{}\n\n{}", system_prompt, user_prompt);
        let text = self
            .send_generate(model_name, prompt, Duration::from_secs(120))
            .await?;
        Ok(text.trim().to_string())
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

        let model_name = options
            .model
            .unwrap_or(AiProviderType::Ollama.default_model());
        let prompt = format!("{}\n\n{}", system_prompt, user_prompt);
        let text = self
            .send_generate_stream(
                model_name,
                prompt,
                Duration::from_secs(120),
                chunk_tx,
                cancel_token,
            )
            .await?;
        Ok(text.trim().to_string())
    }
}

fn parse_ollama_ndjson_line(line: &str) -> Result<OllamaNdjsonAction, String> {
    let Some(chunk) = parse_ndjson_line::<OllamaStreamChunk>(line)
        .map_err(|e| format!("Failed to parse Ollama stream chunk: {}", e))?
    else {
        return Ok(OllamaNdjsonAction::Ignore);
    };

    if let Some(err) = chunk.error {
        return Err(format!("Ollama stream error: {}", err));
    }

    let delta = chunk.message.and_then(|msg| msg.content).or(chunk.response);

    match delta {
        Some(text) if !text.is_empty() => Ok(OllamaNdjsonAction::Delta {
            text,
            done: chunk.done,
        }),
        _ if chunk.done => Ok(OllamaNdjsonAction::Done),
        _ => Ok(OllamaNdjsonAction::Ignore),
    }
}

impl OllamaProvider {
    async fn send_generate(
        &self,
        model_name: &str,
        prompt: String,
        timeout: Duration,
    ) -> Result<String, String> {
        let url = format!("{}/api/generate", self.endpoint);
        let request = OllamaGenerateRequest {
            model: model_name.to_string(),
            prompt,
            stream: false,
        };

        let response = self
            .client
            .post(&url)
            .json(&request)
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| format!("Failed to connect to Ollama: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Ollama error ({}): {}", status, body));
        }

        let result: OllamaGenerateResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Ollama response: {}", e))?;

        Ok(result.response)
    }

    async fn send_generate_stream(
        &self,
        model_name: &str,
        prompt: String,
        timeout: Duration,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        let url = format!("{}/api/generate", self.endpoint);
        let request_body = OllamaGenerateRequest {
            model: model_name.to_string(),
            prompt,
            stream: true,
        };

        let request = self.client.post(&url).json(&request_body).timeout(timeout);

        let response = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
            res = request.send() => res.map_err(|e| format!("Failed to connect to Ollama: {}", e))?,
        };

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Ollama error ({}): {}", status, body));
        }

        let mut stream = response.bytes_stream();
        let mut parser = NdjsonParser::new();
        let mut full_text = String::new();
        let mut done = false;

        while !done {
            let next_chunk = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                item = stream.next() => item,
            };

            let Some(chunk_res) = next_chunk else {
                break;
            };

            let bytes = chunk_res.map_err(|e| format!("Ollama stream read error: {}", e))?;

            for line in parser.push_bytes(&bytes) {
                match parse_ollama_ndjson_line(&line)? {
                    OllamaNdjsonAction::Delta {
                        text,
                        done: is_done,
                    } => {
                        full_text.push_str(&text);
                        tokio::select! {
                            biased;
                            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                            _ = chunk_tx.send(text) => {}
                        }
                        if is_done {
                            done = true;
                            break;
                        }
                    }
                    OllamaNdjsonAction::Done => {
                        done = true;
                        break;
                    }
                    OllamaNdjsonAction::Ignore => {}
                }
            }
        }

        if !done {
            if let Some(line) = parser.finish() {
                if let OllamaNdjsonAction::Delta { text, .. } = parse_ollama_ndjson_line(&line)? {
                    full_text.push_str(&text);
                    tokio::select! {
                        biased;
                        _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                        _ = chunk_tx.send(text) => {}
                    }
                }
            }
        }

        Ok(full_text)
    }
}

/// Parse raw AI response into structured commit message
fn parse_commit_message(text: &str) -> Result<GeneratedCommitMessage, String> {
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
    fn test_parse_commit_message_simple() {
        let result = parse_commit_message("fix: resolve login issue").unwrap();
        assert_eq!(result.summary, "fix: resolve login issue");
        assert!(result.body.is_none());
    }

    #[test]
    fn test_parse_commit_message_with_body() {
        let text =
            "feat: add user authentication\n\nThis implements JWT-based auth\nwith refresh tokens.";
        let result = parse_commit_message(text).unwrap();
        assert_eq!(result.summary, "feat: add user authentication");
        assert!(result.body.is_some());
        assert!(result.body.unwrap().contains("JWT-based"));
    }

    #[test]
    fn test_parse_commit_message_empty() {
        let result = parse_commit_message("");
        assert!(result.is_err());
    }

    #[test]
    fn test_ollama_ndjson_parsing_response_and_message_content() {
        let mut parser = NdjsonParser::new();
        let raw = concat!(
            "{\"response\":\"Hello \",\"done\":false}\n",
            "{\"message\":{\"content\":\"Ollama\"},\"done\":false}\n",
            "{\"response\":\"\",\"done\":true}\n"
        );
        let lines = parser.push_bytes(raw.as_bytes());
        assert_eq!(lines.len(), 3);
        assert_eq!(
            parse_ollama_ndjson_line(&lines[0]).unwrap(),
            OllamaNdjsonAction::Delta {
                text: "Hello ".to_string(),
                done: false
            }
        );
        assert_eq!(
            parse_ollama_ndjson_line(&lines[1]).unwrap(),
            OllamaNdjsonAction::Delta {
                text: "Ollama".to_string(),
                done: false
            }
        );
        assert_eq!(
            parse_ollama_ndjson_line(&lines[2]).unwrap(),
            OllamaNdjsonAction::Done
        );
    }

    #[test]
    fn test_ollama_ndjson_error_and_malformed_json() {
        let err = parse_ollama_ndjson_line(r#"{"error":"model not found"}"#).unwrap_err();
        assert!(err.contains("model not found"));

        let bad = parse_ollama_ndjson_line("{not-json").unwrap_err();
        assert!(bad.contains("Failed to parse Ollama stream chunk"));
    }

    #[tokio::test]
    async fn test_ollama_stream_pre_cancelled_returns_cancelled_error() {
        let provider = OllamaProvider::new("http://127.0.0.1:1".to_string());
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
