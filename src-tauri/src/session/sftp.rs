//! SFTP subsystem worker — ported from the original Dshell project.
//!
//! Each terminal tab that spawns an SSH shell also spawns a separate SSH
//! connection for SFTP. This keeps the shell PTY unblocked during transfers.
//!
//! The public API is a command channel (`SftpHandle::commands`) that accepts
//! `SftpCommand` messages. Results and status updates are pushed back via
//! the shared `UnboundedSender<SessionEvent>`.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Context, Result};
use async_trait::async_trait;
use russh::client::{self, Handler};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::load_secret_key;
use russh::Disconnect;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::Serialize;
use ssh_key::HashAlg;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

use crate::config::{AuthMethod, Session};
use crate::session::SessionEvent;
use crate::session::ssh::{KnownHostEntry, load_known_hosts, save_known_host};

// ---------------------------------------------------------------------------
// Serializable types for the frontend
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct SftpEntrySerde {
    pub name: String,
    pub full_path: String,
    pub is_dir: bool,
    pub size: String,
    pub modified: String,
    pub mode: u32,
    pub perm_string: String,
    /// 文件所有者（类似 ll 输出）：用户名，未知时为数字 uid，无属性时为 "-"
    pub owner: String,
    /// 文件所属分组（类似 ll 输出）：组名，未知时为数字 gid，无属性时为 "-"
    pub group: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SftpTreeNodeSerde {
    pub path: String,
    pub name: String,
    pub depth: u32,
    pub expanded: bool,
    pub has_children: bool,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub enum SftpCommand {
    ListDir(String),
    ToggleTreeNode(String),
    Download { remote: String, local_dir: String },
    Upload { local: String, remote_dir: String },
    /// 读取远程二进制文件（图片预览用）
    ReadBinary { remote: String },
/// Delete a file/directory; the oneshot notifies the caller when the
/// deletion actually finishes (so `sftp_delete` can await real completion
/// instead of returning immediately while work continues in background).
Delete {
path: String,
done: tokio::sync::oneshot::Sender<Result<(), String>>,
},
/// List immediate subdirectories of a path for autocomplete.
/// Returns (name, full_path) pairs via oneshot.
AutocompleteDir {
path: String,
done: tokio::sync::oneshot::Sender<Result<Vec<(String, String)>, String>>,
},
    Rename { from: String, to: String },
    MkDir(String),
    TouchFile(String),
    Chmod { path: String, mode: u32 },
    /// Read a remote file's text content for the built-in viewer/editor.
    /// encoding: None=自动检测（UTF-8 失败回退 GBK）；Some("gbk")=强制 GBK；Some("utf-8")=强制 UTF-8
    ReadText { remote: String, edit: bool, encoding: Option<String> },
    /// Overwrite a remote file with text from the built-in editor.
    /// encoding 指定写回编码（"utf-8" / "gbk"），默认 utf-8。
    /// expected_mtime 有值且 force=false 时，写入前比对远端 modify_time，
    /// 不一致则拒绝写入，避免静默覆盖他人在外部做的修改。
    /// reply 把真实写入结果回传给调用方（fire-and-forget 会让前端以为保存成功）。
    WriteText {
        remote: String,
        content: String,
        encoding: Option<String>,
        expected_mtime: Option<u64>,
        force: bool,
        reply: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
    /// Download a file to a temp dir and emit `SftpTempFile` so the frontend
    /// can open it with the OS default app. When `edit` is true, the frontend
    /// should watch for changes and re-upload.
    OpenTemp { remote: String, edit: bool },
    /// Upload a local file to a remote directory (no dialog picker).
    UploadFromPath { local: String, remote_path: String, silent: bool },
    /// MCP：同步上传（自动识别文件/目录），完成后经 oneshot 回传结果文本。
    /// 文件：remote_path 以 / 结尾时拼接原名，否则视为完整目标路径；
    /// 目录：在 remote_path 下创建同名子目录递归上传（与 UI 拖拽行为一致）。
    UploadSync {
        local: String,
        remote_path: String,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步下载（自动识别远端文件/目录），完成后经 oneshot 回传结果文本。
    /// 文件：local_path 以 / 结尾时拼接原名到该目录，否则视为完整本地目标路径；
    /// 目录：在 local_path 下创建同名子目录递归下载。
    DownloadSync {
        remote: String,
        local_path: String,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步列目录，成功回传结构化 JSON 对象 {total, offset, count, truncated, entries}
    ListDirSync {
        path: String,
        offset: usize,
        limit: usize,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步递归 mkdir -p（路径已存在且为目录视为成功）
    MkdirSync {
        path: String,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步重命名/移动
    RenameSync {
        from: String,
        to: String,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步修改权限（mode 为完整权限位，如 0o755）
    ChmodSync {
        path: String,
        mode: u32,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// MCP：同步读取文本文件（UTF-8 校验失败自动回退 GBK），超过 max_bytes 截断
    ReadFileSync {
        remote: String,
        max_bytes: usize,
        done: tokio::sync::oneshot::Sender<Result<String, String>>,
    },
    /// Cancel a specific transfer by its ID.
    CancelTransfer(String),
    Close,
}

/// Handle retained by the session manager to drive a running SFTP worker.
pub struct SftpHandle {
    pub commands: UnboundedSender<SftpCommand>,
    pub join: JoinHandle<()>,
    pub cancel: Arc<AtomicBool>,
    /// Per-transfer cancel entries: transfer_id -> (flag, token)
    pub transfer_cancels: Arc<Mutex<HashMap<String, (Arc<AtomicBool>, CancellationToken)>>>,
    /// Parent cancellation token — only fired on session close
    pub cancel_token: CancellationToken,
}

impl SftpHandle {
    pub fn close(&self) {
        let _ = self.commands.send(SftpCommand::Close);
    }

/// Cancel all active transfers for this SFTP handle.
/// Only sets the per-transfer cancel flag so the download/upload loop
/// can send a proper "已取消" event. Does NOT fire the token — that
/// would abort the task immediately without sending the cancel event.
pub fn cancel_transfer(&self) {
if let Ok(map) = self.transfer_cancels.lock() {
for (flag, _) in map.values() {
flag.store(true, Ordering::SeqCst);
}
}
}

/// Cancel a specific transfer by its ID.
/// Only sets the per-transfer cancel flag so the loop sends "已取消".
pub fn cancel_transfer_by_id(&self, transfer_id: &str) {
if let Ok(map) = self.transfer_cancels.lock() {
if let Some((flag, _)) = map.get(transfer_id) {
flag.store(true, Ordering::SeqCst);
}
}
}

    /// Force-cancel everything (called on session close).
    /// Fires the global token AND sets all per-transfer flags.
    pub fn force_cancel_all(&self) {
        if let Ok(map) = self.transfer_cancels.lock() {
            for (flag, _) in map.values() {
                flag.store(true, Ordering::SeqCst);
            }
        }
        self.cancel_token.cancel();
    }
}

// ---------------------------------------------------------------------------
// Client handler with known_hosts verification (reuses ssh.rs logic)
// ---------------------------------------------------------------------------

struct SftpClientHandler {
    events: UnboundedSender<SessionEvent>,
    host_id: String,
    known_hosts: Vec<KnownHostEntry>,
}

#[async_trait]
impl Handler for SftpClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let key_bytes = match server_public_key.to_bytes() {
            Ok(b) => b,
            Err(_) => {
                let _ = self.events.send(SessionEvent::SftpStatus {
                    message: "⚠ 无法验证主机密钥，允许连接".to_string(),
                });
                return Ok(true);
            }
        };
        let key_b64 = URL_SAFE_NO_PAD.encode(key_bytes);

        if let Some(known) = self.known_hosts.iter().find(|e| e.host == self.host_id) {
            if known.key_base64 == key_b64 {
                return Ok(true); // Key matches
            }
            // Key mismatch — reject to prevent MITM
            let _ = self.events.send(SessionEvent::SftpStatus {
                message: format!("⚠ 主机密钥已变更: {}，连接已拒绝", self.host_id),
            });
            return Ok(false);
        }

        // First time connecting to this host — save the key automatically
        save_known_host(KnownHostEntry {
            host: self.host_id.clone(),
            key_base64: key_b64,
        });
        Ok(true)
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

pub fn spawn_sftp(
    runtime: &tokio::runtime::Handle,
    session: Session,
    events: UnboundedSender<SessionEvent>,
) -> SftpHandle {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let events_err = events.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_clone = cancel.clone();
    let transfer_cancels: Arc<Mutex<HashMap<String, (Arc<AtomicBool>, CancellationToken)>>> = Arc::new(Mutex::new(HashMap::new()));
    let transfer_cancels_clone = transfer_cancels.clone();
    let cancel_token = CancellationToken::new();
    let cancel_token_clone = cancel_token.clone();
    let join = runtime.spawn(async move {
        if let Err(err) = run_sftp(session, cmd_rx, events, cancel_clone, transfer_cancels_clone, cancel_token_clone).await {
            let _ = events_err.send(SessionEvent::SftpStatus {
                message: format!("SFTP 错误: {err:#}"),
            });
        }
    });
    SftpHandle { commands: cmd_tx, join, cancel, transfer_cancels, cancel_token }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/// 判断 SFTP 错误是否为连接级故障（区别于权限不足、文件不存在等业务错误）。
/// 误判只会多触发一次重连（幂等无害），漏判最多延迟到空闲探测时发现。
fn is_conn_lost_error(e: impl std::fmt::Display) -> bool {
    let msg = e.to_string().to_lowercase();
    [
        "closed", "channel", "broken pipe", "connection", "disconnect", "timeout", "reset",
        "abnormally", "inactivity",
    ]
    .iter()
    .any(|k| msg.contains(k))
}

/// 建立 SFTP 连接：SSH 握手 + 认证 + 打开 sftp 子系统通道。
/// 网络失败内部重试 3 次（2s/4s 退避，单次 15s 超时）；认证失败直接返回错误（不重试）。
async fn connect_sftp(
    session: &Session,
    events: &UnboundedSender<SessionEvent>,
) -> Result<(client::Handle<SftpClientHandler>, Arc<SftpSession>)> {
    // keepalive 每 15s 探测一次，3 次无响应即判定连接死亡（约 45s），
    // 避免空闲时被 NAT/防火墙静默断开后本地无感知（刷新一直无响应）。
    let config = Arc::new(client::Config {
        inactivity_timeout: Some(std::time::Duration::from_secs(60 * 30)),
        keepalive_interval: Some(std::time::Duration::from_secs(15)),
        ..<_>::default()
    });

    let addr = format!("{}:{}", session.host, session.port);

    // 网络连接重试
    const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
    let mut handle: Option<client::Handle<SftpClientHandler>> = None;
    let mut last_err: Option<anyhow::Error> = None;
    for attempt in 0..=2u32 {
        if attempt > 0 {
            let _ = events.send(SessionEvent::SftpStatus {
                message: format!("SFTP 重连中 ({attempt}/2)..."),
            });
            tokio::time::sleep(std::time::Duration::from_secs(1 << attempt)).await;
        }
        let handler = SftpClientHandler {
            events: events.clone(),
            host_id: addr.clone(),
            known_hosts: load_known_hosts(),
        };
        match tokio::time::timeout(
            CONNECT_TIMEOUT,
            client::connect(config.clone(), addr.as_str(), handler),
        )
        .await
        {
            Ok(Ok(h)) => {
                handle = Some(h);
                break;
            }
            Ok(Err(e)) => {
                last_err = Some(anyhow::Error::new(e).context(format!("sftp connect {addr} failed")))
            }
            Err(_) => last_err = Some(anyhow!("sftp connect {addr} timed out")),
        }
    }
    let mut handle =
        handle.ok_or_else(|| last_err.unwrap_or_else(|| anyhow!("sftp connect failed")))?;

    // --- Authenticate -------------------------------------------------------
    let authed = match session.auth {
        AuthMethod::Password => handle
            .authenticate_password(&session.user, session.password.as_str())
            .await
            .context("sftp password auth failed")?,
        AuthMethod::Key => {
            let raw = session.private_key_path.trim();
            if raw.is_empty() {
                return Err(anyhow!("私钥路径为空"));
            }
            let normalised = raw.replace('\\', "/");
            let key_path = normalised
                .strip_suffix(".pub")
                .map(str::to_string)
                .unwrap_or(normalised);
            let pass = session.password.as_str();
            let keypair = load_secret_key(
                Path::new(&key_path),
                if pass.is_empty() { None } else { Some(pass) },
            )
            .with_context(|| format!("failed to load key {key_path}"))?;
            let hash = if keypair.algorithm().is_rsa() {
                Some(HashAlg::Sha256)
            } else {
                None
            };
            let key_with_hash =
                PrivateKeyWithHashAlg::new(Arc::new(keypair), hash).context("invalid private key")?;
            handle
                .authenticate_publickey(&session.user, key_with_hash)
                .await
                .context("sftp publickey auth failed")?
        }
    };

    if !authed {
        let _ = events.send(SessionEvent::SftpStatus {
            message: "SFTP 认证失败".to_string(),
        });
        return Err(anyhow!("SFTP 认证失败"));
    }

    // --- Open the sftp subsystem channel -----------------------------------
    let channel = handle
        .channel_open_session()
        .await
        .context("open sftp channel")?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .context("request sftp subsystem")?;
    let sftp = Arc::new(
        SftpSession::new(channel.into_stream())
            .await
            .context("sftp handshake")?,
    );

    Ok((handle, sftp))
}

async fn run_sftp(
    session: Session,
    mut commands: UnboundedReceiver<SftpCommand>,
    events: UnboundedSender<SessionEvent>,
    _cancel: Arc<AtomicBool>, // kept for SftpHandle compatibility; transfers use cancel_token
    transfer_cancels: Arc<Mutex<HashMap<String, (Arc<AtomicBool>, CancellationToken)>>>,
    cancel_token: CancellationToken,
) -> Result<()> {
    let _ = events.send(SessionEvent::SftpStatus {
        message: "SFTP 连接中...".to_string(),
    });

    // 目录树状态跨重连保留，避免每次断线重连后树被折叠
    let mut tree_dirs: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut tree_expanded: HashSet<String> = HashSet::new();
    let mut first_connect = true;
    // 断线前未完成的列目录请求，重连成功后自动重放
    let mut replay_path: Option<String> = None;
    // uid/gid → 名称映射：懒加载构建一次后跨重连复用（账号表基本不变）
    let mut id_maps: Option<Arc<IdMaps>> = None;

    'reconnect: loop {
        // --- 建立（或断线重建）SFTP 连接 ---
        let (handle, sftp) = match connect_sftp(&session, &events).await {
            Ok(v) => v,
            Err(e) => {
                // 连接失败（网络不通/认证失败）：通知前端并退避后继续尝试
                let _ = events.send(SessionEvent::SftpAvailable { available: false });
                let _ = events.send(SessionEvent::SftpStatus {
                    message: format!("SFTP 连接失败: {e:#}"),
                });
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue 'reconnect;
            }
        };
        let _ = events.send(SessionEvent::SftpAvailable { available: true });

        // 确保账号表映射可用（懒加载，成功后跨重连复用；失败返回空映射仅显示数字 ID）
        if id_maps.is_none() {
            id_maps = Some(Arc::new(build_id_maps(&handle).await));
        }
        let id_maps = id_maps.clone().expect("id maps must be built after connect");

        // 首次连接：解析 home 并初始化目录树（重连时树状态已保留，无需重走）
        if first_connect {
            first_connect = false;
            // 优先使用用户配置的 home_path；目录不存在时回退到服务器默认 home
            let home = {
                let configured = session.home_path.trim();
                if !configured.is_empty() {
                    match sftp.canonicalize(configured).await {
                        Ok(p) => p,
                        Err(e) => {
                            // 目录不存在或无权限：提示用户并回退到默认 home
                            let _ = events.send(SessionEvent::SftpStatus {
                                message: format!(
                                    "首页路径「{}」不存在或无法访问: {}，已回退到默认 home 目录",
                                    configured, e
                                ),
                            });
                            sftp.canonicalize(".")
                                .await
                                .unwrap_or_else(|_| "/".to_string())
                        }
                    }
                } else {
                    sftp.canonicalize(".")
                        .await
                        .unwrap_or_else(|_| "/".to_string())
                }
            };

            let _ = events.send(SessionEvent::SftpStatus {
                message: format!("SFTP 加载 {}...", home),
            });

            // Fetch root "/" subdirs, then expand path down to home.
            let root_dirs = list_dirs_only(&sftp, "/", &id_maps).await.unwrap_or_default();
            tree_dirs.insert("/".to_string(), root_dirs);
            tree_expanded.insert("/".to_string());

            // Walk from "/" toward home, expanding as we go.
            if home != "/" {
                let mut current = "/".to_string();
                for segment in home.trim_start_matches('/').split('/') {
                    if segment.is_empty() {
                        continue;
                    }
                    let child = format!("{}/{}", current.trim_end_matches('/'), segment);
                    let found = tree_dirs
                        .get(&current)
                        .map(|c| c.iter().any(|(_, p)| p == &child))
                        .unwrap_or(false);
                    if !found {
                        break;
                    }
                    let dirs = list_dirs_only(&sftp, &child, &id_maps).await.unwrap_or_default();
                    tree_dirs.insert(child.clone(), dirs);
                    tree_expanded.insert(child.clone());
                    current = child;
                }
            }

            // Send initial listing + tree.
            send_listing(&sftp, &home, &events, &id_maps).await;
            send_tree(&tree_expanded, &tree_dirs, &events);
        }

        // 断线重连后：重放断线前未完成的列目录请求并刷新树
        if let Some(path) = replay_path.take() {
            send_listing(&sftp, &path, &events, &id_maps).await;
            refresh_tree_dirs(&sftp, &tree_expanded, &mut tree_dirs, &id_maps).await;
            send_tree(&tree_expanded, &tree_dirs, &events);
        }

        // --- Command loop -------------------------------------------------------
        // File transfers (Download/Upload/UploadFromPath/OpenTemp) are spawned as
        // separate tokio tasks so the command loop stays responsive for other
        // operations (ListDir, Delete, Rename, etc.) while a large transfer is
        // in progress.
        //
        // 空闲 60s 主动探测连接存活：探测流量本身可防止 NAT 掉线，
        // 连接被静默断开后也能及时感知并自动重连。
        loop {
            let cmd: SftpCommand = tokio::select! {
                c = commands.recv() => match c {
                    Some(c) => c,
                    None => break 'reconnect,
                },
                _ = tokio::time::sleep(std::time::Duration::from_secs(60)) => {
                    match sftp.canonicalize(".").await {
                        Ok(_) => continue, // 连接正常
                        Err(e) if is_conn_lost_error(&e) => {
                            // 连接已死：通知前端并触发重连
                            let _ = events.send(SessionEvent::SftpAvailable { available: false });
                            let _ = events.send(SessionEvent::SftpStatus {
                                message: "SFTP 连接已断开，正在重连...".to_string(),
                            });
                            break;
                        }
                        Err(_) => continue, // 业务错误（如权限），连接仍正常
                    }
                }
            };
            match cmd {
            SftpCommand::Close => {
                let _ = handle
                    .disconnect(Disconnect::ByApplication, "sftp close", "")
                    .await;
                break 'reconnect;
            }

            SftpCommand::CancelTransfer(transfer_id) => {
                if let Ok(map) = transfer_cancels.lock() {
                    if let Some((flag, _)) = map.get(&transfer_id) {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
            }

            SftpCommand::ListDir(path) => {
                let _ = events.send(SessionEvent::SftpStatus {
                    message: format!("加载 {}...", path),
                });
                // 列目录快路：find 单流（大目录秒级）；不可用回退 SFTP readdir
                let listed = match fast_list_exec(&handle, &path).await {
                    Some(entries) => Ok(entries),
                    None => list_dir(&sftp, &path, &id_maps).await,
                };
                match listed {
                    Ok(entries) => {
                        let _ = events.send(SessionEvent::SftpEntries {
                            path: path.clone(),
                            entries,
                            tree_nodes: vec![],
                        });
                        // Also refresh the tree: re-read subdirectories of all expanded
                        // nodes so newly created folders/files appear in the tree.
                        // This is critical because mkdir/newfile calls refreshSftp which
                        // only triggers ListDir — without this, the tree stays stale.
                        refresh_tree_dirs(&sftp, &tree_expanded, &mut tree_dirs, &id_maps).await;
                        send_tree(&tree_expanded, &tree_dirs, &events);
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: path.clone(),
                        });
                    }
                    Err(e) => {
                        if is_conn_lost_error(&e) {
                            // 连接级故障：通知前端并触发重连，重连成功后重放本次列目录
                            let _ = events.send(SessionEvent::SftpAvailable { available: false });
                            let _ = events.send(SessionEvent::SftpStatus {
                                message: "SFTP 连接已断开，正在重连...".to_string(),
                            });
                            replay_path = Some(path);
                            break;
                        }
                        // 普通错误（权限等）：发送空列表清除加载态并提示
                        let _ = events.send(SessionEvent::SftpEntries {
                            path: path.clone(),
                            entries: vec![],
                            tree_nodes: vec![],
                        });
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("列目录失败: {e}"),
                        });
                    }
                }
            }

            SftpCommand::ToggleTreeNode(path) => {
                if tree_expanded.contains(&path) {
                    let prefix = format!("{}/", path.trim_end_matches('/'));
                    tree_expanded.retain(|p| p != &path && !p.starts_with(&prefix));
                } else {
                    // 每次展开都重新拉取子目录：折叠期间远端可能新建/删除了目录，
                    // 缓存会过期导致"新增目录看不到"；单次列目录仅几个 SFTP 往返，代价可忽略
                    match list_dirs_only(&sftp, &path, &id_maps).await {
                        Ok(dirs) => {
                            tree_dirs.insert(path.clone(), dirs);
                        }
                        Err(e) => {
                            if is_conn_lost_error(&e) {
                                // 连接级故障：通知前端并触发重连，重连后重放为列目录
                                let _ = events.send(SessionEvent::SftpAvailable { available: false });
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: "SFTP 连接已断开，正在重连...".to_string(),
                                });
                                replay_path = Some(path);
                                break;
                            }
                            // 普通错误：按空目录处理（保持旧行为）
                            tree_dirs.insert(path.clone(), vec![]);
                        }
                    }
                    tree_expanded.insert(path.clone());
                }
                send_tree(&tree_expanded, &tree_dirs, &events);
            }

            SftpCommand::ListDirSync { path, offset, limit, done } => {
                // 内联执行（与 ListDir 同理：fast_list_exec 借用循环内的 handle，russh Handle 不可 Clone）。
                // 快路 find 单流大目录秒级；默认不分页时返回纯数组保持对 AI 勘查工具的兼容，
                // 显式分页（limit < usize::MAX）时返回带 total/truncated 的对象
                let listed = match fast_list_exec(&handle, &path).await {
                    Some(entries) => Ok(entries),
                    None => list_dir(&sftp, &path, &id_maps).await,
                };
                let result = listed.map(|entries| {
                    let slim_all: Vec<serde_json::Value> = entries
                        .iter()
                        .map(|e| {
                            serde_json::json!({
                                "name": e.name,
                                "is_dir": e.is_dir,
                                "size": e.size,
                                "modified": e.modified,
                                "perm": e.perm_string,
                                "owner": e.owner,
                            })
                        })
                        .collect();
                    let total = slim_all.len();
                    let slim: Vec<serde_json::Value> =
                        slim_all.into_iter().skip(offset).take(limit).collect();
                    let end = offset + slim.len();
                    if limit == usize::MAX {
                        serde_json::to_string_pretty(&slim)
                    } else {
                        serde_json::to_string_pretty(&serde_json::json!({
                            "total": total,
                            "offset": offset,
                            "count": slim.len(),
                            "truncated": end < total,
                            "next_offset": if end < total { end } else { 0 },
                            "entries": slim,
                        }))
                    }
                    .unwrap_or_else(|e| format!("{{\"error\": \"{e}\"}}"))
                });
                let _ = done.send(result.map_err(|e| format!("{e}")));
            }
            SftpCommand::MkdirSync { path, done } => {
                let sftp = sftp.clone();
                let _ = tokio::spawn(async move {
                    let result = async {
                        // 逐级创建（mkdir -p），已存在的层级跳过
                        let mut cur = String::new();
                        for seg in path.trim_start_matches('/').split('/') {
                            if seg.is_empty() {
                                continue;
                            }
                            cur = format!("{cur}/{seg}");
                            match sftp.create_dir(&cur).await {
                                Ok(_) => {}
                                Err(e) => {
                                    // 已存在则继续下一层，其余错误上抛
                                    let exists = sftp
                                        .metadata(&cur)
                                        .await
                                        .map(|m| (m.permissions.unwrap_or(0) & 0o170_000) == 0o040_000)
                                        .unwrap_or(false);
                                    if !exists {
                                        return Err(anyhow::anyhow!("{e}"));
                                    }
                                }
                            }
                        }
                        Ok(format!("已创建目录: {path}"))
                    }
                    .await;
                    let _ = done.send(result.map_err(|e| format!("{e}")));
                });
            }
            SftpCommand::RenameSync { from, to, done } => {
                let sftp = sftp.clone();
                let _ = tokio::spawn(async move {
                    let result = if from == to {
                        Ok("源与目标相同，未做任何修改".to_string())
                    } else {
                        sftp.rename(&from, &to)
                            .await
                            .map(|_| format!("已重命名: {from} -> {to}"))
                            .map_err(|e| format!("{e}"))
                    };
                    let _ = done.send(result);
                });
            }
            SftpCommand::ChmodSync { path, mode, done } => {
                let sftp = sftp.clone();
                let _ = tokio::spawn(async move {
                    let result = sftp
                        .set_metadata(
                            &path,
                            // 必须用 empty() 而非 Default::default()：后者的 size/uid/gid/
                            // atime/mtime 都是 Some(0)，set_metadata 会把文件截断成 0 字节并
                            // 尝试 chown 到 root（普通用户报 Permission denied 但已 truncate）
                            russh_sftp::protocol::FileAttributes {
                                permissions: Some(mode),
                                ..russh_sftp::protocol::FileAttributes::empty()
                            },
                        )
                        .await
                        .map(|_| format!("权限已修改为 {:o}: {path}", mode))
                        .map_err(|e| format!("{e}"));
                    let _ = done.send(result);
                });
            }
            SftpCommand::ReadFileSync { remote, max_bytes, done } => {
                let sftp = sftp.clone();
                let _ = tokio::spawn(async move {
                    use tokio::io::AsyncReadExt;
                    let result = async {
                        let mut f = sftp.open(&remote).await.map_err(|e| format!("打开文件失败: {e}"))?;
                        let mut buf = Vec::new();
                        f.read_to_end(&mut buf).await.map_err(|e| format!("读取失败: {e}"))?;
                        let truncated = buf.len() > max_bytes;
                        if truncated {
                            buf.truncate(max_bytes);
                        }
                        let (content, enc) = match std::str::from_utf8(&buf) {
                            Ok(s) => (s.to_string(), "utf-8"),
                            Err(_) => {
                                let (cow, _, _) = encoding_rs::GBK.decode(&buf);
                                (cow.into_owned(), "gbk")
                            }
                        };
                        Ok::<String, String>(format!(
                            "# {remote}（编码 {enc}{}）\n{content}",
                            if truncated { format!("，已截断至 {max_bytes} 字节") } else { String::new() }
                        ))
                    }
                    .await;
                    let _ = done.send(result);
                });
            }
            SftpCommand::DownloadSync { remote, local_path, done } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    let is_dir = sftp.metadata(&remote).await.ok()
                        .map(|m| (m.permissions.unwrap_or(0) & 0o170_000) == 0o040_000)
                        .unwrap_or(false);
                    let cancel_flag = Arc::new(AtomicBool::new(false));
                    let xfer_id = Uuid::new_v4().to_string();
                    if let Ok(mut map) = transfer_cancels.lock() {
                        map.insert(xfer_id.clone(), (cancel_flag.clone(), task_token.clone()));
                    }
                    let result = tokio::select! {
                        _ = task_token.cancelled() => Err("下载被取消".to_string()),
                        r = async {
                            if is_dir {
                                let parent = local_path.trim_end_matches('/');
                                std::fs::create_dir_all(parent).map_err(|e| format!("{e}"))?;
                                download_dir(&sftp, &remote, parent, &events, &cancel_flag)
                                    .await
                                    .map(|_| format!("目录下载完成：{remote} → {parent}/{}", base_name(&remote)))
                                    .map_err(|e| format!("{e}"))
                            } else {
                                let target = if local_path.ends_with('/') {
                                    let p = local_path.trim_end_matches('/');
                                    std::fs::create_dir_all(p).map_err(|e| format!("{e}"))?;
                                    format!("{}/{}", p, base_name(&remote))
                                } else {
                                    if let Some(p) = std::path::Path::new(&local_path).parent() {
                                        let _ = std::fs::create_dir_all(p);
                                    }
                                    local_path.clone()
                                };
                                let filename = base_name(&remote);
                                let id = Uuid::new_v4().to_string();
                                download_file(&sftp, &remote, &target, &filename, &id, &events, true, &cancel_flag)
                                    .await
                                    .map(|_| format!("下载完成：{remote} → {target}"))
                                    .map_err(|e| format!("{e}"))
                            }
                        } => r,
                    };
                    if let Ok(mut map) = transfer_cancels.lock() {
                        map.remove(&xfer_id);
                    }
                    let _ = done.send(result);
                });
            }
            SftpCommand::Download { remote, local_dir } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    tokio::select! {
                        _ = task_token.cancelled() => {}
                        _ = async {
                            let is_dir = sftp.metadata(&remote).await.ok()
                                .map(|m| (m.permissions.unwrap_or(0) & 0o170_000) == 0o040_000)
                                .unwrap_or(false);
                            if is_dir {
                                let dirname = base_name(&remote);
                                let dir_id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(dir_id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("下载文件夹 {}...", dirname),
                                });
                                match download_dir(&sftp, &remote, &local_dir, &events, &cancel_flag).await {
                                    Ok(_) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("下载完成: {}", dirname),
                                        });
                                    }
                                    Err(e) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("下载失败: {e}"),
                                        });
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&dir_id);
                                }
                            } else {
                                let filename = sanitize_filename(&base_name(&remote));
                                let local_path = format!("{}/{}", local_dir.trim_end_matches('/'), filename);
                                let id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("下载 {}...", filename),
                                });
                                match download_file(&sftp, &remote, &local_path, &filename, &id, &events, false, &cancel_flag).await {
                                    Ok(_) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("下载完成: {}", filename),
                                        });
                                    }
                                    Err(e) => {
                                        let _ = events.send(SessionEvent::TransferProgress {
                                            id: id.clone(), name: filename, detail: e.to_string(),
                                            percent: 0.0, state: 2, is_upload: false,
                                            timestamp: current_timestamp(),
                                        });
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("下载失败: {e}"),
                                        });
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&id);
                                }
                            }
                        } => {}
                    }
                });
            }

            SftpCommand::UploadSync { local, remote_path, done } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    let is_dir = tokio::fs::metadata(&local).await.map(|m| m.is_dir()).unwrap_or(false);
                    // 文件且目标以 / 结尾：拼接原文件名；否则目标即完整路径
                    let target = if !is_dir && remote_path.ends_with('/') {
                        format!("{}/{}", remote_path.trim_end_matches('/'), base_name(&local))
                    } else {
                        remote_path.clone()
                    };
                    let cancel_flag = Arc::new(AtomicBool::new(false));
                    let xfer_id = Uuid::new_v4().to_string();
                    if let Ok(mut map) = transfer_cancels.lock() {
                        map.insert(xfer_id.clone(), (cancel_flag.clone(), task_token.clone()));
                    }
                    let result = tokio::select! {
                        _ = task_token.cancelled() => Err("上传被取消".to_string()),
                        r = async {
                            if is_dir {
                                upload_dir(&sftp, &local, &remote_path, &events, &cancel_flag)
                                    .await
                                    .map(|_| format!("目录上传完成：{local} → {}/{}", remote_path.trim_end_matches('/'), base_name(&local)))
                                    .map_err(|e| format!("{e}"))
                            } else {
                                let filename = base_name(&local);
                                let id = Uuid::new_v4().to_string();
                                upload_file_impl(&sftp, &local, &target, &filename, &id, &events, true, &cancel_flag)
                                    .await
                                    .map(|_| format!("上传完成：{local} → {target}"))
                                    .map_err(|e| format!("{e}"))
                            }
                        } => r,
                    };
                    if let Ok(mut map) = transfer_cancels.lock() {
                        map.remove(&xfer_id);
                    }
                    let _ = done.send(result);
                });
            }
            SftpCommand::Upload { local, remote_dir } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let maps_for_upload = id_maps.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    tokio::select! {
                        _ = task_token.cancelled() => {}
                        _ = async {
                            let is_dir = tokio::fs::metadata(&local).await.map(|m| m.is_dir()).unwrap_or(false);
                            if is_dir {
                                let dirname = base_name(&local);
                                let dir_id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(dir_id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("上传文件夹 {}...", dirname),
                                });
                                match upload_dir(&sftp, &local, &remote_dir, &events, &cancel_flag).await {
                                    Ok(_) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("上传完成: {}", dirname),
                                        });
                                    }
                                    Err(e) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("上传失败: {e}"),
                                        });
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&dir_id);
                                }
                            } else {
                                let filename = base_name(&local);
                                let remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), filename);
                                let id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("上传 {}...", filename),
                                });
                                match upload_file(&sftp, &local, &remote_path, &filename, &id, &events, &cancel_flag).await {
                                    Ok(_) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("上传完成: {}", filename),
                                        });
                                    }
                                    Err(e) => {
                                        let _ = events.send(SessionEvent::TransferProgress {
                                            id: id.clone(), name: filename, detail: e.to_string(),
                                            percent: 0.0, state: 2, is_upload: true,
                                            timestamp: current_timestamp(),
                                        });
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("上传失败: {e}"),
                                        });
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&id);
                                }
                            }
                            // Refresh listing after upload.
                            send_listing(&sftp, &remote_dir, &events, &maps_for_upload).await;
                        } => {}
                    }
                });
            }

