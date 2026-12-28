//! Session / application configuration.
//!
//! Ported from the original Dshell project, adapted for Tauri.
//! Passwords are encrypted with ChaCha20-Poly1305 at rest.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit},
    ChaCha20Poly1305,
};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroize;

/// A secret string whose heap buffer is zeroed when dropped.
#[derive(Clone, Default)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Self {
        Secret(s.into())
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_empty() { "Secret(\"\")" } else { "Secret(***)" })
    }
}

impl Serialize for Secret {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Secret {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Secret(String::deserialize(d)?))
    }
}

/// Which transport a session uses.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    #[default]
    Ssh,
    Serial,
    Telnet,
    Sftp,
}

impl SessionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionKind::Ssh => "ssh",
            SessionKind::Serial => "serial",
            SessionKind::Telnet => "telnet",
            SessionKind::Sftp => "sftp",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "serial" => SessionKind::Serial,
            "telnet" => SessionKind::Telnet,
            "sftp" => SessionKind::Sftp,
            // Backward compat: old configs with "ftp" now map to Sftp (SSH-based)
            "ftp" => SessionKind::Sftp,
            _ => SessionKind::Ssh,
        }
    }
}

fn default_baud() -> u32 {
    115_200
}
fn default_data_bits() -> u8 {
    8
}
fn default_stop_bits() -> u8 {
    1
}
fn default_parity() -> String {
    "none".to_string()
}
fn default_flow() -> String {
    "none".to_string()
}

/// How a session authenticates.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    Password,
    Key,
}

impl AuthMethod {
    pub fn as_str(&self) -> &'static str {
        match self {
            AuthMethod::Password => "password",
            AuthMethod::Key => "key",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "key" => AuthMethod::Key,
            _ => AuthMethod::Password,
        }
    }
}

/// One SSH tunnel. `kind` is "local" (-L), "remote" (-R) or "dynamic" (-D).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PortForward {
    pub kind: String,
    #[serde(default)]
    pub bind_addr: String,
    pub bind_port: u16,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub host_port: u16,
}

/// A single saved SSH target.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub password: Secret,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub proxy: String,
    #[serde(default)]
    pub last_used: Option<String>,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub kind: SessionKind,
    #[serde(default)]
    pub serial_port: String,
    #[serde(default = "default_baud")]
    pub baud_rate: u32,
    #[serde(default = "default_data_bits")]
    pub data_bits: u8,
    #[serde(default = "default_stop_bits")]
    pub stop_bits: u8,
    #[serde(default = "default_parity")]
    pub parity: String,
    #[serde(default = "default_flow")]
    pub flow_control: String,
    #[serde(default)]
    pub forwards: Vec<PortForward>,
    #[serde(default)]
    pub jumphost: String, // 跳板机会话 ID
    #[serde(default)]
    pub sudo_password: Secret,
    /// 是否为收藏（常用）连接：欢迎页置顶显示
    #[serde(default)]
    pub favorite: bool,
    /// 连接成功后自动切换到的首页路径（终端 cd + SFTP 列目录）。
    /// 为空时使用服务器默认 home 目录。
    #[serde(default)]
    pub home_path: String,
}

impl Session {
    pub fn new_empty() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
            host: String::new(),
            port: 22,
            user: "root".into(),
            auth: AuthMethod::Password,
            password: Secret::default(),
            private_key_path: String::new(),
            proxy: String::new(),
            last_used: None,
            group: String::new(),
            kind: SessionKind::Ssh,
            serial_port: String::new(),
            baud_rate: default_baud(),
            data_bits: default_data_bits(),
            stop_bits: default_stop_bits(),
            parity: default_parity(),
            flow_control: default_flow(),
            forwards: Vec::new(),
            jumphost: String::new(),
            sudo_password: Secret::default(),
            favorite: false,
            home_path: String::new(),
        }
    }
}

