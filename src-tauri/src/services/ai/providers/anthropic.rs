//! Anthropic Claude AI provider

use crate::services::ai::providers::stream_parser::{SseEvent, SseParser};
use crate::services::ai::{
    AiProvider, AiProviderType, AiReasoningEffort, AiRequestOptions, GeneratedCommitMessage,
    AI_CANCELLED_ERROR, COMMIT_MESSAGE_PROMPT,
};
use crate::services::cancellation::CancellationToken;
use async_trait::async_trait;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::sync::mpsc;

const ANTHROPIC_VERSION: &str = "2023-06-01";

/// Anthropic messages API request
#[derive(Serialize)]
struct MessagesRequest {
    model: String,
    max_tokens: u32,
    messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_config: Option<OutputConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
}

/// Output configuration for Anthropic effort control
#[derive(Serialize)]
struct OutputConfig {
    effort: String,
}

/// Message in the conversation
#[derive(Serialize)]
struct Message {
    role: String,
    content: String,
}

/// Anthropic messages API response
#[derive(Deserialize)]
struct MessagesResponse {
    content: Vec<ContentBlock>,
}

/// Content block in response
#[derive(Deserialize)]
struct ContentBlock {
    text: Option<String>,
}

/// Anthropic streaming SSE event payload
#[derive(Deserialize)]
struct AnthropicStreamPayload {
    #[serde(rename = "type")]
    event_type: Option<String>,
    delta: Option<AnthropicStreamDelta>,
    error: Option<AnthropicStreamError>,
}

/// Delta object in a `content_block_delta` SSE event
#[derive(Deserialize)]
struct AnthropicStreamDelta {
    #[serde(rename = "type")]
    delta_type: Option<String>,
    text: Option<String>,
}

/// Error object in an `error` SSE event
#[derive(Deserialize)]
struct AnthropicStreamError {
    #[serde(rename = "type")]
    error_type: Option<String>,
    message: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum AnthropicSseAction {
    Delta(String),
    Stop,
    Ignore,
}

/// Available Anthropic models
const ANTHROPIC_MODELS: &[&str] = &[
    "claude-sonnet-5.5",
    "claude-opus-5.5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
];

/// Anthropic Claude provider implementation
pub struct AnthropicProvider {
    endpoint: String,
    api_key: Option<String>,
    client: reqwest::Client,
}

impl AnthropicProvider {
    /// Create a new Anthropic provider
    pub fn new(endpoint: String, api_key: Option<String>) -> Self {
        Self {
            endpoint,
            api_key,
            client: crate::services::provider_http::shared_streaming_client(),
        }
    }

    /// Build the messages endpoint URL
    fn messages_url(&self) -> String {
        format!("{}/v1/messages", self.endpoint.trim_end_matches('/'))
    }
}

#[async_trait]
impl AiProvider for AnthropicProvider {
    fn provider_type(&self) -> AiProviderType {
        AiProviderType::Anthropic
    }

    fn name(&self) -> &str {
        "Anthropic Claude"
    }

    async fn is_available(&self) -> bool {
        // Anthropic requires an API key
        self.api_key.is_some()
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        // Anthropic doesn't have a models list endpoint, return static list
        Ok(ANTHROPIC_MODELS.iter().map(|s| s.to_string()).collect())
    }

    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        Some((
            self.api_key.is_some(),
            ANTHROPIC_MODELS.iter().map(|s| s.to_string()).collect(),
        ))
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
        let api_key = self
            .api_key
            .as_ref()
            .ok_or("Anthropic API key not configured")?;

        let model_name = options
            .model
            .unwrap_or(AiProviderType::Anthropic.default_model());
        let request_body = build_commit_request(model_name, diff, options);
        let content = self
            .send_messages_request(api_key, &request_body, Duration::from_secs(60))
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
        let api_key = self
            .api_key
            .as_ref()
            .ok_or("Anthropic API key not configured")?;

        let model_name = options
            .model
            .unwrap_or(AiProviderType::Anthropic.default_model());
        let request_body = build_text_request(model_name, system_prompt, user_prompt, options);
        let content = self
            .send_messages_request(api_key, &request_body, Duration::from_secs(120))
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

        let api_key = self
            .api_key
            .as_ref()
            .ok_or("Anthropic API key not configured")?;

        let model_name = options
            .model
            .unwrap_or(AiProviderType::Anthropic.default_model());
        let mut request_body = build_text_request(model_name, system_prompt, user_prompt, options);
        request_body.stream = Some(true);

        let content = self
            .send_messages_stream(
                api_key,
                &request_body,
                Duration::from_secs(120),
                chunk_tx,
                cancel_token,
            )
            .await?;

        Ok(content.trim().to_string())
    }
}

