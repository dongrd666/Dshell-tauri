//! Dshell — Tauri v2 + React entry point.
//!
//! Module structure mirrors the original Dshell project, with the Slint
//! bridge layer (app.rs) replaced by Tauri commands + event system.

mod ai;
pub mod ai_history;
mod appdir;
mod commands;
mod config;
mod forward;
mod i18n;
mod mcp;
mod proxy;
pub mod session;
mod ssh_config;
mod state;
mod system;
pub mod transfer_history;
mod zmodem;

use std::sync::Arc;

use commands::{
    ai as ai_cmds, ai_history as ai_history_cmds, config as config_cmds, database as db_cmds,
    import_export as import_export_cmds, mcp as mcp_cmds, redis as redis_cmds,
    session as session_cmds, sftp as sftp_cmds, ssh_config as ssh_config_cmds,
    system as system_cmds, transfer_history as transfer_history_cmds,
};
use commands::ai::AiState;
use state::AppState;
use ai_history::{AiHistoryStore, AiHistoryState};
use transfer_history::{TransferHistoryStore, TransferHistoryState};


/// 全部 tauri 命令注册表（GUI 模式与 stdio 二次确认模式共用）
fn command_list() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
            // Session commands
            session_cmds::connect_session,
            session_cmds::send_input,
            session_cmds::send_input_bytes,
            session_cmds::send_input_to_all,
            session_cmds::open_with_system_dialog,
            session_cmds::resize_session,
            session_cmds::close_session,
            session_cmds::close_all_sessions,
            session_cmds::exit_app,
            session_cmds::test_connection,
            session_cmds::exec_remote_command,
            session_cmds::list_serial_ports,
            // SFTP commands
            sftp_cmds::sftp_list_dir,
            sftp_cmds::sftp_toggle_tree_node,
            sftp_cmds::sftp_download,
            sftp_cmds::sftp_upload,
            sftp_cmds::sftp_pick_upload,
            sftp_cmds::sftp_delete,
            sftp_cmds::sftp_autocomplete_dir,
            sftp_cmds::sftp_rename,
            sftp_cmds::sftp_mkdir,
            sftp_cmds::sftp_new_file,
            sftp_cmds::sftp_chmod,
            sftp_cmds::sftp_copy_path,
            sftp_cmds::sftp_read_clipboard,
            sftp_cmds::sftp_read_text,
            sftp_cmds::sftp_preview_image,
            sftp_cmds::sftp_write_text,
            sftp_cmds::write_remote_file_via_ssh,
            sftp_cmds::sftp_open_temp,
            sftp_cmds::sftp_upload_from_path,
            sftp_cmds::sftp_remove_temp,
            sftp_cmds::sftp_path_is_dir,
sftp_cmds::open_path_in_explorer,
            sftp_cmds::sftp_check_extract_tools,
            sftp_cmds::sftp_extract_via_ssh,
            sftp_cmds::sftp_compress_via_ssh,
            sftp_cmds::sftp_cancel_transfer,
