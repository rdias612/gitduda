//! OpenAI-compatible AI provider
//!
//! This provider works with OpenAI API and compatible services like LM Studio

use crate::services::ai::providers::stream_parser::SseParser;
use crate::services::ai::{
    AiProvider, AiProviderType, AiReasoningEffort, AiRequestOptions, GeneratedCommitMessage,
    AI_CANCELLED_ERROR, COMMIT_MESSAGE_PROMPT,
};
use crate::services::cancellation::CancellationToken;
use async_trait::async_trait;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex};

const PROBE_TTL: Duration = Duration::from_secs(30);

/// OpenAI chat completion request
#[derive(Serialize)]
struct ChatCompletionRequest {
    model: String,
    messages: Vec<ChatMessage>,
    max_tokens: u32,
    temperature: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
}

/// Chat message
#[derive(Serialize)]
struct ChatMessage {
    role: String,
    content: String,
}

/// OpenAI chat completion response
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

/// Streaming chat completion chunk
#[derive(Deserialize)]
struct ChatCompletionChunk {
    choices: Option<Vec<ChatChunkChoice>>,
    error: Option<StreamErrorPayload>,
}

/// Choice within a streaming chunk
#[derive(Deserialize)]
struct ChatChunkChoice {
    delta: Option<ChatDelta>,
}

/// Incremental delta within a streaming choice
#[derive(Deserialize)]
struct ChatDelta {
    content: Option<String>,
}

/// Optional error payload delivered inside an SSE chunk
#[derive(Deserialize)]
struct StreamErrorPayload {
    message: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum OpenAiSseEvent {
    Delta(String),
    Done,
    Ignore,
}

/// OpenAI models list response
#[derive(Deserialize)]
struct ModelsResponse {
    data: Vec<ModelInfo>,
}

/// Model info
#[derive(Deserialize)]
struct ModelInfo {
    id: String,
}

/// OpenAI-compatible provider implementation
pub struct OpenAiCompatibleProvider {
    provider_type: AiProviderType,
    name: String,
    endpoint: String,
    api_key: Option<String>,
    client: reqwest::Client,
    probe_cache: Mutex<Option<(Instant, bool, Vec<String>)>>,
}

impl OpenAiCompatibleProvider {
    /// Create a new OpenAI-compatible provider
    pub fn new(
        provider_type: AiProviderType,
        name: String,
        endpoint: String,
        api_key: Option<String>,
    ) -> Self {
        Self {
            provider_type,
            name,
            endpoint,
            api_key,
            client: crate::services::provider_http::shared_streaming_client(),
            probe_cache: Mutex::new(None),
        }
    }

    /// Build the models endpoint URL
    fn models_url(&self) -> String {
        format!("{}/models", self.endpoint.trim_end_matches('/'))
    }

    /// Build the chat completions endpoint URL
    fn chat_url(&self) -> String {
        format!("{}/chat/completions", self.endpoint.trim_end_matches('/'))
    }

    /// Sort model IDs, prioritizing recommended flagship models per provider.
    fn sort_model_ids(provider_type: AiProviderType, models: ModelsResponse) -> Vec<String> {
        let mut model_ids: Vec<String> = models.data.into_iter().map(|m| m.id).collect();
        model_ids.sort_by(|a, b| {
            let a_rank = model_priority(provider_type, a);
            let b_rank = model_priority(provider_type, b);
            a_rank.cmp(&b_rank).then_with(|| a.cmp(b))
        });
        model_ids
    }

    /// Fetch and sort models from the `/models` endpoint with the given timeout.
    async fn fetch_models(&self, timeout: Duration) -> Result<Vec<String>, String> {
        let mut request = self.client.get(self.models_url()).timeout(timeout);

        if let Some(key) = &self.api_key {
            request = request.header("Authorization", format!("Bearer {}", key));
        }

        let response = request.send().await.map_err(|e| {
            format!(
                "Failed to connect: {}",
                redact_secrets(&e.to_string(), self.api_key.as_deref())
            )
        })?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(sanitize_and_format_api_error(
                self.provider_type,
                status,
                &body,
                self.api_key.as_deref(),
            ));
        }