SftpCommand::Delete { path, done } => {
let filename = base_name(&path);
let _ = events.send(SessionEvent::SftpStatus {
message: format!("删除 {}...", filename),
});
// 将删除操作 spawn 到独立 task，避免阻塞命令循环
// （删除大目录/大文件可能耗时很长，期间不应阻止 ListDir 等命令）
let sftp_clone = sftp.clone();
let events_clone = events.clone();
let maps_for_delete = id_maps.clone();
let path_for_listing = path.clone();
let _ = tokio::spawn(async move {
let is_dir = sftp_clone.metadata(&path).await.ok()
.map(|m| (m.permissions.unwrap_or(0) & 0o170_000) == 0o040_000)
.unwrap_or(false);
let result = if is_dir {
remove_dir_recursive(sftp_clone.clone(), &path).await
} else {
sftp_clone.remove_file(&path).await.map_err(|e| anyhow::anyhow!(e))
};
match result {
Ok(_) => {
let _ = events_clone.send(SessionEvent::SftpStatus {
message: format!("已删除: {}", filename),
});
let parent = parent_dir(&path_for_listing);
send_listing(&sftp_clone, &parent, &events_clone, &maps_for_delete).await;
// 通知等待方删除已完成
let _ = done.send(Ok(()));
}
Err(e) => {
let _ = events_clone.send(SessionEvent::SftpStatus {
message: format!("删除失败: {e}"),
});
let _ = done.send(Err(format!("{e}")));
}
}
});
// 注意：tree 刷新在此 task 外部无法同步执行，
// 但 send_listing 已发出，前端会刷新列表。tree 刷新会在下次 ListDir 时自动完成。
}

