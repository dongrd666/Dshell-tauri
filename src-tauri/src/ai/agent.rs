//! Agent engine: manages tool-call loops.

use super::AiMessage;
use super::AiStreamEvent;
use super::DangerousCommandRule;
use super::tools::{AiToolExecutor, ToolResult};
use tokio::sync::mpsc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::sync::mpsc as std_mpsc;

#[derive(Debug, Clone, serde::Serialize)]
pub struct ToolConfirmRequest {
    pub msg_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub command: String,
    /// true = auto-executed (no confirmation needed, confirm_level=none)
    pub auto_confirmed: bool,
    /// true = dangerous command, always requires confirmation
    pub is_dangerous: bool,
}

pub struct AgentEngine {
    provider: Arc<Mutex<Option<Box<dyn super::AiProvider>>>>,
    confirm_level: String,
    dangerous_commands: Vec<DangerousCommandRule>,
    command_executor: Option<Arc<dyn Fn(&str) -> String + Send + Sync>>,
    output_buffer: Option<Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>>,
}

impl AgentEngine {
    pub fn new(
        provider: Arc<Mutex<Option<Box<dyn super::AiProvider>>>>,
        confirm_level: String,
        dangerous_commands: Vec<DangerousCommandRule>,
    ) -> Self {
        Self { provider, confirm_level, dangerous_commands, command_executor: None, output_buffer: None }
    }

    pub fn with_command_executor(mut self, f: Arc<dyn Fn(&str) -> String + Send + Sync>) -> Self {
        self.command_executor = Some(f);
        self
    }

