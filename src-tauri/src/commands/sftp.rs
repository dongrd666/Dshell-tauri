//! SFTP commands — list, download, upload, delete, rename, mkdir, etc.
//!
//! These are invoked from the React frontend via `invoke()`.
//! Each command routes to the SFTP worker associated with the given tab_id.

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::sync::oneshot;

use crate::session::sftp::SftpCommand;
use crate::state::AppState;

/// List the contents of a remote directory.
#[tauri::command]
pub async fn sftp_list_dir(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    path: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::ListDir(path));
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Toggle expand/collapse of a directory tree node.
#[tauri::command]
pub async fn sftp_toggle_tree_node(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    path: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::ToggleTreeNode(path));
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Download a remote file or directory.
#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
) -> Result<(), String> {
    use tauri_plugin_dialog::DialogExt;

    // Determine the local download directory:
    // 1. If download_always_ask is true → prompt the user every time.
    // 2. If download_always_ask is false and a download_dir is configured → use it.
    // 3. If download_always_ask is false and no download_dir → fall back to the
    //    system default Downloads directory (or temp/Dshell as last resort).
    let local_dir = {
        let config = state.config.lock().await;
        if config.data().download_always_ask {
            // Need to prompt — drop the config lock first to avoid holding
            // it across a blocking dialog call.
            drop(config);
            let picked = app
                .dialog()
                .file()
                .set_title("选择下载目录")
                .blocking_pick_folder();

            picked
                .ok_or("未选择下载目录")?
                .to_string()
                .replace("file://", "")
        } else if !config.data().download_dir.is_empty() {
            config.data().download_dir.clone()
        } else {
            // No download dir configured and not always ask — fall back to
            // the system default Downloads directory.
            drop(config);
            directories::UserDirs::new()
                .and_then(|u| u.download_dir().map(|p| p.to_string_lossy().to_string()))
                .unwrap_or_else(|| {
                    std::env::temp_dir()
                        .join("Dshell")
                        .to_string_lossy()
                        .to_string()
                })
        }
    };

    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::Download {
                remote: remote_path,
                local_dir,
            });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Pick a local file/folder for upload — returns the path without uploading.
/// The frontend can check for conflicts before calling sftp_upload_from_path.
/// `initial_dir` optionally sets the starting directory of the file dialog.
#[tauri::command]
pub async fn sftp_pick_upload(
    app: AppHandle,
    is_folder: bool,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let mut dialog = app.dialog().file();
    if is_folder {
        dialog = dialog.set_title("选择上传文件夹");
    } else {
        dialog = dialog.set_title("选择上传文件");
    }
    if let Some(dir) = initial_dir {
        dialog = dialog.set_directory(&dir);
    }

    let local_path = if is_folder {
        dialog.blocking_pick_folder()
    } else {
        dialog.blocking_pick_file()
    };

    match local_path {
        Some(p) => Ok(Some(p.to_string().replace("file://", ""))),
        None => Ok(None),
    }
}

/// Upload a local file or folder to the remote server.
#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_dir: String,
    is_folder: bool,
) -> Result<(), String> {
    use tauri_plugin_dialog::DialogExt;

    let local_path = if is_folder {
        app.dialog()
            .file()
            .set_title("选择上传文件夹")
            .blocking_pick_folder()
    } else {
        app.dialog()
            .file()
            .set_title("选择上传文件")
            .blocking_pick_file()
    };

    let local_path = local_path
        .ok_or("未选择文件")?
        .to_string()
        .replace("file://", "");

    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::Upload {
                local: local_path,
                remote_dir,
            });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Delete a remote file or directory.
