//! MCP server — 供外部 AI Agent（Claude / Cursor / opencode 等）通过本机
//! Streamable HTTP 调用 Dshell 的活动会话能力。
//!
//! 安全边界：
//! - 只监听 127.0.0.1，绝不绑定 0.0.0.0；
//! - 所有请求必须携带 `Authorization: Bearer <token>`（设置页生成，落盘加密）；
//! - exec_command 复用 AI Agent 同一套危险命令规则，命中即拒绝；
//! - 默认关闭，用户显式开启后才监听端口。

use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Request, State},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Router,
};
use rmcp::{
    handler::server::wrapper::Parameters,
    model::{
        CallToolResponse, CallToolResult, ContentBlock, ElicitRequest, ElicitRequestParams,
        ErrorData, InputRequest, InputRequests, InputRequiredResult, ProtocolVersion,
    },
    tool, tool_handler, tool_router,
    transport::streamable_http_server::{
        session::local::LocalSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
    ServerHandler,
};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::ai::tools::AiToolExecutor;
use crate::ai::{default_dangerous_commands, DangerousCommandRule};
use crate::config::Secret;
use crate::session::sftp::SftpCommand;
use crate::state::AppState;

/// MCP 服务的运行时状态（挂在 AppState 上，供设置页查询/重启）
#[derive(Default)]
pub struct McpRuntime {
    task: Option<tokio::task::JoinHandle<()>>,
    cancel: Option<CancellationToken>,
    /// 正在监听的端口；None = 未运行
    pub port: Option<u16>,
    /// 最近一次启动失败原因（如端口被占用）
    pub error: Option<String>,
}

impl McpRuntime {
    pub fn running(&self) -> bool {
        self.port.is_some()
    }
}

/// 停止当前 MCP 服务（幂等）
pub fn stop(state: &Arc<AppState>) {
    let mut rt = state.mcp.lock().expect("mcp state lock poisoned");
    if let Some(ct) = rt.cancel.take() {
        ct.cancel();
    }
    if let Some(task) = rt.task.take() {
        task.abort();
    }
    rt.port = None;
    rt.error = None;
}

/// 按当前配置重启 MCP 服务：未启用则仅停止；启用则确保 token 存在并重新监听。
pub async fn restart(state: Arc<AppState>) {
    stop(&state);
    let (enabled, port) = {
        let cfg = state.config.lock().await;
        (cfg.data().mcp_enabled, cfg.data().mcp_port)
    };
    if !enabled {
        return;
    }
    // 启动空闲会话回收协程（进程内仅一次）
    spawn_session_reaper(state.clone());
    let token = ensure_token(&state).await;
    let ct = CancellationToken::new();

    let st = state.clone();
    let service_factory = move || Ok(DshellMcp { state: st.clone() });
    let config = StreamableHttpServerConfig::default()
        // legacy 协议（Claude Code 等）必须有会话通道，否则服务端无法反向发起
        // elicitation 确认；2026-07-28+ 客户端（OpenCode）仍按规范走无状态 MRTR
        .with_legacy_session_mode(true)
        .with_json_response(true)
        .with_cancellation_token(ct.child_token());
    let service: StreamableHttpService<DshellMcp, LocalSessionManager> =
        StreamableHttpService::new(service_factory, LocalSessionManager::default().into(), config);
    let app = Router::new()
        .nest_service("/mcp", service)
        .layer(middleware::from_fn_with_state(Arc::new(token), require_token));

    match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
        Ok(listener) => {
            let ct2 = ct.clone();
            let task = state.runtime.spawn(async move {
                let _ = axum::serve(listener, app)
                    .with_graceful_shutdown(async move { ct2.cancelled().await })
                    .await;
            });
            let mut rt = state.mcp.lock().expect("mcp state lock poisoned");
            rt.task = Some(task);
            rt.cancel = Some(ct);
            rt.port = Some(port);
            rt.error = None;
            tracing::info!("MCP server listening on http://127.0.0.1:{port}/mcp");
        }
        Err(e) => {
            let mut rt = state.mcp.lock().expect("mcp state lock poisoned");
            rt.error = Some(format!("监听 127.0.0.1:{port} 失败：{e}"));
            tracing::warn!("MCP server bind failed on port {port}: {e}");
        }
    }
}

/// 返回现有 token；为空时生成 64 位随机 token 并持久化（save 内统一加密）
pub async fn ensure_token(state: &Arc<AppState>) -> String {
    let mut cfg = state.config.lock().await;
    if cfg.data().mcp_token.is_empty() {
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        cfg.data_mut().mcp_token = Secret::new(token.clone());
        if let Err(e) = cfg.save() {
            tracing::error!("持久化 MCP token 失败: {e}");
        }
        token
    } else {
        cfg.data().mcp_token.as_str().to_string()
    }
}

/// 重新生成 token（怀疑泄漏时用），返回新 token 明文
pub async fn regenerate_token(state: &Arc<AppState>) -> String {
    {
        let mut cfg = state.config.lock().await;
        cfg.data_mut().mcp_token = Secret::new(String::new());
    }
    let token = ensure_token(state).await;
    // token 变了，运行中的服务要用新 token 重新挂载
    if state.mcp.lock().map(|rt| rt.running()).unwrap_or(false) {
        restart(state.clone()).await;
    }
    token
}

/// Bearer token 鉴权中间件。本机单用户场景，等值比较已够用。
async fn require_token(State(token): State<Arc<String>>, req: Request, next: Next) -> Response {
    let provided = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided == format!("Bearer {}", token.as_str()) {
        next.run(req).await
    } else {
        (StatusCode::UNAUTHORIZED, "invalid or missing bearer token").into_response()
    }
}

// --- MCP tools ---------------------------------------------------------------

