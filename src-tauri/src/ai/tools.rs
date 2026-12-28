//! AI Tool executor.

use super::AiToolDef;
use super::context::TerminalContext;
use super::DangerousCommandRule;
use serde_json::Value;
use std::sync::Arc;

/// 远程勘查工具桥函数：同步签名，内部经 std channel 桥接主 runtime 的异步能力
// 预留闭包注入机制（当前主路径为全局桥）
#[allow(dead_code)]
pub type RemoteToolFn = Arc<dyn Fn(&str, &Value) -> Result<String, String> + Send + Sync>;

#[derive(Debug, Clone)]
pub struct ToolResult {
    pub output: String,
    #[allow(dead_code)]
    pub is_error: bool,
}

/// 工具输出回灌进对话前的兜底截断：命令输出（如 `find /`、`cat` 大文件）
/// 可能几十 MB，不截断会让 Agent 每轮 token 爆炸并烧钱。保留头尾、掐掉中间，
/// 头尾通常含命令本身与最终结果，中间多为重复日志。
fn clamp_tool_output(s: String) -> String {
    const MAX_CHARS: usize = 8000;
    let count = s.chars().count();
    if count <= MAX_CHARS {
        return s;
    }
    let head: String = s.chars().take(3000).collect();
    let tail: String = s.chars().skip(count - 4000).collect();
    format!("{head}\n\n[... 输出过长，中间 {} 字符已省略 ...]\n\n{tail}", count - 7000)
}

pub struct AiToolExecutor {
    context: TerminalContext,
    command_executor: Option<Arc<dyn Fn(&str) -> String + Send + Sync>>,
    output_buffer: Option<Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>>,
    /// 远程勘查工具桥（list_remote_dir/read_remote_file/get_host_stats），
    /// 同步闭包经 std channel 桥接主 runtime（同 command_executor 模式）
    remote_tools: Option<Arc<dyn Fn(&str, &Value) -> Result<String, String> + Send + Sync>>,
}

impl AiToolExecutor {
    pub fn new(context: TerminalContext) -> Self {
        Self { context, command_executor: None, output_buffer: None, remote_tools: None }
    }

    pub fn with_command_executor(mut self, f: Arc<dyn Fn(&str) -> String + Send + Sync>) -> Self {
        self.command_executor = Some(f);
        self
    }

    #[allow(dead_code)]
    pub fn with_remote_tools(mut self, f: RemoteToolFn) -> Self {
        self.remote_tools = Some(f);
        self
    }

    pub fn with_output_buffer(mut self, buf: Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>) -> Self {
        self.output_buffer = Some(buf);
        self
    }