        let models: ModelsResponse = response.json().await.map_err(|e| {
            format!(
                "Failed to parse response: {}",
                redact_secrets(&e.to_string(), self.api_key.as_deref())
            )
        })?;

        Ok(Self::sort_model_ids(self.provider_type, models))
    }
}

fn model_priority(provider_type: AiProviderType, model_id: &str) -> u8 {
    let lower = model_id.to_ascii_lowercase();
    match provider_type {
        AiProviderType::Deepseek => {
            if lower.contains("deepseek-flash") {
                0
            } else if lower.contains("deepseek-v4-pro") {
                1
            } else {
                2
            }
        }
        AiProviderType::Zai => {
            if lower.contains("glm-") {
                0
            } else {
                1
            }
        }
        _ => {
            if lower.contains("gpt-4") || lower.contains("gpt-3.5") {
                0
            } else {
                1
            }
        }
    }
}

/// Replace any occurrence of `api_key` or `Bearer <token>` with `[REDACTED]`.
fn redact_secrets(input: &str, api_key: Option<&str>) -> String {
    let mut redacted = input.to_string();
    if let Some(key) = api_key {
        let trimmed = key.trim();
        if !key.is_empty() {
            redacted = redacted.replace(key, "[REDACTED]");
        }
        if !trimmed.is_empty() && trimmed != key {
            redacted = redacted.replace(trimmed, "[REDACTED]");
        }
    }
    redact_bearer_tokens(&redacted)
}

fn redact_bearer_tokens(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;

    while let Some(rel) = lower[pos..].find("bearer ") {
        let start = pos + rel;
        out.push_str(&input[pos..start]);
        out.push_str(&input[start..start + 7]);

        let mut ws_end = start + 7;
        while ws_end < input.len() && input.as_bytes()[ws_end].is_ascii_whitespace() {
            ws_end += 1;
        }
        out.push_str(&input[start + 7..ws_end]);

        let rest = &input[ws_end..];
        let token_len = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ')' | ';'))
            .unwrap_or(rest.len());

        if token_len > 0 {
            out.push_str("[REDACTED]");
            pos = ws_end + token_len;
        } else {
            pos = ws_end;
        }
    }

    out.push_str(&input[pos..]);
    out
}

fn extract_error_detail(body: &str, api_key: Option<&str>) -> String {
    const MAX_DETAIL_BYTES: usize = 300;
    let raw = if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
        json.get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .or_else(|| json.get("message").and_then(|m| m.as_str()))
            .or_else(|| json.get("msg").and_then(|m| m.as_str()))
            .or_else(|| json.get("error").and_then(|e| e.as_str()))
            .unwrap_or_else(|| body.trim())
            .trim()
            .to_string()
    } else {
        body.trim().to_string()
    };

    let sanitized = redact_secrets(&raw, api_key);
    if sanitized.len() <= MAX_DETAIL_BYTES {
        return sanitized;
    }

    let mut cut = MAX_DETAIL_BYTES;
    while cut > 0 && !sanitized.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}...", &sanitized[..cut])
}

/// Format an API HTTP failure for display without leaking API keys or Bearer tokens.
fn sanitize_and_format_api_error(
    provider_type: AiProviderType,
    status: reqwest::StatusCode,
    body: &str,
    api_key: Option<&str>,
) -> String {
    let detail = extract_error_detail(body, api_key);
    let detail_suffix = if detail.is_empty() {
        String::new()
    } else {
        format!(" Details: {}", detail)
    };
    let name = provider_type.display_name();

    match status.as_u16() {
        401 | 403 => {
            if provider_type == AiProviderType::Zai {
                format!(
                    "Authentication failed for {} (HTTP {}): invalid API key or key incompatible with the selected Z.AI billing mode (Standard vs Coding Plan).{}",
                    name,
                    status.as_u16(),
                    detail_suffix
                )
            } else {
                format!(
                    "Authentication failed for {} (HTTP {}): invalid or unauthorized API key.{}",
                    name,
                    status.as_u16(),
                    detail_suffix
                )
            }
        }
        402 => format!(
            "Insufficient balance or billing issue for {} (HTTP 402): please check your account balance or plan.{}",
            name, detail_suffix
        ),
        429 => format!("Quota or rate limit exceeded for {} (HTTP 429).{}", name, detail_suffix),
        _ => {
            if detail.is_empty() {
                format!("API error for {} (HTTP {})", name, status)
            } else {
                format!("API error for {} (HTTP {}): {}", name, status, detail)
            }
        }
    }
}

