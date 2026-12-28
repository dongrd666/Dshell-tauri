//! Session management — core types shared by all session kinds.
//!
//! All session types (SSH, Serial, Telnet) follow the same interface:
//!   spawn_session(runtime, tab_id, session, cols, rows) -> (SessionHandle, UnboundedReceiver<SessionEvent>)

pub mod ssh;
pub mod sftp;
pub mod serial;
pub mod telnet;

use serde::Serialize;
use tokio::sync::{mpsc, oneshot};
pub(crate) use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;

use crate::config::{Session, SessionKind};

/// Commands posted to the worker task by the UI (via Tauri commands).
#[derive(Debug)]
pub enum SessionCommand {
    /// Send raw bytes directly to the PTY (keystrokes, paste, etc.).
    RawInput(Vec<u8>),
    /// Notify the remote PTY of a terminal resize.
    Resize(u32, u32),
    /// Gracefully disconnect and drop the session.
    Close,
    /// Execute an arbitrary command on a dedicated SSH exec channel.
    /// The command string is sent via `exec`, and captured stdout+stderr
    /// is returned through the oneshot sender.
    ExecCommand(String, oneshot::Sender<Result<String, String>>),
}

/// One remote disk partition.
#[derive(Debug, Clone, Serialize)]
pub struct DiskInfoSerde {
    pub mount: String,
    pub used_mib: u64,
    pub total_mib: u64,
}

/// One remote process row.
#[derive(Debug, Clone, Serialize)]
pub struct ProcInfoSerde {
    pub pid: u32,
    pub user: String,
    pub cpu: f32,
    pub mem: f32,
    pub command: String,
}

/// Network interface stats.
#[derive(Debug, Clone, Serialize)]
pub struct NetIfaceStats {
    pub rx: u64,
    pub tx: u64,
}

/// A serializable event payload emitted to the frontend via Tauri events.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEvent {
    /// Free-form status text for the tab header / status line.
    Status { message: String },
    /// A chunk of output from the remote shell (base64-encoded for binary safety).
    Output { data: String },
    /// Connection is up.
    Connected,
    /// Connection closed (either cleanly or after an error).
    Closed { reason: String },
    /// Remote machine resource sample.
    ResourceStats {
        cpu_percent: f32,
        mem_used_mib: u64,
        mem_total_mib: u64,
        swap_used_mib: u64,
        swap_total_mib: u64,
        net_rx_per_sec: u64,
        net_tx_per_sec: u64,
        net_ifaces: Vec<String>,
        net_iface_stats: std::collections::HashMap<String, NetIfaceStats>,
        disks: Vec<DiskInfoSerde>,
        procs: Vec<ProcInfoSerde>,
    },
    /// The shell's current working directory changed (parsed from OSC 7).
    CwdChanged { path: String },
    /// SFTP directory listing arrived.
    SftpEntries {
        path: String,
        entries: Vec<sftp::SftpEntrySerde>,
        tree_nodes: Vec<sftp::SftpTreeNodeSerde>,
    },
    /// Free-form SFTP status message (progress, errors, etc.).
    SftpStatus { message: String },
    /// SFTP is available (connected and ready).
    SftpAvailable { available: bool },
    /// File-transfer progress / completion.
    TransferProgress {
        id: String,
        name: String,
        detail: String,
        percent: f32,
        state: u8, // 0 = active, 1 = done, 2 = error
        is_upload: bool,
        timestamp: String, // ISO 8601 格式时间戳
    },
    /// Remote file text content for built-in viewer/editor.
    /// encoding 为内容实际使用的编码（"utf-8" / "gbk"），保存时按此编码写回。
    /// mtime 为读取时的远端修改时间（unix 秒），保存时用于冲突检测；None 表示服务端未上报。
    SftpFileText {
        path: String,
        content: String,
        edit: bool,
        encoding: String,
        mtime: Option<u64>,
    },
    /// A temp file has been downloaded and is ready to be opened externally.
    SftpTempFile {
        local_path: String,
        remote_path: String,
        edit: bool,
    },
    /// 图片预览内容（base64 编码的二进制数据 + MIME 类型）
    SftpFilePreview {
        path: String,
        data: String,
        mime: String,
    },
}

