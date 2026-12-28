//! Global Tauri state management.
//!
//! Holds the config store, active session handles, and the system sampler.
//! All fields are behind Mutex for thread-safe access from Tauri commands.

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use crate::config::ConfigStore;
use crate::session::SessionHandle;
use crate::system::SystemSampler;

/// 会话代号发号器：每次 connect_session 建立新会话时递增（见 SessionHandle::gen）
pub fn next_session_gen() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Manages active terminal sessions (tab_id → SessionHandle).
pub struct SessionManager {
    sessions: HashMap<String, SessionHandle>,
}

impl SessionManager {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
        }
    }

    pub fn insert(&mut self, tab_id: String, handle: SessionHandle) {
        if let Some(old) = self.sessions.insert(tab_id.clone(), handle) {
            // Close the old session's SFTP and SSH handles.
            if let Some(sftp) = &old.sftp {
                sftp.close();
            }
            old.close();
        }
    }

    pub fn get(&self, tab_id: &str) -> Option<&SessionHandle> {
        self.sessions.get(tab_id)
    }

    pub fn remove(&mut self, tab_id: &str) -> Option<SessionHandle> {
        self.sessions.remove(tab_id)
    }

    pub fn close_all(&mut self) {
        for (_, handle) in self.sessions.drain() {
            if let Some(sftp) = &handle.sftp {
                sftp.close();
            }
            handle.close();
        }
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &SessionHandle)> {
        self.sessions.iter()
    }
}

/// The top-level application state, managed by Tauri.
pub struct AppState {
    pub config: Mutex<ConfigStore>,
    pub sessions: Mutex<SessionManager>,
    pub sampler: Mutex<SystemSampler>,
    pub runtime: tokio::runtime::Handle,
    /// Per-tab terminal output buffer for AI agent.
    /// The session event pump writes here; the AI command_executor reads from it.
    pub ai_output_buffer: Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>,
    /// MCP server 运行时（监听状态 / 启停句柄）
    pub mcp: std::sync::Mutex<crate::mcp::McpRuntime>,
    /// Per-tab 最近一次远程资源采样（ResourceStats）+ 写入时刻(ms)，供 MCP get_host_stats 读取
    pub remote_stats_cache:
        Arc<std::sync::Mutex<std::collections::HashMap<String, (u128, crate::session::SessionEvent)>>>,
    /// MCP 危险命令的界面确认请求：确认 id → 回执通道（客户端无 elicitation 能力时的降级链路）
    pub mcp_pending_confirm:
        std::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
}

impl AppState {
    pub fn new(runtime: tokio::runtime::Handle) -> anyhow::Result<Arc<Self>> {
        let config = ConfigStore::load()?;
        let sampler = SystemSampler::new();

        Ok(Arc::new(Self {
            config: Mutex::new(config),
            sessions: Mutex::new(SessionManager::new()),
            sampler: Mutex::new(sampler),
            runtime,
            ai_output_buffer: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            mcp: std::sync::Mutex::new(crate::mcp::McpRuntime::default()),
            remote_stats_cache: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            mcp_pending_confirm: std::sync::Mutex::new(std::collections::HashMap::new()),
        }))
    }
}
