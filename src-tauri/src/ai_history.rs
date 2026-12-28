//! AI conversation history persistence.
//!
//! Stores AI chat conversations in a JSON file on disk, organised by session
//! (connection) ID.  Each connection keeps up to 50 conversations.
//! This replaces the previous localStorage-based approach.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::ai::AiMessage;
use crate::appdir::app_data_dir;

/// 上下文压缩进度（随会话持久化，恢复历史后压缩分隔条与摘要仍可见）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiCompact {
    pub summary: String,
    pub upto: usize,
}

/// A single saved conversation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConversation {
    /// Unique id (timestamp-based, generated on frontend).
    pub id: String,
    /// Short title (first user message, truncated).
    pub title: String,
    /// All messages in the conversation.
    pub messages: Vec<AiMessage>,
    /// "chat" or "agent".
    pub mode: String,
    /// Unix timestamp (ms).
    pub timestamp: i64,
    /// Session ID for connection-level isolation (maps to frontend's sessionId).
    #[serde(rename = "sessionId")]
    pub session_id: String,
    /// 上下文压缩进度；未压缩过为 None（旧数据兼容）
    #[serde(default)]
    pub compact: Option<AiCompact>,
}

/// In-memory + disk-backed store.
pub struct AiHistoryStore {
    /// session_id -> conversations (most recent first).
    conversations: HashMap<String, Vec<AiConversation>>,
    file_path: PathBuf,
}

const MAX_PER_SESSION: usize = 50;

impl AiHistoryStore {
    /// Load from disk (or create empty if file doesn't exist).
    pub fn load() -> Self {
        let dir = app_data_dir();
        let file_path = dir.join("ai_history.json");

        let conversations = if file_path.exists() {
            match std::fs::read_to_string(&file_path) {
                Ok(raw) => {
                    serde_json::from_str::<HashMap<String, Vec<AiConversation>>>(&raw)
                        .unwrap_or_default()
                }
                Err(_) => HashMap::new(),
            }
        } else {
            HashMap::new()
        };

        Self {
            conversations,
            file_path,
        }
    }

    /// List conversations for a session (most recent first).
    pub fn list(&self, session_id: &str) -> Vec<AiConversation> {
        self.conversations
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    /// List conversations for all sessions (flattened, most recent first).
    pub fn list_all(&self) -> Vec<(String, AiConversation)> {
        let mut all: Vec<(String, AiConversation)> = self
            .conversations
            .iter()
            .flat_map(|(sid, convs)| convs.iter().map(move |c| (sid.clone(), c.clone())))
            .collect();
        all.sort_by(|a, b| b.1.timestamp.cmp(&a.1.timestamp));
        all
    }

    /// Save or update a conversation for a session.
    pub fn save_conversation(&mut self, session_id: &str, conv: AiConversation) {
        let entry = self.conversations.entry(session_id.to_string()).or_default();

        // Update existing or insert new.
        if let Some(existing) = entry.iter_mut().find(|c| c.id == conv.id) {
            *existing = conv;
        } else {
            entry.insert(0, conv);
        }

        // Cap at MAX_PER_SESSION.
        if entry.len() > MAX_PER_SESSION {
            entry.truncate(MAX_PER_SESSION);
        }

        self.persist();
    }

    /// Delete a conversation by id (across all sessions).
    pub fn delete(&mut self, conv_id: &str) {
        for convs in self.conversations.values_mut() {
            convs.retain(|c| c.id != conv_id);
        }
        self.persist();
    }

    /// Delete all conversations for a session.
    pub fn delete_by_session(&mut self, session_id: &str) {
        self.conversations.remove(session_id);
        self.persist();
    }

    fn persist(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&self.conversations) {
            let _ = std::fs::write(&self.file_path, json);
        }
    }
}

/// Convenience type for the Tauri state.
pub type AiHistoryState = Mutex<AiHistoryStore>;
