//! Transfer history persistence.
//!
//! Stores completed/failed file transfers in a JSON file on disk so they
//! survive application restarts.  Active (in-progress) transfers are **not**
//! persisted — only terminal states (done / error / cancelled) are saved.
//!
//! The store is global (not per-session) and capped at 100 entries.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::appdir::app_data_dir;

/// A single persisted transfer record.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferRecord {
    /// Unique ID (same as the live transfer id).
    pub id: String,
    /// File name.
    pub name: String,
    /// Human-readable detail (e.g. "12.3 MB / 45.6 MB" or error message).
    pub detail: String,
    /// Final progress (0.0–1.0).
    pub percent: f32,
    /// 1 = done, 2 = error/cancelled.
    pub state: u8,
    /// Upload or download.
    pub is_upload: bool,
    /// Start timestamp (ISO 8601, set when the transfer first appeared).
    pub timestamp: String,
    /// Source tab id.
    pub tab_id: String,
    /// Host of the connection (for filtering / display).
    pub host: String,
}

/// In-memory + disk-backed store.
pub struct TransferHistoryStore {
    records: Vec<TransferRecord>,
    file_path: PathBuf,
}

const MAX_RECORDS: usize = 100;

impl TransferHistoryStore {
    /// Load from disk (or create empty if file doesn't exist).
    pub fn load() -> Self {
        let dir = app_data_dir();
        let file_path = dir.join("transfer_history.json");

        let records = if file_path.exists() {
            match std::fs::read_to_string(&file_path) {
                Ok(raw) => serde_json::from_str::<Vec<TransferRecord>>(&raw).unwrap_or_default(),
                Err(_) => Vec::new(),
            }
        } else {
            Vec::new()
        };

        Self { records, file_path }
    }

    /// Add a terminal-state transfer record (done / error).
    /// Active (state 0) records are ignored — they belong to the live store.
    pub fn add(&mut self, record: TransferRecord) {
        // Only persist terminal states.
        if record.state == 0 {
            return;
        }
        // Remove duplicate by id if exists.
        self.records.retain(|r| r.id != record.id);
        // Insert at the front (most recent first).
        self.records.insert(0, record);
        // Cap at MAX_RECORDS.
        if self.records.len() > MAX_RECORDS {
            self.records.truncate(MAX_RECORDS);
        }
        self.save();
    }

    /// Update or add a record by id (used when a transfer transitions to done/error).
    pub fn update_or_add(&mut self, record: TransferRecord) {
        if let Some(existing) = self.records.iter_mut().find(|r| r.id == record.id) {
            *existing = record;
        } else if record.state != 0 {
            self.records.insert(0, record);
            if self.records.len() > MAX_RECORDS {
                self.records.truncate(MAX_RECORDS);
            }
        }
        self.save();
    }

    /// Get all records (most recent first).
    pub fn list(&self) -> &[TransferRecord] {
        &self.records
    }

    /// Delete a single record by id.
    pub fn remove_by_id(&mut self, id: &str) {
        self.records.retain(|r| r.id != id);
        self.save();
    }

    /// Clear all records.
    pub fn clear(&mut self) {
        self.records.clear();
        self.save();
    }

    /// Delete records for a specific tab (e.g. when a tab is closed).
    pub fn remove_by_tab(&mut self, tab_id: &str) {
        self.records.retain(|r| r.tab_id != tab_id);
        self.save();
    }

    fn save(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&self.records) {
            let _ = std::fs::write(&self.file_path, json);
        }
    }
}

/// Convenience type for the Tauri state.
pub type TransferHistoryState = Mutex<TransferHistoryStore>;