sftp_cmds::sftp_cancel_transfer_by_id,
            // Config commands
            config_cmds::get_sessions,
            config_cmds::get_config,
            config_cmds::save_session,
            config_cmds::delete_session,
            config_cmds::update_setting,
            config_cmds::add_quick_command,
            config_cmds::update_quick_command,
            config_cmds::delete_quick_command,
            config_cmds::move_quick_command,
            config_cmds::export_sessions,
            config_cmds::import_sessions,
            config_cmds::pick_download_dir,
            config_cmds::open_download_dir,
            // 导入/导出 v2（多格式 + 预览 + 冲突处理）
            import_export_cmds::export_sessions_v2,
            import_export_cmds::parse_import_paths,
            import_export_cmds::import_sessions_parsed,
            // System commands
            system_cmds::get_system_stats,
            system_cmds::open_with_program,
            system_cmds::file_mtime,
            system_cmds::file_exists,
            // SSH config import
            ssh_config_cmds::import_ssh_config,
            // Database commands
            db_cmds::detect_mysql,
            db_cmds::test_mysql_connection,
            db_cmds::list_mysql_databases,
            db_cmds::exec_mysql_query,
            db_cmds::detect_pg,
            db_cmds::test_pg_connection,
            db_cmds::list_pg_databases,
            db_cmds::exec_pg_query,
            db_cmds::exec_mysql_script,
            db_cmds::exec_pg_script,
            // Redis commands
            redis_cmds::detect_redis,
            redis_cmds::test_redis_connection,
            redis_cmds::redis_scan_keys,
            redis_cmds::redis_get_detail,
            redis_cmds::redis_delete_key,
            redis_cmds::redis_exec_cmd,
            redis_cmds::redis_set_ttl,
            redis_cmds::redis_rename_key,
            redis_cmds::redis_set_value,
            // AI commands
            ai_cmds::update_ai_config,
            ai_cmds::get_ai_config,
            ai_cmds::set_active_profile,
            ai_cmds::ai_chat,
            ai_cmds::ai_confirm_tool,
            ai_cmds::ai_summarize,
            ai_cmds::ai_generate_title,
            ai_cmds::ai_list_models,
            ai_cmds::cancel_ai_stream,
            // Transfer history commands
            transfer_history_cmds::get_transfer_history,
            transfer_history_cmds::save_transfer_record,
            transfer_history_cmds::clear_transfer_history,
            transfer_history_cmds::remove_transfer_record,
            // AI history commands
            ai_history_cmds::get_ai_history,
            ai_history_cmds::save_ai_conversation,
            ai_history_cmds::delete_ai_conversation,
            ai_history_cmds::delete_ai_history_by_session,
            // MCP server commands
            mcp_cmds::get_mcp_status,
            mcp_cmds::set_mcp_config,
            mcp_cmds::get_mcp_token,
            mcp_cmds::regenerate_mcp_token,
            mcp_cmds::get_mcp_stdio_info,
            mcp_cmds::set_mcp_token,
            mcp_cmds::respond_mcp_confirm,
    ]
}

/// 从持久化配置初始化 AI 状态（GUI 与 stdio 二次确认模式共用）
fn make_ai_state(app_state: &Arc<AppState>) -> Arc<AiState> {
    let ai_config_json = app_state
        .config
        .try_lock()
        .ok()
        .and_then(|cfg| cfg.data().ai_config.clone());
    let ai_config = commands::ai::load_ai_config_from_store(ai_config_json.as_deref());
    let ai_state = Arc::new(AiState::new());
    *ai_state.config.lock().expect("ai config lock poisoned") = ai_config.clone();
    match create_provider(&ai_config) {
        Ok(provider) => {
            *ai_state.provider.lock().expect("ai provider lock poisoned") = Some(provider);
        }
        Err(e) => {
            tracing::info!("AI provider not initialized: {e}");
        }
    }
    ai_state
}

/// stdio MCP 服务核心循环：serve 直到客户端断开（stdin EOF）。
async fn serve_mcp_stdio(state: Arc<AppState>) {
    use rmcp::ServiceExt;
    match (mcp::DshellMcp { state }).serve(rmcp::transport::io::stdio()).await {
        Ok(running) => {
            let _ = running.waiting().await;
        }
        Err(e) => eprintln!("dshell-mcp: 建立 stdio 服务失败: {e:?}"),
    }
}