/// 危险命令确认（MRTR）的 requestState 标识：客户端重试时原样回传
const DANGER_CONFIRM_STATE: &str = "dshell-danger-confirm";

/// 全局 AppHandle：MCP 服务运行在 Tauri 命令上下文之外，向前端 emit 确认事件靠它
/// （lib.rs setup 时注入一次）
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

pub fn set_app_handle(handle: tauri::AppHandle) {
    let _ = APP.set(handle);
}

/// stdio 实例标记：确认结束后自动重新隐藏窗口
/// （HTTP 模式的 GUI 实例是用户主动打开的，绝不能自动隐藏）
static STDIO_CONFIRM_UI: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn mark_stdio_confirm_ui() {
    STDIO_CONFIRM_UI.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// stdio 实例的僵尸防护看门狗：父进程（MCP 客户端）消失 → 本进程随之退出。
///
/// 为什么不用时间型空闲超时：客户端"活着但暂时没请求"是正常形态，按时间判定
/// 会把这种正常连接误杀（OpenCode 表现为 Connection closed）。父进程死亡才是
/// 僵尸的唯一确定信号——客户端进程消失后其管道句柄随进程表销毁，EOF 未必
/// 及时送达，但父 pid 从进程快照里消失是可靠的。父进程活着则永不退出。
#[cfg(windows)]
pub fn spawn_stdio_parent_watchdog(rt: tokio::runtime::Handle) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;

    const INVALID: *mut core::ffi::c_void = -1_isize as *mut core::ffi::c_void;

    // 以快照方式查 pid 是否存活（快照失败时保守返回 true：宁可不杀不可误杀）
    fn pid_alive(pid: u32) -> bool {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID {
                return true;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut found = false;
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    if entry.th32ProcessID == pid {
                        found = true;
                        break;
                    }
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
            found
        }
    }

    // 启动时定位父进程 pid（父进程已不在快照中则不设防，仅依赖 stdin EOF）
    let Some(ppid) = (|| -> Option<u32> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID {
                return None;
            }
            let me = GetCurrentProcessId();
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ppid = None;
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    if entry.th32ProcessID == me {
                        ppid = Some(entry.th32ParentProcessID);
                        break;
                    }
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
            ppid.filter(|p| *p != 0 && pid_alive(*p))
        }
    })() else {
        return;
    };

    rt.spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if !pid_alive(ppid) {
                tracing::warn!("stdio MCP 父进程 {ppid} 已消失，子进程随之退出（僵尸防护）");
                std::process::exit(0);
            }
        }
    });
}

/// 非 Windows 平台无 ToolHelp 快照，保持仅依赖 stdin EOF 退出
#[cfg(not(windows))]
pub fn spawn_stdio_parent_watchdog(_rt: tokio::runtime::Handle) {}

/// 界面确认降级：把危险命令确认弹窗推到 Dshell 前端，等待用户回执（超时=拒绝）
async fn ui_confirm(state: &Arc<AppState>, target: &str, cmd: &str) -> bool {
    let Some(app) = APP.get() else {
        tracing::warn!("MCP 界面确认不可用（AppHandle 未注入），按拒绝处理: {cmd}");
        return false;
    };
    use tauri::Emitter;
    // 唤起窗口：stdio 二次确认模式下主窗口是隐藏的，确认前必须浮现并抢焦点；
    // GUI 常规模式下窗口本就可见，重复 show/focus 无副作用
    {
        use tauri::Manager;
        let a2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = a2.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        });
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    state
        .mcp_pending_confirm
        .lock()
        .expect("mcp confirm lock poisoned")
        .insert(id.clone(), tx);
    let _ = app.emit(
        "mcp-danger-confirm",
        serde_json::json!({ "id": id, "target": target, "command": cmd }),
    );
    tracing::warn!("MCP 危险命令已推送到 Dshell 界面等待确认: [{target}] {cmd}");
    // 120s 兜底：多数 MCP 客户端对单次 tool call 的超时在 60~180s，取中间值，超时 fail-closed
    let approved = match tokio::time::timeout(Duration::from_secs(120), rx).await {
        Ok(Ok(approved)) => approved,
        _ => {
            // 超时/通道断开：通知前端关掉这个已经没人等的确认框，避免残留
            use tauri::Emitter;
            let _ = app.emit("mcp-danger-confirm-expired", serde_json::json!({ "id": id }));
            false
        }
    };
    state
        .mcp_pending_confirm
        .lock()
        .expect("mcp confirm lock poisoned")
        .remove(&id);
    // stdio 二次确认模式：确认后重新隐藏窗口（HTTP 模式为用户主动打开的 GUI，保持可见）
    if STDIO_CONFIRM_UI.load(std::sync::atomic::Ordering::Relaxed) {
        use tauri::Manager;
        let a3 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = a3.get_webview_window("main") {
                let _ = w.hide();
            }
        });
    }
    approved
}

/// MCP 后台会话空闲回收：tab_id → 最后活动时间。
/// agent 可能忘记 disconnect（上下文截断/任务中断），不能让 mcp- 会话无限堆积
/// （每个都占用 SSH 连接 + SFTP worker + 远端 sshd 会话，且 UI 不可见无法手动清理）。
static MCP_LAST_ACTIVE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
> = std::sync::OnceLock::new();

