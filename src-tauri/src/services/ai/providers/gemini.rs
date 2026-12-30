//! Google Gemini AI provider

use crate::services::ai::providers::stream_parser::SseParser;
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

/// Gemini generateContent request
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateContentRequest {
    contents: Vec<Content>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_instruction: Option<Content>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generation_config: Option<GenerationConfig>,
}

/// Content block
#[derive(Serialize)]
struct Content {
    parts: Vec<Part>,
}

/// Part within request content
#[derive(Serialize)]
struct Part {
    text: String,
}

/// Part within response candidate content (supports thought parts and parts without text, e.g. thoughtSignature)
#[derive(Deserialize)]
struct ResponsePart {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    thought: bool,
}

/// Generation configuration
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerationConfig {
    max_output_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_config: Option<ThinkingConfig>,
}

/// Thinking configuration for Gemini models
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThinkingConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_budget: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_level: Option<String>,
}

/// Gemini generateContent response
#[derive(Deserialize)]
struct GenerateContentResponse {
    candidates: Option<Vec<Candidate>>,
    error: Option<GeminiErrorPayload>,
}

/// Error payload delivered inside a Gemini response/chunk
#[derive(Deserialize)]
struct GeminiErrorPayload {
    message: Option<String>,
}

/// Candidate in response
#[derive(Deserialize)]
struct Candidate {
    content: Option<CandidateContent>,
}

/// Content within a candidate
#[derive(Deserialize)]
struct CandidateContent {
    parts: Option<Vec<ResponsePart>>,
}

/// Available Gemini models
const GEMINI_MODELS: &[&str] = &[
    "gemini-4-hydrogen",
    "gemini-4-hydrogen-lite",
    "gemini-1.5-pro",
    "gemini-1.5-flash",
];

/// Google Gemini provider implementation
pub struct GeminiProvider {
    endpoint: String,
    api_key: Option<String>,
    client: reqwest::Client,
}

impl GeminiProvider {
    /// Create a new Gemini provider
    pub fn new(endpoint: String, api_key: Option<String>) -> Self {
        Self {
            endpoint,
            api_key,
            client: crate::services::provider_http::shared_streaming_client(),
        }
    }

    /// Build the generateContent endpoint URL for a given model.
    /// Enforces HTTPS to prevent cleartext transmission of the API key.
    fn generate_url(&self, model: &str) -> String {
        let base = self.endpoint.trim_end_matches('/');
        // Enforce HTTPS to protect API key in query parameter
        let base = if base.starts_with("http://") {
            base.replacen("http://", "https://", 1)
        } else {
            base.to_string()
        };
        format!("{}/v1beta/models/{}:generateContent", base, model)
    }

    /// Build a POST request for a given model, attaching the API key
    /// as a query parameter over HTTPS only.
    fn build_request(&self, model: &str) -> reqwest::RequestBuilder {
        let url = self.generate_url(model);
        let key = self.api_key.as_deref().unwrap_or("");
        self.client
            .post(url)
            .query(&[("key", key)])
            .header("content-type", "application/json")
    }

    /// Build the streamGenerateContent endpoint URL for a given model.
    /// Enforces HTTPS to prevent cleartext transmission of the API key.
    fn stream_generate_url(&self, model: &str) -> String {
        let base = self.endpoint.trim_end_matches('/');
        let base = if base.starts_with("http://") {
            base.replacen("http://", "https://", 1)
        } else {
            base.to_string()
        };
        format!("{}/v1beta/models/{}:streamGenerateContent", base, model)
    }

    /// Build a streaming POST request (`streamGenerateContent?alt=sse`),
    /// attaching the API key as a query parameter over HTTPS only.
    fn build_stream_request(&self, model: &str) -> reqwest::RequestBuilder {
        let url = self.stream_generate_url(model);
        let key = self.api_key.as_deref().unwrap_or("");
        self.client
            .post(url)
            .query(&[("alt", "sse"), ("key", key)])
            .header("content-type", "application/json")
    }
}

#[async_trait]
impl AiProvider for GeminiProvider {
    fn provider_type(&self) -> AiProviderType {
        AiProviderType::GoogleGemini
    }

    fn name(&self) -> &str {
        "Google Gemini"
    }

    async fn is_available(&self) -> bool {
        self.api_key.is_some()
    }

    async fn list_models(&self) -> Result<Vec<String>, String> {
        Ok(GEMINI_MODELS.iter().map(|s| s.to_string()).collect())
    }