/// 等待后台 worker 真正完成删除后才返回（通过 oneshot 回执），
/// 前端的"正在删除"遮罩才能覆盖整个删除过程。
/// 如果 SFTP 删除失败（如 Permission denied），自动回退到通过 SSH exec
/// 执行 `rm -rf` 来删除（SSH exec 通常有更高的权限）。
#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    path: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = sftp.commands.send(SftpCommand::Delete { path: path.clone(), done: tx });
            // 克隆 session 命令通道，用于 SFTP 删除失败时的回退
            let session_cmd = handle.commands.clone();
            drop(sessions); // 释放会话锁，避免长删除阻塞其他命令
            // worker 处理完 Delete 后回传结果；通道关闭（会话先退出）视为失败
            // 设置 10 分钟超时，防止无限等待
            let sftp_result = match tokio::time::timeout(std::time::Duration::from_secs(600), rx).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err("SFTP session closed during delete".to_string()),
                Err(_) => Err("删除超时（10 分钟）".to_string()),
            };
            // 如果 SFTP 删除失败（权限不足等），回退到 SSH exec rm -rf
            if sftp_result.is_err() {
                let sftp_err = sftp_result.err().unwrap_or_default();
                // 转义路径中的单引号
                let escaped_path = path.replace('\'', "'\\''");
                let rm_cmd = format!("rm -rf '{}'", escaped_path);
                let (exec_tx, exec_rx) = tokio::sync::oneshot::channel();
                if session_cmd
                    .send(crate::session::SessionCommand::ExecCommand(rm_cmd, exec_tx))
                    .is_ok()
                {
                    let exec_result = tokio::time::timeout(
                        std::time::Duration::from_secs(600),
                        exec_rx,
                    )
                    .await;
                    match exec_result {
                        Ok(Ok(Ok(output))) => {
                            // rm -rf 成功时输出为空；如果有输出说明可能有警告
                            let out_lower = output.to_lowercase();
                            if out_lower.is_empty() || !out_lower.contains("permission denied") {
                                return Ok(());
                            }
                            // SSH exec 也失败，返回友好的错误提示
                            return Err(friendly_delete_error(&output));
                        }
                        Ok(Ok(Err(e))) => {
                            return Err(friendly_delete_error(&e));
                        }
                        Ok(Err(_)) => {
                            return Err(friendly_delete_error(&sftp_err));
                        }
                        Err(_) => {
                            return Err("删除超时，目标文件可能过大或网络延迟较高".to_string());
                        }
                    }
                }
                // 无法发送 exec 命令（session 已关闭），返回友好的 SFTP 错误
                return Err(friendly_delete_error(&sftp_err));
            }
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Autocomplete: list immediate subdirectories of a path.
/// Returns a list of (name, full_path) pairs for directories only.
#[tauri::command]
pub async fn sftp_autocomplete_dir(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    path: String,
) -> Result<Vec<(String, String)>, String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let (tx, rx) = tokio::sync::oneshot::channel();
            sftp.commands
                .send(SftpCommand::AutocompleteDir { path, done: tx })
                .map_err(|_| "SFTP command channel closed".to_string())?;
            rx.await
                .map_err(|_| "SFTP autocomplete response dropped".to_string())?
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Rename a remote file or directory.
#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    from: String,
    to: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::Rename { from, to });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Create a remote directory.
#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    parent_dir: String,
    name: String,
) -> Result<(), String> {
    let path = format!("{}/{}", parent_dir.trim_end_matches('/'), name);
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::MkDir(path));
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Create an empty remote file.
#[tauri::command]
pub async fn sftp_new_file(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    parent_dir: String,
    name: String,
) -> Result<(), String> {
    let path = format!("{}/{}", parent_dir.trim_end_matches('/'), name);
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::TouchFile(path));
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Change permissions (chmod) of a remote file or directory.
#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    path: String,
    mode: u32,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::Chmod { path, mode });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Copy a remote path to the system clipboard.
#[tauri::command]
pub async fn sftp_copy_path(
    app: AppHandle,
    path: String,
) -> Result<(), String> {
    app.clipboard().write_text(&path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Read a path from the system clipboard (for paste-and-navigate).
#[tauri::command]
pub async fn sftp_read_clipboard(
    app: AppHandle,
) -> Result<String, String> {
    // First try text clipboard
    if let Ok(text) = app.clipboard().read_text() {
        if !text.is_empty() {
            return Ok(text);
        }
    }
    // Fall back to reading file paths from clipboard (Windows CF_HDROP)
    #[cfg(target_os = "windows")]
    {
        if let Ok(paths) = read_clipboard_file_paths_windows() {
            if !paths.is_empty() {
                return Ok(paths.join("\r\n"));
            }
        }
    }
    Ok(String::new())
}

/// Read file paths from the Windows clipboard (CF_HDROP format).
#[cfg(target_os = "windows")]
fn read_clipboard_file_paths_windows() -> Result<Vec<String>, String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};

    const CF_HDROP: u32 = 15;

    extern "system" {
        fn DragQueryFileW(hdrop: *mut std::ffi::c_void, idfile: u32, lpszfile: *mut u16, cch: u32) -> u32;
    }

    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("Failed to open clipboard".to_string());
        }
        let result = {
            let handle = GetClipboardData(CF_HDROP as u32);
            if handle.is_null() {
                CloseClipboard();
                return Ok(Vec::new());
            }
            let count = DragQueryFileW(handle, 0xFFFFFFFF, std::ptr::null_mut(), 0);
            let mut paths = Vec::new();
            for i in 0..count {
                let len = DragQueryFileW(handle, i, std::ptr::null_mut(), 0);
                if len == 0 { continue; }
                let mut buf = vec![0u16; (len + 1) as usize];
                DragQueryFileW(handle, i, buf.as_mut_ptr(), len + 1);
                let s = OsString::from_wide(&buf[..len as usize]);
                if let Some(p) = s.to_str() {
                    paths.push(p.to_string());
                }
            }
            paths
        };
        CloseClipboard();
        Ok(result)
    }
}