fn map_output_config(effort: Option<AiReasoningEffort>) -> Option<OutputConfig> {
    let mapped = match effort {
        None | Some(AiReasoningEffort::None) => return None,
        Some(AiReasoningEffort::Minimal | AiReasoningEffort::Low) => "low",
        Some(AiReasoningEffort::Medium) => "medium",
        Some(AiReasoningEffort::High) => "high",
        Some(AiReasoningEffort::Xhigh) => "xhigh",
        Some(AiReasoningEffort::Max) => "max",
    };

    Some(OutputConfig {
        effort: mapped.to_string(),
    })
}

fn build_commit_request(
    model_name: &str,
    diff: &str,
    options: AiRequestOptions<'_>,
) -> MessagesRequest {
    let output_config = map_output_config(options.reasoning_effort);
    let default_max_tokens = if output_config.is_some() { 2048 } else { 256 };

    MessagesRequest {
        model: model_name.to_string(),
        max_tokens: options.max_tokens.unwrap_or(default_max_tokens),
        messages: vec![Message {
            role: "user".to_string(),
            content: format!("{}{}", COMMIT_MESSAGE_PROMPT, diff),
        }],
        system: None,
        output_config,
        stream: None,
    }
}

fn build_text_request(
    model_name: &str,
    system_prompt: &str,
    user_prompt: &str,
    options: AiRequestOptions<'_>,
) -> MessagesRequest {
    MessagesRequest {
        model: model_name.to_string(),
        max_tokens: options.max_tokens.unwrap_or(2048),
        messages: vec![Message {
            role: "user".to_string(),
            content: user_prompt.to_string(),
        }],
        system: Some(system_prompt.to_string()),
        output_config: map_output_config(options.reasoning_effort),
        stream: None,
    }
}

fn parse_anthropic_sse_event(event: &SseEvent) -> Result<AnthropicSseAction, String> {
    let trimmed = event.data.trim();
    if trimmed.is_empty() {
        if event.event.as_deref() == Some("message_stop") {
            return Ok(AnthropicSseAction::Stop);
        }
        return Ok(AnthropicSseAction::Ignore);
    }

    let payload: AnthropicStreamPayload = serde_json::from_str(trimmed)
        .map_err(|e| format!("Failed to parse Anthropic stream event: {}", e))?;

    let event_type = event
        .event
        .as_deref()
        .or(payload.event_type.as_deref())
        .unwrap_or("");

    match event_type {
        "error" => {
            let detail = payload
                .error
                .as_ref()
                .and_then(|err| match (&err.error_type, &err.message) {
                    (Some(kind), Some(msg)) => Some(format!("{}: {}", kind, msg)),
                    (None, Some(msg)) => Some(msg.clone()),
                    (Some(kind), None) => Some(kind.clone()),
                    (None, None) => None,
                })
                .unwrap_or_else(|| "Unknown error".to_string());
            Err(format!("Anthropic stream error: {}", detail))
        }
        "message_stop" => Ok(AnthropicSseAction::Stop),
        "content_block_delta" => {
            if let Some(delta) = payload.delta {
                if delta.delta_type.as_deref() == Some("text_delta") {
                    if let Some(text) = delta.text {
                        if !text.is_empty() {
                            return Ok(AnthropicSseAction::Delta(text));
                        }
                    }
                }
            }
            Ok(AnthropicSseAction::Ignore)
        }
        _ => Ok(AnthropicSseAction::Ignore),
    }
}

impl AnthropicProvider {
    async fn send_messages_request(
        &self,
        api_key: &str,
        request_body: &MessagesRequest,
        timeout: Duration,
    ) -> Result<String, String> {
        let response = self
            .client
            .post(self.messages_url())
            .header("x-api-key", api_key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("content-type", "application/json")
            .json(request_body)
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| format!("Failed to connect to Anthropic: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Anthropic API error ({}): {}", status, body));
        }

        let result: MessagesResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Anthropic response: {}", e))?;