    async fn cached_probe(&self) -> Option<(bool, Vec<String>)> {
        Some((
            self.api_key.is_some(),
            GEMINI_MODELS.iter().map(|s| s.to_string()).collect(),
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
        let model_name = options
            .model
            .unwrap_or(AiProviderType::GoogleGemini.default_model());
        let request_body = build_commit_request(diff, options);
        let content = self
            .send_generate_content(model_name, &request_body, Duration::from_secs(60))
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
        let model_name = options
            .model
            .unwrap_or(AiProviderType::GoogleGemini.default_model());
        let request_body = build_text_request(system_prompt, user_prompt, options);
        let content = self
            .send_generate_content(model_name, &request_body, Duration::from_secs(120))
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

        let model_name = options
            .model
            .unwrap_or(AiProviderType::GoogleGemini.default_model());
        let request_body = build_text_request(system_prompt, user_prompt, options);
        let content = self
            .send_generate_content_stream(
                model_name,
                &request_body,
                Duration::from_secs(120),
                chunk_tx,
                cancel_token,
            )
            .await?;

        Ok(content.trim().to_string())
    }
}

fn has_active_reasoning_effort(effort: Option<AiReasoningEffort>) -> bool {
    !matches!(effort, None | Some(AiReasoningEffort::None))
}

fn map_thinking_config(effort: Option<AiReasoningEffort>) -> Option<ThinkingConfig> {
    let effort = effort?;
    match effort {
        AiReasoningEffort::None => Some(ThinkingConfig {
            thinking_budget: Some(0),
            thinking_level: None,
        }),
        AiReasoningEffort::Minimal => Some(ThinkingConfig {
            thinking_budget: None,
            thinking_level: Some("MINIMAL".to_string()),
        }),
        AiReasoningEffort::Low => Some(ThinkingConfig {
            thinking_budget: None,
            thinking_level: Some("LOW".to_string()),
        }),
        AiReasoningEffort::Medium => Some(ThinkingConfig {
            thinking_budget: None,
            thinking_level: Some("MEDIUM".to_string()),
        }),
        AiReasoningEffort::High => Some(ThinkingConfig {
            thinking_budget: None,
            thinking_level: Some("HIGH".to_string()),
        }),
        AiReasoningEffort::Xhigh | AiReasoningEffort::Max => Some(ThinkingConfig {
            thinking_budget: None,
            thinking_level: Some("XHIGH".to_string()),
        }),
    }
}

fn build_commit_request(diff: &str, options: AiRequestOptions<'_>) -> GenerateContentRequest {
    let default_max_tokens = if has_active_reasoning_effort(options.reasoning_effort) {
        2048
    } else {
        256
    };

    GenerateContentRequest {
        contents: vec![Content {
            parts: vec![Part {
                text: format!("{}{}", COMMIT_MESSAGE_PROMPT, diff),
            }],
        }],
        system_instruction: None,
        generation_config: Some(GenerationConfig {
            max_output_tokens: options.max_tokens.unwrap_or(default_max_tokens),
            temperature: None,
            thinking_config: map_thinking_config(options.reasoning_effort),
        }),
    }
}

fn build_text_request(
    system_prompt: &str,
    user_prompt: &str,
    options: AiRequestOptions<'_>,
) -> GenerateContentRequest {
    GenerateContentRequest {
        contents: vec![Content {
            parts: vec![Part {
                text: user_prompt.to_string(),
            }],
        }],
        system_instruction: Some(Content {
            parts: vec![Part {
                text: system_prompt.to_string(),
            }],
        }),
        generation_config: Some(GenerationConfig {
            max_output_tokens: options.max_tokens.unwrap_or(2048),
            temperature: None,
            thinking_config: map_thinking_config(options.reasoning_effort),
        }),
    }
}

fn extract_response_text(response: &GenerateContentResponse) -> Option<String> {
    let parts = response
        .candidates
        .as_ref()?
        .first()?
        .content
        .as_ref()?
        .parts
        .as_ref()?;

    let combined: String = parts
        .iter()
        .filter(|part| !part.thought && part.text.is_some())
        .filter_map(|part| part.text.as_deref())
        .collect();

    if combined.is_empty() {
        None
    } else {
        Some(combined)
    }
}

fn parse_gemini_sse_data(data: &str) -> Result<Option<String>, String> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let response: GenerateContentResponse = serde_json::from_str(trimmed)
        .map_err(|e| format!("Failed to parse Gemini stream chunk: {}", e))?;

    if let Some(error) = response.error {
        let detail = error
            .message
            .unwrap_or_else(|| "Unknown stream error".to_string());
        return Err(format!("Gemini stream error: {}", detail));
    }

    Ok(extract_response_text(&response))
}

impl GeminiProvider {
    async fn send_generate_content(
        &self,
        model_name: &str,
        request_body: &GenerateContentRequest,
        timeout: Duration,
    ) -> Result<String, String> {
        let response = self
            .build_request(model_name)
            .json(request_body)
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| format!("Failed to connect to Gemini: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Gemini API error ({}): {}", status, body));
        }

