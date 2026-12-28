//! Anthropic Claude API 的 Provider 实现。

use std::collections::HashMap;
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;

use super::{AiFunctionCall, AiMessage, AiProvider, AiStreamEvent, AiToolCall, AiToolDef};

#[derive(Deserialize)]
#[serde(tag = "type")]
enum AnthropicEvent {
    #[serde(rename = "message_start")]
    MessageStart { message: StartMessage },
    #[serde(rename = "content_block_start")]
    ContentBlockStart { index: u32, content_block: ContentBlock },
    #[serde(rename = "content_block_delta")]
    ContentBlockDelta { index: u32, delta: Delta },
    #[serde(rename = "content_block_stop")]
    ContentBlockStop { #[allow(dead_code)] index: u32 },
    #[serde(rename = "message_delta")]
    MessageDelta { #[allow(dead_code)] delta: MessageDeltaData, #[serde(default)] usage: Option<AnthropicUsage> },
    #[serde(rename = "message_stop")]
    MessageStop,
    #[serde(rename = "error")]
    Error { error: ErrorDetail },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
struct StartMessage {
    #[serde(default)]
    usage: Option<AnthropicUsage>,
}

#[derive(Deserialize)]
struct AnthropicUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum ContentBlock {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "tool_use")]
    ToolUse { id: String, name: String },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Delta {
    #[serde(rename = "text_delta")]
    TextDelta { text: String },
    #[serde(rename = "thinking_delta")]
    ThinkingDelta { thinking: String },
    #[serde(rename = "input_json_delta")]
    InputJsonDelta { partial_json: String },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
struct MessageDeltaData {
    #[serde(default)]
    #[allow(dead_code)]
    stop_reason: Option<String>,
}

#[derive(Deserialize)]
struct ErrorDetail {
    #[serde(default)]
    message: String,
}

#[derive(Debug, Clone)]
struct AccumToolBlock {
    id: String,
    name: String,
    arguments: String,
}

pub struct AnthropicProvider {
    client: Client,
    api_key: String,
    model: String,
    max_tokens: u32,
    thinking_enabled: bool,
}

impl AnthropicProvider {
    #[must_use]
pub fn new(api_key: String, model: String, max_tokens: u32, thinking_enabled: bool) -> Self {
let client = Client::builder()
.timeout(Duration::from_secs(120))
.pool_idle_timeout(Duration::from_secs(2)) // 同 openai.rs：防 Agent 多轮间复用被服务端掐掉的死连接
.build()
.unwrap_or_else(|_| Client::new());
Self { client, api_key, model, max_tokens, thinking_enabled }
}

    fn build_request_body(
        &self,
        messages: &[AiMessage],
        tools: Option<&[AiToolDef]>,
    ) -> serde_json::Value {
        let mut system_prompt = String::new();
        let mut api_messages = Vec::new();

        for msg in messages {
            if msg.role == "system" {
                system_prompt.push_str(&msg.content);
                system_prompt.push('\n');
            } else {
                let role = if msg.role == "assistant" { "assistant" } else { "user" };
                // 带图的用户消息转为 Anthropic content blocks（text + image base64）
                let content = if msg.images.is_empty() || role != "user" {
                    json!(msg.content)
                } else {
                    let mut blocks: Vec<serde_json::Value> = Vec::new();
                    if !msg.content.is_empty() {
                        blocks.push(json!({ "type": "text", "text": msg.content }));
                    }
                    for url in &msg.images {
                        let (media_type, data) = split_data_url(url);
                        blocks.push(json!({
                            "type": "image",
                            "source": { "type": "base64", "media_type": media_type, "data": data },
                        }));
                    }
                    json!(blocks)
                };
                api_messages.push(json!({
                    "role": role,
                    "content": content,
                }));
            }
        }

        let mut body = json!({
            "model": self.model,
            "max_tokens": self.max_tokens,
            "stream": true,
            "messages": api_messages,
        });

        if !system_prompt.is_empty() {
            body["system"] = json!(system_prompt.trim());
        }

        if let Some(tools_list) = tools {
            let tools_json: Vec<serde_json::Value> = tools_list
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters,
                    })
                })
                .collect();
            body["tools"] = serde_json::Value::Array(tools_json);
        }

        // 思考模式做实：仅对支持 extended thinking 的模型（3.7+）注入参数，
        // 老模型/代理端点不认识会 400。budget 需 ≥1024 且 < max_tokens，不满足则不发
        if self.thinking_enabled {
            let m = self.model.to_lowercase();
            let supports = ["claude-3-7", "claude-3.7", "opus-4", "sonnet-4", "haiku-4", "opus-5", "sonnet-5"]
                .iter()
                .any(|p| m.contains(p));
            let budget = self.max_tokens.saturating_sub(1).min(4096);
            if supports && budget >= 1024 {
                body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
            } else if supports {
                // Claude 3.7 默认开启思考：关闭时显式禁用，避免白烧 token
                body["thinking"] = json!({ "type": "disabled" });
            }
        }