SftpCommand::AutocompleteDir { path, done } => {
    // 列出指定路径下的子目录（仅目录，用于路径输入框自动补全）
    let result = match list_dirs_only(&sftp, &path, &id_maps).await {
        Ok(dirs) => Ok(dirs),
        Err(e) => {
            if is_conn_lost_error(&e) {
                // 连接级故障：通知前端并触发重连
                let _ = events.send(SessionEvent::SftpAvailable { available: false });
                let _ = events.send(SessionEvent::SftpStatus {
                    message: "SFTP 连接已断开，正在重连...".to_string(),
                });
                replay_path = Some(path.clone());
                break;
            }
            Err(format!("{e}"))
        }
    };
    let _ = done.send(result);
}

SftpCommand::Rename { from, to } => {
let filename = base_name(&from);
if from == to {
// 同名重命名为空操作，不应退出命令循环
continue;
}
match sftp.rename(&from, &to).await {
Ok(_) => {
let _ = events.send(SessionEvent::SftpStatus {
message: format!("已重命名: {}", filename),
});
let parent = parent_dir(&from);
send_listing(&sftp, &parent, &events, &id_maps).await;
// Refresh tree to reflect the renamed node
let prefix = format!("{}/", from.trim_end_matches('/'));
tree_expanded.retain(|p| p != &from && !p.starts_with(&prefix));
refresh_tree_dirs(&sftp, &tree_expanded, &mut tree_dirs, &id_maps).await;
send_tree(&tree_expanded, &tree_dirs, &events);
}
Err(e) => {
let _ = events.send(SessionEvent::SftpStatus {
message: format!("重命名失败: {e}"),
});
}
}
}

