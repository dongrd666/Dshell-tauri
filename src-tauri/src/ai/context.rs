//! Terminal context for AI.

/// 终端上下文信息
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct TerminalContext {
    /// tab_id：供远程勘查工具桥定位 SFTP 会话与采样缓存
    #[serde(default)]
    pub tab_id: String,
    pub host: String,
    pub cwd: String,
    pub recent_output: Vec<String>,
    pub command_history: Vec<String>,
    pub shell: String,
    #[allow(dead_code)]
    pub os: String,
}

/// 将 TerminalContext 渲染为 System Prompt 片段
pub fn render_context_block(ctx: &TerminalContext, max_output_lines: usize) -> String {
    let output: Vec<&str> = ctx.recent_output.iter()
        .rev()
        .take(max_output_lines)
        .rev()
        .map(|s| s.as_str())
        .collect();

    let mut block = String::new();
    block.push_str("## 当前终端上下文\n\n");
    if !ctx.host.is_empty() {
        block.push_str(&format!("- **主机**: {}\n", ctx.host));
    }
    if !ctx.cwd.is_empty() {
        block.push_str(&format!("- **当前目录**: `{}`\n", ctx.cwd));
    }
    if !ctx.shell.is_empty() {
        block.push_str(&format!("- **Shell**: {}\n", ctx.shell));
    }
    if !output.is_empty() {
        block.push_str("- **终端最近输出**:\n```\n");
        for line in output {
            block.push_str(line);
            block.push('\n');
        }
        block.push_str("```\n");
    }
    block
}