impl SessionEvent {
    /// Create an Output event from raw bytes (base64-encoded).
    pub fn output(bytes: &[u8]) -> Self {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        SessionEvent::Output {
            data: STANDARD.encode(bytes),
        }
    }

    /// Create a Status event.
    pub fn status(msg: impl Into<String>) -> Self {
        SessionEvent::Status {
            message: msg.into(),
        }
    }
}

/// Handle retained by the Tauri state to talk to a running session.
pub struct SessionHandle {
    pub tab_id: String,
    pub commands: UnboundedSender<SessionCommand>,
    pub join: JoinHandle<()>,
    /// Optional SFTP handle (set after SSH connection succeeds).
    pub sftp: Option<sftp::SftpHandle>,
    /// 人类可读的连接摘要，如 "SSH root@1.2.3.4:22 (生产机)"，供 MCP 等外部接口列会话用
    pub label: String,
    /// 会话代号：同一 tab_id 被重连替换时递增，事件泵据此丢弃旧会话的迟到 Closed，
    /// 避免把新连接的在线状态误标为断开（前端表现为"内容正常但永远橙色灯连不上"）
    pub gen: u64,
}

impl SessionHandle {
    pub fn send_raw(&self, bytes: Vec<u8>) {
        let _ = self.commands.send(SessionCommand::RawInput(bytes));
    }

    pub fn resize(&self, cols: u32, rows: u32) {
        let _ = self.commands.send(SessionCommand::Resize(cols, rows));
    }

    pub fn close(&self) {
        let _ = self.commands.send(SessionCommand::Close);
    }

    /// Execute a command on the remote host via a dedicated SSH exec channel.
    /// Returns the combined stdout+stderr output.
    pub async fn exec_command(&self, cmd: String) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(SessionCommand::ExecCommand(cmd, tx))
            .map_err(|_| "session command channel closed".to_string())?;
        rx.await.map_err(|_| "exec result sender dropped".to_string())?
    }

    /// 带超时的 exec：SSH 会话忙（如 ZMODEM 传输中）或连接将断未断时，
    /// ExecCommand 会在队列中滞留；无超时会导致调用方（SFTP 解压/压缩等）
    /// 的进行中遮罩永久卡住。超时返回明确错误，让前端能恢复交互。
    pub async fn exec_command_timeout(
        &self,
        cmd: String,
        timeout: std::time::Duration,
    ) -> Result<String, String> {
        self.exec_channel().exec(cmd, timeout).await
    }

    /// 返回一个独立的 exec 通道：克隆命令发送端后即可脱离 `&self` 使用。
    /// 供需要跨多次网络往返的长流程（如分块写文件）使用，
    /// 避免为此长时间持有全局 sessions 锁而阻塞其它标签页。
    pub fn exec_channel(&self) -> ExecChannel {
        ExecChannel {
            commands: self.commands.clone(),
        }
    }
}

/// 可脱离 SessionHandle 使用的 SSH exec 通道（命令发送端的克隆）。
#[derive(Clone)]
pub struct ExecChannel {
    commands: UnboundedSender<SessionCommand>,
}

impl ExecChannel {
    /// 执行远端命令并等待结果，返回 stdout+stderr 合并输出；超时返回明确错误。
    pub async fn exec(&self, cmd: String, timeout: std::time::Duration) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(SessionCommand::ExecCommand(cmd, tx))
            .map_err(|_| "session command channel closed".to_string())?;
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("exec result sender dropped (session closed)".to_string()),
            Err(_) => Err("远程命令执行超时（会话可能已断开或正忙）".to_string()),
        }
    }
}