SftpCommand::MkDir(path) => {
match sftp.create_dir(&path).await {
Ok(_) => {
let _ = events.send(SessionEvent::SftpStatus {
message: format!("已创建文件夹: {}", base_name(&path)),
});
let parent = parent_dir(&path);
send_listing(&sftp, &parent, &events, &id_maps).await;
// Refresh tree so the new folder appears in expanded parent nodes
refresh_tree_dirs(&sftp, &tree_expanded, &mut tree_dirs, &id_maps).await;
send_tree(&tree_expanded, &tree_dirs, &events);
}
Err(e) => {
let _ = events.send(SessionEvent::SftpStatus {
message: format!("创建文件夹失败: {e}"),
});
}
}
}

SftpCommand::TouchFile(path) => {
match sftp.create(&path).await {
Ok(mut f) => {
use tokio::io::AsyncWriteExt;
let _ = f.flush().await;
let _ = f.shutdown().await;
let _ = events.send(SessionEvent::SftpStatus {
message: format!("已创建文件: {}", base_name(&path)),
});
let parent = parent_dir(&path);
send_listing(&sftp, &parent, &events, &id_maps).await;
// Refresh tree so the new file's parent dir is up-to-date
refresh_tree_dirs(&sftp, &tree_expanded, &mut tree_dirs, &id_maps).await;
send_tree(&tree_expanded, &tree_dirs, &events);
}
Err(e) => {
let _ = events.send(SessionEvent::SftpStatus {
message: format!("创建文件失败: {e}"),
});
                    }
                }
            }

            SftpCommand::Chmod { path, mode } => {
                match sftp.set_metadata(
                    &path,
                    // 必须用 empty()：Default::default() 的 size=Some(0) 会截断文件（详见 ChmodSync 注释）
                    russh_sftp::protocol::FileAttributes {
                        permissions: Some(mode),
                        ..russh_sftp::protocol::FileAttributes::empty()
                    },
                ).await {
                    Ok(_) => {
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("权限已修改: {:o} {}", mode, base_name(&path)),
                        });
                        let parent = parent_dir(&path);
                        send_listing(&sftp, &parent, &events, &id_maps).await;
                    }
                    Err(e) => {
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("修改权限失败: {e}"),
                        });
                    }
                }
            }

            SftpCommand::ReadText { remote, edit, encoding } => {
                let filename = base_name(&remote);
                let _ = events.send(SessionEvent::SftpStatus {
                    message: format!("读取 {}...", filename),
                });
                match sftp.open(&remote).await {
                    Ok(mut f) => {
                        use tokio::io::AsyncReadExt;
                        let mut buf = Vec::new();
                        match f.read_to_end(&mut buf).await {
                            Ok(_) => {
                                // 编码解码：强制指定或自动检测（UTF-8 校验失败回退 GBK）
                                let (content, used_encoding) = match encoding.as_deref() {
                                    Some("gbk") => {
                                        let (cow, _, _) = encoding_rs::GBK.decode(&buf);
                                        (cow.into_owned(), "gbk".to_string())
                                    }
                                    _ => match std::str::from_utf8(&buf) {
                                        Ok(s) => (s.to_string(), "utf-8".to_string()),
                                        Err(_) => {
                                            let (cow, _, _) = encoding_rs::GBK.decode(&buf);
                                            (cow.into_owned(), "gbk".to_string())
                                        }
                                    },
                                };
                                // 记录远端 mtime，保存时用于检测文件是否被外部修改；取不到则为 None（跳过检测）
                                let mtime = sftp
                                    .metadata(&remote)
                                    .await
                                    .ok()
                                    .and_then(|m| m.mtime.map(|t| t as u64));
                                let _ = events.send(SessionEvent::SftpFileText {
                                    path: remote.clone(), content, edit, encoding: used_encoding, mtime,
                                });
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: remote,
                                });
                            }
                            Err(e) => {
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("读取失败: {e}"),
                                });
                            }
                        }
                    }
                    Err(e) => {
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("打开文件失败: {e}"),
                        });
                    }
                }
            }

            SftpCommand::ReadBinary { remote } => {
                // 图片预览：限制大小防止大文件撑爆内存（base64 后约 1.33 倍膨胀）
                const MAX_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;
                let filename = base_name(&remote);
                // 根据扩展名推断 MIME 类型
                let ext = filename
                    .rsplit('.')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let mime = match ext.as_str() {
                    "png" => "image/png",
                    "jpg" | "jpeg" => "image/jpeg",
                    "gif" => "image/gif",
                    "bmp" => "image/bmp",
                    "webp" => "image/webp",
                    "svg" => "image/svg+xml",
                    "ico" => "image/x-icon",
                    "avif" => "image/avif",
                    _ => "application/octet-stream",
                };
                let size_ok = match sftp.metadata(&remote).await {
                    Ok(md) => md.len() <= MAX_PREVIEW_BYTES,
                    Err(e) => {
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("预览失败: {e}"),
                        });
                        continue;
                    }
                };
                if !size_ok {
                    let _ = events.send(SessionEvent::SftpStatus {
                        message: format!("「{filename}」超过 20MB，无法预览，请下载后查看"),
                    });
                    continue;
                }
                match sftp.open(&remote).await {
                    Ok(mut f) => {
                        use tokio::io::AsyncReadExt;
                        let mut buf = Vec::new();
                        match f.read_to_end(&mut buf).await {
                            Ok(_) => {
                                use base64::{engine::general_purpose::STANDARD, Engine as _};
                                let _ = events.send(SessionEvent::SftpFilePreview {
                                    path: remote.clone(),
                                    data: STANDARD.encode(&buf),
                                    mime: mime.to_string(),
                                });
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: remote,
                                });
                            }
                            Err(e) => {
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("读取失败: {e}"),
                                });
                            }
                        }
                    }
                    Err(e) => {
                        let _ = events.send(SessionEvent::SftpStatus {
                            message: format!("打开文件失败: {e}"),
                        });
                    }
                }
            }

            SftpCommand::WriteText { remote, content, encoding, expected_mtime, force, reply } => {
                let filename = base_name(&remote);
                let _ = events.send(SessionEvent::SftpStatus {
                    message: format!("保存 {}...", filename),
                });
                let result = write_remote_text(
                    &sftp,
                    &remote,
                    content,
                    encoding.as_deref(),
                    expected_mtime,
                    force,
                )
                .await;
                if result.is_ok() {
                    let _ = events.send(SessionEvent::SftpStatus {
                        message: format!("已保存: {}", filename),
                    });
                    let parent = parent_dir(&remote);
                    send_listing(&sftp, &parent, &events, &id_maps).await;
                } else {
                    // 状态栏只展示可读文案，去掉供前端识别用的 CONFLICT: 前缀
                    let reason = result.as_ref().unwrap_err().trim_start_matches("CONFLICT:");
                    let _ = events.send(SessionEvent::SftpStatus {
                        message: format!("保存失败: {}", reason),
                    });
                }
                // 把真实结果回传给 invoke 调用方，前端才能区分成功/失败
                let _ = reply.send(result);
            }

            SftpCommand::OpenTemp { remote, edit } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    tokio::select! {
                        _ = task_token.cancelled() => {}
                        _ = async {
                            let filename = sanitize_filename(&base_name(&remote));
                            let temp_dir = std::env::temp_dir().join("dshell-sftp");
                            let _ = std::fs::create_dir_all(&temp_dir);
                            let local_path = temp_dir.join(&filename);
                            let local_path_str = local_path.to_string_lossy().to_string();
                            let id = Uuid::new_v4().to_string();
                            let cancel_flag = Arc::new(AtomicBool::new(false));
                            if let Ok(mut map) = transfer_cancels.lock() {
                                map.insert(id.clone(), (cancel_flag.clone(), task_token.clone()));
                            }
                            let _ = events.send(SessionEvent::SftpStatus {
                                message: format!("下载 {} 到临时目录...", filename),
                            });
                            match download_file(&sftp, &remote, &local_path_str, &filename, &id, &events, true, &cancel_flag).await {
                                Ok(_) => {
                                    let _ = events.send(SessionEvent::SftpTempFile {
                                        local_path: local_path_str, remote_path: remote, edit,
                                    });
                                    let _ = events.send(SessionEvent::SftpStatus {
                                        message: format!("已打开: {}", filename),
                                    });
                                }
                                Err(e) => {
                                    let _ = events.send(SessionEvent::SftpStatus {
                                        message: format!("下载失败: {e}"),
                                    });
                                }
                            }
                            if let Ok(mut map) = transfer_cancels.lock() {
                                map.remove(&id);
                            }
                        } => {}
                    }
                });
            }

            SftpCommand::UploadFromPath { local, remote_path, silent } => {
                let sftp = sftp.clone();
                let events = events.clone();
                let transfer_cancels = transfer_cancels.clone();
                let maps_for_upload = id_maps.clone();
                let task_token = cancel_token.child_token();
                let _ = tokio::spawn(async move {
                    tokio::select! {
                        _ = task_token.cancelled() => {}
                        _ = async {
                            let filename = base_name(&remote_path);
                            let is_dir = tokio::fs::metadata(&local).await.map(|m| m.is_dir()).unwrap_or(false);
                            if is_dir {
                                let dir_id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(dir_id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                let _ = events.send(SessionEvent::SftpStatus {
                                    message: format!("上传文件夹 {}...", filename),
                                });
                                let parent = parent_dir(&remote_path);
                                match upload_dir(&sftp, &local, &parent, &events, &cancel_flag).await {
                                    Ok(_) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("已上传文件夹: {}", filename),
                                        });
                                        send_listing(&sftp, &parent, &events, &maps_for_upload).await;
                                    }
                                    Err(e) => {
                                        let _ = events.send(SessionEvent::SftpStatus {
                                            message: format!("上传文件夹失败: {e}"),
                                        });
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&dir_id);
                                }
                            } else {
                                let id = Uuid::new_v4().to_string();
                                let cancel_flag = Arc::new(AtomicBool::new(false));
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.insert(id.clone(), (cancel_flag.clone(), task_token.clone()));
                                }
                                if !silent {
                                    let _ = events.send(SessionEvent::SftpStatus {
                                        message: format!("上传 {}...", filename),
                                    });
                                }
                                match upload_file_impl(&sftp, &local, &remote_path, &filename, &id, &events, silent, &cancel_flag).await {
                                    Ok(_) => {
                                        if !silent {
                                            let _ = events.send(SessionEvent::SftpStatus {
                                                message: format!("已上传: {}", filename),
                                            });
                                        }
                                        let parent = parent_dir(&remote_path);
                                        send_listing(&sftp, &parent, &events, &maps_for_upload).await;
                                    }
                                    Err(e) => {
                                        if !silent {
                                            let _ = events.send(SessionEvent::TransferProgress {
                                                id: id.clone(), name: filename, detail: e.to_string(),
                                                percent: 0.0, state: 2, is_upload: true,
                                                timestamp: current_timestamp(),
                                            });
                                            let _ = events.send(SessionEvent::SftpStatus {
                                                message: format!("上传失败: {e}"),
                                            });
                                        }
                                    }
                                }
                                if let Ok(mut map) = transfer_cancels.lock() {
                                    map.remove(&id);
                                }
                            }
                        } => {}
                    }
                });
            }
            }
        }

        // 内层命令循环退出 = 连接已断开：清理旧连接，短暂退避后重连
        let _ = handle
            .disconnect(Disconnect::ByApplication, "sftp reconnect", "")
            .await;
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }

    // Clean up.
    let _ = events.send(SessionEvent::SftpAvailable { available: false });

    Ok(())
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/// 把 unix 秒转成本地可读时间，用于冲突提示文案。
fn fmt_mtime(secs: u64) -> String {
    use chrono::{Local, TimeZone};
    match Local.timestamp_opt(secs as i64, 0).single() {
        Some(dt) => dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        None => format!("{secs}"),
    }
}