    pub fn get_tool_definitions() -> Vec<AiToolDef> {
        vec![
            AiToolDef {
                name: "suggest_command".into(),
                description: "为用户建议一条 shell 命令，并附上说明".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "建议的 shell 命令" },
                        "explain": { "type": "string", "description": "命令的用途说明" }
                    },
                    "required": ["command", "explain"]
                }),
            },
            AiToolDef {
                name: "read_output".into(),
                description: "读取终端最近输出的内容".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "lines": { "type": "integer", "description": "读取的行数", "default": 50 }
                    },
                    "required": []
                }),
            },
            AiToolDef {
                name: "get_cwd".into(),
                description: "获取当前终端的工作目录".to_string(),
                parameters: serde_json::json!({ "type": "object", "properties": {}, "required": [] }),
            },
            AiToolDef {
                name: "get_history".into(),
                description: "获取最近执行的命令历史".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "count": { "type": "integer", "description": "返回的命令条数", "default": 10 }
                    },
                    "required": []
                }),
            },
            AiToolDef {
                name: "run_command".into(),
                description: "在终端中执行一条命令并返回输出结果".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "要执行的 shell 命令" }
                    },
                    "required": ["command"]
                }),
            },
            AiToolDef {
                name: "list_remote_dir".into(),
                description: "通过 SFTP 列出远程服务器目录内容，返回结构化 JSON（name/is_dir/size/modified/perm/owner），比解析 ls 输出可靠".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "远程目录绝对路径" }
                    },
                    "required": ["path"]
                }),
            },
            AiToolDef {
                name: "read_remote_file".into(),
                description: "通过 SFTP 读取远程文本文件（配置/日志/脚本），最多约 200KB，超出截断".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "远程文件绝对路径" }
                    },
                    "required": ["path"]
                }),
            },
            AiToolDef {
                name: "get_host_stats".into(),
                description: "获取远程主机资源快照（CPU/内存/交换区/磁盘分区/负载），运维巡检首选".to_string(),
                parameters: serde_json::json!({ "type": "object", "properties": {}, "required": [] }),
            },
        ]
    }

    /// Tools available in Ask mode: everything except `run_command`.
    /// In Ask mode the AI can gather context and suggest commands,
    /// but cannot execute them directly.
    pub fn get_ask_mode_tool_definitions() -> Vec<AiToolDef> {
        Self::get_tool_definitions()
            .into_iter()
            .filter(|t| t.name != "run_command")
            .collect()
    }

    /// Check if a command is dangerous based on the provided rules.
    /// A command is dangerous if any *enabled* rule's pattern is found
    /// (case-insensitive) in the command string.
    pub fn is_dangerous_with_rules(cmd: &str, rules: &[DangerousCommandRule]) -> bool {
        let lower = cmd.to_lowercase();
        rules.iter().any(|r| r.enabled && lower.contains(&r.pattern.to_lowercase()))
    }

    /// Legacy hardcoded check — kept for backward compat but no longer used
    /// by the agent loop. Prefer `is_dangerous_with_rules`.
    #[allow(dead_code)]
    fn is_dangerous_command(cmd: &str) -> bool {
        let lower = cmd.to_lowercase();
        // Any rm command is dangerous
        lower.contains("rm ") || lower.contains("rm\t") || lower.trim() == "rm"
            || lower.contains("rmdir")
            || lower.contains("rm -rf") || lower.contains("rm -fr")
            || lower.contains("mkfs")
            || lower.contains("dd if=")
            || lower.contains("> /dev/sd")
            || lower.contains("shutdown")
            || lower.contains("reboot")
            || lower.contains("halt")
            || lower.contains("init 0")
            || lower.contains("init 6")
            || lower.contains(":(){:|:&};:")
            || lower.contains("chmod -r 777 /")
            || lower.contains("chown -r")
            || (lower.contains("kill") && lower.contains("-9"))
            || lower.contains("pkill")
            || lower.contains("killall")
            || lower.contains("iptables -f")
            || lower.contains("fdisk")
            || lower.contains("parted")
            || lower.contains("wipe")
            || lower.contains("shred")
            || lower.contains("> /dev/null")
            || lower.contains("mv ") && lower.contains(" /")
            || lower.contains("cp ") && lower.contains(" /") && lower.contains("*")
    }

    pub fn requires_confirm(tool_name: &str, confirm_level: &str) -> bool {
        match tool_name {
            // 只有真正执行命令才需确认；suggest_command 无副作用，永不确认
            "run_command" => confirm_level != "none",
            _ => false,
        }
    }

    /// Check if a command is dangerous AND should be confirmed even in auto mode.
    /// Uses the legacy hardcoded list — prefer `is_dangerous_with_rules`.
    #[allow(dead_code)]
    pub fn is_dangerous(cmd: &str) -> bool {
        Self::is_dangerous_command(cmd)
    }

    pub fn execute_tool(&self, tool_name: &str, arguments: &str) -> ToolResult {
        match tool_name {
            "read_output" => self.exec_read_output(arguments),
            "get_cwd" => self.exec_get_cwd(),
            "get_history" => self.exec_get_history(arguments),
            "suggest_command" => self.exec_suggest_command(arguments),
            "run_command" => self.exec_run_command(arguments),
            "list_remote_dir" | "read_remote_file" | "get_host_stats" => {
                let args: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
                match &self.remote_tools {
                    Some(f) => {
                        match f(tool_name, &args) {
                            Ok(o) => ToolResult { output: clamp_tool_output(o), is_error: false },
                            Err(e) => ToolResult { output: e, is_error: true },
                        }
                    }
                    None => remote_tool_via_state(tool_name, &args, &self.context.tab_id)
                        .map(|o| ToolResult { output: clamp_tool_output(o), is_error: false })
                        .unwrap_or_else(|e| ToolResult { output: e, is_error: true }),
                }
            }
            _ => ToolResult { output: format!("Unknown tool: {}", tool_name), is_error: true },
        }
    }

    fn exec_suggest_command(&self, arguments: &str) -> ToolResult {
        let v: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
        let cmd = v["command"].as_str().unwrap_or("");
        let explain = v["explain"].as_str().unwrap_or("");
        ToolResult {
            output: if explain.is_empty() { cmd.to_string() } else { format!("{}\n说明: {}", cmd, explain) },
            is_error: false,
        }
    }

    fn exec_run_command(&self, arguments: &str) -> ToolResult {
        let cmd = serde_json::from_str::<Value>(arguments)
            .ok()
            .and_then(|v| v["command"].as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if cmd.is_empty() {
            return ToolResult { output: "No command provided".to_string(), is_error: true };
        }
        if let Some(ref executor) = self.command_executor {
            ToolResult { output: clamp_tool_output(executor(&cmd)), is_error: false }
        } else {
            ToolResult { output: format!("Command '{}' sent to terminal. Check terminal for output.", cmd), is_error: false }
        }
    }

    fn exec_read_output(&self, arguments: &str) -> ToolResult {
        let lines = serde_json::from_str::<Value>(arguments)
            .ok()
            .and_then(|v| v["lines"].as_i64())
            .unwrap_or(50)
            .clamp(1, 300) as usize; // 模型可能传天文数字，封顶防 token 爆炸

        // Try the shared output buffer first (captures live terminal output)
        if let Some(ref buf) = self.output_buffer {
            if let Ok(buf) = buf.lock() {
                // Read from any tab's buffer (take the first available)
                for (_, bytes) in buf.iter() {
                    let text = String::from_utf8_lossy(bytes);
                    let cleaned = strip_ansi_inline(&text);
                    if !cleaned.is_empty() {
                        let lines_vec: Vec<&str> = cleaned.lines().collect();
                        let start = if lines_vec.len() > lines { lines_vec.len() - lines } else { 0 };
                        let result = lines_vec[start..].join("\n");
                        return ToolResult { output: clamp_tool_output(result), is_error: false };
                    }
                }
            }
        }

        // Fallback to context's recent_output
        let output: String = self.context.recent_output.iter()
            .rev().take(lines).rev()
            .cloned().collect::<Vec<_>>().join("\n");
        ToolResult { output: clamp_tool_output(if output.is_empty() { "(no output)".to_string() } else { output }), is_error: false }
    }

    fn exec_get_cwd(&self) -> ToolResult {
        ToolResult {
            output: if self.context.cwd.is_empty() { "(unknown)".to_string() } else { self.context.cwd.clone() },
            is_error: false,
        }
    }

    fn exec_get_history(&self, arguments: &str) -> ToolResult {
        let count = serde_json::from_str::<Value>(arguments)
            .ok()
            .and_then(|v| v["count"].as_i64())
            .unwrap_or(10) as usize;
        let items: Vec<&str> = self.context.command_history.iter()
            .rev().take(count).rev().map(|s| s.as_str()).collect();
        let output = items.join("\n");
        ToolResult { output: if output.is_empty() { "(no history)".to_string() } else { output }, is_error: false }
    }
}

