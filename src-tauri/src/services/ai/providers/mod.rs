//! AI provider implementations

pub(crate) mod acp_client;
mod anthropic;
mod gemini;
mod github_copilot;
mod ollama;
mod openai_compatible;

pub use anthropic::AnthropicProvider;
pub use gemini::GeminiProvider;
pub(crate) use github_copilot::resolve_copilot_executable;
pub use github_copilot::GithubCopilotProvider;
pub use ollama::OllamaProvider;
pub use openai_compatible::OpenAiCompatibleProvider;