/// 将编辑器文本写回远端文件，返回真实写入结果供前端提示。
///
/// 冲突检测：`expected_mtime` 有值且 `force=false` 时，先取远端 modify_time，
/// 与打开文件时记录的值不一致则拒绝写入，避免静默覆盖外部的修改。
/// 服务端未上报 modify_time（None）时跳过检测，宁可漏报也不误报。
async fn write_remote_text(
    sftp: &SftpSession,
    remote: &str,
    content: String,
    encoding: Option<&str>,
    expected_mtime: Option<u64>,
    force: bool,
) -> Result<(), String> {
    if let (Some(expected), false) = (expected_mtime, force) {
        let current = sftp
            .metadata(remote)
            .await
            .map_err(|e| format!("获取远程文件信息失败: {e}"))?
            .mtime
            .map(|t| t as u64);
        if let Some(current) = current.filter(|c| *c != expected) {
            // 前缀 CONFLICT: 供前端识别并弹出「仍然覆盖」确认，正文本身不含该前缀
            return Err(format!(
                "CONFLICT:远端文件已被外部修改（打开时 {}，当前 {}）",
                fmt_mtime(expected),
                fmt_mtime(current)
            ));
        }
    }

    let mut f = sftp
        .create(remote)
        .await
        .map_err(|e| format!("打开远程文件失败: {e}"))?;
    use tokio::io::AsyncWriteExt;
    // 按前端指定的编码写回（gbk 时用 encoding_rs 编码，无法映射的字符替换为 ?）
    let bytes: Vec<u8> = if encoding == Some("gbk") {
        encoding_rs::GBK.encode(&content).0.into_owned()
    } else {
        content.into_bytes()
    };
    f.write_all(&bytes)
        .await
        .map_err(|e| format!("写入失败: {e}"))?;
    let _ = f.flush().await;
    let _ = f.shutdown().await;
    Ok(())
}

