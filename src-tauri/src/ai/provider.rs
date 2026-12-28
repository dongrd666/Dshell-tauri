//! AI Provider 工厂函数。

use super::anthropic::AnthropicProvider;
use super::openai::OpenAiProvider;
use super::{AiConfig, AiProvider, AiProviderKind};

pub fn create_provider(
    config: &AiConfig,
) -> Result<Box<dyn AiProvider>, Box<dyn std::error::Error + Send>> {
    match config.provider {
        AiProviderKind::OpenAi => {
            let endpoint = if config.endpoint.is_empty() {
                "https://api.openai.com/v1".to_string()
            } else {
                config.endpoint.clone()
            };
            let model = if config.model.is_empty() {
                "gpt-3.5-turbo".to_string()
            } else {
                config.model.clone()
            };
            Ok(Box::new(OpenAiProvider::new(
                endpoint,
                model,
                config.api_key.clone(),
                config.temperature,
                config.max_tokens,
                config.thinking_enabled,
            )))
        }
        AiProviderKind::Ollama => {
            let endpoint = if config.endpoint.is_empty() {
                config.local_endpoint.clone()
            } else {
                config.endpoint.clone()
            };
            let model = if config.model.is_empty() {
                config.local_model.clone()
            } else {
                config.model.clone()
            };
            if model.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "Ollama requires a model name (e.g. qwen2.5:7b)",
                )) as Box<dyn std::error::Error + Send>);
            }
            Ok(Box::new(OpenAiProvider::new(
                endpoint,
                model,
                String::new(),
                config.temperature,
                config.max_tokens,
                config.thinking_enabled,
            )))
        }
        AiProviderKind::Claude | AiProviderKind::Anthropic => {
            let model = if config.model.is_empty() {
                "claude-sonnet-4-20250514".to_string()
            } else {
                config.model.clone()
            };
            if config.api_key.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "Anthropic requires an API key",
                )) as Box<dyn std::error::Error + Send>);
            }
            Ok(Box::new(AnthropicProvider::new(
                config.api_key.clone(),
                model,
                config.max_tokens,
                config.thinking_enabled,
            )))
        }
        // OpenAI-compatible providers (DeepSeek, Qwen, Gemini, Zhipu, Baichuan, Custom)
        AiProviderKind::DeepSeek
        | AiProviderKind::Qwen
        | AiProviderKind::Gemini
        | AiProviderKind::Zhipu
        | AiProviderKind::Baichuan
        | AiProviderKind::Custom => {
            let endpoint = if config.endpoint.is_empty() {
                default_endpoint_for_provider(&config.provider)
            } else {
                config.endpoint.clone()
            };
            let model = if config.model.is_empty() {
                default_model_for_provider(&config.provider)
            } else {
                config.model.clone()
            };
            if config.api_key.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("{} requires an API key", config.provider),
                )) as Box<dyn std::error::Error + Send>);
            }
            Ok(Box::new(OpenAiProvider::new(
                endpoint,
                model,
                config.api_key.clone(),
                config.temperature,
                config.max_tokens,
                config.thinking_enabled,
            )))
        }
    }
}

pub(crate) fn default_endpoint_for_provider(provider: &AiProviderKind) -> String {
    match provider {
        AiProviderKind::DeepSeek => "https://api.deepseek.com/v1".to_string(),
        AiProviderKind::Qwen => "https://dashscope.aliyuncs.com/compatible-mode/v1".to_string(),
        AiProviderKind::Gemini => "https://generativelanguage.googleapis.com/v1".to_string(),
        AiProviderKind::Zhipu => "https://open.bigmodel.cn/api/paas/v4".to_string(),
        AiProviderKind::Baichuan => "https://api.baichuan-ai.com/v1".to_string(),
        _ => "https://api.openai.com/v1".to_string(),
    }
}

fn default_model_for_provider(provider: &AiProviderKind) -> String {
    match provider {
        AiProviderKind::DeepSeek => "deepseek-v4-flash".to_string(),
        AiProviderKind::Qwen => "qwen-turbo".to_string(),
        AiProviderKind::Gemini => "gemini-2.0-flash".to_string(),
        AiProviderKind::Zhipu => "glm-4".to_string(),
        AiProviderKind::Baichuan => "Baichuan2-Turbo".to_string(),
        _ => "gpt-4o".to_string(),
    }
}