        body
    }

    async fn stream_completion(
        &self,
        body: serde_json::Value,
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>> {
        let url = "https://api.anthropic.com/v1/messages";
        let api_key = self.api_key.clone();

        let response = self
            .client
            .post(url)
            .header("x-api-key", &api_key)
            .header("anthropic-version", "2023-06-01")
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send>)?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            let err_msg = format!("Anthropic API error ({status}): {text}");
            let _ = tx.send(AiStreamEvent::Error(err_msg.clone()));
            return Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::Other,
                err_msg,
            )) as Box<dyn std::error::Error + Send>);
        }

        let mut stream = response.bytes_stream();
        let mut buf = String::new();
        let mut tool_blocks: HashMap<u32, AccumToolBlock> = HashMap::new();
        let mut usage_in: u64 = 0;
        let mut usage_out: u64 = 0;

        while let Some(chunk_result) = stream.next().await {
            let chunk = chunk_result
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send>)?;
            let chunk_str = String::from_utf8_lossy(&chunk);
            buf.push_str(&chunk_str);

            loop {
                let nl_pos = match buf.find('\n') {
                    Some(p) => p,
                    None => break,
                };
                let line = buf[..nl_pos].trim_end_matches('\r').to_string();
                buf.drain(..=nl_pos);

                if !line.starts_with("data: ") {
                    continue;
                }

                let data = &line[6..];
                let event: AnthropicEvent = match serde_json::from_str(data) {
                    Ok(e) => e,
                    Err(_) => continue,
                };

                match event {
                    AnthropicEvent::MessageStart { message } => {
                        if let Some(u) = message.usage {
                            usage_in = u.input_tokens;
                        }
                    }
                    AnthropicEvent::ContentBlockStart { index, content_block } => {
                        match content_block {
                            ContentBlock::Text { text } => {
                                if !text.is_empty() {
                                    let _ = tx.send(AiStreamEvent::Chunk(text));
                                }
                            }
                            ContentBlock::ToolUse { id, name } => {
                                tool_blocks.insert(index, AccumToolBlock {
                                    id,
                                    name,
                                    arguments: String::new(),
                                });
                            }
                            _ => {}
                        }
                    }
                    AnthropicEvent::ContentBlockDelta { index, delta } => {
                        match delta {
                            Delta::TextDelta { text } => {
                                if !text.is_empty() {
                                    let _ = tx.send(AiStreamEvent::Chunk(text));
                                }
                            }
                            Delta::ThinkingDelta { thinking } => {
                                // 与 OpenAI 侧一致：thinking_enabled 关闭时不下发（Claude 3.7 默认开思考，靠此拦截展示）
                                if self.thinking_enabled && !thinking.is_empty() {
                                    let _ = tx.send(AiStreamEvent::ThinkingChunk(thinking));
                                }
                            }
                            Delta::InputJsonDelta { partial_json } => {
                                if let Some(block) = tool_blocks.get_mut(&index) {
                                    block.arguments.push_str(&partial_json);
                                }
                            }
                            _ => {}
                        }
                    }
                    AnthropicEvent::ContentBlockStop { .. } => {}
                    AnthropicEvent::MessageDelta { usage, .. } => {
                        // Anthropic 在 message_delta 回传累计 output_tokens
                        if let Some(u) = usage {
                            usage_out = u.output_tokens;
                        }
                    }
                    AnthropicEvent::MessageStop => {
                        let mut indices: Vec<u32> = tool_blocks.keys().copied().collect();
                        indices.sort_unstable();
                        for idx in indices {
                            if let Some(block) = tool_blocks.remove(&idx) {
                                if block.name.is_empty() {
                                    continue;
                                }
                                let tool_call = AiToolCall {
                                    id: block.id,
                                    call_type: "function".to_string(),
                                    function: AiFunctionCall {
                                        name: block.name,
                                        arguments: block.arguments,
                                    },
                                };
                                let _ = tx.send(AiStreamEvent::ToolCall(tool_call));
                            }
                        }
                        if usage_in > 0 || usage_out > 0 {
                            let _ = tx.send(AiStreamEvent::Usage { input: usage_in, output: usage_out });
                        }
                        let _ = tx.send(AiStreamEvent::Done);
                        return Ok(());
                    }
                    AnthropicEvent::Error { error } => {
                        let _ = tx.send(AiStreamEvent::Error(error.message));
                        return Ok(());
                    }
                    _ => {}
                }
            }
        }

        let _ = tx.send(AiStreamEvent::Done);
        Ok(())
    }
}

/// 拆分 data URL 为 (media_type, base64 数据)；非 data URL 按 png 原样透传。
fn split_data_url(url: &str) -> (String, String) {
    match url.strip_prefix("data:").and_then(|b| b.split_once(";base64,")) {
        Some((mt, data)) => (mt.to_string(), data.to_string()),
        None => ("image/png".to_string(), url.to_string()),
    }
}

#[async_trait]
impl AiProvider for AnthropicProvider {
    async fn chat_stream(
        &self,
        messages: &[AiMessage],
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>> {
        let body = self.build_request_body(messages, None);
        self.stream_completion(body, tx).await
    }

    async fn chat_with_tools(
        &self,
        messages: &[AiMessage],
        tools: &[AiToolDef],
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>> {
        let body = self.build_request_body(messages, Some(tools));
        self.stream_completion(body, tx).await
    }
}