fn base_name(path: &str) -> String {
    let sep = |c: char| c == '/' || c == '\\';
    path.trim_end_matches(sep)
        .rsplit(sep)
        .next()
        .unwrap_or(path)
        .to_string()
}

fn parent_dir(path: &str) -> String {
    let p = path.trim_end_matches('/');
    match p.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => p[..i].to_string(),
    }
}

/// 生成当前时间的 ISO 8601 格式时间戳（用于传输记录）
fn current_timestamp() -> String {
    use chrono::Local;
    Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

fn format_size(bytes: u64) -> String {
    if bytes < 1_024 {
        format!("{} B", bytes)
    } else if bytes < 1_024 * 1_024 {
        format!("{:.1} KB", bytes as f64 / 1_024.0)
    } else if bytes < 1_024 * 1_024 * 1_024 {
        format!("{:.1} MB", bytes as f64 / (1_024.0 * 1_024.0))
    } else {
        format!("{:.1} GB", bytes as f64 / (1_024.0 * 1_024.0 * 1_024.0))
    }
}

fn format_mtime(mtime: u32) -> String {
    if mtime == 0 {
        return "-".to_string();
    }
    use chrono::TimeZone;
    chrono::Local
        .timestamp_opt(mtime as i64, 0)
        .single()
        .map(|t| t.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "-".to_string())
}

fn perm_string(mode: u32) -> String {
    let mut s = String::with_capacity(10);
    s.push(if (mode & 0o170_000) == 0o040_000 { 'd' } else { '-' });
    let perms = [
        (0o400, 'r'), (0o200, 'w'), (0o100, 'x'),
        (0o040, 'r'), (0o020, 'w'), (0o010, 'x'),
        (0o004, 'r'), (0o002, 'w'), (0o001, 'x'),
    ];
    for (bit, ch) in perms {
        s.push(if mode & bit != 0 { ch } else { '-' });
    }
    s
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' | '&' | '^' | '%' | '!'
            | '`' | '$' | '\'' => '_',
            c if (c as u32) < 0x20 => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim_start_matches(' ').trim_end_matches([' ', '.']);
    if trimmed.is_empty() {
        return "file".to_string();
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    let reserved = matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    );
    if reserved {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

fn build_tree_nodes(
    path: &str,
    depth: u32,
    expanded: &HashSet<String>,
    tree_dirs: &HashMap<String, Vec<(String, String)>>,
    nodes: &mut Vec<SftpTreeNodeSerde>,
) {
    let name = if path == "/" {
        "/".to_string()
    } else {
        path.rsplit('/').next().unwrap_or(path).to_string()
    };
    let children = tree_dirs.get(path);
    let has_children = children.map(|c| !c.is_empty()).unwrap_or(true);
    let is_expanded = expanded.contains(path);
    nodes.push(SftpTreeNodeSerde {
        path: path.to_string(),
        name,
        depth,
        expanded: is_expanded,
        has_children,
    });
    if is_expanded {
        if let Some(ch) = children {
            for (_, child_path) in ch {
                build_tree_nodes(child_path, depth + 1, expanded, tree_dirs, nodes);
            }
        }
    }
}

/// uid/gid → 名称映射（解析 /etc/passwd 与 /etc/group 得到）
pub type IdMaps = (HashMap<u32, String>, HashMap<u32, String>);

/// 通过 SSH exec 拉取 /etc/passwd 与 /etc/group，构建 uid/gid → 名称映射。
/// 用于列目录时把数字 uid/gid 还原成类似 ll 的用户名/组名。
/// 失败（无 shell、无文件、非 Unix 服务器等）时返回空映射，列表将回退显示数字 ID。
async fn build_id_maps(
    handle: &client::Handle<SftpClientHandler>,
) -> IdMaps {
    let cmd = "cat /etc/passwd 2>/dev/null; printf '\\n--DSHELL-GROUP--\\n'; cat /etc/group 2>/dev/null";
    // exec 拉取账号表，15s 超时防止会话僵死（与工具探测超时一致）
    let output: Option<String> = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        let ch = handle.channel_open_session().await.ok()?;
        // russh 0.49 的 exec 返回 Result<()>，成功后继续复用原 channel 读输出
        let mut ch = match ch.exec(true, cmd.as_bytes()).await {
            Ok(()) => ch,
            Err(_) => return None,
        };
        let mut out = String::new();
        loop {
            match ch.wait().await {
                Some(russh::ChannelMsg::Data { data }) => {
                    out.push_str(&String::from_utf8_lossy(&data))
                }
                // 忽略 stderr（2>/dev/null 已兜底）
                Some(russh::ChannelMsg::ExtendedData { .. }) => {}
                Some(russh::ChannelMsg::ExitStatus { .. }) => {}
                Some(russh::ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
        Some(out)
    })
    .await
    .unwrap_or(None);

    let mut users: HashMap<u32, String> = HashMap::new();
    let mut groups: HashMap<u32, String> = HashMap::new();
    if let Some(out) = output {
        // passwd 行: name:password:uid:gid:...  group 行: name:password:gid:members
        let mut in_group_part = false;
        for line in out.lines() {
            if line.starts_with("--DSHELL-GROUP--") {
                in_group_part = true;
                continue;
            }
            let f: Vec<&str> = line.split(':').collect();
            if f.len() < 3 {
                continue;
            }
            if in_group_part {
                if let Ok(gid) = f[2].parse::<u32>() {
                    groups.insert(gid, f[0].to_string());
                }
            } else if let Ok(uid) = f[2].parse::<u32>() {
                users.insert(uid, f[0].to_string());
            }
        }
    }
    (users, groups)
}

/// exec 通道单流 find 列目录快路：SFTP readdir 按批取（每批一次网络往返），
/// 十万级目录要上千次往返、数分钟才能首屏；find -printf 一条命令流式吐完全部
/// 条目，秒级完成。头标记 + 退出码判定可用性：GNU find 缺失/exec 被禁/目录不可达
/// 时返回 None，调用方回退 SFTP readdir（慢但通用）。
async fn fast_list_exec(
    handle: &client::Handle<SftpClientHandler>,
    path: &str,
) -> Option<Vec<SftpEntrySerde>> {
    let quoted = format!("'{}'", path.replace('\'', r"'\''"));
    let cmd = format!(
        "printf 'DSHL_LS\\0'; cd -- {q} 2>/dev/null && find . -maxdepth 1 -mindepth 1 -printf '%y\\0%P\\0%s\\0%m\\0%u\\0%g\\0%T@\\0' 2>/dev/null",
        q = quoted
    );
    let (out, exit) = tokio::time::timeout(std::time::Duration::from_secs(120), async {
        let ch = handle.channel_open_session().await.ok()?;
        let mut ch = match ch.exec(true, cmd.as_bytes()).await {
            Ok(()) => ch,
            Err(_) => return None,
        };
        let mut out: Vec<u8> = Vec::with_capacity(1 << 16);
        let mut exit: Option<u32> = None;
        loop {
            match ch.wait().await {
                Some(russh::ChannelMsg::Data { data }) => out.extend_from_slice(&data),
                // stderr 已在命令内抑制
                Some(russh::ChannelMsg::ExtendedData { .. }) => {}
                Some(russh::ChannelMsg::ExitStatus { exit_status }) => exit = Some(exit_status),
                Some(russh::ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
        Some((out, exit))
    })
    .await
    .ok()??;
    if exit != Some(0) {
        return None;
    }
    let text = String::from_utf8_lossy(&out);
    let mut fields = text.split('\0');
    if fields.next() != Some("DSHL_LS") {
        return None;
    }
    let mut entries: Vec<SftpEntrySerde> = Vec::new();
    loop {
        // 每条记录 7 字段：类型/名称/大小/模式/属主/属组/mtime；结尾空串或不完整记录终止
        let Some(t) = fields.next().filter(|t| !t.is_empty()) else { break };
        let (Some(name), Some(size), Some(mode), Some(owner), Some(group), Some(mtime)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            break;
        };
        // %P 在部分 find 版本给目录名带尾斜杠
        let name = name.trim_matches('/');
        let is_dir = t == "d";
        // find 的 %m 只含权限位，补齐文件类型位，与 SFTP attrs 口径一致（perm_string 依赖类型位显示 d/-）
        let perms = u32::from_str_radix(mode, 8).unwrap_or(0) | if is_dir { 0o040_000 } else { 0o100_000 };
        entries.push(SftpEntrySerde {
            name: name.to_string(),
            full_path: format!("{}/{}", path.trim_end_matches('/'), name),
            is_dir,
            size: if is_dir {
                String::new()
            } else {
                format_size(size.parse().unwrap_or(0))
            },
            // %T@ 为带小数秒的 epoch（"1699999999.123"），取整秒
            modified: format_mtime(
                mtime
                    .split('.')
                    .next()
                    .unwrap_or("0")
                    .parse()
                    .unwrap_or(0),
            ),
            mode: perms & 0o7777,
            perm_string: perm_string(perms),
            owner: owner.to_string(),
            group: group.to_string(),
        });
    }
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => natural_cmp(&a.name, &b.name),
    });
    Some(entries)
}

async fn list_dir(sftp: &SftpSession, path: &str, id_maps: &IdMaps) -> Result<Vec<SftpEntrySerde>> {
    let (users, groups) = id_maps;
    let raw = sftp
        .read_dir(path)
        .await
        .with_context(|| format!("read_dir {path} failed"))?;

    let mut entries: Vec<SftpEntrySerde> = raw
        .into_iter()
        .filter(|e| {
            let n = e.file_name();
            n != "." && n != ".."
        })
        .map(|e| {
            let name = e.file_name().to_string();
            let full_path = format!("{}/{}", path.trim_end_matches('/'), name);
            let meta = e.metadata();
            let permissions = meta.permissions.unwrap_or(0);
            let is_dir = (permissions & 0o170_000) == 0o040_000;
            let size = meta.size.unwrap_or(0);
            let modified = meta.mtime.unwrap_or(0);
            // 所有者/分组：优先解析名称（类似 ll），未知显示数字，无属性显示 "-"
            let owner = match meta.uid {
                Some(uid) => users.get(&uid).cloned().unwrap_or_else(|| uid.to_string()),
                None => "-".to_string(),
            };
            let group = match meta.gid {
                Some(gid) => groups.get(&gid).cloned().unwrap_or_else(|| gid.to_string()),
                None => "-".to_string(),
            };
            SftpEntrySerde {
                name: name.clone(),
                full_path,
                is_dir,
                size: if is_dir { String::new() } else { format_size(size) },
                modified: format_mtime(modified),
                mode: permissions & 0o7777,
                perm_string: perm_string(permissions),
                owner,
                group,
            }
        })
        .collect();

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => natural_cmp(&a.name, &b.name),
    });

    Ok(entries)
}

/// 自然序比较（与前端 localeCompare({numeric:true}) 口径一致）：
/// 连续数字段按数值比较（"2" < "10"），其余字符忽略大小写；
/// 非 ASCII 按 UTF-8 字节比较，字节序即码点序，中文稳定有序。
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    let (mut i, mut j) = (0usize, 0usize);
    while i < ab.len() && j < bb.len() {
        let (ca, cb) = (ab[i], bb[j]);
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let si = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            // 去前导零后比长度再比值："007" 与 "7" 视为同值，由后续字符/长度决胜
            let sa = a[si..i].trim_start_matches('0');
            let sb = b[sj..j].trim_start_matches('0');
            let ord = sa.len().cmp(&sb.len()).then_with(|| sa.cmp(sb));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
        } else {
            let ord = ca.to_ascii_lowercase().cmp(&cb.to_ascii_lowercase());
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            i += 1;
            j += 1;
        }
    }
    // 一方是另一方前缀：剩余长者排后
    (ab.len() - i).cmp(&(bb.len() - j))
}

async fn list_dirs_only(
    sftp: &SftpSession,
    path: &str,
    id_maps: &IdMaps,
) -> Result<Vec<(String, String)>> {
    let entries = list_dir(sftp, path, id_maps).await?;
    Ok(entries
        .into_iter()
        .filter(|e| e.is_dir)
        .map(|e| {
            let name = e.name;
            let full_path = e.full_path;
            (name, full_path)
        })
        .collect())
}

async fn send_listing(
    sftp: &SftpSession,
    path: &str,
    events: &UnboundedSender<SessionEvent>,
    id_maps: &IdMaps,
) {
    let _ = events.send(SessionEvent::SftpStatus {
        message: format!("加载 {}...", path),
    });
    match list_dir(sftp, path, id_maps).await {
        Ok(entries) => {
            let _ = events.send(SessionEvent::SftpEntries {
                path: path.to_string(),
                entries,
                tree_nodes: vec![],
            });
            let _ = events.send(SessionEvent::SftpStatus {
                message: path.to_string(),
            });
        }
        Err(e) => {
            // Send an empty listing so the frontend clears its loading state.
            let _ = events.send(SessionEvent::SftpEntries {
                path: path.to_string(),
                entries: vec![],
                tree_nodes: vec![],
            });
            let _ = events.send(SessionEvent::SftpStatus {
                message: format!("列目录失败: {e}"),
            });
        }
    }
}

/// Re-read subdirectories for all expanded tree nodes.
/// This ensures newly created folders appear in the tree after a refresh.
async fn refresh_tree_dirs(
    sftp: &SftpSession,
    expanded: &HashSet<String>,
    tree_dirs: &mut HashMap<String, Vec<(String, String)>>,
    id_maps: &IdMaps,
) {
    for path in expanded.iter() {
        if let Ok(dirs) = list_dirs_only(sftp, path, id_maps).await {
            tree_dirs.insert(path.clone(), dirs);
        }
    }
}

fn send_tree(
    expanded: &HashSet<String>,
    tree_dirs: &HashMap<String, Vec<(String, String)>>,
    events: &UnboundedSender<SessionEvent>,
) {
    let mut nodes = Vec::new();
    build_tree_nodes("/", 0, expanded, tree_dirs, &mut nodes);
    // We send a SftpEntries with empty entries and just the tree nodes.
    // The frontend merges tree_nodes from this event.
    let _ = events.send(SessionEvent::SftpEntries {
        path: String::new(),
        entries: vec![],
        tree_nodes: nodes,
    });
}

const XFER_CHUNK: usize = 64 * 1024;

async fn download_file(
    sftp: &SftpSession,
    remote: &str,
    local_path: &str,
    filename: &str,
    id: &str,
    events: &UnboundedSender<SessionEvent>,
    silent: bool,
    cancel: &AtomicBool,
) -> Result<()> {
    let meta = sftp.metadata(remote).await?;
    let total = meta.size.unwrap_or(0);

    // 永远全量下载覆盖本地文件：本地同名旧文件比远端小时，按大小猜测的"断点续传"
    // 会把陈旧本地前缀和新远端数据拼接出损坏文件（与上传侧同根因），故移除
    let mut transferred: u64 = 0;
    let mut remote_file = sftp
        .open(remote)
        .await
        .context("open remote file")?;
    let mut local_file = tokio::fs::File::create(local_path)
        .await
        .with_context(|| format!("create local file {local_path}"))?;

    use tokio::io::AsyncWriteExt;
    use tokio::io::AsyncReadExt;
    let mut buf = vec![0u8; XFER_CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            if !silent {
                let _ = events.send(SessionEvent::TransferProgress {
                    id: id.to_string(),
                    name: filename.to_string(),
                    detail: "已取消".to_string(),
                    percent: 0.0,
                    state: 2,
                    is_upload: false,
                    timestamp: current_timestamp(),
                });
            }
            return Ok(());
        }
        let n = remote_file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        local_file.write_all(&buf[..n]).await?;
        transferred += n as u64;
        if !silent {
            let percent = if total > 0 {
                transferred as f32 / total as f32
            } else {
                0.0
            };
            let _ = events.send(SessionEvent::TransferProgress {
                id: id.to_string(),
                name: filename.to_string(),
                detail: format!("{}/{}", format_size(transferred), format_size(total)),
                percent,
                state: 0,
                is_upload: false,
                timestamp: current_timestamp(),
            });
        }
    }
    local_file.flush().await?;

    if !silent {
        let _ = events.send(SessionEvent::TransferProgress {
            id: id.to_string(),
            name: filename.to_string(),
            detail: local_path.to_string(),
            percent: 1.0,
            state: 1,
            is_upload: false,
            timestamp: current_timestamp(),
        });
    }

    Ok(())
}