#[async_trait]
impl AiProvider for OpenAiCompatibleProvider {
    fn provider_type(&self) -> AiProviderType {
        self.provider_type
    }

    fn name(&self) -> &str {
        &self.name
    }

    async fn is_available(&self) -> bool {
        self.probe().await.0
    }

    async fn test_connection(&self) -> Result<bool, String> {
        if self.provider_type.requires_api_key() && self.api_key.is_none() {
            *self.probe_cache.lock().await = Some((Instant::now(), false, Vec::new()));
            return Ok(false);
        }

        match self.fetch_models(Duration::from_secs(5)).await {
            Ok(models) => {
                *self.probe_cache.lock().await = Some((Instant::now(), true, models));
                Ok(true)
            }
            Err(err) => {
                *self.probe_cache.lock().await = Some((Instant::now(), false, Vec::new()));
                Err(err)
            }
        }
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        if self.provider_type.requires_api_key() && self.api_key.is_none() {
            return Ok(Vec::new());
        }

        self.fetch_models(Duration::from_secs(10)).await
    }

    async fn probe(&self) -> (bool, Vec<String>) {
        let result = if self.provider_type.requires_api_key() && self.api_key.is_none() {
            (false, Vec::new())
        } else {
            match self.fetch_models(Duration::from_secs(5)).await {
                Ok(models) => (true, models),
                Err(_) => (false, Vec::new()),
            }
        };

        *self.probe_cache.lock().await = Some((Instant::now(), result.0, result.1.clone()));
        result
    }

    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        if self.provider_type.requires_api_key() && self.api_key.is_none() {
            return Some((false, Vec::new()));
        }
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
        let model_name = options.model.unwrap_or(self.provider_type.default_model());
        let request_body = build_commit_request(self.provider_type, model_name, diff, options);
        let content = self
            .send_chat_completion(&request_body, Duration::from_secs(60))
            .await?;

        parse_commit_message(&content)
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
        let model_name = options.model.unwrap_or(self.provider_type.default_model());
        let request_body = build_text_request(
            self.provider_type,
            model_name,
            system_prompt,
            user_prompt,
            options,
        );
        let content = self
            .send_chat_completion(&request_body, Duration::from_secs(120))
            .await?;

        Ok(content.trim().to_string())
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

        let model_name = options.model.unwrap_or(self.provider_type.default_model());
        let mut request_body = build_text_request(
            self.provider_type,
            model_name,
            system_prompt,
            user_prompt,
            options,
        );
        request_body.stream = Some(true);

        let content = self
            .send_chat_completion_stream(
                &request_body,
                Duration::from_secs(120),
                chunk_tx,
                cancel_token,
            )
            .await?;

        Ok(content.trim().to_string())
    }
}