/// Simple inline ANSI escape sequence stripper for terminal output.
fn strip_ansi_inline(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut result = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            0x1b => {
                i += 1;
                if i >= bytes.len() { break; }
                match bytes[i] {
                    b'[' => {
                        i += 1;
                        while i < bytes.len() && !bytes[i].is_ascii_alphabetic() { i += 1; }
                        i += 1;
                    }
                    b']' => {
                        i += 1;
                        while i < bytes.len() {
                            if bytes[i] == 0x07 { i += 1; break; }
                            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' { i += 2; break; }
                            i += 1;
                        }
                    }
                    _ => { i += 1; }
                }
            }
            0x0d | 0x08 | 0x07 => { i += 1; }
            _ => { result.push(bytes[i] as char); i += 1; }
        }
    }
    result.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::clamp_tool_output;

    #[test]
    fn clamp_keeps_short_output_intact() {
        let s = "a".repeat(7000);
        assert_eq!(clamp_tool_output(s.clone()), s);
    }

    #[test]
    fn clamp_truncates_long_output_with_head_and_tail() {
        let s: String = "0123456789".chars().cycle().take(20000).collect();
        let out = clamp_tool_output(s);
        assert!(out.starts_with("0123456789"));
        assert!(out.ends_with("0123456789"));
        assert!(out.contains("中间 13000 字符已省略"));
        // 多字节字符不应 panic（按 char 计数）
        let cjk: String = "中".repeat(20000);
        let out = clamp_tool_output(cjk);
        assert!(out.contains("已省略"));
    }
}