/// Read a remote file's text content for the built-in viewer/editor.
/// encoding: None=自动检测；"gbk"/"utf-8"=强制指定编码解码
#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
    edit: bool,
    encoding: Option<String>,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::ReadText { remote: remote_path, edit, encoding });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// 读取远程图片用于预览（base64 + MIME 经事件返回前端）
#[tauri::command]
pub async fn sftp_preview_image(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::ReadBinary { remote: remote_path });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Write text content back to a remote file (from the built-in editor).
/// encoding: "utf-8"（默认）或 "gbk"，保存时按该编码写回。
///
/// 与旧的 fire-and-forget 不同：本命令会等待 SFTP 写入完成并返回真实结果，
/// 否则前端 try/catch 捕获不到失败、会误报保存成功。
/// expected_mtime 有值且 force=false 时执行冲突检测；冲突错误以 `CONFLICT:` 前缀返回，
/// 供前端弹出「仍然覆盖」确认。
#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
    content: String,
    encoding: Option<String>,
    expected_mtime: Option<u64>,
    force: Option<bool>,
) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    {
        let sessions = state.sessions.lock().await;
        match sessions.get(&tab_id) {
            Some(handle) => match &handle.sftp {
                Some(sftp) => {
                    let _ = sftp.commands.send(SftpCommand::WriteText {
                        remote: remote_path,
                        content,
                        encoding,
                        expected_mtime,
                        force: force.unwrap_or(false),
                        reply: tx,
                    });
                }
                None => return Err("SFTP not available".to_string()),
            },
            None => return Err(format!("session not found: {tab_id}")),
        }
    }
    // 等待写入结果，60s 超时兜底：SFTP 通道正跑大传输时命令会排队
    match tokio::time::timeout(Duration::from_secs(60), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("SFTP 会话已关闭".to_string()),
        Err(_) => Err("保存超时（SFTP 通道可能正忙）".to_string()),
    }
}

