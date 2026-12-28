//! Tauri commands for AI conversation history persistence.

use std::sync::Arc;

use tauri::State;

use crate::ai_history::{AiConversation, AiHistoryState};

/// Get all AI conversations for a session (most recent first).
/// If session_id is empty, returns all conversations across all sessions.
#[tauri::command]
pub async fn get_ai_history(
    state: State<'_, Arc<AiHistoryState>>,
    session_id: String,
) -> Result<Vec<AiConversation>, String> {
    let store = state.lock().await;
    if session_id.is_empty() {
        // Return all, flattened
        Ok(store.list_all().into_iter().map(|(_, c)| c).collect())
    } else {
        Ok(store.list(&session_id))
    }
}

/// Save or update a conversation for a session.
#[tauri::command]
pub async fn save_ai_conversation(
    state: State<'_, Arc<AiHistoryState>>,
    session_id: String,
    conversation: AiConversation,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.save_conversation(&session_id, conversation);
    Ok(())
}

/// Delete a conversation by id.
#[tauri::command]
pub async fn delete_ai_conversation(
    state: State<'_, Arc<AiHistoryState>>,
    conversation_id: String,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.delete(&conversation_id);
    Ok(())
}

/// Delete all conversations for a session.
#[tauri::command]
pub async fn delete_ai_history_by_session(
    state: State<'_, Arc<AiHistoryState>>,
    session_id: String,
) -> Result<(), String> {
    let mut store = state.lock().await;
    store.delete_by_session(&session_id);
    Ok(())
}
