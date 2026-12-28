//! Returns the application data directory.
//!
//! In production (packaged exe) the data directory is `<exe_dir>/data/`,
//! i.e. right next to the executable so the user can carry it on a USB stick.
//!
//! In development (`cargo run`) we fall back to the platform config dir so
//! that dev sessions don't pollute the source tree.

use std::path::PathBuf;

/// Return the directory where all persistent data (sessions.json, keys,
/// known_hosts, error.log, …) should live.
pub fn app_data_dir() -> PathBuf {
    // Try to get the directory of the currently running executable.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let data_dir = parent.join("data");
            let _ = std::fs::create_dir_all(&data_dir);
            return data_dir;
        }
    }

    // Fallback: platform config directory (e.g. %APPDATA%/com.dshell.Dshell)
    directories::ProjectDirs::from("com", "dshell", "Dshell")
        .map(|p| p.config_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}