/// SSH exec 降级写入：SFTP 通道不可用时（如终端右键「编辑文件」）保存文件的兜底路径。
///
/// 解决前端旧降级实现的两个缺陷：
/// 1. 编码丢失：改为 Rust 侧按 `encoding` 用 encoding_rs 编码，GBK 文件不再被写成 UTF-8；
/// 2. 命令行超长：base64 内联进命令受远端 ARG_MAX 限制，大文件会被系统拒绝，
///    这里按 24KB 分块追加写入。
/// 先写同目录临时文件并校验字节数，最后 mv 覆盖原文件，
/// 避免中途失败把原文件截断成 0 字节。
#[tauri::command]
pub async fn write_remote_file_via_ssh(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
    content: String,
    encoding: Option<String>,
) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    // 只短暂持有 sessions 锁：取到 exec 通道后立即释放，
    // 避免分块写期间长时间阻塞其它标签页的会话命令
    let exec = {
        let sessions = state.sessions.lock().await;
        sessions
            .get(&tab_id)
            .ok_or_else(|| format!("session not found: {tab_id}"))?
            .exec_channel()
    };

    let bytes: Vec<u8> = match encoding.as_deref() {
        Some("gbk") => encoding_rs::GBK.encode(&content).0.into_owned(),
        _ => content.into_bytes(),
    };
    let total = bytes.len() as u64;
    let b64 = STANDARD.encode(&bytes);

    // 单引号包裹并转义，避免路径中的空格与引号造成注入
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let tmp_q = quote(&format!("{remote_path}.dshell-tmp"));
    let remote_q = quote(&remote_path);
    let cleanup = || format!("rm -f {tmp_q}");
    let exec_timeout = Duration::from_secs(60);

    // 1) 创建/清空临时文件（也覆盖"保存空文件"这一边界）
    if let Err(e) = exec
        .exec(format!(": > {tmp_q}"), exec_timeout)
        .await
    {
        return Err(format!("创建临时文件失败: {e}"));
    }

    // 2) 分块写入：每块 24KB base64 文本，远低于常见 ARG_MAX
    const CHUNK: usize = 24 * 1024;
    for chunk in b64.as_bytes().chunks(CHUNK) {
        let body = String::from_utf8_lossy(chunk);
        let cmd = format!("printf %s '{body}' | base64 -d >> {tmp_q}");
        if let Err(e) = exec.exec(cmd, exec_timeout).await {
            let _ = exec.exec(cleanup(), exec_timeout).await;
            return Err(format!("分块写入失败: {e}"));
        }
    }

    // 3) 校验字节数，避免分块丢失导致静默截断
    match exec
        .exec(format!("wc -c < {tmp_q}"), exec_timeout)
        .await
    {
        Ok(out) => match out.trim().parse::<u64>() {
            Ok(written) if written == total => {}
            Ok(written) => {
                let _ = exec.exec(cleanup(), exec_timeout).await;
                return Err(format!("写入校验失败（期望 {total} 字节，实际 {written} 字节）"));
            }
            Err(_) => {
                let _ = exec.exec(cleanup(), exec_timeout).await;
                return Err(format!("写入校验失败（wc 输出异常: {}）", out.trim()));
            }
        },
        Err(e) => {
            let _ = exec.exec(cleanup(), exec_timeout).await;
            return Err(format!("写入校验失败: {e}"));
        }
    }

    // 4) 原子替换原文件
    if let Err(e) = exec
        .exec(format!("mv -f {tmp_q} {remote_q}"), exec_timeout)
        .await
    {
        let _ = exec.exec(cleanup(), exec_timeout).await;
        return Err(format!("替换原文件失败: {e}"));
    }
    Ok(())
}

/// Download a remote file to a temp directory for external open/edit.
#[tauri::command]
pub async fn sftp_open_temp(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    remote_path: String,
    edit: bool,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::OpenTemp { remote: remote_path, edit });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Upload a local file to a remote directory (no file picker dialog).
#[tauri::command]
pub async fn sftp_upload_from_path(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    local_path: String,
    remote_path: String,
    silent: Option<bool>,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            let _ = sftp.commands.send(SftpCommand::UploadFromPath { local: local_path, remote_path, silent: silent.unwrap_or(false) });
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Remove a temp file (bypasses JS fs plugin scope restriction).
/// Only allows paths under the system temp directory.
#[tauri::command]
pub async fn sftp_remove_temp(path: String) -> Result<(), String> {
    let temp = std::env::temp_dir();
    let temp_canonical = std::fs::canonicalize(&temp).unwrap_or(temp);
    let canonical = std::fs::canonicalize(&path)
        .map_err(|_| "Invalid path".to_string())?;
    if !canonical.starts_with(&temp_canonical) {
        return Err("Access denied: path must be under temp directory".to_string());
    }
    std::fs::remove_file(&canonical)
        .or_else(|_| std::fs::remove_dir(&canonical))
        .map_err(|_| "Failed to remove file".to_string())
}

/// Check whether a local path is a directory.
#[tauri::command]
pub async fn sftp_path_is_dir(local_path: String) -> Result<bool, String> {
tokio::fs::metadata(&local_path)
.await
.map(|m| m.is_dir())
.map_err(|e| format!("{e}"))
}

/// Open a local folder in the system file explorer.
/// If the path is a file, opens the containing folder.
#[tauri::command]
pub async fn open_path_in_explorer(path: String) -> Result<(), String> {
use std::path::Path;
let p = Path::new(&path);
// If it's a file, get the parent directory
let dir = if p.is_file() { p.parent().unwrap_or(p) } else { p };
let dir_str = dir.to_string_lossy().to_string();
#[cfg(target_os = "windows")]
{
std::process::Command::new("explorer")
.arg(&dir_str)
.spawn()
.map_err(|e| format!("Failed to open explorer: {e}"))?;
}
#[cfg(target_os = "macos")]
{
std::process::Command::new("open")
.arg(&dir_str)
.spawn()
.map_err(|e| format!("Failed to open: {e}"))?;
}
#[cfg(target_os = "linux")]
{
std::process::Command::new("xdg-open")
.arg(&dir_str)
.spawn()
.map_err(|e| format!("Failed to open: {e}"))?;
}
Ok(())
}

/// Check what archive extraction tools are available on the remote server.
/// Returns a list of tool names found (e.g. ["unzip", "tar", "python3"]).
#[tauri::command]
pub async fn sftp_check_extract_tools(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<Vec<String>, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id).ok_or("session not found")?;

    // 工具探测应秒回；超时说明会话断开或正忙（如 ZMODEM 传输中），快速失败
    // 避免前端解压/压缩遮罩长时间卡住
    let output = handle
        .exec_command_timeout(
            "command -v unzip tar zip python3 python 2>/dev/null; echo '___DONE___'".to_string(),
            std::time::Duration::from_secs(15),
        )
        .await?;

let tools: Vec<String> = output
.lines()
.map(|l| l.trim())
.filter(|l| {
let name = l.rsplit('/').next().unwrap_or(l);
name == "unzip" || name == "tar" || name == "zip" || name == "python3" || name == "python"
})
.map(|l| l.rsplit('/').next().unwrap_or(l).to_string())
.collect();
    Ok(tools)
}