        result
            .content
            .first()
            .and_then(|c| c.text.clone())
            .ok_or_else(|| "No response from Claude".to_string())
    }

    async fn send_messages_stream(
        &self,
        api_key: &str,
        request_body: &MessagesRequest,
        timeout: Duration,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        let request = self
            .client
            .post(self.messages_url())
            .header("x-api-key", api_key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("content-type", "application/json")
            .json(request_body)
            .timeout(timeout);

        let response = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
            res = request.send() => res.map_err(|e| format!("Failed to connect to Anthropic: {}", e))?,
        };

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Anthropic API error ({}): {}", status, body));
        }

        let mut stream = response.bytes_stream();
        let mut parser = SseParser::new();
        let mut full_text = String::new();
        let mut stopped = false;

        while !stopped {
            let next_chunk = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                item = stream.next() => item,
            };

            let Some(chunk_res) = next_chunk else {
                break;
            };

            let bytes = chunk_res.map_err(|e| format!("Anthropic stream read error: {}", e))?;

            for event in parser.push_bytes(&bytes) {
                match parse_anthropic_sse_event(&event)? {
                    AnthropicSseAction::Delta(text) => {
                        full_text.push_str(&text);
                        tokio::select! {
                            biased;
                            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                            _ = chunk_tx.send(text) => {}
                        }
                    }
                    AnthropicSseAction::Stop => {
                        stopped = true;
                        break;
                    }
                    AnthropicSseAction::Ignore => {}
                }
            }
        }

        if !stopped {
            if let Some(event) = parser.finish() {
                if let AnthropicSseAction::Delta(text) = parse_anthropic_sse_event(&event)? {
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
    fn test_anthropic_models() {
        assert!(ANTHROPIC_MODELS.contains(&"claude-sonnet-5.5"));
        assert!(ANTHROPIC_MODELS.contains(&"claude-opus-5.5"));
        // Guard against regressions to retired model ids that 404 at the API.
        assert!(!ANTHROPIC_MODELS.contains(&"claude-sonnet-4-20250514"));
    }

    #[test]
    fn test_default_model_is_current() {
        // The default must be a non-retired id, since there is no model-selection UI.
        assert_eq!(
            AiProviderType::Anthropic.default_model(),
            "claude-haiku-5-5"
        );
    }

    #[test]
    fn test_parse_commit_message() {
        let result = parse_commit_message("fix: correct typo in readme").unwrap();
        assert_eq!(result.summary, "fix: correct typo in readme");
        assert!(result.body.is_none());
    }

    #[test]
    fn test_request_serialization_output_config_and_max_tokens() {
        let req_none =
            build_commit_request("claude-sonnet-5.5", "diff", AiRequestOptions::default());
        let json_none = serde_json::to_value(&req_none).unwrap();
        assert!(json_none.get("output_config").is_none());
        assert_eq!(json_none["max_tokens"], 256);

        let req_disabled = build_commit_request(
            "claude-sonnet-5.5",
            "diff",
            AiRequestOptions {
                reasoning_effort: Some(AiReasoningEffort::None),
                ..Default::default()
            },
        );
        let json_disabled = serde_json::to_value(&req_disabled).unwrap();
        assert!(json_disabled.get("output_config").is_none());
        assert_eq!(json_disabled["max_tokens"], 256);

        for (effort, expected) in [
            (AiReasoningEffort::Minimal, "low"),
            (AiReasoningEffort::Low, "low"),
            (AiReasoningEffort::Medium, "medium"),
            (AiReasoningEffort::High, "high"),
            (AiReasoningEffort::Xhigh, "xhigh"),
            (AiReasoningEffort::Max, "max"),
        ] {
            let req = build_commit_request(
                "claude-sonnet-5.5",
                "diff",
                AiRequestOptions {
                    reasoning_effort: Some(effort),
                    ..Default::default()
                },
            );
            let json = serde_json::to_value(&req).unwrap();
            assert_eq!(json["output_config"]["effort"], expected);
            assert_eq!(json["max_tokens"], 2048);
        }

        let text_req = build_text_request(
            "claude-sonnet-5.5",
            "sys",
            "usr",
            AiRequestOptions {
                reasoning_effort: Some(AiReasoningEffort::Max),
                max_tokens: Some(1024),
                ..Default::default()
            },
        );
        let text_json = serde_json::to_value(&text_req).unwrap();
        assert_eq!(text_json["output_config"]["effort"], "max");
        assert_eq!(text_json["max_tokens"], 1024);
        assert!(text_json.get("stream").is_none());
    }

    #[test]
    fn test_anthropic_sse_text_delta_and_stop() {
        let mut parser = SseParser::new();
        let raw = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"...\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello \"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Claude\"}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
        );
        let events = parser.push_bytes(raw.as_bytes());
        assert_eq!(events.len(), 5);
        assert_eq!(
            parse_anthropic_sse_event(&events[0]).unwrap(),
            AnthropicSseAction::Ignore
        );
        assert_eq!(
            parse_anthropic_sse_event(&events[1]).unwrap(),
            AnthropicSseAction::Ignore
        );
        assert_eq!(
            parse_anthropic_sse_event(&events[2]).unwrap(),
            AnthropicSseAction::Delta("Hello ".to_string())
        );
        assert_eq!(
            parse_anthropic_sse_event(&events[3]).unwrap(),
            AnthropicSseAction::Delta("Claude".to_string())
        );
        assert_eq!(
            parse_anthropic_sse_event(&events[4]).unwrap(),
            AnthropicSseAction::Stop
        );
    }

    #[test]
    fn test_anthropic_sse_error_and_malformed_json() {
        let err_event = SseEvent {
            event: Some("error".to_string()),
            data: r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#
                .to_string(),
        };
        let err = parse_anthropic_sse_event(&err_event).unwrap_err();
        assert!(err.contains("overloaded_error"));
        assert!(err.contains("Overloaded"));

        let bad_event = SseEvent {
            event: Some("content_block_delta".to_string()),
            data: "{invalid".to_string(),
        };
        let bad_err = parse_anthropic_sse_event(&bad_event).unwrap_err();
        assert!(bad_err.contains("Failed to parse Anthropic stream event"));
    }

    #[tokio::test]
    async fn test_anthropic_stream_pre_cancelled_returns_cancelled_error() {
        let provider = AnthropicProvider::new(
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
