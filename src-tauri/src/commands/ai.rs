//! AI assistant Tauri commands.
//!
//! Provides the bridge between the React frontend and the AI agent engine.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;

use crate::ai::agent::{AgentEngine, AgentEvent, ConfirmResponse};
use crate::ai::context::TerminalContext;
use crate::ai::{AiConfig, AiMessage, AiProvider, AiStreamEvent};
use crate::ai::provider::create_provider;
use crate::state::AppState;

/// Shared AI provider and pending confirm channels.
pub struct AiState {
    pub provider: Arc<Mutex<Option<Box<dyn AiProvider>>>>,
    pub config: Arc<Mutex<AiConfig>>,
    /// Pending confirm channel senders, keyed by a session id.
    pub confirm_txs: tokio::sync::Mutex<std::collections::HashMap<String, std::sync::mpsc::Sender<ConfirmResponse>>>,
    /// Cancel flags for active AI streams, keyed by session id.
    pub cancel_flags: tokio::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
}

impl AiState {
    pub fn new() -> Self {
        Self {
            provider: Arc::new(Mutex::new(None)),
            config: Arc::new(Mutex::new(AiConfig::default())),
            confirm_txs: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            cancel_flags: tokio::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

/// Update AI configuration and recreate the provider.
#[tauri::command]
pub async fn update_ai_config(
    state: State<'_, Arc<AppState>>,
    ai_state: State<'_, Arc<AiState>>,
    config: AiConfig,
) -> Result<(), String> {
    // 以后端为准归一化：补全档案列表，并把激活档案写回兼容字段
    let mut config = config;
    config.ensure_profiles();
    config.apply_active_profile();
    // Save to config store
    {
        let mut cfg = state.config.lock().await;
        // Store AI config — we serialize it into the config file as a JSON field
        *ai_state.config.lock().expect("ai config lock poisoned") = config.clone();

        // Re-create provider
        match create_provider(&config) {
            Ok(provider) => {
                *ai_state.provider.lock().expect("ai provider lock poisoned") = Some(provider);
            }
            Err(e) => {
                tracing::warn!("Failed to create AI provider: {e}");
                *ai_state.provider.lock().expect("ai provider lock poisoned") = None;
            }
        }

        // Persist: store the AI config as a JSON string in the config file
        let ai_json = serde_json::to_string(&config).map_err(|e| e.to_string())?;
        cfg.data_mut().ai_config = Some(ai_json);
        cfg.save().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Get current AI configuration.
#[tauri::command]
pub async fn get_ai_config(
    ai_state: State<'_, Arc<AiState>>,
) -> Result<AiConfig, String> {
    Ok(ai_state.config.lock().expect("ai config lock poisoned").clone())
}

/// Load AI config from the persisted config file on startup.
pub fn load_ai_config_from_store(config_json: Option<&str>) -> AiConfig {
    if let Some(json) = config_json {
        if let Ok(mut cfg) = serde_json::from_str::<AiConfig>(json) {
            cfg.ensure_profiles();
            return cfg;
        }
    }
    AiConfig::default()
}

/// 切换激活的模型档案：写回兼容字段、重建 provider 并持久化，返回新配置供前端同步。
#[tauri::command]
pub async fn set_active_profile(
    state: State<'_, Arc<AppState>>,
    ai_state: State<'_, Arc<AiState>>,
    profile_id: String,
) -> Result<AiConfig, String> {
    let mut config = ai_state.config.lock().expect("ai config lock poisoned").clone();
    if !config.profiles.iter().any(|p| p.id == profile_id) {
        return Err(format!("模型档案不存在: {profile_id}"));
    }
    config.active_profile_id = profile_id;
    config.apply_active_profile();
    match create_provider(&config) {
        Ok(provider) => {
            *ai_state.provider.lock().expect("ai provider lock poisoned") = Some(provider);
        }
        Err(e) => {
            tracing::warn!("Failed to create AI provider after profile switch: {e}");
            *ai_state.provider.lock().expect("ai provider lock poisoned") = None;
        }
    }
    *ai_state.config.lock().expect("ai config lock poisoned") = config.clone();
    let ai_json = serde_json::to_string(&config).map_err(|e| e.to_string())?;
    let mut cfg = state.config.lock().await;
    cfg.data_mut().ai_config = Some(ai_json);
    cfg.save().map_err(|e| e.to_string())?;
    Ok(config)
}

/// Start an AI chat session with the agent engine.
/// `confirm_level_override`：聊天面板 Agent 快捷开关（"write"/"none"），Ask 模式传空按 "write" 处理（无 run_command 实际不生效）。
#[tauri::command]
pub async fn ai_chat(
    app: AppHandle,
    ai_state: State<'_, Arc<AiState>>,
    state: State<'_, Arc<AppState>>,
    messages: Vec<AiMessage>,
    context: TerminalContext,
    session_id: String,
    mode: String,
    confirm_level_override: Option<String>,
) -> Result<(), String> {
    let provider = ai_state.provider.clone();
    let config = ai_state.config.lock().expect("ai config lock poisoned").clone();


    let output_buffer = state.ai_output_buffer.clone();
    // 终端上下文：前端传来的 recent_output 恒为空，这里回填该 tab 输出缓冲的尾部，
    // 让系统提示里的"当前终端上下文"真正带上最近输出
    let mut context = context;
    if context.recent_output.is_empty() {
        let raw = output_buffer
            .lock()
            .ok()
            .and_then(|b| b.get(&session_id).cloned())
            .unwrap_or_default();
        let cleaned = strip_ansi_and_control(&String::from_utf8_lossy(&raw));
        let mut lines: Vec<String> = cleaned
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect();
        let tail = lines.split_off(lines.len().saturating_sub(40));
        context.recent_output = tail;
    }
    // 确认级别由聊天面板 Agent 快捷开关决定；Ask 模式无 run_command，不会用到
    let engine = AgentEngine::new(provider, confirm_level_override.unwrap_or_else(|| "write".to_string()), config.dangerous_commands);
    let engine = engine.with_output_buffer(output_buffer.clone());
    // run_command 走 SSH exec 静默通道（与 MCP 同机制）：不注入用户终端、
    // 不抢输入、不污染 shell 历史；cwd 延续发送时的终端目录保持路径连贯。
    let exec_ch = {
        let sessions = state.sessions.lock().await;
        sessions.get(&session_id).map(|h| h.exec_channel())
    };
    let engine = if let Some(ch) = exec_ch {
        let rt = state.runtime.clone();
        let has_cwd = !context.cwd.is_empty();
        let cwd_escaped = context.cwd.replace('\'', "'\\''");
        engine.with_command_executor(Arc::new(move |cmd: &str| -> String {
            let full = if has_cwd {
                format!("cd '{}' 2>/dev/null; {}", cwd_escaped, cmd)
            } else {
                cmd.to_string()
            };
            let ch2 = ch.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            rt.spawn(async move {
                let r = ch2.exec(full, std::time::Duration::from_secs(110)).await;
                let _ = tx.send(r);
            });
            match rx.recv_timeout(std::time::Duration::from_secs(120)) {
                Ok(Ok(out)) => {
                    let t = out.trim_end();
                    if t.is_empty() {
                        "(命令执行成功，无输出)".to_string()
                    } else {
                        t.to_string()
                    }
                }
                Ok(Err(e)) => format!("执行失败：{e}"),
                Err(_) => "命令超时（120s），可能仍在远端运行".to_string(),
            }
        }))
    } else {
        engine
    };

    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<AgentEvent>();

    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
    // ai_chat diag：核对系统提示词是否携带工具引导
    {
        let sys0 = messages.first().map(|m| m.content.clone()).unwrap_or_default();
        tracing::info!("[ai_chat diag] 勘查引导={} 系统提示长度={}", sys0.contains("list_remote_dir"), sys0.len());
    }

        let mut flags = ai_state.cancel_flags.lock().await;
        flags.insert(session_id.clone(), cancel_flag.clone());
    }

    let (confirm_tx, _join_handle) = engine.run_agent(messages, context, event_tx, &mode, cancel_flag);

    // Store the confirm sender
    {
        let mut txs = ai_state.confirm_txs.lock().await;
        txs.insert(session_id.clone(), confirm_tx);
    }

    // Pump events to the frontend
    let app_clone = app.clone();
    let session_id_clone = session_id.clone();
    tokio::spawn(async move {
        while let Some(event) = event_rx.recv().await {
            let payload = AiEventPayload {
                session_id: session_id_clone.clone(),
                event,
            };
            if app_clone.emit("ai-event", payload).is_err() {
                break;
            }
        }
    });

    Ok(())
}

/// Strip ANSI escape sequences and terminal control characters
/// to produce clean text suitable for AI consumption.
pub(crate) fn strip_ansi_and_control(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut result = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            // ANSI escape sequence
            0x1b => {
                i += 1;
                if i >= bytes.len() { break; }
                match bytes[i] {
                    // CSI: ESC [ ... letter
                    b'[' => {
                        i += 1;
                        while i < bytes.len() && !bytes[i].is_ascii_alphabetic() {
                            i += 1;
                        }
                        i += 1;
                    }
                    // OSC: ESC ] ... BEL or ESC \
                    b']' => {
                        i += 1;
                        while i < bytes.len() {
                            if bytes[i] == 0x07 { i += 1; break; }
                            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                                i += 2; break;
                            }
                            i += 1;
                        }
                    }
                    // Other ESC sequences: skip one more byte
                    _ => { i += 1; }
                }
            }
            // Skip carriage return, backspace, bell, vertical tab, form feed
            0x0d | 0x08 | 0x07 | 0x0b | 0x0c => { i += 1; }
            // Keep everything else
            _ => {
                result.push(bytes[i] as char);
                i += 1;
            }
        }
    }
    result.trim().to_string()
}

#[allow(dead_code)]  // exec 化后仅单测使用
/// 从（已清洗的）终端输出中解析并移除哨兵行 `__DSE_DONE_{token}_<退出码>__`。
/// PTY 回显的行含未展开的 `%s`（非数字）不会命中，避免在命令真正结束前误判完成。
/// 命中返回退出码；未命中返回 None 且不修改文本。
fn extract_exit_marker(text: &mut String, marker: &str) -> Option<i32> {
    let mut search_from = 0usize;
    while let Some(rel) = text[search_from..].find(marker) {
        let start = search_from + rel;
        let rest = &text[start + marker.len()..];
        let Some(rest) = rest.strip_prefix('_') else {
            search_from = start + marker.len();
            continue;
        };
        let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len == 0 || !rest[digits_len..].starts_with("__") {
            search_from = start + marker.len();
            continue;
        }
        let rc: i32 = rest[..digits_len].parse().ok()?;
        // 移除哨兵所在整行（含其行尾换行），保持喂给模型的输出干净
        let match_end = start + marker.len() + 1 + digits_len + 2;
        let line_start = text[..start].rfind('\n').map(|p| p + 1).unwrap_or(0);
        let mut cut_end = match_end;
        if text[cut_end..].starts_with('\r') {
            cut_end += 1;
        }
        if text[cut_end..].starts_with('\n') {
            cut_end += 1;
        }
        text.replace_range(line_start..cut_end, "");
        return Some(rc);
    }
    None
}

/// Respond to a tool confirmation request.
#[tauri::command]
pub async fn ai_confirm_tool(
    ai_state: State<'_, Arc<AiState>>,
    session_id: String,
    tool_call_id: String,
    confirmed: bool,
) -> Result<(), String> {
    let txs = ai_state.confirm_txs.lock().await;
    if let Some(tx) = txs.get(&session_id) {
        let response = if confirmed {
            ConfirmResponse::Confirmed(tool_call_id)
        } else {
            ConfirmResponse::Rejected(tool_call_id)
        };
        let _ = tx.send(response);
    }
    Ok(())
}

/// Cancel an active AI stream for the given session.
#[tauri::command]
pub async fn cancel_ai_stream(
    ai_state: State<'_, Arc<AiState>>,
    session_id: String,
) -> Result<(), String> {
    let mut flags = ai_state.cancel_flags.lock().await;
    if let Some(flag) = flags.remove(&session_id) {
        flag.store(true, Ordering::SeqCst);
        // Also drop the confirm channel to break out of tool confirm wait
        let mut txs = ai_state.confirm_txs.lock().await;
        txs.remove(&session_id);
    }
    Ok(())
}

/// 把对话记录压缩为一段摘要（上下文压缩用）。非流式，返回摘要文本。
#[tauri::command]
pub async fn ai_summarize(
    ai_state: State<'_, Arc<AiState>>,
    content: String,
) -> Result<String, String> {
    let provider = ai_state.provider.clone();
    // 与 ai_chat 相同：在独立线程内持 std Mutex 并 await，避免 guard 跨 await 破坏 Send
    tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("summarize: 创建运行时失败: {e}"))?;
        rt.block_on(async move {
            let prov = provider.lock().map_err(|_| "summarize: provider 锁中毒".to_string())?;
            let Some(ref p) = *prov else {
                return Err("AI provider 未配置".to_string());
            };
            let msgs = vec![
                AiMessage {
                    role: "system".into(),
                    content: "你是对话压缩助手。把用户给出的对话记录压缩成一段简明中文摘要，保留：任务目标、关键结论、执行过的命令及结果要点、未决事项。只输出摘要正文，不超过300字。".into(),
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: None,
                    name: None,
                },
                AiMessage {
                    role: "user".into(),
                    content,
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: None,
                    name: None,
                },
            ];
            // 事件走无界通道：chat_stream 结束后一次性收取，无需与接收循环并发
            let (tx, mut rx) = mpsc::unbounded_channel::<AiStreamEvent>();
            let res = tokio::time::timeout(std::time::Duration::from_secs(90), p.chat_stream(&msgs, tx)).await;
            let mut out = String::new();
            let mut stream_err: Option<String> = None;
            while let Ok(ev) = rx.try_recv() {
                match ev {
                    AiStreamEvent::Chunk(t) => out.push_str(&t),
                    AiStreamEvent::Error(e) => stream_err = Some(e),
                    _ => {}
                }
            }
            match res {
                Err(_) => Err("摘要请求超时（90s）".to_string()),
                Ok(Err(e)) => Err(format!("摘要请求失败: {e}")),
                Ok(Ok(())) => {
                    if let Some(e) = stream_err {
                        return Err(format!("摘要请求失败: {e}"));
                    }
                    let out = out.trim().to_string();
                    if out.is_empty() {
                        Err("摘要结果为空".to_string())
                    } else {
                        Ok(out)
                    }
                }
            }
        })
    })
    .await
    .map_err(|e| format!("summarize 任务失败: {e}"))?
}

