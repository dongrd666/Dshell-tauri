//! AI 辅助功能核心类型和 Provider trait。

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

pub mod agent;
pub mod anthropic;
pub mod context;
pub mod openai;
pub mod provider;
pub mod tools;

/// 一条 AI 对话消息，兼容 OpenAI / Anthropic / Ollama 等主流 API。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiMessage {
    pub role: String,
    pub content: String,
    /// 用户消息附带的图片（base64 data URL 列表），供视觉模型使用。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<AiToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// 工具调用描述。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub call_type: String,
    pub function: AiFunctionCall,
}

/// 函数调用信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiFunctionCall {
    pub name: String,
    pub arguments: String,
}

/// AI Provider 流式响应中的事件。
#[derive(Debug, Clone)]
pub enum AiStreamEvent {
    Chunk(String),
    ThinkingChunk(String),
    ToolCall(AiToolCall),
    /// 本轮请求的 token 用量（流结束时若 provider 有回传）
    Usage { input: u64, output: u64 },
    Done,
    Error(String),
}

/// 工具定义。
#[derive(Debug, Clone)]
pub struct AiToolDef {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

/// 支持的 AI Provider 类型。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum AiProviderKind {
    #[serde(rename = "claude")]
    Claude,
    #[serde(rename = "openai")]
    OpenAi,
    #[serde(rename = "gemini")]
    Gemini,
    #[serde(rename = "deepseek")]
    DeepSeek,
    #[serde(rename = "qwen")]
    Qwen,
    #[serde(rename = "ollama")]
    Ollama,
    #[serde(rename = "custom")]
    Custom,
    // Legacy aliases for backward compat with old config files
    #[serde(rename = "anthropic", alias = "anthropic")]
    Anthropic,
    #[serde(rename = "zhipu", alias = "zhipu")]
    Zhipu,
    #[serde(rename = "baichuan", alias = "baichuan")]
    Baichuan,
}

impl Default for AiProviderKind {
    fn default() -> Self {
        Self::OpenAi
    }
}

impl std::fmt::Display for AiProviderKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Claude => write!(f, "claude"),
            Self::OpenAi => write!(f, "openai"),
            Self::Gemini => write!(f, "gemini"),
            Self::DeepSeek => write!(f, "deepseek"),
            Self::Qwen => write!(f, "qwen"),
            Self::Ollama => write!(f, "ollama"),
            Self::Custom => write!(f, "custom"),
            Self::Anthropic => write!(f, "claude"),
            Self::Zhipu => write!(f, "openai"),
            Self::Baichuan => write!(f, "openai"),
        }
    }
}

fn default_local_endpoint() -> String {
    "http://localhost:11434/v1".to_string()
}

pub fn default_system_prompt() -> String {
    "你是 Dshell 的 AI 运维助手，专门帮助用户进行终端操作和系统运维。

## 核心能力
- 分析终端输出，诊断问题
- 建议和执行 shell 命令
- 解释系统状态和错误信息
- 提供运维最佳实践

## 工作方式
- 你会收到当前终端的上下文信息（工作目录、最近输出、命令历史）
- 根据上下文给出精准建议
- 需要执行命令时，使用 run_command 工具
- 建议命令时，使用 suggest_command 工具并附上说明

## 回复规范
- 使用中文回复
- 简洁明了，避免冗余
- 命令代码用反引号包裹
- 危险操作（删除、重启等）要明确警告
- 优先使用安全的命令组合".to_string()
}

fn default_max_tokens() -> u32 {
    4096
}

fn default_thinking_enabled() -> bool {
    true
}

/// A single dangerous-command rule.
/// `locked` rules cannot be unchecked by the user (e.g. `rm`, `mkfs`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DangerousCommandRule {
    /// Substring pattern matched case-insensitively against the command.
    pub pattern: String,
    /// Human-readable label shown in settings.
    pub label: String,
    /// If true the rule is always enabled and cannot be toggled off.
    pub locked: bool,
    /// If true the rule is active.
    pub enabled: bool,
}

