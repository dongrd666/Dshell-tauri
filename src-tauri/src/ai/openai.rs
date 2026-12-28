//! OpenAI 兼容 API 的 Provider 实现。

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
struct ChatChunk {
    #[serde(default)]
    choices: Vec<ChunkChoice>,
    /// stream_options.include_usage 开启后，最后一个 chunk（choices 为空）携带用量
    #[serde(default)]
    usage: Option<ChunkUsage>,
}

#[derive(Deserialize)]
struct ChunkUsage {
    #[serde(default)]
    prompt_tokens: u64,
    #[serde(default)]
    completion_tokens: u64,
}

#[derive(Deserialize)]
struct ChunkChoice {
    delta: ChunkDelta,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct ChunkDelta {
    #[serde(default)]
    content: Option<String>,
    #[serde(default, rename = "reasoning_content")]
    reasoning_content: Option<String>,
    /// OpenAI 新规范的思考字段别名
    #[serde(default)]
    reasoning: Option<String>,
    /// OpenRouter 等的思考明细
    #[serde(default)]
    reasoning_details: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    tool_calls: Option<Vec<ChunkToolCallDelta>>,
}

#[derive(Deserialize)]
struct ChunkToolCallDelta {
    index: u32,
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type", default)]
    call_type: Option<String>,
    #[serde(default)]
    function: Option<ChunkFunctionDelta>,
}

#[derive(Deserialize)]
struct ChunkFunctionDelta {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
}

#[derive(Debug, Clone)]
struct AccumToolCall {
    id: String,
    call_type: String,
    function_name: String,
    function_arguments: String,
}

pub struct OpenAiProvider {
    client: Client,
    endpoint: String,
    model: String,
    api_key: String,
    temperature: f32,
    max_tokens: u32,
    thinking_enabled: bool,
}

impl OpenAiProvider {
    #[must_use]
    pub fn new(
        endpoint: String,
        model: String,
        api_key: String,
        temperature: f32,
        max_tokens: u32,
        thinking_enabled: bool,
    ) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(120))
            // Agent 多轮间用户停顿会让 uvicorn/网关掐掉空闲 keep-alive（默认 5s），
            // 池内空闲连接超 2s 即弃用，避免下一轮复用死连接报 error sending request
            .pool_idle_timeout(Duration::from_secs(2))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self { client, endpoint, model, api_key, temperature, max_tokens, thinking_enabled }
    }

    fn build_request_body(
        &self,
        messages: &[AiMessage],
        tools: Option<&[AiToolDef]>,
    ) -> serde_json::Value {
        // 带图的用户消息转为 OpenAI content parts（text + image_url data URL）
        let msgs_json: Vec<serde_json::Value> = messages
            .iter()
            .map(|m| {
                let mut msg = serde_json::to_value(m).unwrap_or(serde_json::Value::Null);
                if !m.images.is_empty() {
                    let mut parts = vec![json!({ "type": "text", "text": m.content })];
                    for url in &m.images {
                        parts.push(json!({ "type": "image_url", "image_url": { "url": url } }));
                    }
                    // images 是内部字段，转成 content parts 后必须删除，否则严格端点会以未知字段拒绝请求
                    msg["content"] = serde_json::Value::Array(parts);
                    msg.as_object_mut().and_then(|o| o.remove("images"));
                }
                msg
            })
            .collect();

        let mut body = json!({
            "model": self.model,
            "messages": msgs_json,
            "stream": true,
            "temperature": self.temperature,
            "max_tokens": self.max_tokens,
        });
        // token 用量回传：与 thinking 参数同款保守白名单策略——仅已知支持 stream_options 的端点下发，
        // 严格/未知自定义端点不发，避免未知字段 400 打断对话
        const USAGE_OK_HOSTS: [&str; 8] = [
            "api.openai.com", "api.deepseek.com", "dashscope.aliyuncs.com",
            "open.bigmodel.cn", "api.moonshot.cn", "openrouter.ai", "localhost", "127.0.0.1",
        ];
        if USAGE_OK_HOSTS.iter().any(|h| self.endpoint.contains(h)) {
            body["stream_options"] = json!({ "include_usage": true });
        }

        if let Some(tools_list) = tools {
            let tools_json: Vec<serde_json::Value> = tools_list
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.parameters,
                        }
                    })
                })
                .collect();
            body["tools"] = serde_json::Value::Array(tools_json);
        }
        // 思考模式做实：按模型名注入对应请求参数。识别不出的模型一律不发——
        // 严格端点会以未知字段 400 拒绝（同 images 字段被剔除的教训），宁缺勿错
        if self.thinking_enabled {
            let m = self.model.to_lowercase();
            if m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") || m.starts_with("gpt-5") {
                body["reasoning_effort"] = json!("medium");
            } else if m.contains("deepseek") {
                body["thinking"] = json!({ "type": "enabled" });
            } else if m.contains("qwen") {
                // DashScope 兼容口仅流式支持该参数，本项目恒 stream=true
                body["enable_thinking"] = json!(true);
            }
        }
        body
    }

    async fn stream_completion(
        &self,
        body: serde_json::Value,
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>> {
        let url = format!("{}/chat/completions", self.endpoint.trim_end_matches('/'));
        let api_key = self.api_key.clone();

        let response = self
            .client
            .post(&url)
            .header("Authorization", format!("Bearer {api_key}"))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send>)?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            let err_msg = format!("OpenAI API error ({status}): {text}");
            let _ = tx.send(AiStreamEvent::Error(err_msg.clone()));
            return Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::Other,
                err_msg,
            )) as Box<dyn std::error::Error + Send>);
        }

        let mut stream = response.bytes_stream();
        let mut buf = String::new();
        let mut tool_acc: HashMap<u32, AccumToolCall> = HashMap::new();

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

                if data == "[DONE]" {
                    flush_tool_calls(&mut tool_acc, &tx);
                    let _ = tx.send(AiStreamEvent::Done);
                    return Ok(());
                }

                let chunk: ChatChunk = match serde_json::from_str(data) {
                    Ok(c) => c,
                    Err(_) => continue,
                };

                if let Some(u) = chunk.usage {
                    let _ = tx.send(AiStreamEvent::Usage { input: u.prompt_tokens, output: u.completion_tokens });
                }

                for choice in chunk.choices {
                    if self.thinking_enabled {
                        // 思考字段三家兼容：reasoning_content（DeepSeek/Qwen）> reasoning（OpenAI 新）> reasoning_details（OpenRouter）
                        let mut reasoning = choice.delta.reasoning_content.or(choice.delta.reasoning);
                        if reasoning.as_deref().unwrap_or("").is_empty() {
                            if let Some(details) = choice.delta.reasoning_details {
                                let joined: String = details
                                    .iter()
                                    .filter_map(|d| d.get("text").and_then(|t| t.as_str()))
                                    .collect();
                                if !joined.is_empty() {
                                    reasoning = Some(joined);
                                }
                            }
                        }
                        if let Some(reasoning) = reasoning.filter(|r| !r.is_empty()) {
                            let _ = tx.send(AiStreamEvent::ThinkingChunk(reasoning));
                        }
                    }

                    if let Some(content) = choice.delta.content {
                        if !content.is_empty() {
                            let _ = tx.send(AiStreamEvent::Chunk(content));
                        }
                    }

                    if let Some(tool_call_deltas) = choice.delta.tool_calls {
                        for delta in tool_call_deltas {
                            let entry = tool_acc.entry(delta.index).or_insert_with(|| {
                                let id = delta.id.clone().unwrap_or_default();
                                let call_type = delta
                                    .call_type
                                    .clone()
                                    .unwrap_or_else(|| "function".to_string());
                                AccumToolCall {
                                    id,
                                    call_type,
                                    function_name: String::new(),
                                    function_arguments: String::new(),
                                }
                            });
                            if let Some(ref id) = delta.id {
                                entry.id = id.clone();
                            }
                            if let Some(ref ct) = delta.call_type {
                                entry.call_type = ct.clone();
                            }
                            if let Some(ref func) = delta.function {
                                if let Some(ref name) = func.name {
                                    entry.function_name.push_str(name);
                                }
                                if let Some(ref args) = func.arguments {
                                    entry.function_arguments.push_str(args);
                                }
                            }
                        }
                    }

                    if choice.finish_reason.as_deref() == Some("tool_calls") {
                        flush_tool_calls(&mut tool_acc, &tx);
                    }
                }
            }
        }

        flush_tool_calls(&mut tool_acc, &tx);
        let _ = tx.send(AiStreamEvent::Done);
        Ok(())
    }
}

fn flush_tool_calls(
    acc: &mut HashMap<u32, AccumToolCall>,
    tx: &mpsc::UnboundedSender<AiStreamEvent>,
) {
    let mut indices: Vec<u32> = acc.keys().copied().collect();
    indices.sort_unstable();
    for idx in indices {
        if let Some(tc) = acc.remove(&idx) {
            if tc.function_name.is_empty() {
                continue;
            }
            let tool_call = AiToolCall {
                id: tc.id,
                call_type: tc.call_type,
                function: AiFunctionCall {
                    name: tc.function_name,
                    arguments: tc.function_arguments,
                },
            };
            let _ = tx.send(AiStreamEvent::ToolCall(tool_call));
        }
    }
}

#[async_trait]
impl AiProvider for OpenAiProvider {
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