    pub fn with_output_buffer(mut self, buf: Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>) -> Self {
        self.output_buffer = Some(buf);
        self
    }

pub fn run_agent(
    &self,
    messages: Vec<AiMessage>,
    context: super::context::TerminalContext,
    event_tx: mpsc::UnboundedSender<AgentEvent>,
    mode: &str,
    cancel_flag: Arc<AtomicBool>,
) -> (
    std_mpsc::Sender<ConfirmResponse>,
    std::thread::JoinHandle<()>,
) {
        let (confirm_tx, confirm_rx) = std_mpsc::channel::<ConfirmResponse>();
        let confirm_rx = Arc::new(Mutex::new(confirm_rx));
        let provider = self.provider.clone();
        let confirm_level = self.confirm_level.clone();
        let dangerous_commands = self.dangerous_commands.clone();
        let command_executor = self.command_executor.clone();
        let output_buffer = self.output_buffer.clone();

        let mode = mode.to_string();
        let handle = std::thread::spawn(move || {
            // Reuse a current-thread runtime instead of creating a multi-thread one
            // to avoid leaking threads on every AI conversation.
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("agent: failed to create tokio runtime");
            // Render context block before moving context into executor
            let ctx_block = crate::ai::context::render_context_block(&context, 50);
            let mut executor = AiToolExecutor::new(context);
            if let Some(ref cmd_fn) = command_executor {
                executor = executor.with_command_executor(cmd_fn.clone());
            }
            if let Some(ref buf) = output_buffer {
                executor = executor.with_output_buffer(buf.clone());
            }

            rt.block_on(async move {
                let mut current_messages = messages;
                // Inject terminal context into system prompt
                if let Some(first) = current_messages.first_mut() {
                    if first.role == "system" && !ctx_block.is_empty() {
                        first.content.push_str("\n\n");
                        first.content.push_str(&ctx_block);
                    }
                }
                let is_agent = mode == "agent";
                let tools = if is_agent {
                    AiToolExecutor::get_tool_definitions()
                } else {
                    // Ask mode: provide tools except run_command
                    AiToolExecutor::get_ask_mode_tool_definitions()
                };

                let _ = event_tx.send(AgentEvent::Thinking { active: true });

                // 工具调用轮数上限：到顶必须显式提示，不能静默停止
                const MAX_ROUNDS: u32 = 30;
                for _round in 0..MAX_ROUNDS {
                    if cancel_flag.load(Ordering::SeqCst) {
                        let _ = event_tx.send(AgentEvent::Thinking { active: false });
                        let _ = event_tx.send(AgentEvent::Done);
                        return;
                    }
                    let round_msg_id = uuid::Uuid::new_v4().to_string();
                    let _ = event_tx.send(AgentEvent::NewRound { msg_id: round_msg_id.clone() });

                    let (tx, mut rx) = mpsc::unbounded_channel::<AiStreamEvent>();

                    // --- Acquire provider lock with poison recovery ---
                    let prov = match provider.lock() {
                        Ok(guard) => guard,
                        Err(poisoned) => {
                            // Another thread panicked while holding the lock; recover anyway
                            poisoned.into_inner()
                        }
                    };
                    let Some(ref prov_inner) = *prov else {
                        let _ = event_tx.send(AgentEvent::Error { message: "AI provider not configured".into() });
                        let _ = event_tx.send(AgentEvent::Thinking { active: false });
                        let _ = event_tx.send(AgentEvent::Done);
                        return;
                    };

                    let event_tx_clone = event_tx.clone();
                    let round_msg_id_clone = round_msg_id.clone();

                    let recv_task = async {
                        let mut full_content = String::new();
                        let mut thinking = String::new();
                        let mut tool_calls: Vec<(String, String, String)> = Vec::new();
                        // 节流：原逻辑每个 token 都全量重发累计文本（IPC 与序列化 O(n²)），
                        // 改为 ≥50ms 才发一帧全量；协议保持全量替换语义，轮末再补发最后一帧
                        const EMIT_GAP: std::time::Duration = std::time::Duration::from_millis(50);
                        let mut last_content_emit = std::time::Instant::now();
                        let mut last_thinking_emit = std::time::Instant::now();

                        while let Some(event) = rx.recv().await {
                            match event {
                                AiStreamEvent::Chunk(text) => {
                                    full_content.push_str(&text);
                                    if last_content_emit.elapsed() >= EMIT_GAP {
                                        last_content_emit = std::time::Instant::now();
                                        let _ = event_tx_clone.send(AgentEvent::Chunk { msg_id: round_msg_id_clone.clone(), content: full_content.clone() });
                                    }
                                }
                                AiStreamEvent::ThinkingChunk(text) => {
                                    thinking.push_str(&text);
                                    if last_thinking_emit.elapsed() >= EMIT_GAP {
                                        last_thinking_emit = std::time::Instant::now();
                                        let _ = event_tx_clone.send(AgentEvent::ThinkingChunk { msg_id: round_msg_id_clone.clone(), content: thinking.clone() });
                                    }
                                }
                                AiStreamEvent::ToolCall(tc) => {
                                    tool_calls.push((tc.id, tc.function.name, tc.function.arguments));
                                }
                                AiStreamEvent::Usage { input, output } => {
                                    // 逐轮透传用量，前端按整轮对话累加后渲染徽标
                                    let _ = event_tx_clone.send(AgentEvent::Usage { input, output });
                                }
                                AiStreamEvent::Done => break,
                                AiStreamEvent::Error(e) => {
                                    let _ = event_tx_clone.send(AgentEvent::Error { message: e });
                                    break;
                                }
                            }
                        }
                        // 轮末终帧：先思考后正文，与前端“chunk 到达时并入思考内容”的顺序约定一致
                        if !thinking.is_empty() {
                            let _ = event_tx_clone.send(AgentEvent::ThinkingChunk { msg_id: round_msg_id_clone.clone(), content: thinking.clone() });
                        }
                        if !full_content.is_empty() {
                            let _ = event_tx_clone.send(AgentEvent::Chunk { msg_id: round_msg_id_clone.clone(), content: full_content.clone() });
                        }
                        (full_content, thinking, tool_calls)
                    };

                    // Both modes use chat_with_tools; ask mode simply has fewer tools
                    let stream_task: std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), Box<dyn std::error::Error + Send>>> + Send>> =
                        Box::pin(provider_ref_chat(prov_inner, &current_messages, &tools, tx));
                    let (stream_result, (full_content, _thinking, tool_calls)) =
                        tokio::time::timeout(
                            std::time::Duration::from_secs(120),
                            futures::future::join(stream_task, recv_task),
                        )
                        .await
                        .unwrap_or_else(|_| {
                            (Err(Box::new(std::io::Error::new(
                                std::io::ErrorKind::TimedOut,
                                "Agent round timed out after 120s",
                            )) as Box<dyn std::error::Error + Send>),
                            (String::new(), String::new(), Vec::new()))
                        });

                    // Release the provider lock before processing tool calls
                    drop(prov);

                    if let Err(e) = stream_result {
                        let _ = event_tx.send(AgentEvent::Error { message: format!("Agent error: {}", e) });
                        let _ = event_tx.send(AgentEvent::Thinking { active: false });
                        let _ = event_tx.send(AgentEvent::Done);
                        return;
                    }

                    let assistant_tool_calls = if !tool_calls.is_empty() {
                        Some(tool_calls.iter().map(|(id, name, args)| {
                            super::AiToolCall {
                                id: id.clone(),
                                call_type: "function".to_string(),
                                function: super::AiFunctionCall {
                                    name: name.clone(),
                                    arguments: args.clone(),
                                },
                            }
                        }).collect())
                    } else {
                        None
                    };

                    current_messages.push(AiMessage {
                        role: "assistant".into(),
                        content: if full_content.is_empty() { " ".to_string() } else { full_content },
                        images: Vec::new(),
                        tool_call_id: None,
                        tool_calls: assistant_tool_calls,
                        name: None,
                    });

                    if tool_calls.is_empty() {
                        let _ = event_tx.send(AgentEvent::Thinking { active: false });
                        let _ = event_tx.send(AgentEvent::Done);
                        return;
                    }

                    let mut all_results: Vec<(String, ToolResult)> = Vec::new();

                    for (tc_id, tc_name, tc_args) in &tool_calls {
                        // Safety check: never execute run_command in ask mode
                        if !is_agent && tc_name == "run_command" {
                            all_results.push((tc_id.clone(), ToolResult {
                                output: "Ask 模式下无法执行命令，请切换到 Agent 模式".to_string(),
                                is_error: true,
                            }));
                            continue;
                        }
                        let needs_confirm = AiToolExecutor::requires_confirm(tc_name, &confirm_level);

                        // Check if command is dangerous - force confirm even in auto mode
                        let cmd_str = serde_json::from_str::<serde_json::Value>(tc_args)
                            .ok()
                            .and_then(|v| v["command"].as_str().map(|s| s.to_string()))
                            .unwrap_or_default();
                        let is_dangerous = tc_name == "run_command" && AiToolExecutor::is_dangerous_with_rules(&cmd_str, &dangerous_commands);
                        let needs_confirm = needs_confirm || is_dangerous;

                        if needs_confirm {
                            let _ = event_tx.send(AgentEvent::ToolConfirm(ToolConfirmRequest {
                                msg_id: round_msg_id.clone(),
                                tool_call_id: tc_id.clone(),
                                tool_name: tc_name.clone(),
                                command: cmd_str.clone(),
                                auto_confirmed: false,
                                is_dangerous,
                            }));

                            let confirmed = loop {
                                let locked = match confirm_rx.lock() {
                                    Ok(l) => l,
                                    Err(_e) => {
                                        let _ = event_tx.send(AgentEvent::Error { message: "Confirm lock poisoned".into() });
                                        let _ = event_tx.send(AgentEvent::Done);
                                        return;
                                    }
                                };
                                match locked.recv() {
                                    Ok(ConfirmResponse::Confirmed(id)) => {
                                        if id == *tc_id { break true; }
                                    }
                                    Ok(ConfirmResponse::Rejected(id)) => {
                                        if id == *tc_id { break false; }
                                    }
                                    Err(_) => {
                                        let _ = event_tx.send(AgentEvent::Error { message: "Confirm channel closed".into() });
                                        let _ = event_tx.send(AgentEvent::Thinking { active: false });
                                        let _ = event_tx.send(AgentEvent::Done);
                                        return;
                                    }
                                }
                            };

                            if confirmed {
                                let result = executor.execute_tool(tc_name, tc_args);
                                all_results.push((tc_id.clone(), result));
                            } else {
                                all_results.push((tc_id.clone(), ToolResult {
                                    output: "用户拒绝了此操作".to_string(),
                                    is_error: false,
                                }));
                            }
                        } else {
                            // Auto-execute mode (confirm_level=none):
                            // Still send ToolConfirm so the script is visible in the chat bubble,
                            // but marked auto_confirmed=true (no confirm button needed).
                            if tc_name == "run_command" {
                                let cmd = serde_json::from_str::<serde_json::Value>(tc_args)
                                    .ok()
                                    .and_then(|v| v["command"].as_str().map(|s| s.to_string()))
                                    .unwrap_or_default();
                                let _ = event_tx.send(AgentEvent::ToolConfirm(ToolConfirmRequest {
                                    msg_id: round_msg_id.clone(),
                                    tool_call_id: tc_id.clone(),
                                    tool_name: tc_name.clone(),
                                    command: cmd,
                                    auto_confirmed: true,
                                    is_dangerous: false,
                                }));
                            }
                            let result = executor.execute_tool(tc_name, tc_args);
                            all_results.push((tc_id.clone(), result));
                        }
                    }

                    for (tc_id, result) in &all_results {
                        let _ = event_tx.send(AgentEvent::ToolResult {
                            tool_call_id: tc_id.clone(),
                            output: result.output.clone(),
                        });
                        current_messages.push(AiMessage {
                            role: "tool".into(),
                            content: result.output.clone(),
                            images: Vec::new(),
                            tool_call_id: Some(tc_id.clone()),
                            tool_calls: None,
                            name: None,
                        });
                    }

                    // Signal that we are about to start the next round of thinking
                    let _ = event_tx.send(AgentEvent::Thinking { active: true });
                }

                // 轮数耗尽：通过 Error 通道提示（前端渲染为独立消息，不覆盖正文）
                let _ = event_tx.send(AgentEvent::Error {
                    message: format!("已达 {MAX_ROUNDS} 轮工具调用上限，任务可能未完成；发送「继续」可接着执行"),
                });
                let _ = event_tx.send(AgentEvent::Thinking { active: false });
                let _ = event_tx.send(AgentEvent::Done);
            });
        });