/// 模型列表查询的单条结果（id + 可读名 + 可选的自动探测窗口大小）。
#[derive(serde::Serialize)]
pub struct AiModelInfo {
    pub id: String,
    pub name: String,
    /// 从端点探测到的上下文窗口（tokens）；探测不到为 None
    pub context_window: Option<u64>,
}

/// 查询端点可用模型列表（参考 Cherry Studio / LobeChat 的做法）：
/// Claude 走官方 GET /v1/models；其余一律 OpenAI 兼容 GET {endpoint}/models。
/// 传入的是弹窗草稿值（provider/endpoint/api_key），不依赖已保存配置。
#[tauri::command]
pub async fn ai_list_models(
    provider: String,
    endpoint: String,
    api_key: String,
) -> Result<Vec<AiModelInfo>, String> {
    let kind: crate::ai::AiProviderKind = serde_json::from_value(serde_json::json!(provider))
        .map_err(|_| format!("未知提供商: {provider}"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let is_claude = matches!(kind, crate::ai::AiProviderKind::Claude | crate::ai::AiProviderKind::Anthropic);
    let is_ollama = matches!(kind, crate::ai::AiProviderKind::Ollama);
    let base = if endpoint.trim().is_empty() {
        crate::ai::provider::default_endpoint_for_provider(&kind)
    } else {
        endpoint.trim().trim_end_matches('/').to_string()
    };
    let builder = if is_claude {
        let url = "https://api.anthropic.com/v1/models".to_string();
        client
            .get(&url)
            .header("x-api-key", &api_key)
            .header("anthropic-version", "2023-06-01")
    } else {
        let url = format!("{base}/models");
        client.get(&url).header("Authorization", format!("Bearer {api_key}"))
    };

    let resp = builder.send().await.map_err(|e| format!("请求失败: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("读取响应失败: {e}"))?;
    if !status.is_success() {
        let brief: String = text.chars().take(300).collect();
        return Err(format!("HTTP {status}: {brief}"));
    }
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("解析响应失败: {e}"))?;
    let arr = v
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| "响应中没有 data 数组（端点可能不支持模型查询）".to_string())?;
    let mut models: Vec<AiModelInfo> = arr
        .iter()
        .filter_map(|m| {
            let id = m.get("id").and_then(|i| i.as_str())?.to_string();
            let name = m
                .get("display_name")
                .and_then(|n| n.as_str())
                .unwrap_or(&id)
                .to_string();
            // 列表内联的窗口字段：OpenRouter context_length / Anthropic max_input_tokens / vLLM max_model_len
            let context_window = ["context_length", "max_input_tokens", "max_model_len"]
                .iter()
                .find_map(|k| m.get(*k).and_then(|x| x.as_u64()));
            Some(AiModelInfo { id, name, context_window })
        })
        .collect();

    // 自动探测上下文窗口（尽力而为，失败留空走默认）：
    // - Ollama: 原生 POST {host}/api/show → model_info 里 "<arch>.context_length"
    // - 其余 OpenAI 兼容: GET {base}/models/{id} → vLLM 等返回 max_model_len
    let missing: Vec<usize> = models
        .iter()
        .enumerate()
        .filter(|(_, m)| m.context_window.is_none())
        .map(|(i, _)| i)
        .take(30)
        .collect();
    if !missing.is_empty() && !is_claude {
        let probes = missing.into_iter().map(|i| {
            let client = client.clone();
            let id = models[i].id.clone();
            let base = base.clone();
            let api_key = api_key.clone();
            async move {
                let cw = if is_ollama {
                    let native = base.trim_end_matches("/v1").trim_end_matches('/');
                    let resp = client
                        .post(format!("{native}/api/show"))
                        .json(&serde_json::json!({ "name": id }))
                        .send()
                        .await
                        .ok()?
                        .json::<serde_json::Value>()
                        .await
                        .ok()?;
                    resp.get("model_info")?.as_object()?.iter().find_map(|(k, v)| {
                        k.ends_with(".context_length").then(|| v.as_u64()).flatten()
                    })
                } else {
                    let resp = client
                        .get(format!("{base}/models/{id}"))
                        .header("Authorization", format!("Bearer {api_key}"))
                        .send()
                        .await
                        .ok()?
                        .json::<serde_json::Value>()
                        .await
                        .ok()?;
                    resp.get("max_model_len").and_then(|x| x.as_u64())
                };
                Some((i, cw?))
            }
        });
        for (i, cw) in futures::future::join_all(probes).await.into_iter().flatten() {
            models[i].context_window = Some(cw);
        }
    }

    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
}

/// 为对话生成 10 字以内的短标题（历史列表用）。非流式，失败由调用方降级处理。
#[tauri::command]
pub async fn ai_generate_title(
    ai_state: State<'_, Arc<AiState>>,
    content: String,
) -> Result<String, String> {
    let provider = ai_state.provider.clone();
    tracing::info!("ai_generate_title: 收到请求，输入 {} 字符", content.chars().count());
    // 与 ai_summarize 相同：在独立线程内持 std Mutex 并 await，避免 guard 跨 await 破坏 Send
    tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("title: 创建运行时失败: {e}"))?;
        rt.block_on(async move {
            let prov = provider.lock().map_err(|_| "title: provider 锁中毒".to_string())?;
            let Some(ref p) = *prov else {
                return Err("AI provider 未配置".to_string());
            };
            let msgs = vec![
                AiMessage {
                    role: "system".into(),
                    content: "为给出的对话生成一个中文短标题：不超过12个字，直接概括主题，无标点无引号无书名号，只输出标题本身。".into(),
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: None,
                    name: None,
                },
                AiMessage {
                    role: "user".into(),
                    content,
                    images: Vec::new(),
                    tool_call_id: None,
                    tool_calls: None,
                    name: None,
                },
            ];
            let (tx, mut rx) = mpsc::unbounded_channel::<AiStreamEvent>();
            let res = tokio::time::timeout(std::time::Duration::from_secs(30), p.chat_stream(&msgs, tx)).await;
            let mut out = String::new();
            let mut stream_err: Option<String> = None;
            while let Ok(ev) = rx.try_recv() {
                match ev {
                    AiStreamEvent::Chunk(t) => out.push_str(&t),
                    AiStreamEvent::Error(e) => stream_err = Some(e),
                    _ => {}
                }
            }
            match res {
                Err(_) => Err("标题请求超时（30s）".to_string()),
                Ok(Err(e)) => Err(format!("标题请求失败: {e}")),
                Ok(Ok(())) => {
                    if let Some(e) = stream_err {
                        return Err(format!("标题请求失败: {e}"));
                    }
                    // 清洗：去控制符/引号/书名号，截断到 24 字符，空结果视为失败
                    let clean: String = out
                        .trim()
                        .chars()
                        .filter(|c| !c.is_control() && !matches!(c, '"' | '\'' | '「' | '」' | '《' | '》'))
                        .take(24)
                        .collect();
                    let clean = clean.trim().to_string();
                    if clean.is_empty() {
                        Err("标题结果为空".to_string())
                    } else {
                        tracing::info!("ai_generate_title: 生成成功「{clean}」");
                        Ok(clean)
                    }
                }
            }
        })
    })
    .await
    .map_err(|e| format!("title 任务失败: {e}"))?
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AiEventPayload {
    pub session_id: String,
    pub event: AgentEvent,
}

#[cfg(test)]
mod tests {
    use super::extract_exit_marker;

    #[test]
    fn exit_marker_parsed_and_line_removed() {
        let mut out = "hello\n__DSE_DONE_tok1_3__".to_string();
        assert_eq!(extract_exit_marker(&mut out, "__DSE_DONE_tok1"), Some(3));
        assert_eq!(out, "hello\n");
    }

    #[test]
    fn echoed_unexpanded_marker_is_ignored() {
        // shell 回显的注入行含字面 %s，不能视为命令结束
        let mut out = "ls; printf '\\n__DSE_DONE_tok2_%s__\\n' \"$?\"".to_string();
        assert_eq!(extract_exit_marker(&mut out, "__DSE_DONE_tok2"), None);
        // 真实哨兵出现后（回显在前），仍应正确命中并只删除哨兵行
        out.push_str("\nfile list\n__DSE_DONE_tok2_0__");
        assert_eq!(extract_exit_marker(&mut out, "__DSE_DONE_tok2"), Some(0));
        assert!(out.contains("file list"));
        assert!(!out.contains("__DSE_DONE_tok2_0__"));
    }
}