fn mcp_active() -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>> {
    MCP_LAST_ACTIVE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// MCP 会话空闲超过该时长即自动断开；agent 下次操作时透明重连
const MCP_SESSION_IDLE_TTL: Duration = Duration::from_secs(600);

/// 记录会话活动（connect/exec/upload 均刷新）
fn touch_mcp_session(tab_id: &str) {
    if let Ok(mut m) = mcp_active().lock() {
        m.insert(tab_id.to_string(), std::time::Instant::now());
    }
}

/// 移除会话的活动记录（disconnect 时调用）
fn untouch_mcp_session(tab_id: &str) {
    if let Ok(mut m) = mcp_active().lock() {
        m.remove(tab_id);
    }
}

/// 空闲回收协程（进程内只启动一次）：每分钟扫描，断开空闲超限的 mcp- 会话
fn spawn_session_reaper(state: Arc<AppState>) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    let runtime = state.runtime.clone();
    STARTED.call_once(|| {
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let stale: Vec<String> = {
                    let Ok(m) = mcp_active().lock() else { continue };
                    m.iter()
                        .filter(|(tab, t)| {
                            tab.starts_with("mcp-") && t.elapsed() > MCP_SESSION_IDLE_TTL
                        })
                        .map(|(tab, _)| tab.clone())
                        .collect()
                };
                for tab in stale {
                    let handle = { state.sessions.lock().await.remove(&tab) };
                    if let Some(handle) = handle {
                        if let Some(sftp) = &handle.sftp {
                            sftp.close();
                        }
                        handle.close();
                        tracing::info!("MCP 会话空闲超时，已自动断开: {tab}");
                    }
                    untouch_mcp_session(&tab);
                }
            }
        });
    });
}

/// 每请求新建的无状态 handler；共享状态全部走 Arc<AppState>
#[derive(Clone)]
pub(crate) struct DshellMcp {
    pub(crate) state: Arc<AppState>,
}

#[derive(Deserialize, JsonSchema)]
struct ListSessionsParams {}

#[derive(Deserialize, JsonSchema)]
struct ExecParams {
    /// 目标会话的 tab_id，来自 list_sessions 返回结果
    pub tab_id: String,
    /// 要在远端执行的 shell 命令
    pub command: String,
    /// 超时秒数；默认 30，最大 600
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Deserialize, JsonSchema)]
struct ConnectParams {
    /// 保存的连接配置 id，来自 list_saved_connections
    pub session_id: String,
}

#[derive(Deserialize, JsonSchema)]
struct DisconnectParams {
    /// 由 connect_session 返回的 tab_id（仅允许断开 MCP 自己发起的会话）
    pub tab_id: String,
}

#[derive(Deserialize, JsonSchema)]
struct DownloadParams {
    /// 目标会话 tab_id（来自 list_sessions 或 connect_session）
    pub tab_id: String,
    /// 远端文件或目录的绝对路径；目录会递归下载，并在本地目标下创建同名子目录
    pub remote_path: String,
    /// 本地目标路径：以 / 结尾视为目录（文件会拼接原名，目录在其下建同名子目录）；
    /// 否则视为完整本地目标文件路径。父目录不存在时自动创建
    pub local_path: String,
    /// 超时秒数；默认 600，最大 3600
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Deserialize, JsonSchema)]
struct ListDirParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 远端目录绝对路径
    pub path: String,
    /// 起始条目偏移（按排序后顺序分页）；默认 0
    #[serde(default)]
    pub offset: Option<usize>,
    /// 本次最多返回的条目数；默认 2000，最大 20000
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
struct WriteFileParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 远端文件绝对路径（已存在则整体覆盖）
    pub remote_path: String,
    /// 要写入的文本内容（UTF-8）
    pub content: String,
}

#[derive(Deserialize, JsonSchema)]
struct MkdirParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 要创建的目录绝对路径（多级递归创建，已存在视为成功）
    pub path: String,
}

#[derive(Deserialize, JsonSchema)]
struct RenameParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 源绝对路径
    pub from: String,
    /// 目标绝对路径（所在目录必须已存在）
    pub to: String,
}

#[derive(Deserialize, JsonSchema)]
struct DeleteParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 要删除的文件/目录绝对路径（目录将递归删除）
    pub path: String,
}

#[derive(Deserialize, JsonSchema)]
struct ChmodParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 目标文件绝对路径
    pub path: String,
    /// 八进制权限字符串，如 "755" / "0644"
    pub mode: String,
}

#[derive(Deserialize, JsonSchema)]
struct ReadFileParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 远端文本文件绝对路径
    pub remote_path: String,
    /// 最大读取字节数；默认 524288（512KB），超出截断
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
struct ChecksumParams {
    /// 目标会话 tab_id
    pub tab_id: String,
    /// 远端文件绝对路径
    pub path: String,
}