/// On-disk layout.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConfigFile {
    #[serde(default)]
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub download_dir: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub theme: String,
    #[serde(default)]
    pub font_family: String,
    #[serde(default)]
    pub font_size: u32,
    #[serde(default)]
    pub quick_commands: Vec<QuickCommand>,
    /// AI configuration stored as a JSON string.
    #[serde(default)]
    pub ai_config: Option<String>,
    // --- Interface settings ---
    /// "compact" | "normal" | "loose"
    #[serde(default = "default_line_density")]
    pub line_density: String,
    #[serde(default = "default_true")]
    pub sftp_follow_cd: bool,
    /// Inject `alias ll='ls -lh --time-style=long-iso'` after SSH connect
    /// to make `ll` output easier to read (human sizes, ISO timestamps).
    #[serde(default = "default_true")]
    pub ll_alias: bool,
    #[serde(default)]
    pub collapse_sidebar_default: bool,
    #[serde(default)]
    pub collapse_sftp_default: bool,
    /// Show bottom status bar
    #[serde(default = "default_true")]
    pub show_bottom_bar: bool,
    #[serde(default)]
    pub download_always_ask: bool,
    /// Known group names (persisted across restarts).
    #[serde(default)]
    pub known_groups: Vec<String>,
    /// Feature toggles — default all off.
    #[serde(default)]
    pub feature_docker: bool,
    #[serde(default)]
    pub feature_mysql: bool,
    #[serde(default)]
    pub feature_redis: bool,
    #[serde(default)]
    pub feature_pg: bool,
    /// "win" | "mac" — title bar style
    #[serde(default = "default_title_bar_style")]
    pub title_bar_style: String,
    /// Terminal color scheme: "default" | "green" | "amber" | "blue" | "warm" | "orange"
    #[serde(default = "default_term_color_scheme")]
    pub term_color_scheme: String,
    /// SFTP 面板位置："bottom"（终端下方）| "right"（终端右侧）
    #[serde(default = "default_sftp_layout")]
    pub sftp_layout: String,
    /// 上传时是否显示选择弹框（常用路径 + 系统浏览）
    #[serde(default)]
    pub upload_picker_enabled: bool,
    /// 终端文字渲染引擎："dom"（系统原生文字渲染，缩放下更锐利，默认）| "auto"（WebGL/GPU 加速）
    #[serde(default = "default_term_renderer")]
    pub term_renderer: String,
    // --- MCP server（供外部 AI Agent 通过本机 Streamable HTTP 调用会话能力）---
    #[serde(default)]
    pub mcp_enabled: bool,
    #[serde(default = "default_mcp_port")]
    pub mcp_port: u16,
    /// MCP Bearer token，落盘加密；首次启用时自动生成
    #[serde(default)]
    pub mcp_token: Secret,
}

fn default_mcp_port() -> u16 { 7331 }

fn default_sftp_layout() -> String { "bottom".to_string() }

fn default_term_color_scheme() -> String { "default".to_string() }

fn default_term_renderer() -> String { "dom".to_string() }

fn default_title_bar_style() -> String { "win".to_string() }

fn default_line_density() -> String { "normal".to_string() }
fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct QuickCommand {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// 绑定的服务器（保存的连接配置 id）；None = 全局通用，所有终端可见
    #[serde(default)]
    pub session_id: Option<String>,
}

/// Manages the config file on disk with password encryption.
pub struct ConfigStore {
    file_path: PathBuf,
    data: ConfigFile,
    cipher_key: [u8; 32],
}