async fn download_dir(
    sftp: &SftpSession,
    remote: &str,
    local_dir: &str,
    events: &UnboundedSender<SessionEvent>,
    cancel: &AtomicBool,
) -> Result<()> {
    let dirname = base_name(remote);
    let local_path = format!("{}/{}", local_dir.trim_end_matches('/'), dirname);
    tokio::fs::create_dir_all(&local_path).await?;

    // 下载目录仅用于遍历文件名/路径，所有者信息不需要，空映射即可
    let entries = list_dir(sftp, remote, &(HashMap::new(), HashMap::new())).await?;
    for entry in entries {
        if cancel.load(Ordering::Relaxed) {
            return Ok(());
        }
        let child_remote = &entry.full_path;
        let child_local = format!("{}/{}", local_path, entry.name);
        if entry.is_dir {
            Box::pin(download_dir(sftp, child_remote, &local_path, events, cancel)).await?;
        } else {
            let id = Uuid::new_v4().to_string();
            let _ = download_file(sftp, child_remote, &child_local, &entry.name, &id, events, false, cancel).await;
        }
    }
    Ok(())
}

async fn upload_file(
    sftp: &SftpSession,
    local: &str,
    remote: &str,
    filename: &str,
    id: &str,
    events: &UnboundedSender<SessionEvent>,
    cancel: &AtomicBool,
) -> Result<()> {
    upload_file_impl(sftp, local, remote, filename, id, events, false, cancel).await
}

