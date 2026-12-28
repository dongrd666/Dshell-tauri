use std::sync::Arc;

use tauri::State;

use crate::state::AppState;
use crate::system::SystemSnapshot;
use std::time::SystemTime;

/// Get a one-shot system snapshot (CPU / mem / swap / net / disk).
#[tauri::command]
pub async fn get_system_stats(state: State<'_, Arc<AppState>>) -> Result<SystemSnapshot, String> {
    let mut sampler = state.sampler.lock().await;
    Ok(sampler.sample())
}

/// Open a file with the system default handler (restricted to safe programs only).
/// On Windows: explorer; on macOS: open; on Linux: xdg-open.
#[tauri::command]
pub async fn open_with_program(
    program: String,
    file_path: String,
) -> Result<(), String> {
    let allowed = ["explorer", "open", "xdg-open"];
    if !allowed.contains(&program.as_str()) {
        return Err(format!("Program \"{program}\" is not allowed"));
    }
    std::process::Command::new(&program)
        .arg(&file_path)
        .spawn()
        .map_err(|e| format!("Failed to launch: {e}"))?;
    Ok(())
}

/// Get the last modification time of a file in milliseconds since Unix epoch.
/// Only allows paths under the system temp directory.
#[tauri::command]
pub async fn file_mtime(path: String) -> Result<u64, String> {
    let temp = std::env::temp_dir();
    // Canonicalize temp dir too so both paths have the same form
    // (Windows canonicalize may add \\?\ prefix or resolve junctions).
    let temp_canonical = std::fs::canonicalize(&temp).unwrap_or(temp);
    let canonical = std::fs::canonicalize(&path)
        .map_err(|_| "Invalid path".to_string())?;
    if !canonical.starts_with(&temp_canonical) {
        return Err("Access denied: path must be under temp directory".to_string());
    }
    let meta = std::fs::metadata(&canonical)
        .map_err(|_| "File not found".to_string())?;
    let modified = meta.modified()
        .map_err(|_| "Cannot read modification time".to_string())?;
    let duration = modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|_| "Time error".to_string())?;
    Ok(duration.as_millis() as u64)
}

/// Check whether a local path exists (file or directory). This is a
/// general-purpose existence check — unlike file_mtime, which is scoped to
/// the temp directory for the built-in editor flow. Used by the terminal's
/// paste-upload feature to validate clipboard file paths.
#[tauri::command]
pub async fn file_exists(path: String) -> Result<bool, String> {
    match tokio::fs::metadata(&path).await {
        Ok(_) => Ok(true),
        Err(_) => Ok(false),
    }
}