        (confirm_tx, handle)
    }
}

/// Helper to call provider.chat_with_tools while satisfying borrow checker.
async fn provider_ref_chat(
    provider: &Box<dyn super::AiProvider>,
    messages: &[AiMessage],
    tools: &[super::AiToolDef],
    tx: mpsc::UnboundedSender<AiStreamEvent>,
) -> Result<(), Box<dyn std::error::Error + Send>> {
    provider.chat_with_tools(messages, tools, tx).await
}

/// Helper to call provider.chat_stream (no tools, for Ask mode).
#[allow(dead_code)]
async fn provider_ref_stream(
    provider: &Box<dyn super::AiProvider>,
    messages: &[AiMessage],
    tx: mpsc::UnboundedSender<AiStreamEvent>,
) -> Result<(), Box<dyn std::error::Error + Send>> {
    provider.chat_stream(messages, tx).await
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    NewRound { msg_id: String },
    Thinking { active: bool },
    Chunk { msg_id: String, content: String },
    ThinkingChunk { msg_id: String, content: String },
    ToolConfirm(ToolConfirmRequest),
    ToolResult { tool_call_id: String, output: String },
    Usage { input: u64, output: u64 },
    Error { message: String },
    Done,
}

#[derive(Debug, Clone)]
pub enum ConfirmResponse {
    Confirmed(String),
    Rejected(String),
}