/// Returns the built-in default dangerous-command rules.
/// Locked rules are always enabled and cover truly destructive operations.
pub fn default_dangerous_commands() -> Vec<DangerousCommandRule> {
    vec![
        // --- Locked (cannot be unchecked) ---
        DangerousCommandRule { pattern: "rm ".into(), label: "删除文件/目录 (rm)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "rm\t".into(), label: "删除文件/目录 (rm)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "mkfs".into(), label: "格式化文件系统 (mkfs)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "dd if=".into(), label: "磁盘镜像写入 (dd)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "> /dev/sd".into(), label: "直接写入磁盘设备".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: ":(){:|:&};:".into(), label: "Fork 炸弹".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "shutdown".into(), label: "关机 (shutdown)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "reboot".into(), label: "重启 (reboot)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "halt".into(), label: "停机 (halt)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "fdisk".into(), label: "磁盘分区 (fdisk)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "parted".into(), label: "磁盘分区 (parted)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "wipe".into(), label: "擦除磁盘数据 (wipe)".into(), locked: true, enabled: true },
        DangerousCommandRule { pattern: "shred".into(), label: "安全擦除文件 (shred)".into(), locked: true, enabled: true },
        // --- Unlocked (user can toggle) ---
        DangerousCommandRule { pattern: "rmdir".into(), label: "删除空目录 (rmdir)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "init 0".into(), label: "关机 (init 0)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "init 6".into(), label: "重启 (init 6)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "chmod -r 777 /".into(), label: "递归修改根目录权限".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "chown -r".into(), label: "递归修改文件属主".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "kill -9".into(), label: "强制杀死进程 (kill -9)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "pkill".into(), label: "批量杀进程 (pkill)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "killall".into(), label: "杀死所有同名进程 (killall)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "iptables -f".into(), label: "清空防火墙规则 (iptables -F)".into(), locked: false, enabled: true },
        DangerousCommandRule { pattern: "> /dev/null".into(), label: "重定向到 /dev/null".into(), locked: false, enabled: false },
    ]
}

/// 一个具名模型档案：可并存多个提供商/端点/Key，
/// 切换档案时写回 AiConfig 的兼容字段（provider/endpoint/model/api_key）后重建 provider。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProfile {
    pub id: String,
    /// 设置页与聊天切换下拉中显示的名称
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub provider: AiProviderKind,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    /// 模型上下文窗口（tokens）。0 = 使用内置默认预算
    #[serde(default)]
    pub context_window: u32,
}

impl AiProfile {
    pub fn is_local(&self) -> bool {
        self.provider == AiProviderKind::Ollama
    }
}

/// AI 功能全局配置，持久化到 sessions.json。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfig {
    #[serde(default)]
    pub provider: AiProviderKind,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_local_endpoint")]
    pub local_endpoint: String,
    #[serde(default)]
    pub local_model: String,
    /// 模型档案列表；为空时由旧版单模型字段迁移生成
    #[serde(default)]
    pub profiles: Vec<AiProfile>,
    /// 当前激活档案 id
    #[serde(default)]
    pub active_profile_id: String,
    #[serde(default = "default_system_prompt")]
    pub system_prompt: String,
    #[serde(default)]
    pub temperature: f32,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default = "default_thinking_enabled")]
    pub thinking_enabled: bool,
    /// User-configurable dangerous-command rules.
    #[serde(default = "default_dangerous_commands")]
    pub dangerous_commands: Vec<DangerousCommandRule>,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: AiProviderKind::default(),
            endpoint: String::default(),
            model: String::default(),
            api_key: String::default(),
            local_endpoint: default_local_endpoint(),
            local_model: String::default(),
            profiles: Vec::new(),
            active_profile_id: String::default(),
            system_prompt: default_system_prompt(),
            temperature: 0.7,
            max_tokens: default_max_tokens(),
            thinking_enabled: default_thinking_enabled(),
            dangerous_commands: default_dangerous_commands(),
        }
    }
}