async fn upload_file_impl(
    sftp: &SftpSession,
    local: &str,
    remote: &str,
    filename: &str,
    id: &str,
    events: &UnboundedSender<SessionEvent>,
    silent: bool,
    cancel: &AtomicBool,
) -> Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let meta = tokio::fs::metadata(local).await?;
    let total = meta.len();
    let mut local_file = tokio::fs::File::open(local)
        .await
        .with_context(|| format!("open local file {local}"))?;

    // 永远从 0 全量上传并截断旧文件（TRUNC）：SFTP 无法校验远端已有字节是否属于本次内容，
    // 按大小猜测的"断点续传"在同名文件重新构建的部署场景必然产生
    // "旧版本前缀 + 新版本后缀"的拼接损坏（MD5 对不上的根因），故彻底移除
    let mut transferred: u64 = 0;
    let mut remote_file = sftp
        .open_with_flags(remote, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE)
        .await
        .context("open remote file for write")?;

    let mut buf = vec![0u8; XFER_CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = remote_file.shutdown().await;
            if !silent {
                let _ = events.send(SessionEvent::TransferProgress {
                    id: id.to_string(),
                    name: filename.to_string(),
                    detail: "已取消".to_string(),
                    percent: 0.0,
                    state: 2,
                    is_upload: true,
                    timestamp: current_timestamp(),
                });
            }
            return Ok(());
        }
        let n = local_file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        remote_file.write_all(&buf[..n]).await
            .context("write to remote file failed")?;
        transferred += n as u64;
        if !silent {
            let percent = if total > 0 {
                transferred as f32 / total as f32
            } else {
                0.0
            };
            let _ = events.send(SessionEvent::TransferProgress {
                id: id.to_string(),
                name: filename.to_string(),
                detail: format!("{}/{}", format_size(transferred), format_size(total)),
                percent,
                state: 0,
                is_upload: true,
                timestamp: current_timestamp(),
            });
        }
    }
    remote_file.flush().await?;
    let _ = remote_file.shutdown().await;

    if !silent {
        let _ = events.send(SessionEvent::TransferProgress {
            id: id.to_string(),
            name: filename.to_string(),
            detail: "已完成".to_string(),
            percent: 1.0,
            state: 1,
            is_upload: true,
            timestamp: current_timestamp(),
        });
    }

    Ok(())
}

async fn upload_dir(
    sftp: &SftpSession,
    local: &str,
    remote_dir: &str,
    events: &UnboundedSender<SessionEvent>,
    cancel: &AtomicBool,
) -> Result<()> {
    let dirname = base_name(local);
    let dir_id = Uuid::new_v4().to_string();
    let _ = events.send(SessionEvent::TransferProgress {
        id: dir_id.clone(),
        name: dirname.to_string(),
        detail: "正在上传...".to_string(),
        percent: 0.0,
        state: 0,
        is_upload: true,
        timestamp: current_timestamp(),
    });

    let result = upload_dir_inner(sftp, local, remote_dir, events, cancel).await;

    let _ = events.send(SessionEvent::TransferProgress {
        id: dir_id,
        name: dirname.to_string(),
        detail: if result.is_ok() { "已完成".to_string() } else { "失败".to_string() },
        percent: 1.0,
        state: if result.is_ok() { 1 } else { 2 },
        is_upload: true,
        timestamp: current_timestamp(),
    });
    result
}

async fn upload_dir_inner(
    sftp: &SftpSession,
    local: &str,
    remote_dir: &str,
    events: &UnboundedSender<SessionEvent>,
    cancel: &AtomicBool,
) -> Result<()> {
    let dirname = base_name(local);
    let remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), dirname);

    match sftp.metadata(&remote_path).await {
        Ok(meta) => {
            let is_dir = (meta.permissions.unwrap_or(0) & 0o170_000) == 0o040_000;
            if !is_dir {
                // 跨类型同名：文件已存在，无法创建同名文件夹，报错提示
                return Err(anyhow::anyhow!(
                    "无法上传文件夹 \"{}\"：同名文件已存在",
                    dirname
                ));
            }
            // 同类型同名（文件夹已存在）：直接使用，不删除
        }
        Err(_) => {
            sftp.create_dir(&remote_path).await.map_err(|e| anyhow::anyhow!(e))?;
        }
    }

    let mut entries = tokio::fs::read_dir(local).await?;
    while let Some(entry) = entries.next_entry().await? {
        if cancel.load(Ordering::Relaxed) {
            return Ok(());
        }
        let child_local = entry.path().to_string_lossy().to_string();
        let child_name = entry.file_name().to_string_lossy().to_string();
        let child_remote = format!("{}/{}", remote_path, child_name);
        if entry.metadata().await?.is_dir() {
            let _ = Box::pin(upload_dir_inner(sftp, &child_local, &remote_path, events, cancel)).await;
        } else {
            let id = Uuid::new_v4().to_string();
            let _ = upload_file_impl(sftp, &child_local, &child_remote, &child_name, &id, events, true, cancel).await;
        }
    }
    Ok(())
}

/// 并发删除目录：子项按批次并发删除（每批 8 个），目录递归。
/// 串行逐文件删除在高 RTT 服务器上大目录会慢到不可用（每文件一次往返）。
async fn remove_dir_recursive(sftp: Arc<SftpSession>, path: &str) -> Result<()> {
    const CONCURRENCY: usize = 8;
    let entries = sftp.read_dir(path).await.with_context(|| format!("read_dir {path}"))?;
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    for entry in entries {
        let name = entry.file_name().to_string();
        if name == "." || name == ".." {
            continue;
        }
        let full = format!("{}/{}", path.trim_end_matches('/'), name);
        let is_dir = entry.metadata().permissions.unwrap_or(0) & 0o170_000 == 0o040_000;
        if is_dir {
            dirs.push(full);
        } else {
            files.push(full);
        }
    }
    // 文件按批真正并发删除：使用 tokio::spawn 实现并发
    for chunk in files.chunks(CONCURRENCY) {
        let mut futs: Vec<tokio::task::JoinHandle<Result<(), anyhow::Error>>> = Vec::with_capacity(chunk.len());
        for full in chunk {
            let sftp = sftp.clone();
            let full = full.clone();
            futs.push(tokio::spawn(async move {
                sftp.remove_file(&full).await.map_err(|e| anyhow::anyhow!(e))
            }));
        }
        for f in futs {
            f.await.map_err(|e| anyhow::anyhow!("join error: {e}"))??;
        }
    }
    // 子目录递归删除（子目录内部的文件同样并发）
    for full in dirs {
        Box::pin(remove_dir_recursive(sftp.clone(), &full)).await?;
    }
    sftp.remove_dir(path).await.map_err(|e| anyhow::anyhow!(e))?;
    Ok(())
}



#[cfg(test)]
mod natural_cmp_tests {
    use super::natural_cmp;

    #[test]
    fn digits_compare_numerically() {
        let mut v = ["10", "2", "1", "0", "11", "3"].map(String::from).to_vec();
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["0", "1", "2", "3", "10", "11"]);
    }

    #[test]
    fn mixed_names_and_prefixes() {
        let mut v = ["log-10.txt", "log-2.txt", "log", "LOG-1.txt", "a007", "a7"].map(String::from).to_vec();
        v.sort_by(|a, b| natural_cmp(a, b));
        // a 系前缀排在 log 系前；忽略大小写；"a007" 与 "a7" 同值，稳定序保持原相对位置
        assert_eq!(v, ["a007", "a7", "log", "LOG-1.txt", "log-2.txt", "log-10.txt"]);
    }

    #[test]
    fn unicode_stays_in_codepoint_order() {
        assert_eq!(natural_cmp("中文", "abc"), std::cmp::Ordering::Greater);
        assert_eq!(natural_cmp("文件10", "文件2"), std::cmp::Ordering::Greater);
    }
}