/// Shell-escape a string for use in single-quoted shell arguments.
fn shell_escape(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Extract an archive on the remote server using an SSH exec command.
/// tool must be one of: "unzip", "tar", "python3", "python"
#[tauri::command]
pub async fn sftp_extract_via_ssh(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    archive_path: String,
    dest_dir: String,
    tool: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id).ok_or("session not found")?;

    let lower = archive_path.to_lowercase();
    let cmd = match tool.as_str() {
        "unzip" => {
            if !lower.ends_with(".zip") {
                return Err("unzip 只能解压 .zip 文件".to_string());
            }
            let ea = shell_escape(&archive_path);
            let ed = shell_escape(&dest_dir);
            format!("mkdir -p {ed} && unzip -o {ea} -d {ed}")
        }
        "tar" => {
            let flags = if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
                "xzf"
            } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz") {
                "xjf"
            } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
                "xJf"
            } else if lower.ends_with(".tar") {
                "xf"
            } else {
                return Err("tar 不支持该文件格式".to_string());
            };
            let ea = shell_escape(&archive_path);
            let ed = shell_escape(&dest_dir);
            format!("mkdir -p {ed} && tar {flags} {ea} -C {ed}")
        }
        "python3" | "python" => {
            let ea = archive_path.replace('\'', "'\\''");
            let ed = dest_dir.replace('\'', "'\\''");
            let script = format!(
                r#"{} -c "
import zipfile, tarfile, os, sys
p, d = sys.argv[1], sys.argv[2]
os.makedirs(d, exist_ok=True)
if p.endswith('.zip'):
    zipfile.ZipFile(p).extractall(d)
elif any(p.endswith(x) for x in ['.tar.gz', '.tgz', '.tar.bz2', '.tbz', '.tar.xz', '.txz', '.tar']):
    tarfile.open(p).extractall(d)
else:
    sys.exit(1)
" '{}' '{}'"#,
                tool, ea, ed
            );
            script
        }
        _ => return Err("不支持的工具，可用: unzip, tar, python3".to_string()),
    };

    // 解压/压缩可能耗时较长（大文件），但必须有限度：会话断开/正忙时 10 分钟
    // 兜底，否则前端进行中遮罩会永久卡住
    let output = handle
        .exec_command_timeout(cmd, std::time::Duration::from_secs(600))
        .await?;
    let trimmed = output.trim();
    // Only treat as error if it contains actual error indicators (not warnings)
    if trimmed.contains("cannot find") || trimmed.contains("No such file") || trimmed.contains("Permission denied")
        || trimmed.contains("error:") || trimmed.contains("Error exit delay")
        || trimmed.contains("ERROR") || trimmed.contains("not found")
        || trimmed.contains("No space left") || trimmed.contains("Cannot")
        || trimmed.contains("failed")
    {
        return Err(trimmed.to_string());
    }
    Ok(())
}