        let result: GenerateContentResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Gemini response: {}", e))?;

        if let Some(error) = result.error {
            let detail = error.message.unwrap_or_else(|| "Unknown error".to_string());
            return Err(format!("Gemini API error: {}", detail));
        }

        extract_response_text(&result).ok_or_else(|| "No response from Gemini".to_string())
    }

    async fn send_generate_content_stream(
        &self,
        model_name: &str,
        request_body: &GenerateContentRequest,
        timeout: Duration,
        chunk_tx: mpsc::Sender<String>,
        cancel_token: CancellationToken,
    ) -> Result<String, String> {
        let request = self
            .build_stream_request(model_name)
            .json(request_body)
            .timeout(timeout);

        let response = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
            res = request.send() => res.map_err(|e| format!("Failed to connect to Gemini: {}", e))?,
        };

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("Gemini API error ({}): {}", status, body));
        }

        let mut stream = response.bytes_stream();
        let mut parser = SseParser::new();
        let mut full_text = String::new();

        loop {
            let next_chunk = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                item = stream.next() => item,
            };

            let Some(chunk_res) = next_chunk else {
                break;
            };

            let bytes = chunk_res.map_err(|e| format!("Gemini stream read error: {}", e))?;

            for event in parser.push_bytes(&bytes) {
                if let Some(text) = parse_gemini_sse_data(&event.data)? {
                    full_text.push_str(&text);
                    tokio::select! {
                        biased;
                        _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                        _ = chunk_tx.send(text) => {}
                    }
                }
            }
        }

        if let Some(event) = parser.finish() {
            if let Some(text) = parse_gemini_sse_data(&event.data)? {
                full_text.push_str(&text);
                tokio::select! {
                    biased;
                    _ = cancel_token.cancelled() => return Err(AI_CANCELLED_ERROR.to_string()),
                    _ = chunk_tx.send(text) => {}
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
    fn test_gemini_models() {
        assert!(GEMINI_MODELS.contains(&"gemini-4-hydrogen"));
        assert!(GEMINI_MODELS.contains(&"gemini-1.5-pro"));
        assert!(GEMINI_MODELS.contains(&"gemini-4-hydrogen-lite"));
        assert!(GEMINI_MODELS.contains(&"gemini-1.5-flash"));
    }

    #[test]
    fn test_parse_commit_message_simple() {
        let result = parse_commit_message("fix: correct typo in readme").unwrap();
        assert_eq!(result.summary, "fix: correct typo in readme");
        assert!(result.body.is_none());
    }

    #[test]
    fn test_parse_commit_message_with_body() {
        let result =
            parse_commit_message("feat: add user auth\n\nImplements JWT-based auth").unwrap();
        assert_eq!(result.summary, "feat: add user auth");
        assert_eq!(result.body.as_deref(), Some("Implements JWT-based auth"));
    }

    #[test]
    fn test_parse_commit_message_with_code_block() {
        let result = parse_commit_message("```\nfix: remove unused import\n```").unwrap();
        assert_eq!(result.summary, "fix: remove unused import");
    }

    #[test]
    fn test_parse_commit_message_empty() {
        let result = parse_commit_message("");
        assert!(result.is_err());
    }

    #[test]
    fn test_generate_url_enforces_https() {
        let provider = GeminiProvider::new(
            "http://generativelanguage.googleapis.com".to_string(),
            Some("test-key".to_string()),
        );
        let url = provider.generate_url("gemini-4-hydrogen");
        assert!(url.starts_with("https://"));
        assert!(url.contains("gemini-4-hydrogen"));
        // API key is not in the URL — it's added via .query() at request time
        assert!(!url.contains("test-key"));
    }

    #[test]
    fn test_generate_url_preserves_https() {
        let provider = GeminiProvider::new(
            "https://generativelanguage.googleapis.com".to_string(),
            Some("my-key".to_string()),
        );
        let url = provider.generate_url("gemini-1.5-pro");
        assert!(url.starts_with("https://"));
        assert!(url.contains("gemini-1.5-pro"));
        assert!(!url.contains("my-key"));
    }

    #[test]
    fn test_request_serialization_thinking_config_and_max_output_tokens() {
        let req_none = build_commit_request("diff", AiRequestOptions::default());
        let json_none = serde_json::to_value(&req_none).unwrap();
        let cfg_none = &json_none["generationConfig"];
        assert!(cfg_none.get("thinkingConfig").is_none());
        assert_eq!(cfg_none["maxOutputTokens"], 256);

        let req_disabled = build_commit_request(
            "diff",
            AiRequestOptions {
                reasoning_effort: Some(AiReasoningEffort::None),
                ..Default::default()
            },
        );
        let json_disabled = serde_json::to_value(&req_disabled).unwrap();
        let cfg_disabled = &json_disabled["generationConfig"];
        assert_eq!(cfg_disabled["thinkingConfig"]["thinkingBudget"], 0);
        assert!(cfg_disabled["thinkingConfig"]
            .get("thinkingLevel")
            .is_none());
        assert_eq!(cfg_disabled["maxOutputTokens"], 256);

        for (effort, expected) in [
            (AiReasoningEffort::Minimal, "MINIMAL"),
            (AiReasoningEffort::Low, "LOW"),
            (AiReasoningEffort::Medium, "MEDIUM"),
            (AiReasoningEffort::High, "HIGH"),
            (AiReasoningEffort::Xhigh, "XHIGH"),
            (AiReasoningEffort::Max, "XHIGH"),
        ] {
            let req = build_commit_request(
                "diff",
                AiRequestOptions {
                    reasoning_effort: Some(effort),
                    ..Default::default()
                },
            );
            let json = serde_json::to_value(&req).unwrap();
            let cfg = &json["generationConfig"];
            assert!(cfg["thinkingConfig"].get("thinkingBudget").is_none());
            assert_eq!(cfg["thinkingConfig"]["thinkingLevel"], expected);
            assert_eq!(cfg["maxOutputTokens"], 2048);
        }

        let text_req = build_text_request(
            "sys",
            "usr",
            AiRequestOptions {
                reasoning_effort: Some(AiReasoningEffort::Xhigh),
                max_tokens: Some(768),
                ..Default::default()
            },
        );
        let text_json = serde_json::to_value(&text_req).unwrap();
        let text_cfg = &text_json["generationConfig"];
        assert_eq!(text_cfg["thinkingConfig"]["thinkingLevel"], "XHIGH");
        assert_eq!(text_cfg["maxOutputTokens"], 768);
    }

    #[test]
    fn test_gemini_sse_filters_thought_and_missing_text_parts() {
        let mut parser = SseParser::new();
        let raw = concat!(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"internal reasoning\",\"thought\":true}]}}]}\n\n",
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thoughtSignature\":\"sig-123\"}]}}]}\n\n",
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hidden\",\"thought\":true},{\"text\":\"Hello \"},{\"thoughtSignature\":\"sig-456\"},{\"text\":\"Gemini\"}]}}]}\n\n"
        );
        let events = parser.push_bytes(raw.as_bytes());
        assert_eq!(events.len(), 3);
        assert_eq!(parse_gemini_sse_data(&events[0].data).unwrap(), None);
        assert_eq!(parse_gemini_sse_data(&events[1].data).unwrap(), None);
        assert_eq!(
            parse_gemini_sse_data(&events[2].data).unwrap(),
            Some("Hello Gemini".to_string())
        );
    }

    #[test]
    fn test_gemini_sse_error_and_malformed_json() {
        let err = parse_gemini_sse_data(r#"{"error":{"message":"quota exceeded"}}"#).unwrap_err();
        assert!(err.contains("quota exceeded"));

        let bad = parse_gemini_sse_data("{broken-json").unwrap_err();
        assert!(bad.contains("Failed to parse Gemini stream chunk"));
    }

    #[test]
    fn test_gemini_stream_url_enforces_https() {
        let provider = GeminiProvider::new(
            "http://generativelanguage.googleapis.com".to_string(),
            Some("key".to_string()),
        );
        assert_eq!(
            provider.stream_generate_url("gemini-4-hydrogen"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent"
        );
    }

    #[tokio::test]
    async fn test_gemini_stream_pre_cancelled_returns_cancelled_error() {
        let provider = GeminiProvider::new(
            "https://127.0.0.1:1".to_string(),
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