fn map_reasoning_effort(
    provider_type: AiProviderType,
    effort: Option<AiReasoningEffort>,
) -> Option<String> {
    let effort = effort?;
    let mapped = match provider_type {
        AiProviderType::Zai => match effort {
            AiReasoningEffort::None => return None,
            AiReasoningEffort::Minimal | AiReasoningEffort::Low => "low",
            AiReasoningEffort::Medium | AiReasoningEffort::High | AiReasoningEffort::Xhigh => {
                "high"
            }
            AiReasoningEffort::Max => "max",
        },
        AiProviderType::Deepseek => match effort {
            AiReasoningEffort::None => "none",
            AiReasoningEffort::Minimal | AiReasoningEffort::Low => "low",
            AiReasoningEffort::Medium | AiReasoningEffort::High | AiReasoningEffort::Xhigh => {
                "high"
            }
            AiReasoningEffort::Max => "max",
        },
        AiProviderType::OpenAi => match effort {
            AiReasoningEffort::None => "none",
            AiReasoningEffort::Minimal => "minimal",
            AiReasoningEffort::Low => "low",
            AiReasoningEffort::Medium => "medium",
            AiReasoningEffort::High => "high",
            AiReasoningEffort::Xhigh | AiReasoningEffort::Max => "xhigh",
        },
        _ => match effort {
            AiReasoningEffort::None => return None,
            AiReasoningEffort::Minimal | AiReasoningEffort::Low => "low",
            AiReasoningEffort::Medium => "medium",
            AiReasoningEffort::High | AiReasoningEffort::Xhigh | AiReasoningEffort::Max => "high",
        },
    };

    Some(mapped.to_string())
}

fn build_commit_request(
    provider_type: AiProviderType,
    model_name: &str,
    diff: &str,
    options: AiRequestOptions<'_>,
) -> ChatCompletionRequest {
    let reasoning_effort = map_reasoning_effort(provider_type, options.reasoning_effort);
    let default_max_tokens = if !matches!(
        options.reasoning_effort,
        None | Some(AiReasoningEffort::None)
    ) {
        2048
    } else {
        256
    };

    ChatCompletionRequest {
        model: model_name.to_string(),
        messages: vec![
            ChatMessage {
                role: "system".to_string(),
                content: "You are a helpful assistant that generates concise git commit messages. Follow conventional commit format.".to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: format!("{}{}", COMMIT_MESSAGE_PROMPT, diff),
            },
        ],
        max_tokens: options.max_tokens.unwrap_or(default_max_tokens),
        temperature: 0.3,
        reasoning_effort,
        stream: None,
    }
}

fn build_text_request(
    provider_type: AiProviderType,
    model_name: &str,
    system_prompt: &str,
    user_prompt: &str,
    options: AiRequestOptions<'_>,
) -> ChatCompletionRequest {
    ChatCompletionRequest {
        model: model_name.to_string(),
        messages: vec![
            ChatMessage {
                role: "system".to_string(),
                content: system_prompt.to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: user_prompt.to_string(),
            },
        ],
        max_tokens: options.max_tokens.unwrap_or(2048),
        temperature: 0.2,
        reasoning_effort: map_reasoning_effort(provider_type, options.reasoning_effort),
        stream: None,
    }
}

fn parse_openai_sse_data(data: &str, api_key: Option<&str>) -> Result<OpenAiSseEvent, String> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(OpenAiSseEvent::Ignore);
    }
    if trimmed == "[DONE]" {
        return Ok(OpenAiSseEvent::Done);
    }

    let chunk: ChatCompletionChunk = serde_json::from_str(trimmed).map_err(|e| {
        format!(
            "Failed to parse stream chunk: {}",
            redact_secrets(&e.to_string(), api_key)
        )
    })?;

    if let Some(error) = chunk.error {
        let message = error
            .message
            .as_deref()
            .map(|m| redact_secrets(m, api_key))
            .unwrap_or_else(|| "Unknown stream error".to_string());
        return Err(format!("Stream error: {}", message));
    }

    let delta = chunk
        .choices
        .as_ref()
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.delta.as_ref())
        .and_then(|delta| delta.content.as_deref());

    match delta {
        Some(text) if !text.is_empty() => Ok(OpenAiSseEvent::Delta(text.to_string())),
        _ => Ok(OpenAiSseEvent::Ignore),
    }
}

impl OpenAiCompatibleProvider {
    async fn send_chat_completion(
        &self,
        request_body: &ChatCompletionRequest,
        timeout: Duration,
    ) -> Result<String, String> {
        let mut request = self
            .client
            .post(self.chat_url())
            .json(request_body)
            .timeout(timeout);

        if let Some(key) = &self.api_key {
            request = request.header("Authorization", format!("Bearer {}", key));
        }

        let response = request.send().await.map_err(|e| {
            format!(
                "Failed to connect: {}",
                redact_secrets(&e.to_string(), self.api_key.as_deref())
            )
        })?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(sanitize_and_format_api_error(
                self.provider_type,
                status,
                &body,
                self.api_key.as_deref(),
            ));
        }

