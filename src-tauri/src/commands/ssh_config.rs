//! SSH config import Tauri command.

use crate::ssh_config;

/// Parse the user's `~/.ssh/config` and return importable hosts.
#[tauri::command]
pub async fn import_ssh_config() -> Result<Vec<ssh_config::ImportedHost>, String> {
    Ok(ssh_config::parse_default())
}