impl AiConfig {
    /// 保证旧配置可用：profiles 为空且存在旧单模型字段时迁移为一个档案；
    /// 完全无配置时保持空列表（用户删光了所有模型）；active id 失效时回退第一个。
    pub fn ensure_profiles(&mut self) {
        let has_legacy = !self.endpoint.is_empty()
            || !self.model.is_empty()
            || !self.api_key.is_empty()
            || !self.local_model.is_empty();
        if self.profiles.is_empty() && has_legacy {
            let is_local = self.provider == AiProviderKind::Ollama;
            let endpoint = if is_local { self.local_endpoint.clone() } else { self.endpoint.clone() };
            let model = if is_local { self.local_model.clone() } else { self.model.clone() };
            let label = if !model.is_empty() { model.clone() } else { self.provider.to_string() };
            self.profiles.push(AiProfile {
                id: "legacy".to_string(),
                label,
                provider: self.provider,
                endpoint,
                model,
                api_key: std::mem::take(&mut self.api_key),
                context_window: 0,
            });
        }
        if self.profiles.is_empty() {
            self.active_profile_id.clear();
            return;
        }
        if self.active_profile_id.is_empty()
            || !self.profiles.iter().any(|p| p.id == self.active_profile_id)
        {
            self.active_profile_id = self.profiles[0].id.clone();
        }
    }

    /// 把激活档案的字段写回兼容字段（provider.rs / ai_chat 读取的就是这些字段）。
    /// Ollama 分支读 local_*，其余分支读 endpoint/model（endpoint 为空才回退 local）。
    pub fn apply_active_profile(&mut self) {
        let Some(p) = self.profiles.iter().find(|p| p.id == self.active_profile_id).cloned() else {
            return;
        };
        self.provider = p.provider;
        self.api_key = p.api_key.clone();
        if p.is_local() {
            self.endpoint = String::new();
            self.model = String::new();
            self.local_endpoint = if p.endpoint.is_empty() { default_local_endpoint() } else { p.endpoint };
            self.local_model = p.model;
        } else {
            self.endpoint = p.endpoint;
            self.model = p.model;
        }
    }
}

/// 所有 AI Provider 必须实现的接口。
#[async_trait::async_trait]
pub trait AiProvider: Send + Sync {    async fn chat_stream(
        &self,
        messages: &[AiMessage],
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>>;

    async fn chat_with_tools(
        &self,
        messages: &[AiMessage],
        _tools: &[AiToolDef],
        tx: mpsc::UnboundedSender<AiStreamEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send>> {
        self.chat_stream(messages, tx).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_config_migrates_to_profile_and_back() {
        // 旧版 OpenAI 单模型配置 → 迁移生成档案，api_key 移入档案
        let mut cfg = AiConfig {
            endpoint: "https://x/v1".into(),
            model: "gpt-4o".into(),
            api_key: "sk-1".into(),
            ..Default::default()
        };
        cfg.ensure_profiles();
        assert_eq!(cfg.profiles.len(), 1);
        assert_eq!(cfg.active_profile_id, "legacy");
        assert_eq!(cfg.profiles[0].api_key, "sk-1");
        cfg.api_key.clear();
        cfg.apply_active_profile();
        assert_eq!(cfg.endpoint, "https://x/v1");
        assert_eq!(cfg.model, "gpt-4o");
        assert_eq!(cfg.api_key, "sk-1");

        // 新增 Ollama 档案并激活：写 local_* 并清空云端字段（Ollama 分支优先读 endpoint）
        cfg.profiles.push(AiProfile {
            id: "local".into(),
            label: "O".into(),
            provider: AiProviderKind::Ollama,
            endpoint: String::new(),
            model: "qwen2.5:7b".into(),
            api_key: String::new(),
            context_window: 0,
        });
        cfg.active_profile_id = "local".into();
        cfg.apply_active_profile();
        assert!(cfg.endpoint.is_empty() && cfg.model.is_empty());
        assert_eq!(cfg.local_endpoint, "http://localhost:11434/v1");
        assert_eq!(cfg.local_model, "qwen2.5:7b");

        // active id 失效时回退第一个档案
        cfg.active_profile_id = "gone".into();
        cfg.ensure_profiles();
        assert_eq!(cfg.active_profile_id, "legacy");

        // 完全无配置：保持空列表（用户删光所有模型的场景）
        let mut empty = AiConfig::default();
        empty.ensure_profiles();
        assert!(empty.profiles.is_empty());
        assert!(empty.active_profile_id.is_empty());
    }
}