#[derive(Deserialize, JsonSchema)]
struct TabOutputParams {
    /// 目标会话 tab_id（含用户界面打开的终端标签）
    pub tab_id: String,
    /// 返回的最大行数；默认 100，上限 500
    #[serde(default)]
    pub max_lines: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
struct HostStatsParams {
    /// 目标会话 tab_id（SSH 会话）
    pub tab_id: String,
}

#[derive(Deserialize, JsonSchema)]
struct UploadParams {
    /// 目标会话 tab_id（来自 list_sessions 或 connect_session）
    pub tab_id: String,
    /// 本机文件或目录的绝对路径；目录将递归上传，并在远端目标下创建同名子目录
    pub local_path: String,
    /// 远端目标路径：以 / 结尾视为目录（文件会拼接原名，目录在其下建同名子目录）；
    /// 否则视为完整目标文件路径。典型部署如 /data/app/dist/
    pub remote_path: String,
    /// 超时秒数；默认 600，最大 3600
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

/// 用保存的凭据发起 headless 会话；等待连接结果（成功/失败/30s 超时）
async fn connect_saved(state: &Arc<AppState>, session_id: &str) -> Result<String, String> {
    let session = {
        let cfg = state.config.lock().await;
        cfg.sessions()
            .iter()
            .find(|s| s.id == session_id)
            .cloned()
            .ok_or_else(|| format!("不存在 id 为 {session_id} 的保存连接"))?
    };
    let tab_id = format!("mcp-{}", uuid::Uuid::new_v4().simple());
    let ll_alias = { state.config.lock().await.data().ll_alias };
    let (handle, mut event_rx) =
        crate::session::spawn_session(&state.runtime, tab_id.clone(), session, 80, 24, ll_alias);

    // 简化事件泵：headless 会话没有 webview 接收方。除回传连接结果外，
    // 还把 ResourceStats 写入采样缓存（get_host_stats）、Output 写入输出缓冲
    // （read_tab_output），其余事件排空防止无界内存增长
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let done_tx = std::sync::Mutex::new(Some(done_tx));
    let pump_state = state.clone();
    let pump_tab = tab_id.clone();
    state.runtime.spawn(async move {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        while let Some(ev) = event_rx.recv().await {
            match ev {
                crate::session::SessionEvent::Connected => {
                    if let Some(tx) = done_tx.lock().expect("mcp connect done lock").take() {
                        let _ = tx.send(Ok(()));
                    }
                }
                crate::session::SessionEvent::Closed { ref reason } => {
                    if let Some(tx) = done_tx.lock().expect("mcp connect done lock").take() {
                        let _ = tx.send(Err(reason.clone()));
                    }
                    break;
                }
                crate::session::SessionEvent::ResourceStats { .. } => {
                    if let Ok(mut c) = pump_state.remote_stats_cache.lock() {
                        let now_ms = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis())
                            .unwrap_or(0);
                        c.insert(pump_tab.clone(), (now_ms, ev));
                    }
                }
                crate::session::SessionEvent::Output { ref data } => {
                    if let Ok(bytes) = STANDARD.decode(data) {
                        if let Ok(mut buf) = pump_state.ai_output_buffer.lock() {
                            let entry = buf.entry(pump_tab.clone()).or_default();
                            entry.extend_from_slice(&bytes);
                            if entry.len() > 65536 {
                                let drain = entry.len() - 65536;
                                entry.drain(..drain);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    });

    state.sessions.lock().await.insert(tab_id.clone(), handle);
    match tokio::time::timeout(Duration::from_secs(30), done_rx).await {
        Ok(Ok(Ok(()))) => Ok(tab_id),
        Ok(Ok(Err(reason))) => {
            state.sessions.lock().await.remove(&tab_id);
            Err(format!("连接失败：{reason}"))
        }
        Ok(Err(_)) => Err("连接结果通道已关闭".to_string()),
        Err(_) => Err("连接超时（30 秒）".to_string()),
    }
}

#[tool_router]
impl DshellMcp {
    #[tool(
        name = "list_sessions",
        description = "列出 Dshell 中当前活动的终端会话，返回 JSON 数组 [{tab_id, target}]。tab_id 是 exec_command 的目标标识，target 是连接摘要（协议 用户@主机:端口 (名称)）。",
        annotations(read_only_hint = true)
    )]
    async fn list_sessions(&self, _p: Parameters<ListSessionsParams>) -> String {
        let sessions = self.state.sessions.lock().await;
        let list: Vec<serde_json::Value> = sessions
            .iter()
            .map(|(tab_id, h)| serde_json::json!({ "tab_id": tab_id, "target": h.label }))
            .collect();
        serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".to_string())
    }

    #[tool(
        name = "list_saved_connections",
        description = "列出 Dshell 中保存的连接配置（不含凭据），返回 JSON 数组 [{id, name, host, port, user, kind}]。id 可传给 connect_session 用已存凭据发起连接。",
        annotations(read_only_hint = true)
    )]
    async fn list_saved_connections(&self, _p: Parameters<ListSessionsParams>) -> String {
        let cfg = self.state.config.lock().await;
        let list: Vec<serde_json::Value> = cfg
            .sessions()
            .iter()
            .map(|s| {
                serde_json::json!({
                    "id": s.id, "name": s.name, "host": s.host,
                    "port": s.port, "user": s.user, "kind": format!("{:?}", s.kind),
                })
            })
            .collect();
        serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".to_string())
    }

    #[tool(
        name = "connect_session",
        description = "用 Dshell 保存的连接配置（含已存凭据）发起一个新的后台会话，等待连接结果。成功返回 tab_id（mcp- 前缀），随后可用于 exec_command；用完请用 disconnect_session 关闭。"
    )]
    async fn connect_session(&self, Parameters(p): Parameters<ConnectParams>) -> String {
        tracing::info!("MCP connect_session: {}", p.session_id);
        match connect_saved(&self.state, &p.session_id).await {
            Ok(tab_id) => {
                touch_mcp_session(&tab_id);
                format!("连接成功，tab_id = {tab_id}")
            }
            Err(e) => format!("连接失败：{e}"),
        }
    }