impl ConfigStore {
    /// Load (or create) the config store from the platform config dir.
    pub fn load() -> Result<Self> {
        let config_dir = crate::appdir::app_data_dir();
        tracing::info!("Config directory: {:?}", config_dir);

        fs::create_dir_all(&config_dir).ok();

        // Use a separate subdirectory for the encryption key (defense in depth).
        let key_dir = config_dir.join(".keys");
        fs::create_dir_all(&key_dir).ok();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&key_dir, std::fs::Permissions::from_mode(0o700));
        }

        let file_path = config_dir.join("sessions.json");
        let key_path = key_dir.join("secret.key");
        let old_key_path = config_dir.join("secret.key");

        // Migrate existing key from old location to .keys/ subdirectory
        if !key_path.exists() && old_key_path.exists() {
            let _ = fs::copy(&old_key_path, &key_path);
        }

        let cipher_key = Self::load_or_create_key(&key_path)?;

        let data = if file_path.exists() {
            let raw = fs::read_to_string(&file_path).context("Failed to read sessions.json")?;
            match serde_json::from_str::<ConfigFile>(&raw) {
                Ok(mut cfg) => {
                    // Decrypt any encrypted passwords
                    for s in &mut cfg.sessions {
                        if !s.password.is_empty() {
                            let plain = Self::try_decrypt(s.password.as_str(), &cipher_key);
                            s.password = Secret::new(plain);
                        }
                        if !s.sudo_password.is_empty() {
                            let plain = Self::try_decrypt(s.sudo_password.as_str(), &cipher_key);
                            s.sudo_password = Secret::new(plain);
                        }
                    }
                    // Decrypt AI API key（旧单字段 + 各模型档案的 key）
                    if let Some(ref ai_json) = cfg.ai_config {
                        if let Ok(mut ai_cfg) = serde_json::from_str::<crate::ai::AiConfig>(ai_json) {
                            if !ai_cfg.api_key.is_empty() {
                                ai_cfg.api_key = Self::try_decrypt(&ai_cfg.api_key, &cipher_key);
                            }
                            for p in &mut ai_cfg.profiles {
                                if !p.api_key.is_empty() {
                                    p.api_key = Self::try_decrypt(&p.api_key, &cipher_key);
                                }
                            }
                            if let Ok(plain_json) = serde_json::to_string(&ai_cfg) {
                                cfg.ai_config = Some(plain_json);
                            }
                        }
                    }
                    // Decrypt MCP token
                    if !cfg.mcp_token.is_empty() {
                        let plain = Self::try_decrypt(cfg.mcp_token.as_str(), &cipher_key);
                        cfg.mcp_token = Secret::new(plain);
                    }
                    cfg
                }
                Err(_) => {
                    tracing::warn!("Corrupt sessions.json, starting fresh");
                    ConfigFile::default()
                }
            }
        } else {
            ConfigFile::default()
        };

        Ok(Self {
            file_path,
            data,
            cipher_key,
        })
    }

    pub fn data(&self) -> &ConfigFile {
        &self.data
    }

    pub fn data_mut(&mut self) -> &mut ConfigFile {
        &mut self.data
    }

    pub fn sessions(&self) -> &[Session] {
        &self.data.sessions
    }

    /// Save the config to disk, encrypting passwords.
    pub fn save(&mut self) -> Result<()> {
        // Encrypt passwords before serializing
        let mut to_save = self.data.clone();
        for s in &mut to_save.sessions {
            if !s.password.is_empty() {
                let enc = Self::encrypt(s.password.as_str(), &self.cipher_key);
                s.password = Secret::new(enc);
            }
            if !s.sudo_password.is_empty() {
                let enc = Self::encrypt(s.sudo_password.as_str(), &self.cipher_key);
                s.sudo_password = Secret::new(enc);
            }
        }
        // Encrypt AI API key（旧单字段 + 各模型档案的 key）
        if let Some(ref ai_json) = to_save.ai_config {
            if let Ok(mut ai_cfg) = serde_json::from_str::<crate::ai::AiConfig>(ai_json) {
                if !ai_cfg.api_key.is_empty() {
                    ai_cfg.api_key = Self::encrypt(&ai_cfg.api_key, &self.cipher_key);
                }
                for p in &mut ai_cfg.profiles {
                    if !p.api_key.is_empty() {
                        p.api_key = Self::encrypt(&p.api_key, &self.cipher_key);
                    }
                }
                if let Ok(enc_json) = serde_json::to_string(&ai_cfg) {
                    to_save.ai_config = Some(enc_json);
                }
            }
        }
        // Encrypt MCP token
        if !to_save.mcp_token.is_empty() {
            let enc = Self::encrypt(to_save.mcp_token.as_str(), &self.cipher_key);
            to_save.mcp_token = Secret::new(enc);
        }

        let json = serde_json::to_string_pretty(&to_save)?;
        fs::write(&self.file_path, json).context("Failed to write sessions.json")?;
        Ok(())
    }

    pub fn add_session(&mut self, session: Session) {
        self.data.sessions.push(session);
    }

    pub fn update_session(&mut self, id: &str, session: Session) {
        if let Some(existing) = self.data.sessions.iter_mut().find(|s| s.id == id) {
            *existing = session;
        }
    }

    pub fn delete_session(&mut self, id: &str) {
        self.data.sessions.retain(|s| s.id != id);
    }

    // --- Password encryption -------------------------------------------------

    fn load_or_create_key(key_path: &Path) -> Result<[u8; 32]> {
        if key_path.exists() {
            let raw = fs::read(key_path)?;
            if raw.len() == 32 {
                let mut key = [0u8; 32];
                key.copy_from_slice(&raw);
                return Ok(key);
            }
        }
        // Generate new key
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        fs::write(key_path, key)?;
        Ok(key)
    }

    fn encrypt(plaintext: &str, key: &[u8; 32]) -> String {
        let cipher = ChaCha20Poly1305::new(key.into());
        let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
        match cipher.encrypt(&nonce, plaintext.as_bytes()) {
            Ok(ciphertext) => {
                let mut combined = nonce.to_vec();
                combined.extend_from_slice(&ciphertext);
                format!("enc:v1:{}", URL_SAFE_NO_PAD.encode(&combined))
            }
            Err(_) => String::new(),
        }
    }

    fn try_decrypt(stored: &str, key: &[u8; 32]) -> String {
        if let Some(rest) = stored.strip_prefix("enc:v1:") {
            if let Ok(combined) = URL_SAFE_NO_PAD.decode(rest) {
                if combined.len() >= 12 {
                    let cipher = ChaCha20Poly1305::new(key.into());
                    let nonce = &combined[..12];
                    let ciphertext = &combined[12..];
                    if let Ok(plaintext) = cipher.decrypt(nonce.into(), ciphertext) {
                        return String::from_utf8_lossy(&plaintext).into_owned();
                    }
                }
            }
        }
        // Legacy plaintext password
        stored.to_string()
    }
}

impl Drop for ConfigStore {
    fn drop(&mut self) {
        self.cipher_key.zeroize();
    }
}