/// stdio MCP 入口（`Dshell.exe --mcp-stdio`，由 MCP 客户端拉起）。
/// 复用与 GUI 相同的会话引擎、已存连接与凭据（data 目录在主程序旁）；
/// stdout 是 MCP 通道，日志强制走 stderr；客户端断开（stdin EOF）后进程退出。
///
/// 危险命令确认链路自动择优（永远有确认界面，不会死在路中间）：
/// 1. 客户端支持对话确认（elicitation/MRTR）→ 在 agent 对话中弹表单
/// 2. 不支持 → 唤起本实例隐藏的 Dshell 窗口浮现确认（确认后自动缩回）
/// 3. 拒绝/超时 → 不执行（fail-closed）
pub fn run_mcp_stdio() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .with_writer(std::io::stderr)
        .init();

    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("dshell-mcp: 启动运行时失败: {e}");
            std::process::exit(1);
        }
    };
    let rt_handle = rt.handle().clone();
    let state = match AppState::new(rt_handle.clone()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("dshell-mcp: 初始化配置失败: {e}");
            std::process::exit(1);
        }
    };
    // 与 GUI 相同的全局 AppState 注入（勘查工具桥）
    crate::ai::tools::set_app_state(state.clone());

    // stdio 实例使用独立的 WebView2 数据目录：避免与常驻 GUI、其他 stdio 实例
    // 在同一 EBWebView 目录上并发创建浏览器环境（冷启动竞态会导致进程异常退出）。
    // 目录按进程 id 隔离，启动时顺带清理上一代实例的旧残留（>24h）。
    {
        let base = std::env::temp_dir();
        if let Ok(rd) = std::fs::read_dir(&base) {
            for e in rd.flatten() {
                let p = e.path();
                let is_mcp_dir = p
                    .file_name()
                    .map(|n| n.to_string_lossy().starts_with("dshell-mcp-"))
                    .unwrap_or(false);
                if is_mcp_dir {
                    if let Ok(m) = p.metadata() {
                        if let Ok(t) = m.modified() {
                            if t.elapsed().map(|d| d.as_secs() > 86400).unwrap_or(false) {
                                let _ = std::fs::remove_dir_all(&p);
                            }
                        }
                    }
                }
            }
        }
        std::env::set_var(
            "WEBVIEW2_USER_DATA_FOLDER",
            base.join(format!("dshell-mcp-{}", std::process::id())),
        );
    }

    // 隐藏窗口 + stdio。不启动 HTTP MCP，避免与常驻 GUI 实例抢端口。
    eprintln!("dshell-mcp: stdio MCP ready (v{})", env!("CARGO_PKG_VERSION"));
    // 本实例的窗口确认弹窗结束后自动重新隐藏（GUI 实例不受影响）
    crate::mcp::mark_stdio_confirm_ui();
    // 父进程消失则随之退出：防 MCP 客户端异常断开后的僵尸子进程（父活永不退出，不误伤空闲连接）
    crate::mcp::spawn_stdio_parent_watchdog(rt_handle.clone());
    let ai_state = make_ai_state(&state);
    let stdio_state = state.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(state)
        .manage(ai_state)
        .manage(Arc::new(TransferHistoryState::new(TransferHistoryStore::load())) as Arc<TransferHistoryState>)
        .manage(Arc::new(AiHistoryState::new(AiHistoryStore::load())) as Arc<AiHistoryState>)
        .invoke_handler(command_list())
        .setup(move |app| {
            use tauri::Manager;
            crate::mcp::set_app_handle(app.handle().clone());
            // 隐藏启动：平时不占桌面，需要确认危险命令时才浮现窗口
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
            rt_handle.spawn(async move {
                serve_mcp_stdio(stdio_state).await;
                // MCP 客户端断开：二次确认实例随之退出（零常驻）
                std::process::exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Dshell (mcp stdio + confirm-ui)");
}

/// Initialize and run the Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // Build the tokio runtime that all SSH sessions will run on.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");

    let runtime_handle = runtime.handle().clone();
    let app_state = AppState::new(runtime_handle).expect("failed to init app state");
    // AI 远程勘查工具桥需要全局 AppState（一次性注入）
    crate::ai::tools::set_app_state(app_state.clone());
    let ai_state = make_ai_state(&app_state);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(app_state.clone())
        .manage(ai_state.clone())
        .manage(Arc::new(TransferHistoryState::new(TransferHistoryStore::load())) as Arc<TransferHistoryState>)
        .manage(Arc::new(AiHistoryState::new(AiHistoryStore::load())) as Arc<AiHistoryState>)
        .invoke_handler(command_list())
        .setup(|app| {
            use tauri::Manager;
            #[cfg(debug_assertions)]
            {
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }
            // MCP 危险命令的界面确认弹窗需要向前端 emit 事件
            crate::mcp::set_app_handle(app.handle().clone());

            // MCP server：上次退出前是开启状态则随应用启动
            if let Some(app_state) = app.try_state::<std::sync::Arc<AppState>>() {
                let app_state = app_state.inner().clone();
                let runtime = app_state.runtime.clone();
                runtime.spawn(async move {
                    crate::mcp::restart(app_state).await;
                });
            }

            // 标题栏材质：优先 Acrylic 真磨砂（Win10 1803+ / Win11），失败回退 Win11 Mica，再失败铺不透明底色防穿帮。
            // CSS 侧标题栏/半透明依赖此调用
            #[cfg(windows)]
            {
                if let Some(window) = app.get_webview_window("main") {
                    if window_vibrancy::apply_acrylic(&window, None).is_err()
                        && window_vibrancy::apply_mica(&window, None).is_err()
                    {
                        let _ = window.set_background_color(Some(tauri::window::Color(19, 19, 21, 255)));
                    }
                }
            }

            // GUI 实例：材质就位后再显示窗口（配置里 visible:false，避免启动白屏/穿帮）
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Dshell");

    runtime.handle().block_on(async {});
}

use ai::provider::create_provider;
