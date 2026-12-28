//! Tauri commands for transfer history persistence.

use std::sync::Arc;

use tauri::State;

use crate::transfer_history::{TransferHistoryState, TransferRecord};

/// Get all persisted transfer records (most recent first).
#[tauri::command]
pub async fn get_transfer_history(
    state: State<'_, Arc<TransferHistoryState>>,
) -> Result<Vec<TransferRecord>, String> {
    let store = state.lock().await;
    Ok(store.list().to_vec())
}

/// Save a single terminal-state transfer record to disk.
#[tauri::command]
pub async fn save_transfer_record(
    state: State<'_, Arc<TransferHistoryState>>,
    record: TransferRecord,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.update_or_add(record);
    Ok(())
}

/// Clear all persisted transfer records.
#[tauri::command]
pub async fn clear_transfer_history(
    state: State<'_, Arc<TransferHistoryState>>,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.clear();
    Ok(())
}

/// Delete a single persisted transfer record by id.
#[tauri::command]
pub async fn remove_transfer_record(
    state: State<'_, Arc<TransferHistoryState>>,
    id: String,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.remove_by_id(&id);
    Ok(())
}
