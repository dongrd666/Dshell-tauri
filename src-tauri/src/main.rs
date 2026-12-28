#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 双人格入口：--mcp-stdio 时以 stdio MCP 服务器运行（由 AI 客户端作为子进程启动，
    // 隐藏窗口、客户端断开后自动退出）。危险命令确认链路自动择优：
    // agent 对话表单（客户端声明 elicitation/MRTR 时）→ Dshell 隐藏窗口浮现确认 → 超时/拒绝则不执行。
    if std::env::args().any(|a| a == "--mcp-stdio") {
        dshell_tauri_lib::run_mcp_stdio();
    } else {
        dshell_tauri_lib::run();
    }
}