        let result: ChatCompletionResponse = response.json().await.map_err(|e| {
            format!(
                "Failed to parse response: {}",
                redact_secrets(&e.to_string(), self.api_key.as_deref())
            )
        })?;

        result
            .choices
            .first()
            .map(|c| c.message.content.clone())
            .ok_or_else(|| "No response from AI".to_string())
    }

    async fn send_chat_completion_stream(
        &self,
        request_body: &ChatCompletionRequest,
        timeout: Duration,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        let mut request = self
            .client
            .post(self.chat_url())
            .json(request_body)
            .timeout(timeout);

        if let Some(key) = &self.api_key {
            request = request.header("Authorization", format!("Bearer {}", key));
        }

        let response = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
            res = request.send() => res.map_err(|e| {
                format!(
                    "Failed to connect: {}",
                    redact_secrets(&e.to_string(), self.api_key.as_deref())
                )
            })?,
        };

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(sanitize_and_format_api_error(
                self.provider_type,
                status,
                &body,
                self.api_key.as_deref(),
            ));
        }

        let mut stream = response.bytes_stream();
        let mut parser = SseParser::new();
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

            let bytes = chunk_res.map_err(|e| {
                format!(
                    "Stream read error: {}",
                    redact_secrets(&e.to_string(), self.api_key.as_deref())
                )
            })?;

            for event in parser.push_bytes(&bytes) {
                match parse_openai_sse_data(&event.data, self.api_key.as_deref())? {
                    OpenAiSseEvent::Delta(text) => {
                        full_text.push_str(&text);
                        tokio::select! {
                            biased;
                            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                            _ = chunk_tx.send(text) => {}
                        }
                    }
                    OpenAiSseEvent::Done => {
                        done = true;
                        break;
                    }
                    OpenAiSseEvent::Ignore => {}
                }
            }
        }

        if !done {
            if let Some(event) = parser.finish() {
                if let OpenAiSseEvent::Delta(text) =
                    parse_openai_sse_data(&event.data, self.api_key.as_deref())?
                {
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
    fn test_parse_commit_message_simple() {
        let result = parse_commit_message("fix: resolve login issue").unwrap();
        assert_eq!(result.summary, "fix: resolve login issue");
        assert!(result.body.is_none());
    }

    #[test]
    fn test_parse_commit_message_with_code_blocks() {
        let text = "```\nfeat: add new feature\n```";
        let result = parse_commit_message(text).unwrap();
        assert_eq!(result.summary, "feat: add new feature");
    }

    #[test]
    fn test_parse_commit_message_with_body() {
        let text = "feat: add authentication\n\nImplements OAuth2 flow";
        let result = parse_commit_message(text).unwrap();
        assert_eq!(result.summary, "feat: add authentication");
        assert!(result.body.is_some());
    }

    #[test]
    fn test_sort_model_ids_per_provider() {
        let deepseek_models = ModelsResponse {
            data: vec![
                ModelInfo {
                    id: "deepseek-chat".to_string(),
                },
                ModelInfo {
                    id: "deepseek-v4-pro".to_string(),
                },
                ModelInfo {
                    id: "deepseek-reasoner".to_string(),
                },
                ModelInfo {
                    id: "deepseek-flash".to_string(),
                },
            ],
        };
        assert_eq!(
            OpenAiCompatibleProvider::sort_model_ids(AiProviderType::Deepseek, deepseek_models),
            vec![
                "deepseek-flash",
                "deepseek-v4-pro",
                "deepseek-chat",
                "deepseek-reasoner"
            ]
        );

        let zai_models = ModelsResponse {
            data: vec![
                ModelInfo {
                    id: "cogview-3".to_string(),
                },
                ModelInfo {
                    id: "glm-5.3-flash".to_string(),
                },
                ModelInfo {
                    id: "glm-4-plus".to_string(),
                },
            ],
        };
        assert_eq!(
            OpenAiCompatibleProvider::sort_model_ids(AiProviderType::Zai, zai_models),
            vec!["glm-4-plus", "glm-5.3-flash", "cogview-3"]
        );

        let openai_models = ModelsResponse {
            data: vec![
                ModelInfo {
                    id: "o1-mini".to_string(),
                },
                ModelInfo {
                    id: "gpt-4o".to_string(),
                },
                ModelInfo {
                    id: "gpt-3.5-turbo".to_string(),
                },
            ],
        };
        assert_eq!(
            OpenAiCompatibleProvider::sort_model_ids(AiProviderType::OpenAi, openai_models),
            vec!["gpt-3.5-turbo", "gpt-4o", "o1-mini"]
        );
    }

    #[test]
    fn test_sanitize_api_error_redacts_secrets_and_classifies_statuses() {
        let secret = "sk-deepseek-super-secret-123";
        let body_401 = format!(
            r#"{{"error":{{"message":"Invalid token: {} with header Authorization: Bearer other-secret-456"}}}}"#,
            secret
        );
        let msg_401 = sanitize_and_format_api_error(
            AiProviderType::Deepseek,
            reqwest::StatusCode::UNAUTHORIZED,
            &body_401,
            Some(secret),
        );
        assert!(msg_401.contains("Authentication failed"));
        assert!(msg_401.contains("401"));
        assert!(!msg_401.contains(secret));
        assert!(!msg_401.contains("other-secret-456"));
        assert!(msg_401.contains("[REDACTED]"));

        let zai_401 = sanitize_and_format_api_error(
            AiProviderType::Zai,
            reqwest::StatusCode::UNAUTHORIZED,
            r#"{"error":{"message":"Authentication failed"}}"#,
            Some("zai-secret"),
        );
        assert!(zai_401.contains("billing mode"));

        let msg_402 = sanitize_and_format_api_error(
            AiProviderType::Deepseek,
            reqwest::StatusCode::PAYMENT_REQUIRED,
            r#"{"error":{"message":"Insufficient Balance"}}"#,
            Some(secret),
        );
        assert!(msg_402.contains("Insufficient balance"));
        assert!(msg_402.contains("402"));
        assert!(!msg_402.contains(secret));

        let msg_429 = sanitize_and_format_api_error(
            AiProviderType::Zai,
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            r#"{"error":{"message":"Quota exceeded for Bearer secret-in-429"}}"#,
            Some(secret),
        );
        assert!(msg_429.contains("Quota or rate limit exceeded"));
        assert!(msg_429.contains("429"));
        assert!(!msg_429.contains("secret-in-429"));
        assert!(msg_429.contains("[REDACTED]"));
    }

    #[test]
    fn test_sanitize_api_error_redacts_key_crossing_truncation_boundary() {
        let secret = "sk-deepseek-boundary-secret-987654321";
        let prefix = "x".repeat(290);
        let body = format!(
            r#"{{"error":{{"message":"{}{} trailing text"}}}}"#,
            prefix, secret
        );
        let msg = sanitize_and_format_api_error(
            AiProviderType::Deepseek,
            reqwest::StatusCode::UNAUTHORIZED,
            &body,
            Some(secret),
        );
        assert!(!msg.contains("sk-deepseek"));
        assert!(!msg.contains("boundary-secret"));
        assert!(msg.contains("[REDACTED]"));
    }

    async fn spawn_mock_http_server(
        responses: Vec<(&'static str, String)>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (format!("http://{}", addr), handle)
    }

    #[tokio::test]
    async fn test_connection_propagates_sanitized_error_and_updates_cache() {
        let secret = "sk-test-leak-check-999";
        let (endpoint, handle) = spawn_mock_http_server(vec![(
            "402 Payment Required",
            format!(
                r#"{{"error":{{"message":"Insufficient balance for key {} / Bearer bearer-leak-111"}}}}"#,
                secret
            ),
        )])
        .await;

        let provider = OpenAiCompatibleProvider::new(
            AiProviderType::Deepseek,
            "DeepSeek".to_string(),
            endpoint,
            Some(secret.to_string()),
        );

        let err = provider.test_connection().await.unwrap_err();
        assert!(err.contains("Insufficient balance"));
        assert!(err.contains("402"));
        assert!(!err.contains(secret));
        assert!(!err.contains("bearer-leak-111"));
        assert!(err.contains("[REDACTED]"));
        assert_eq!(provider.cached_probe().await, Some((false, Vec::new())));

        handle.await.unwrap();
    }

    #[tokio::test]
    async fn test_connection_without_api_key_returns_false_and_updates_cache() {
        let provider = OpenAiCompatibleProvider::new(
            AiProviderType::Zai,
            "Z.AI".to_string(),
            "http://127.0.0.1:1".to_string(),
            None,
        );

        assert!(!provider.test_connection().await.unwrap());
        assert_eq!(provider.cached_probe().await, Some((false, Vec::new())));
    }

    #[tokio::test]
    async fn test_models_and_chat_against_mock_server() {
        let secret = "zai-key-123";
        let (endpoint, handle) = spawn_mock_http_server(vec![
            (
                "200 OK",
                r#"{"data":[{"id":"other-model"},{"id":"glm-5.3-flash"}]}"#.to_string(),
            ),
            (
                "200 OK",
                r#"{"choices":[{"message":{"content":"feat: support zai"}}]}"#.to_string(),
            ),
            (
                "429 Too Many Requests",
                format!(
                    r#"{{"error":{{"message":"Rate limit hit for {}"}}}}"#,
                    secret
                ),
            ),
        ])
        .await;

        let provider = OpenAiCompatibleProvider::new(
            AiProviderType::Zai,
            "Z.AI".to_string(),
            endpoint,
            Some(secret.to_string()),
        );

        let models = provider.list_models().await.unwrap();
        assert_eq!(models, vec!["glm-5.3-flash", "other-model"]);

        let commit = provider
            .generate_commit_message("diff --git a/a b/a", None)
            .await
            .unwrap();
        assert_eq!(commit.summary, "feat: support zai");

        let chat_err = provider
            .generate_text("sys", "user", Some("glm-5.3-flash"), Some(64))
            .await
            .unwrap_err();
        assert!(chat_err.contains("429"));
        assert!(!chat_err.contains(secret));
        assert!(chat_err.contains("[REDACTED]"));

        handle.await.unwrap();
    }

    #[test]
    fn test_request_serialization_reasoning_effort_and_max_tokens() {
        let req_none = build_commit_request(
            AiProviderType::OpenAi,
            "gpt-5",
            "diff",
            AiRequestOptions::default(),
        );
        let json_none = serde_json::to_value(&req_none).unwrap();
        assert!(json_none.get("reasoning_effort").is_none());
        assert_eq!(json_none["max_tokens"], 256);

        for (provider, expected_none) in [
            (AiProviderType::OpenAi, Some("none")),
            (AiProviderType::Deepseek, Some("none")),
            (AiProviderType::Zai, None),
            (AiProviderType::LmStudio, None),
        ] {
            let req_disabled = build_commit_request(
                provider,
                "model",
                "diff",
                AiRequestOptions {
                    reasoning_effort: Some(AiReasoningEffort::None),
                    ..Default::default()
                },
            );
            let json_disabled = serde_json::to_value(&req_disabled).unwrap();
            assert_eq!(
                json_disabled
                    .get("reasoning_effort")
                    .and_then(|v| v.as_str()),
                expected_none
            );
            assert_eq!(json_disabled["max_tokens"], 256);
        }

        for (provider, cases) in [
            (
                AiProviderType::OpenAi,
                [
                    (AiReasoningEffort::Minimal, "minimal"),
                    (AiReasoningEffort::Low, "low"),
                    (AiReasoningEffort::Medium, "medium"),
                    (AiReasoningEffort::High, "high"),
                    (AiReasoningEffort::Xhigh, "xhigh"),
                    (AiReasoningEffort::Max, "xhigh"),
                ],
            ),
            (
                AiProviderType::Zai,
                [
                    (AiReasoningEffort::Minimal, "low"),
                    (AiReasoningEffort::Low, "low"),
                    (AiReasoningEffort::Medium, "high"),
                    (AiReasoningEffort::High, "high"),
                    (AiReasoningEffort::Xhigh, "high"),
                    (AiReasoningEffort::Max, "max"),
                ],
            ),
            (
                AiProviderType::Deepseek,
                [
                    (AiReasoningEffort::Minimal, "low"),
                    (AiReasoningEffort::Low, "low"),
                    (AiReasoningEffort::Medium, "high"),
                    (AiReasoningEffort::High, "high"),
                    (AiReasoningEffort::Xhigh, "high"),
                    (AiReasoningEffort::Max, "max"),
                ],
            ),
            (
                AiProviderType::LmStudio,
                [
                    (AiReasoningEffort::Minimal, "low"),
                    (AiReasoningEffort::Low, "low"),
                    (AiReasoningEffort::Medium, "medium"),
                    (AiReasoningEffort::High, "high"),
                    (AiReasoningEffort::Xhigh, "high"),
                    (AiReasoningEffort::Max, "high"),
                ],
            ),
        ] {
            for (effort, expected) in cases {
                let req = build_commit_request(
                    provider,
                    "model",
                    "diff",
                    AiRequestOptions {
                        reasoning_effort: Some(effort),
                        ..Default::default()
                    },
                );
                let json = serde_json::to_value(&req).unwrap();
                assert_eq!(json["reasoning_effort"], expected);
                assert_eq!(json["max_tokens"], 2048);
            }
        }

        let text_req = build_text_request(
            AiProviderType::OpenAi,
            "gpt-5",
            "sys",
            "usr",
            AiRequestOptions {
                reasoning_effort: Some(AiReasoningEffort::Xhigh),
                max_tokens: Some(512),
                ..Default::default()
            },
        );
        let text_json = serde_json::to_value(&text_req).unwrap();
        assert_eq!(text_json["reasoning_effort"], "xhigh");
        assert_eq!(text_json["max_tokens"], 512);
        assert!(text_json.get("stream").is_none());
    }

    #[test]
    fn test_openai_sse_parsing_deltas_and_done() {
        let mut parser = SseParser::new();
        let raw = concat!(
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"world\"}}]}\n\n",
            "data: [DONE]\n\n"
        );
        let events = parser.push_bytes(raw.as_bytes());
        assert_eq!(events.len(), 4);
        assert_eq!(
            parse_openai_sse_data(&events[0].data, None).unwrap(),
            OpenAiSseEvent::Ignore
        );
        assert_eq!(
            parse_openai_sse_data(&events[1].data, None).unwrap(),
            OpenAiSseEvent::Delta("Hello ".to_string())
        );
        assert_eq!(
            parse_openai_sse_data(&events[2].data, None).unwrap(),
            OpenAiSseEvent::Delta("world".to_string())
        );
        assert_eq!(
            parse_openai_sse_data(&events[3].data, None).unwrap(),
            OpenAiSseEvent::Done
        );
    }

    #[test]
    fn test_openai_sse_mid_stream_error_and_malformed_json() {
        let err = parse_openai_sse_data(
            r#"{"error":{"message":"rate limit exceeded for sk-secret"}}"#,
            Some("sk-secret"),
        )
        .unwrap_err();
        assert!(err.contains("rate limit exceeded"));
        assert!(!err.contains("sk-secret"));
        assert!(err.contains("[REDACTED]"));

        let malformed = parse_openai_sse_data("{not-json", None).unwrap_err();
        assert!(malformed.contains("Failed to parse stream chunk"));
    }

    #[tokio::test]
    async fn test_openai_stream_pre_cancelled_returns_cancelled_error() {
        let provider = OpenAiCompatibleProvider::new(
            AiProviderType::OpenAi,
            "OpenAI".to_string(),
            "http://127.0.0.1:1".to_string(),
            Some("test-key".to_string()),
        );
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