    #[tool(
        name = "disconnect_session",
        description = "断开由 connect_session（MCP）发起的会话。tab_id 必须以 mcp- 开头，用户在界面里手动打开的会话不受影响。"
    )]
    async fn disconnect_session(&self, Parameters(p): Parameters<DisconnectParams>) -> String {
        if !p.tab_id.starts_with("mcp-") {
            return "已拒绝：只能断开由 connect_session 发起的 mcp- 前缀会话。".to_string();
        }
        let handle = { self.state.sessions.lock().await.remove(&p.tab_id) };
        match handle {
            Some(handle) => {
                if let Some(sftp) = &handle.sftp {
                    sftp.close();
                }
                handle.close();
                untouch_mcp_session(&p.tab_id);
                format!("已断开 {}", p.tab_id)
            }
            None => format!("会话 {} 不存在或已断开。", p.tab_id),
        }
    }

    #[tool(
        name = "exec_command",
        description = "在 Dshell 指定活动会话上通过 SSH exec 通道执行一条一次性命令，等待并返回 stdout+stderr 合并输出。命令非零退出码时输出末尾追加 [exit code: N]。命中危险命令规则的命令会先在 agent 对话中弹出确认表单，用户批准后才执行；未获批准则拒绝。",
        annotations(open_world_hint = true)
    )]
    async fn exec_command(&self, Parameters(p): Parameters<ExecParams>) -> String {
        // 危险命令确认在 call_tool 层统一拦截（按客户端协议版本分流 MRTR/legacy），
        // 能走到这里说明已通过检查或用户已批准
        // 取克隆的 exec 通道后立即释放全局会话锁，避免长命令阻塞 UI 与其它标签页
        let channel = {
            let sessions = self.state.sessions.lock().await;
            sessions.get(&p.tab_id).map(|h| h.exec_channel())
        };
        let Some(channel) = channel else {
            return format!(
                "会话 {} 不存在，请先调用 list_sessions 查看活动会话。",
                p.tab_id
            );
        };
        touch_mcp_session(&p.tab_id);
        let secs = p.timeout_secs.unwrap_or(30).clamp(1, 600);
        tracing::info!("MCP exec [{}] {} (timeout {}s)", p.tab_id, p.command, secs);
        match channel.exec(p.command, Duration::from_secs(secs)).await {
            Ok(out) => out,
            Err(e) => format!("执行失败：{e}"),
        }
    }

    #[tool(
        name = "upload_files",
        description = "通过 Dshell 已有 SSH 会话的 SFTP 通道，把本机文件或目录上传到远端服务器（部署构建产物等）。local_path 是本机绝对路径，目录会递归上传并在远端创建同名子目录；remote_path 以 / 结尾视为目录，否则视为完整目标文件路径。上传大文件可能耗时，默认 600 秒超时。典型部署流程：upload_files 上传产物 → exec_command 重启服务 → exec_command 健康检查。"
    )]
    async fn upload_files(&self, Parameters(p): Parameters<UploadParams>) -> String {
        // 本机路径前置校验，错误尽早反馈给 agent
        let meta = match std::fs::metadata(&p.local_path) {
            Ok(m) => m,
            Err(e) => return format!("本机路径不可访问：{}（{e}）", p.local_path),
        };
        if !meta.is_file() && !meta.is_dir() {
            return format!("{} 不是普通文件或目录", p.local_path);
        }
        // 只克隆 SFTP 命令发送端并立即释放会话锁，上传期间不阻塞其它会话操作
        let cmd_tx = {
            let sessions = self.state.sessions.lock().await;
            match sessions.get(&p.tab_id).and_then(|h| h.sftp.as_ref()) {
                Some(sftp) => sftp.commands.clone(),
                None => {
                    return format!("会话 {} 不存在或不支持 SFTP，请先 connect_session 建立连接。", p.tab_id)
                }
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if cmd_tx
            .send(SftpCommand::UploadSync {
                local: p.local_path,
                remote_path: p.remote_path,
                done: tx,
            })
            .is_err()
        {
            return "SFTP 通道已关闭，请重新建立会话。".to_string();
        }
        touch_mcp_session(&p.tab_id);
        let secs = p.timeout_secs.unwrap_or(600).clamp(10, 3600);
        match tokio::time::timeout(Duration::from_secs(secs), rx).await {
            Ok(Ok(Ok(msg))) => msg,
            Ok(Ok(Err(e))) => format!("上传失败：{e}"),
            Ok(Err(_)) => "上传结果通道已关闭（会话可能已断开）".to_string(),
            Err(_) => format!("上传超时（{secs}s），远端可能已写入部分文件，请检查目标路径。"),
        }
    }

    #[tool(
        name = "download_files",
        description = "通过 Dshell 已有 SSH 会话的 SFTP 通道，把远端服务器上的文件或目录下载到本机（Dshell 所在机器）。remote_path 是远端绝对路径，目录会递归下载并在本地目标下创建同名子目录；local_path 以 / 结尾视为目录，否则视为完整本地目标文件路径。典型用途：拉取远端日志、备份文件回本机分析。"
    )]
    async fn download_files(&self, Parameters(p): Parameters<DownloadParams>) -> String {
        // 只克隆 SFTP 命令发送端并立即释放会话锁，下载期间不阻塞其它会话操作
        let cmd_tx = {
            let sessions = self.state.sessions.lock().await;
            match sessions.get(&p.tab_id).and_then(|h| h.sftp.as_ref()) {
                Some(sftp) => sftp.commands.clone(),
                None => {
                    return format!("会话 {} 不存在或不支持 SFTP，请先 connect_session 建立连接。", p.tab_id)
                }
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if cmd_tx
            .send(SftpCommand::DownloadSync {
                remote: p.remote_path,
                local_path: p.local_path,
                done: tx,
            })
            .is_err()
        {
            return "SFTP 通道已关闭，请重新建立会话。".to_string();
        }
        touch_mcp_session(&p.tab_id);
        let secs = p.timeout_secs.unwrap_or(600).clamp(10, 3600);
        match tokio::time::timeout(Duration::from_secs(secs), rx).await {
            Ok(Ok(Ok(msg))) => msg,
            Ok(Ok(Err(e))) => format!("下载失败：{e}"),
            Ok(Err(_)) => "下载结果通道已关闭（会话可能已断开）".to_string(),
            Err(_) => format!("下载超时（{secs}s），本地可能已写入部分文件，请检查目标路径。"),
        }
    }

    /// SFTP 同步命令通用发送：取发送端→释放锁→发命令→等待结果
    async fn sftp_sync(
        &self,
        tab_id: &str,
        timeout_secs: Option<u64>,
        mk: impl FnOnce(tokio::sync::oneshot::Sender<Result<String, String>>) -> SftpCommand,
    ) -> String {
        let cmd_tx = {
            let sessions = self.state.sessions.lock().await;
            match sessions.get(tab_id).and_then(|h| h.sftp.as_ref()) {
                Some(sftp) => sftp.commands.clone(),
                None => {
                    return format!("会话 {tab_id} 不存在或不支持 SFTP，请先 connect_session 建立连接。")
                }
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if cmd_tx.send(mk(tx)).is_err() {
            return "SFTP 通道已关闭，请重新建立会话。".to_string();
        }
        touch_mcp_session(tab_id);
        let secs = timeout_secs.unwrap_or(120).clamp(5, 600);
        match tokio::time::timeout(Duration::from_secs(secs), rx).await {
            Ok(Ok(Ok(msg))) => msg,
            Ok(Ok(Err(e))) => format!("操作失败：{e}"),
            Ok(Err(_)) => "结果通道已关闭（会话可能已断开）".to_string(),
            Err(_) => format!("操作超时（{secs}s）"),
        }
    }

    #[tool(
        name = "list_remote_dir",
        description = "列出远端服务器目录内容，返回 JSON 对象 {total, offset, count, truncated, next_offset, entries:[{name,is_dir,size,modified,perm,owner}]}。大目录用 offset/limit 分页取（默认单次 2000 条），truncated=true 时用 next_offset 继续。部署验证、目录勘查的首选方式，比解析 ls 输出可靠。"
    )]
    async fn list_remote_dir(&self, Parameters(p): Parameters<ListDirParams>) -> String {
        let offset = p.offset.unwrap_or(0);
        let limit = p.limit.unwrap_or(2000).clamp(1, 20000);
        self.sftp_sync(&p.tab_id, Some(120), move |done| SftpCommand::ListDirSync {
            path: p.path,
            offset,
            limit,
            done,
        })
        .await
    }

    #[tool(
        name = "write_remote_file",
        description = "把文本内容写入远端文件（UTF-8，整体覆盖已存在文件，父目录必须已存在）。适合改配置、写脚本；大文件请用 upload_files。"
    )]
    async fn write_remote_file(&self, Parameters(p): Parameters<WriteFileParams>) -> String {
        let cmd_tx = {
            let sessions = self.state.sessions.lock().await;
            match sessions.get(&p.tab_id).and_then(|h| h.sftp.as_ref()) {
                Some(sftp) => sftp.commands.clone(),
                None => return format!("会话 {} 不存在或不支持 SFTP，请先 connect_session 建立连接。", p.tab_id),
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if cmd_tx
            .send(SftpCommand::WriteText {
                remote: p.remote_path.clone(),
                content: p.content,
                encoding: None,
                expected_mtime: None,
                force: true,
                reply: tx,
            })
            .is_err()
        {
            return "SFTP 通道已关闭，请重新建立会话。".to_string();
        }
        touch_mcp_session(&p.tab_id);
        tracing::info!("MCP write_remote_file [{}] {}", p.tab_id, p.remote_path);
        match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Ok(Ok(Ok(()))) => format!("已写入 {}", p.remote_path),
            Ok(Ok(Err(e))) => format!("写入失败：{e}"),
            Ok(Err(_)) => "结果通道已关闭（会话可能已断开）".to_string(),
            Err(_) => "写入超时（120s）".to_string(),
        }
    }

    #[tool(
        name = "mkdir_remote",
        description = "在远端创建目录（多级递归创建，类似 mkdir -p；路径已存在且为目录视为成功）。"
    )]
    async fn mkdir_remote(&self, Parameters(p): Parameters<MkdirParams>) -> String {
        if !p.path.starts_with('/') {
            return "已拒绝：path 必须是绝对路径。".to_string();
        }
        self.sftp_sync(&p.tab_id, Some(60), move |done| SftpCommand::MkdirSync { path: p.path, done })
            .await
    }

    #[tool(
        name = "rename_remote",
        description = "重命名/移动远端文件或目录（同一 SFTP 会话内；目标所在目录必须已存在）。"
    )]
    async fn rename_remote(&self, Parameters(p): Parameters<RenameParams>) -> String {
        if !p.from.starts_with('/') || !p.to.starts_with('/') {
            return "已拒绝：from/to 必须是绝对路径。".to_string();
        }
        self.sftp_sync(&p.tab_id, Some(60), move |done| SftpCommand::RenameSync {
            from: p.from,
            to: p.to,
            done,
        })
        .await
    }

    #[tool(
        name = "delete_remote",
        description = "删除远端文件或目录（目录递归删除）。破坏性操作：执行前会在 agent 对话/Dshell 界面弹出确认，用户批准后才删除。",
        annotations(open_world_hint = true)
    )]
    async fn delete_remote(&self, Parameters(p): Parameters<DeleteParams>) -> String {
        if !p.path.starts_with('/') || p.path == "/" {
            return "已拒绝：path 必须是合法的绝对路径且不能是根目录。".to_string();
        }
        let cmd_tx = {
            let sessions = self.state.sessions.lock().await;
            match sessions.get(&p.tab_id).and_then(|h| h.sftp.as_ref()) {
                Some(sftp) => sftp.commands.clone(),
                None => return format!("会话 {} 不存在或不支持 SFTP，请先 connect_session 建立连接。", p.tab_id),
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if cmd_tx
            .send(SftpCommand::Delete { path: p.path.clone(), done: tx })
            .is_err()
        {
            return "SFTP 通道已关闭，请重新建立会话。".to_string();
        }
        touch_mcp_session(&p.tab_id);
        tracing::warn!("MCP delete_remote [{}] {}", p.tab_id, p.path);
        // 大目录递归删除可能较慢，给足超时
        match tokio::time::timeout(Duration::from_secs(300), rx).await {
            Ok(Ok(Ok(()))) => format!("已删除 {}", p.path),
            Ok(Ok(Err(e))) => format!("删除失败：{e}"),
            Ok(Err(_)) => "结果通道已关闭（会话可能已断开）".to_string(),
            Err(_) => "删除超时（300s）".to_string(),
        }
    }

    #[tool(
        name = "chmod_remote",
        description = "修改远端文件/目录权限。mode 为八进制字符串，如 \"755\"、\"0644\"。"
    )]
    async fn chmod_remote(&self, Parameters(p): Parameters<ChmodParams>) -> String {
        if !p.path.starts_with('/') {
            return "已拒绝：path 必须是绝对路径。".to_string();
        }
        let trimmed = p.mode.trim().trim_start_matches("0o");
        // from_str_radix 自带容忍前导 0："755"/"0755" 均可
        let mode = match u32::from_str_radix(trimmed, 8) {
            Ok(m) if m <= 0o7777 => m,
            _ => return format!("已拒绝：无法解析八进制权限 \"{}\"。", p.mode),
        };
        self.sftp_sync(&p.tab_id, Some(30), move |done| SftpCommand::ChmodSync { path: p.path, mode, done })
            .await
    }

    #[tool(
        name = "read_remote_file",
        description = "读取远端文本文件内容（UTF-8 自动回退 GBK），默认最多 512KB，超出截断。适合查看配置、日志尾部、脚本等小文件；大文件请用 download_files。"
    )]
    async fn read_remote_file(&self, Parameters(p): Parameters<ReadFileParams>) -> String {
        let max_bytes = p.max_bytes.unwrap_or(512 * 1024).clamp(1024, 8 * 1024 * 1024);
        self.sftp_sync(&p.tab_id, None, |done| SftpCommand::ReadFileSync {
            remote: p.remote_path,
            max_bytes,
            done,
        })
        .await
    }

    #[tool(
        name = "file_checksum",
        description = "计算远端文件的 sha256（不可用时回退 md5）校验和，用于部署后一致性验证（与本机文件哈希对比）。"
    )]
    async fn file_checksum(&self, Parameters(p): Parameters<ChecksumParams>) -> String {
        let channel = {
            let sessions = self.state.sessions.lock().await;
            sessions.get(&p.tab_id).map(|h| h.exec_channel())
        };
        let Some(channel) = channel else {
            return format!("会话 {} 不存在，请先 connect_session 建立连接。", p.tab_id);
        };
        touch_mcp_session(&p.tab_id);
        // 单引号包裹并转义，防路径注入
        let quoted = format!("'{}'", p.path.replace('\'', r"'\''"));
        let cmd = format!(
            "sha256sum {q} 2>/dev/null || md5sum {q} 2>/dev/null || echo 'CHECKSUM_UNAVAILABLE: 文件不存在或不可读'",
            q = quoted
        );
        match channel.exec(cmd, Duration::from_secs(60)).await {
            Ok(out) => out,
            Err(e) => format!("计算校验和失败：{e}"),
        }
    }

    #[tool(
        name = "read_tab_output",
        description = "读取指定终端标签最近的屏幕输出（ANSI 已清洗），默认最后 100 行。适用场景：用户说\u{201c}帮我看我终端上的报错\u{201d}时，直接读该 tab 的实时输出缓冲区，无需用户复制粘贴。"
    )]
    async fn read_tab_output(&self, Parameters(p): Parameters<TabOutputParams>) -> String {
        let raw = {
            let Ok(buf) = self.state.ai_output_buffer.lock() else {
                return "输出缓冲区不可用".to_string();
            };
            buf.get(&p.tab_id).cloned().unwrap_or_default()
        };
        if raw.is_empty() {
            return format!("会话 {} 的输出缓冲区为空（会话未开始输出或不是 PTY 会话）。", p.tab_id);
        }
        let text = crate::commands::ai::strip_ansi_and_control(&String::from_utf8_lossy(&raw));
        let max = p.max_lines.unwrap_or(100).clamp(1, 500);
        let lines: Vec<&str> = text.lines().collect();
        let keep = lines.len().saturating_sub(max);
        let mut out = format!(
            "# 会话 {} 最近输出（{}/{} 行）\n",
            p.tab_id,
            lines.len() - keep,
            lines.len()
        );
        out.push_str(&lines[keep..].join("\n"));
        out
    }

    #[tool(
        name = "get_host_stats",
        description = "获取远端主机的资源监控快照（CPU/内存/Swap/网络/磁盘分区/进程 TOP），结构化 JSON。数据来自 Dshell 的周期采样，巡检、容量评估首选；首次采样可能需等待约 1 分钟。"
    )]
    async fn get_host_stats(&self, Parameters(p): Parameters<HostStatsParams>) -> String {
        let cached = {
            let Ok(c) = self.state.remote_stats_cache.lock() else {
                return "采样缓存不可用".to_string();
            };
            c.get(&p.tab_id).cloned()
        };
        match cached {
            Some((at_ms, event)) => {
                let age_secs = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis().saturating_sub(at_ms) / 1000)
                    .unwrap_or(0);
                match serde_json::to_string_pretty(&serde_json::json!({
                    "sampled_seconds_ago": age_secs,
                    "stats": event,
                })) {
                    Ok(s) => s,
                    Err(e) => format!("序列化失败：{e}"),
                }
            }
            None => format!(
                "会话 {} 尚无采样数据（非 SSH 会话，或采样周期约 1 分钟未到），请稍后重试。",
                p.tab_id
            ),
        }
    }
}