/// Entry point: spawn a session on the shared tokio runtime.
///
/// Dispatches to the appropriate worker based on `SessionKind`:
/// - `Ssh` → SSH session with SFTP, port forwarding, ZMODEM, remote monitoring
/// - `Serial` → serial port session
/// - `Telnet` → Telnet protocol session
pub fn spawn_session(
    runtime: &tokio::runtime::Handle,
    tab_id: String,
    session: Session,
    initial_cols: u32,
    initial_rows: u32,
    ll_alias: bool,
) -> (SessionHandle, UnboundedReceiver<SessionEvent>) {
    let label = session_label(&session);
    let (mut handle, rx) = match session.kind {
        SessionKind::Ssh => spawn_ssh(runtime, tab_id, session, initial_cols, initial_rows, ll_alias),
        SessionKind::Serial => {
            let (handle, rx) = serial::spawn_serial_session(runtime, tab_id, session);
            (handle, rx)
        }
        SessionKind::Telnet => {
            let (handle, rx) =
                telnet::spawn_telnet_session(runtime, tab_id, session, initial_cols, initial_rows);
            (handle, rx)
        }
        // SFTP-only session: start only the SFTP worker (dedicated SSH
        // connection on port 22), no PTY / terminal.
        SessionKind::Sftp => spawn_sftp_only(runtime, tab_id, session),
    };
    handle.label = label;
    (handle, rx)
}

/// 连接的人类可读摘要（供 MCP 等外部接口列出活动会话）
pub fn session_label(s: &Session) -> String {
    let base = match s.kind {
        SessionKind::Ssh | SessionKind::Sftp => {
            let kind = if matches!(s.kind, SessionKind::Sftp) { "SFTP" } else { "SSH" };
            format!("{} {}@{}:{}", kind, s.user, s.host, s.port)
        }
        SessionKind::Serial => format!("Serial {} @{}", s.serial_port, s.baud_rate),
        SessionKind::Telnet => format!("Telnet {}@{}:{}", s.user, s.host, s.port),
    };
    if s.name.is_empty() {
        base
    } else {
        format!("{} ({})", base, s.name)
    }
}

/// SSH session spawn helper — includes SFTP worker.
fn spawn_ssh(
    runtime: &tokio::runtime::Handle,
    tab_id: String,
    session: Session,
    initial_cols: u32,
    initial_rows: u32,
    ll_alias: bool,
) -> (SessionHandle, UnboundedReceiver<SessionEvent>) {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<SessionCommand>();
    let (evt_tx, evt_rx) = mpsc::unbounded_channel::<SessionEvent>();

    let evt_tx_for_task = evt_tx.clone();
    let session_for_sftp = session.clone();
    let runtime_clone = runtime.clone();
    let join = runtime.spawn(async move {
        if let Err(err) = ssh::run_session(
            session,
            cmd_rx,
            evt_tx_for_task.clone(),
            initial_cols,
            initial_rows,
            ll_alias,
        )
        .await
        {
            tracing::warn!("ssh session ended with error: {err:#}");
            let _ = evt_tx_for_task.send(SessionEvent::Closed {
                reason: format!("{err:#}"),
            });
        }
    });

    let sftp_handle = sftp::spawn_sftp(&runtime_clone, session_for_sftp, evt_tx);

    (
        SessionHandle {
            tab_id,
            commands: cmd_tx,
            join,
            sftp: Some(sftp_handle),
            label: String::new(),
            gen: 0,
        },
        evt_rx,
    )
}

/// SFTP-only session: starts only the SFTP worker (which opens its own
/// dedicated SSH connection on port 22).  No PTY is created — the tab
/// is purely a file manager.
fn spawn_sftp_only(
    runtime: &tokio::runtime::Handle,
    tab_id: String,
    session: Session,
) -> (SessionHandle, UnboundedReceiver<SessionEvent>) {
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<SessionCommand>();
    let (evt_tx, evt_rx) = mpsc::unbounded_channel::<SessionEvent>();

    // Start the SFTP worker — it opens a dedicated SSH connection.
    let sftp_handle = sftp::spawn_sftp(runtime, session, evt_tx.clone());

    // Spawn a lightweight task that just waits for Close.
    let evt_tx_for_close = evt_tx;
    let join = runtime.spawn(async move {
        while let Some(cmd) = cmd_rx.recv().await {
            if matches!(cmd, SessionCommand::Close) {
                break;
            }
        }
        let _ = evt_tx_for_close.send(SessionEvent::Closed {
            reason: "SFTP session closed".to_string(),
        });
    });

    (
        SessionHandle {
            tab_id,
            commands: cmd_tx,
            join,
            sftp: Some(sftp_handle),
            label: String::new(),
            gen: 0,
        },
        evt_rx,
    )
}
