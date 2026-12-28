//! MCP server 配置与运行时管理 commands（供设置页使用）。

use serde::Serialize;
use tauri::State;

use crate::mcp;
use crate::state::AppState;

#[derive(Serialize)]
pub struct McpStatus {
    pub enabled: bool,
    pub port: u16,
    pub running: bool,
    /// 启动失败原因（端口占用等）
    pub error: Option<String>,
    /// 是否已有 token（首次启用时自动生成）
    pub has_token: bool,
}

impl McpStatus {
    async fn build(state: &AppState) -> Self {
        let (enabled, port, has_token) = {
            let cfg = state.config.lock().await;
            (
                cfg.data().mcp_enabled,
                cfg.data().mcp_port,
                !cfg.data().mcp_token.is_empty(),
            )
        };
        let rt = state.mcp.lock().expect("mcp state lock poisoned");
        McpStatus {
            enabled,
            port,
            running: rt.running(),
            error: rt.error.clone(),
            has_token,
        }
    }
}

/// 查询 MCP 服务状态与配置
#[tauri::command]
pub async fn get_mcp_status(state: State<'_, std::sync::Arc<AppState>>) -> Result<McpStatus, String> {
    Ok(McpStatus::build(&state).await)
}

/// 保存 MCP 配置（开关 + 端口）并按新配置重启服务；返回最新状态
#[tauri::command]
pub async fn set_mcp_config(
    state: State<'_, std::sync::Arc<AppState>>,
    enabled: bool,
    port: u16,
) -> Result<McpStatus, String> {
    {
        let mut cfg = state.config.lock().await;
        cfg.data_mut().mcp_enabled = enabled;
        cfg.data_mut().mcp_port = port;
        cfg.save().map_err(|e| format!("保存配置失败: {e}"))?;
    }
    mcp::restart(state.inner().clone()).await;
    Ok(McpStatus::build(&state).await)
}

/// 查看当前 token 明文（本机应用，供设置页复制）；无 token 时自动生成
#[tauri::command]
pub async fn get_mcp_token(state: State<'_, std::sync::Arc<AppState>>) -> Result<String, String> {
    Ok(mcp::ensure_token(state.inner()).await)
}

/// 重新生成 token（旧 token 立即失效），返回新 token
#[tauri::command]
pub async fn regenerate_mcp_token(state: State<'_, std::sync::Arc<AppState>>) -> Result<String, String> {
    Ok(mcp::regenerate_token(state.inner()).await)
}

/// stdio 接入信息：headless 入口即主程序自身 + `--mcp-stdio` 参数，
/// 返回真实 exe 路径供设置页拼接可复制的接入配置（装在哪复制出来就是哪）
#[derive(serde::Serialize)]
pub struct McpStdioInfo {
    pub exe_path: String,
    pub version: String,
}

#[tauri::command]
pub fn get_mcp_stdio_info() -> Result<McpStdioInfo, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径: {e}"))?;
    Ok(McpStdioInfo {
        exe_path: exe.to_string_lossy().to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

/// 手动设置 MCP token（供在多台实例间统一凭据）：校验长度与字符集后落盘，
/// 服务在跑则自动重启立即生效；旧 token 即刻失效
#[tauri::command]
pub async fn set_mcp_token(
    state: State<'_, std::sync::Arc<AppState>>,
    token: String,
) -> Result<String, String> {
    let token = token.trim().to_string();
    let valid = (16..=128).contains(&token.len())
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err("token 需为 16-128 位，仅允许字母、数字、连字符与下划线".to_string());
    }
    {
        let mut cfg = state.config.lock().await;
        cfg.data_mut().mcp_token = crate::config::Secret::new(token.clone());
        cfg.save().map_err(|e| format!("保存配置失败: {e}"))?;
    }
    // 鉴权中间件持有的是启动时快照的 token，重启服务才会用新值
    if state.mcp.lock().map(|rt| rt.running()).unwrap_or(false) {
        mcp::restart(state.inner().clone()).await;
    }
    tracing::info!("MCP token 已手动更新");
    Ok(token)
}

/// 回应 MCP 危险命令的界面确认弹窗（id 来自 mcp-danger-confirm 事件）
#[tauri::command]
pub fn respond_mcp_confirm(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
    approved: bool,
) -> Result<(), String> {
    let tx = state
        .mcp_pending_confirm
        .lock()
        .expect("mcp confirm lock poisoned")
        .remove(&id)
        .ok_or_else(|| "确认请求已失效（超时或已处理）".to_string())?;
    let _ = tx.send(approved);
    Ok(())
}