/// 纯文本工具结果
fn text_response(text: String) -> CallToolResponse {
    CallToolResult::success(vec![ContentBlock::text(text)]).into()
}

/// legacy elicitation 的确认回执（Claude Code 等 2025 系协议客户端）
#[derive(Debug, Deserialize, JsonSchema)]
struct DangerConfirm {
    approved: bool,
}
rmcp::elicit_safe!(DangerConfirm);

/// MRTR/legacy 共用的确认表单定义
fn danger_elicit_form(message: &str) -> InputRequest {
    InputRequest::Elicitation(ElicitRequest::new(
        ElicitRequestParams::FormElicitationParams {
            meta: None,
            message: message.to_string(),
            requested_schema: serde_json::from_value(json!({
                "type": "object",
                "properties": {
                    "approved": { "type": "boolean", "title": "允许执行该命令" }
                },
                "required": ["approved"]
            }))
            .expect("内置确认 schema 常量，解析不可能失败"),
        },
    ))
}

#[tool_handler]
impl ServerHandler for DshellMcp {
    /// 危险命令统一确认入口：按客户端协商的协议版本分流——
    /// 2026-07-28+ 走 MRTR（input_required，OpenCode 等）；更老版本走 legacy
    /// elicitation（Claude Code 等）；都不支持的客户端 fail-closed 拒绝。
    async fn call_tool(
        &self,
        request: rmcp::model::CallToolRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // 确认链路统一闸口：exec_command 命中危险规则需确认；delete_remote 属破坏性操作，一律确认
        let is_delete = request.name == "delete_remote";
        if request.name == "exec_command" || is_delete {
            let args = request.arguments.clone().unwrap_or_default();
            let cmd = if is_delete {
                format!("rm -rf {}", args.get("path").and_then(|p| p.as_str()).unwrap_or(""))
            } else {
                args.get("command")
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string()
            };
            let tab_id = args
                .get("tab_id")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .to_string();
            let rules = dangerous_rules(&self.state).await;
            if is_delete || AiToolExecutor::is_dangerous_with_rules(&cmd, &rules) {
                let target = {
                    let sessions = self.state.sessions.lock().await;
                    sessions
                        .get(&tab_id)
                        .map(|h| h.label.clone())
                        .unwrap_or_else(|| format!("会话 {tab_id}"))
                };
                let msg = format!("Dshell 危险命令确认\n将在 {target} 上执行：\n{cmd}");
                let new_proto = context
                    .peer
                    .peer_info()
                    .map(|i| i.protocol_version >= ProtocolVersion::V_2026_07_28)
                    // 2026-07-28 起协议取消了 initialize 握手（SEP-2567，每请求携带
                    // _meta），peer_info 为 None 恰恰说明对端是 MRTR-capable 新协议客户端
                    .unwrap_or(true);
                if new_proto {
                    // MRTR：第二轮 input_responses 带批准结果
                    let decision = request
                        .input_responses
                        .as_ref()
                        .and_then(|r| r.get("approval"))
                        .map(|a| {
                            a["action"] == "accept"
                                && a["content"]["approved"].as_bool().unwrap_or(false)
                        });
                    match decision {
                        Some(true) => {} // 已批准，放行走 router
                        Some(false) => {
                            tracing::warn!("MCP 危险命令被用户拒绝: {cmd}");
                            return Ok(text_response(
                                "已拒绝：该命令命中危险命令规则且未获得用户批准。".to_string(),
                            ));
                        }
                        None => {
                            tracing::warn!("MCP 危险命令待用户确认: [{target}] {cmd}");
                            let mut requests = InputRequests::new();
                            requests.insert("approval".to_string(), danger_elicit_form(&msg));
                            return Ok(InputRequiredResult::new(
                                Some(requests),
                                Some(DANGER_CONFIRM_STATE.to_string()),
                            )
                            .into());
                        }
                    }
                } else {
                    // legacy elicitation（2025 系协议）；客户端无 elicitation 能力时
                    // 降级为 Dshell 界面内确认弹窗（Trae 等不支持 elicitation 的客户端可用）
                    let caps = context
                        .peer
                        .peer_info()
                        .map(|i| i.capabilities.elicitation.is_some())
                        .unwrap_or(false);
                    let confirmed = if !caps {
                        // 客户端不支持对话确认：回退本实例的 Dshell 窗口确认（GUI/stdio 通用）
                        ui_confirm(&self.state, &target, &cmd).await
                    } else {
                        match context
                            .peer
                            .elicit_with_timeout::<DangerConfirm>(msg, Some(Duration::from_secs(180)))
                            .await
                        {
                            Ok(Some(c)) => c.approved,
                            Ok(None) => false,
                            Err(e) => {
                                tracing::warn!("MCP legacy 确认流程失败，降级为界面确认: {e}");
                                ui_confirm(&self.state, &target, &cmd).await
                            }
                        }
                    };
                    if !confirmed {
                        tracing::warn!("MCP 危险命令被拒绝(legacy/界面确认): {cmd}");
                        return Ok(text_response(
                            "已拒绝：该命令命中危险命令规则且未获得用户批准（含超时未确认）。".to_string(),
                        ));
                    }
                }
            }
        }
        let tcc = rmcp::handler::server::tool::ToolCallContext::new(self, request, context);
        Self::tool_router().call(tcc).await
    }

    /// 声明支持 2026-07-28：危险命令确认（MRTR）依赖该版本的 input_required 结果；
    /// 旧客户端仍按传统版本协商降级
    fn supported_protocol_versions(&self) -> std::borrow::Cow<'static, [ProtocolVersion]> {
        std::borrow::Cow::Borrowed(&[
            ProtocolVersion::V_2026_07_28,
            ProtocolVersion::V_2025_11_25,
            ProtocolVersion::V_2025_06_18,
            ProtocolVersion::V_2025_03_26,
        ])
    }
}

/// 危险命令规则：与 AI Agent 同源（AI 配置里的 dangerous_commands，缺省用内置默认）
async fn dangerous_rules(state: &Arc<AppState>) -> Vec<DangerousCommandRule> {
    let ai_json = state
        .config
        .lock()
        .await
        .data()
        .ai_config
        .clone();
    ai_json
        .as_deref()
        .and_then(|j| serde_json::from_str::<crate::ai::AiConfig>(j).ok())
        .map(|c| c.dangerous_commands)
        .unwrap_or_else(default_dangerous_commands)
}
