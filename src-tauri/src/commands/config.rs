//! Config commands — load/save sessions, CRUD operations, quick commands.

use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::config::{ConfigFile, QuickCommand, Session};
use crate::state::AppState;

/// Get all saved sessions.
#[tauri::command]
pub async fn get_sessions(state: State<'_, Arc<AppState>>) -> Result<Vec<Session>, String> {
    let config = state.config.lock().await;
    Ok(config.sessions().to_vec())
}

/// Get the full config file (sessions + settings).
#[tauri::command]
pub async fn get_config(state: State<'_, Arc<AppState>>) -> Result<ConfigFile, String> {
    let config = state.config.lock().await;
    Ok(config.data().clone())
}

/// Save a new or existing session. If `session.id` already exists, it's updated.
#[tauri::command]
pub async fn save_session(
    state: State<'_, Arc<AppState>>,
    session: Session,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    let id = session.id.clone();
    let exists = config.sessions().iter().any(|s| s.id == id);
    if exists {
        config.update_session(&id, session);
    } else {
        config.add_session(session);
    }
    config.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Delete a session by ID.
#[tauri::command]
pub async fn delete_session(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    config.delete_session(&id);
    config.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Update a setting (e.g. theme, font, language).
#[tauri::command]
pub async fn update_setting(
    state: State<'_, Arc<AppState>>,
    key: String,
    value: serde_json::Value,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    match key.as_str() {
        "theme" => {
            config.data_mut().theme = value.as_str().unwrap_or("").to_string();
        }
        "language" => {
            config.data_mut().language = value.as_str().unwrap_or("").to_string();
        }
        "font_family" => {
            config.data_mut().font_family = value.as_str().unwrap_or("").to_string();
        }
        "font_size" => {
            config.data_mut().font_size = value.as_u64().unwrap_or(13) as u32;
        }
        "download_dir" => {
            config.data_mut().download_dir = value.as_str().unwrap_or("").to_string();
        }
        "line_density" => {
            config.data_mut().line_density = value.as_str().unwrap_or("normal").to_string();
        }
        "sftp_follow_cd" => {
            config.data_mut().sftp_follow_cd = value.as_bool().unwrap_or(true);
        }
        "ll_alias" => {
            config.data_mut().ll_alias = value.as_bool().unwrap_or(true);
        }
        "collapse_sidebar_default" => {
            config.data_mut().collapse_sidebar_default = value.as_bool().unwrap_or(false);
        }
        "collapse_sftp_default" => {
            config.data_mut().collapse_sftp_default = value.as_bool().unwrap_or(false);
        }
        "show_bottom_bar" => {
            config.data_mut().show_bottom_bar = value.as_bool().unwrap_or(true);
        }
        "download_always_ask" => {
            config.data_mut().download_always_ask = value.as_bool().unwrap_or(false);
        }
        "feature_docker" => {
            config.data_mut().feature_docker = value.as_bool().unwrap_or(false);
        }
        "feature_mysql" => {
            config.data_mut().feature_mysql = value.as_bool().unwrap_or(false);
        }
        "feature_redis" => {
            config.data_mut().feature_redis = value.as_bool().unwrap_or(false);
        }
        "feature_pg" => {
            config.data_mut().feature_pg = value.as_bool().unwrap_or(false);
        }
        "title_bar_style" => {
            config.data_mut().title_bar_style = value.as_str().unwrap_or("win").to_string();
        }
        "sftp_layout" => {
            let v = value.as_str().unwrap_or("bottom");
            // 仅接受合法值，其他一律回退 bottom
            config.data_mut().sftp_layout = if v == "right" { "right".to_string() } else { "bottom".to_string() };
        }
        "upload_picker_enabled" => {
            config.data_mut().upload_picker_enabled = value.as_bool().unwrap_or(false);
        }
        "term_color_scheme" => {
            config.data_mut().term_color_scheme = value.as_str().unwrap_or("default").to_string();
        }
        "term_renderer" => {
            let v = value.as_str().unwrap_or("auto");
            // 仅接受合法值，其他一律回退自动
            config.data_mut().term_renderer = if v == "dom" { "dom".to_string() } else { "auto".to_string() };
        }
        "known_groups" => {
            if let Some(arr) = value.as_array() {
                config.data_mut().known_groups = arr.iter().filter_map(|v| v.as_str().map(String::from)).collect();
            }
        }
        _ => {
            return Err(format!("unknown setting: {key}"));
        }
    }
    config.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Add a quick command.
#[tauri::command]
pub async fn add_quick_command(
    state: State<'_, Arc<AppState>>,
    name: String,
    command: String,
    group: Option<String>,
    description: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    config.data_mut().quick_commands.push(QuickCommand {
        name,
        command,
        group,
        description,
        session_id: session_id.filter(|s| !s.is_empty()),
    });
    // Cap at 200 quick commands.
    if config.data_mut().quick_commands.len() > 200 {
        config.data_mut().quick_commands =
            config.data_mut().quick_commands[..200].to_vec();
    }
    config.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Update a quick command by index.
#[tauri::command]
pub async fn update_quick_command(
    state: State<'_, Arc<AppState>>,
    index: usize,
    name: String,
    command: String,
    group: Option<String>,
    description: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    if index < config.data_mut().quick_commands.len() {
        config.data_mut().quick_commands[index] = QuickCommand {
            name,
            command,
            group,
            description,
            session_id: session_id.filter(|s| !s.is_empty()),
        };
        config.save().map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub async fn delete_quick_command(
    state: State<'_, Arc<AppState>>,
    index: usize,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    if index < config.data_mut().quick_commands.len() {
        config.data_mut().quick_commands.remove(index);
        config.save().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 拖动排序：把 quick_commands 中 index 位置的命令移动到 to_index 位置。
/// 由前端把目标项及其原始下标传回，这里只负责数组重排并持久化。
#[tauri::command]
pub async fn move_quick_command(
    state: State<'_, Arc<AppState>>,
    index: usize,
    to_index: usize,
) -> Result<(), String> {
    let mut config = state.config.lock().await;
    let cmds = &mut config.data_mut().quick_commands;
    if index < cmds.len() {
        let to = to_index.min(cmds.len() - 1);
        let cmd = cmds.remove(index);
        cmds.insert(to, cmd);
        config.save().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Export all sessions to a portable JSON file (passwords obfuscated).
#[tauri::command]
pub async fn export_sessions(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<String, String> {
    use tauri_plugin_dialog::DialogExt;

    let path = app
        .dialog()
        .file()
        .set_title("导出连接")
        .add_filter("JSON", &["json"])
        .set_file_name("dshell-sessions.json")
        .blocking_save_file();

    let path = path.ok_or("未选择导出路径")?.to_string().replace("file://", "");

    let config = state.config.lock().await;
    let json = serde_json::to_string_pretty(config.data())
        .map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Import sessions from a portable JSON file.
#[tauri::command]
pub async fn import_sessions(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<usize, String> {
    use tauri_plugin_dialog::DialogExt;

    let path = app
        .dialog()
        .file()
        .set_title("导入连接")
        .add_filter("JSON", &["json"])
        .blocking_pick_file();

    let path = path.ok_or("未选择导入文件")?.to_string().replace("file://", "");
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let imported: ConfigFile = serde_json::from_str(&content).map_err(|e| e.to_string())?;

    let mut config = state.config.lock().await;
    let count = imported.sessions.len();
    for session in imported.sessions {
        config.add_session(session);
    }
    config.save().map_err(|e| e.to_string())?;
    Ok(count)
}

/// Pick a download directory.
#[tauri::command]
pub async fn pick_download_dir(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let dir = app
        .dialog()
        .file()
        .set_title("选择下载目录")
        .blocking_pick_folder();

    Ok(dir.map(|p| p.to_string().replace("file://", "")))
}

/// Open the download directory in the OS file manager.
#[tauri::command]
pub async fn open_download_dir(dir: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