/// Compress files/folders on the remote server into an archive using SSH exec.
#[tauri::command]
pub async fn sftp_compress_via_ssh(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    source_paths: Vec<String>,
    archive_name: String,
) -> Result<String, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id).ok_or("session not found")?;

    let lower = archive_name.to_lowercase();

    // Determine parent directory and relative paths
    let (parent, rel_paths) = if source_paths.len() == 1 {
        let path = &source_paths[0];
        let parent = path
            .rfind('/')
            .map(|i| path[..i].to_string())
            .unwrap_or_else(|| "/".to_string());
        let name = path
            .rsplit('/')
            .next()
            .unwrap_or(path);
        (parent, vec![name.to_string()])
    } else {
        // For multiple files, use the common parent
        let parent = source_paths
            .iter()
            .filter_map(|p| {
                if p.contains('/') {
                    Some(p[..p.rfind('/').unwrap_or(0)].to_string())
                } else {
                    None
                }
            })
            .min()
            .unwrap_or_else(|| "/".to_string());
        let rel: Vec<String> = source_paths
            .iter()
            .map(|p| {
                p.strip_prefix(&parent)
                    .and_then(|s| s.strip_prefix('/'))
                    .unwrap_or(p)
                    .to_string()
            })
            .collect();
        (parent, rel)
    };

    let cmd = if lower.ends_with(".zip") {
        let files = rel_paths.iter().map(|f| format!("'{}'", f)).collect::<Vec<_>>().join(" ");
        format!("cd '{}' && zip -r '{}' {}", parent, archive_name, files)
    } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        let files = rel_paths.iter().map(|f| format!("'{}'", f)).collect::<Vec<_>>().join(" ");
        format!("cd '{}' && tar czf '{}' {}", parent, archive_name, files)
    } else if lower.ends_with(".tar") {
        let files = rel_paths.iter().map(|f| format!("'{}'", f)).collect::<Vec<_>>().join(" ");
        format!("cd '{}' && tar cf '{}' {}", parent, archive_name, files)
    } else {
        return Err("不支持的压缩格式，可用: .zip, .tar.gz, .tar".to_string());
    };

    // 解压/压缩可能耗时较长（大文件），但必须有限度：会话断开/正忙时 10 分钟
    // 兜底，否则前端进行中遮罩会永久卡住
    let output = handle
        .exec_command_timeout(cmd, std::time::Duration::from_secs(600))
        .await?;
    let trimmed = output.trim();
    if trimmed.contains("cannot find") || trimmed.contains("No such file") || trimmed.contains("Permission denied") || trimmed.contains("error:") || trimmed.contains("Error") || trimmed.contains("zip error") || trimmed.starts_with("zip:") || trimmed.starts_with("tar:") {
        return Err(trimmed.to_string());
    }

    // Get the full path of the created archive
    let full_path = format!("{}/{}", parent.trim_end_matches('/'), archive_name);
    Ok(full_path)
}

/// Cancel all active SFTP transfers for the given tab.
#[tauri::command]
pub async fn sftp_cancel_transfer(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            sftp.cancel_transfer();
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// Cancel a specific SFTP transfer by its transfer ID.
#[tauri::command]
pub async fn sftp_cancel_transfer_by_id(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    transfer_id: String,
) -> Result<(), String> {
    let sessions = state.sessions.lock().await;
    if let Some(handle) = sessions.get(&tab_id) {
        if let Some(sftp) = &handle.sftp {
            sftp.cancel_transfer_by_id(&transfer_id);
            Ok(())
        } else {
            Err("SFTP not available".to_string())
        }
    } else {
        Err(format!("session not found: {tab_id}"))
    }
}

/// 将原始的 SFTP/SSH 删除错误转换为更友好的中文提示。
fn friendly_delete_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("permission denied") {
        "权限不足，无法删除该文件。请检查当前用户对该文件及所在目录是否有写权限。".to_string()
    } else if lower.contains("no such file") || lower.contains("not found") {
        "文件不存在，可能已被移动或删除。".to_string()
    } else if lower.contains("read-only") || lower.contains("read only") {
        "文件系统为只读模式，无法删除。".to_string()
    } else if lower.contains("disk quota") || lower.contains("no space") {
        "磁盘空间不足或已超出配额。".to_string()
    } else if lower.contains("timeout") || lower.contains("timed out") {
        "操作超时，网络延迟过高或服务器响应过慢。".to_string()
    } else if lower.contains("connection") && (lower.contains("closed") || lower.contains("reset") || lower.contains("refused")) {
        "连接已断开，请检查网络后重试。".to_string()
    } else if lower.contains("i/o error") {
        "读写错误，可能是网络中断或磁盘故障。".to_string()
    } else if !raw.is_empty() {
        format!("删除失败：{raw}")
    } else {
        "删除失败，原因未知。".to_string()
    }
}