// ---------------------------------------------------------------------------
// 全局远程勘查工具桥：lib.rs 启动时注入 AppState，工具执行线程经 std channel
// 桥接主 runtime 的 SFTP/采样能力（agent 循环运行在独立线程，无法直接 await）
// ---------------------------------------------------------------------------

static APP_STATE: std::sync::OnceLock<Arc<crate::state::AppState>> = std::sync::OnceLock::new();

/// lib.rs 启动时调用一次（幂等）
pub fn set_app_state(s: Arc<crate::state::AppState>) {
    let _ = APP_STATE.set(s);
}

pub(crate) fn remote_tool_via_state(tool_name: &str, args: &Value, tab_id: &str) -> Result<String, String> {
    let st = APP_STATE.get().ok_or_else(|| "应用状态未初始化".to_string())?.clone();
    let tab = tab_id.to_string();
    if tab.is_empty() {
        return Err("当前上下文缺少会话 tab_id，远程勘查工具不可用".to_string());
    }
    let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if tool_name != "get_host_stats" && path.is_empty() {
        return Err("缺少 path 参数".to_string());
    }
    let (ack_tx, ack_rx) = std::sync::mpsc::channel();
    let tool = tool_name.to_string();
    let runtime = st.runtime.clone();
    runtime.spawn(async move {
        let result: Result<String, String> = match tool.as_str() {
            "get_host_stats" => {
                let cached = st.remote_stats_cache.lock().ok().and_then(|c| c.get(&tab).cloned());
                match cached {
                    Some((at_ms, ev)) => {
                        let age = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis().saturating_sub(at_ms) / 1000)
                            .unwrap_or(0);
                        serde_json::to_string_pretty(&serde_json::json!({
                            "sampled_seconds_ago": age,
                            "stats": ev
                        }))
                        .map_err(|e| e.to_string())
                    }
                    None => Err("该会话暂无采样数据（连接约 1 分钟后重试）".to_string()),
                }
            }
            "list_remote_dir" | "read_remote_file" => {
                let cmd_tx = {
                    let sessions = st.sessions.lock().await;
                    sessions.get(&tab).and_then(|h| h.sftp.as_ref()).map(|s| s.commands.clone())
                };
                let Some(cmd_tx) = cmd_tx else {
                    let _ = ack_tx.send(Err("该会话不支持 SFTP（未连接或不是 SSH 会话）".to_string())); return;
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let send = if tool == "list_remote_dir" {
                    // 不分页：limit=usize::MAX 时 worker 返回纯 JSON 数组（与本工具历史格式一致）
                    cmd_tx.send(crate::session::sftp::SftpCommand::ListDirSync {
                        path,
                        offset: 0,
                        limit: usize::MAX,
                        done: tx,
                    })
                } else {
                    cmd_tx.send(crate::session::sftp::SftpCommand::ReadFileSync {
                        remote: path,
                        max_bytes: 200 * 1024,
                        done: tx,
                    })
                };
                if send.is_err() {
                    let _ = ack_tx.send(Err("SFTP 通道已关闭".to_string())); return;
                }
                match tokio::time::timeout(std::time::Duration::from_secs(100), rx).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(_)) => Err("SFTP 结果通道已关闭".to_string()),
                    Err(_) => Err("SFTP 操作超时".to_string()),
                }
            }
            other => Err(format!("未知勘查工具: {other}")),
        };
        let _ = ack_tx.send(result);
    });
    ack_rx
        .recv_timeout(std::time::Duration::from_secs(110))
        .map_err(|_| "勘查工具超时".to_string())?
}
