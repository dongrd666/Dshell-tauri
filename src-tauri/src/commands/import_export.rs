//! 连接导入/导出命令。
//!
//! 导出：生成 `.dshell.json`（可选择是否包含已加密的密码字段）。
//! 导入：支持 Dshell 自身格式、OpenSSH config、Xshell (.xsh)、SecureCRT (.ini)。
//! 解析与提交分离：前端先拿到解析结果做预览/勾选，再调用提交命令写入配置。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::config::{AuthMethod, Secret, Session, SessionKind};
use crate::ssh_config;
use crate::state::AppState;

/// 单个导入文件的解析结果。
#[derive(Debug, Clone, Serialize)]
pub struct ParsedImportFile {
    /// 文件路径
    pub path: String,
    /// 识别出的格式：dshell / ssh-config / xshell / securecrt
    pub format: String,
    /// 解析失败时的错误信息（成功为空）
    pub error: String,
    /// 解析出的会话（已填充 group，id 为临时值，提交时统一处理）
    pub sessions: Vec<Session>,
}

/// 导出文件结构（仅含会话，不含应用设置）。
#[derive(Debug, Serialize, Deserialize)]
struct ExportFile {
    /// 格式版本，便于未来扩展
    version: u32,
    app: String,
    sessions: Vec<Session>,
}

/// 导入提交结果统计。
#[derive(Debug, Clone, Serialize)]
pub struct ImportCommitResult {
    pub added: usize,
    pub replaced: usize,
    pub renamed: usize,
    pub skipped: usize,
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/// 导出指定会话到 `.dshell.json`。
/// `include_secrets=false` 时密码/sudo 密码置空（可安全分享）；
/// 为 true 时导出明文密码（跨机器可导入，前端需提示用户妥善保管文件）。
#[tauri::command]
pub async fn export_sessions_v2(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    session_ids: Vec<String>,
    include_secrets: bool,
) -> Result<String, String> {
    use tauri_plugin_dialog::DialogExt;

    let path = app
        .dialog()
        .file()
        .set_title("导出连接")
        .add_filter("Dshell 连接文件", &["json"])
        .set_file_name("dshell-sessions.json")
        .blocking_save_file();
    let path = path.ok_or("未选择导出路径")?.to_string().replace("file://", "");

    let config = state.config.lock().await;
    let mut sessions: Vec<Session> = config
        .sessions()
        .iter()
        .filter(|s| session_ids.is_empty() || session_ids.contains(&s.id))
        .cloned()
        .collect();
    if sessions.is_empty() {
        return Err("没有可导出的连接".into());
    }
    // 按名称排序，导出文件更稳定可读
    sessions.sort_by(|a, b| a.name.cmp(&b.name));
    if !include_secrets {
        for s in sessions.iter_mut() {
            s.password = Secret::default();
            s.sudo_password = Secret::default();
        }
    }

    let file = ExportFile {
        version: 1,
        app: "dshell".into(),
        sessions,
    };
    let json = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path)
}

// ---------------------------------------------------------------------------
// 导入：解析
// ---------------------------------------------------------------------------

/// 解析用户选择的导入路径（文件或目录）。
/// 目录会递归扫描其中的 .xsh / .ini / .json / config 文件，
/// 并以相对子目录作为会话分组。
#[tauri::command]
pub async fn parse_import_paths(paths: Vec<String>) -> Result<Vec<ParsedImportFile>, String> {
    let home = directories::UserDirs::new()
        .map(|u| u.home_dir().to_path_buf())
        .unwrap_or_default();
    let mut results = Vec::new();
    for p in paths {
        let path = PathBuf::from(&p);
        if path.is_dir() {
            // 目录：递归收集受支持的文件
            let mut files = Vec::new();
            collect_files(&path, &path, &mut files);
            for (rel, file) in files {
                let group = rel
                    .parent()
                    .map(|d| d.to_string_lossy().replace('\\', "/"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_default();
                results.push(parse_single_file(&file, &group, &home));
            }
        } else if path.is_file() {
            results.push(parse_single_file(&path, "", &home));
        } else {
            results.push(ParsedImportFile {
                path: p.clone(),
                format: String::new(),
                error: "文件不存在".into(),
                sessions: Vec::new(),
            });
        }
    }
    Ok(results)
}

/// 递归收集目录下受支持的导入文件（返回 相对路径+绝对路径）。
/// SecureCRT 的 `__FolderData__.ini` 是文件夹占位文件，跳过。
fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(PathBuf, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out);
        } else {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if name == "__FolderData__.ini" {
                continue;
            }
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            // config / conf 无扩展名的 OpenSSH 配置也接受
            let stem = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            let supported = matches!(ext.as_str(), "xsh" | "ini" | "json" | "conf" | "cfg")
                || (ext.is_empty() && stem == "config");
            if supported {
                if let Ok(rel) = path.strip_prefix(root) {
                    out.push((rel.to_path_buf(), path.clone()));
                }
            }
        }
    }
}

/// 解析单个文件：格式探测 + 解析。
fn parse_single_file(path: &Path, group: &str, home: &Path) -> ParsedImportFile {
    let display = path.to_string_lossy().to_string();
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => {
            return ParsedImportFile {
                path: display,
                format: String::new(),
                error: format!("读取失败: {e}"),
                sessions: Vec::new(),
            }
        }
    };
    // 优先按扩展名判断，再按内容嗅探
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    let (format, sessions) = if ext == "xsh" {
        parse_xshell(&content, &stem, group)
    } else if ext == "ini" && content.contains("S:\"Hostname\"=") {
        parse_securecrt(&content, &stem, group)
    } else if ext == "json" || looks_like_dshell_json(&content) {
        parse_dshell(&content, group)
    } else if looks_like_ssh_config(&content) {
        parse_ssh_config_content(&content, home, group)
    } else {
        return ParsedImportFile {
            path: display,
            format: String::new(),
            error: "无法识别的文件格式".into(),
            sessions: Vec::new(),
        };
    };

    ParsedImportFile {
        path: display,
        format: format.to_string(),
        error: String::new(),
        sessions,
    }
}

/// 内容嗅探：是否为 Dshell 导出 JSON。
fn looks_like_dshell_json(content: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(content) else {
        return false;
    };
    v.get("sessions").and_then(|s| s.as_array()).is_some()
}

/// 内容嗅探：是否为 OpenSSH config（含 Host 段与常见指令）。
fn looks_like_ssh_config(content: &str) -> bool {
    let mut has_host = false;
    let mut has_directive = false;
    for line in content.lines() {
        let l = line.trim().to_ascii_lowercase();
        if l.starts_with("host ") {
            has_host = true;
        }
        if l.starts_with("hostname ") || l.starts_with("user ") || l.starts_with("port ") {
            has_directive = true;
        }
    }
    has_host && has_directive
}

/// 解析 Dshell 导出文件（新版 ExportFile 或旧版完整 ConfigFile 均兼容）。
fn parse_dshell(content: &str, group: &str) -> (&'static str, Vec<Session>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(content) else {
        return ("dshell", Vec::new());
    };
    let Some(arr) = v.get("sessions").and_then(|s| s.as_array()) else {
        return ("dshell", Vec::new());
    };
    let mut sessions = Vec::new();
    for item in arr {
        if let Ok(mut s) = serde_json::from_value::<Session>(item.clone()) {
            if s.group.is_empty() && !group.is_empty() {
                s.group = group.to_string();
            }
            sessions.push(s);
        }
    }
    ("dshell", sessions)
}

/// 解析 OpenSSH config 内容（复用现有解析器）。
fn parse_ssh_config_content(content: &str, home: &Path, group: &str) -> (&'static str, Vec<Session>) {
    let hosts = ssh_config::parse_str(content, home);
    let sessions = hosts
        .into_iter()
        .map(|h| {
            let auth = if h.identity_file.is_empty() {
                AuthMethod::Password
            } else {
                AuthMethod::Key
            };
            let mut s = Session::new_empty();
            s.name = h.alias.clone();
            s.host = h.hostname.clone();
            s.port = h.port;
            s.user = if h.user.is_empty() { "root".into() } else { h.user };
            s.auth = auth;
            s.private_key_path = h.identity_file.clone();
            s.group = group.to_string();
            s
        })
        .collect();
    ("ssh-config", sessions)
}

/// 解析 Xshell `.xsh`（INI 格式）。
/// 密码为 Xshell 专有加密，不尝试解密，导入后为空（连接时输入）。
fn parse_xshell(content: &str, stem: &str, group: &str) -> (&'static str, Vec<Session>) {
    let kv = parse_ini_flat(content);
    let get = |k: &str| kv.get(&k.to_ascii_lowercase()).cloned().unwrap_or_default();

    let host = get("Host");
    if host.is_empty() {
        return ("xshell", Vec::new());
    }
    let port: u16 = get("Port").parse().unwrap_or(22);
    let user = {
        let u = get("UserName");
        if u.is_empty() { "root".to_string() } else { u }
    };
    let protocol = get("Protocol").to_ascii_uppercase();
    // 仅支持 SSH / TELNET，串口等其他协议跳过
    if !protocol.is_empty() && protocol != "SSH" && protocol != "TELNET" {
        return ("xshell", Vec::new());
    }
    let kind = if protocol == "TELNET" {
        SessionKind::Telnet
    } else {
        SessionKind::Ssh
    };
    // Xshell 的 UserKey 是其密钥管理器中的名称而非文件路径，无法映射，
    // 统一按密码认证导入（密码为空，连接时输入）
    let mut s = Session::new_empty();
    s.name = stem.to_string();
    s.host = host;
    s.port = port;
    s.user = user;
    s.auth = AuthMethod::Password;
    s.group = group.to_string();
    s.kind = kind;
    ("xshell", vec![s])
}

/// 解析 SecureCRT `.ini` 会话文件。
/// 字符串项形如 `S:"Hostname"=value`，DWORD 项形如 `D:"[SSH2] Port"=十六进制`。
fn parse_securecrt(content: &str, stem: &str, group: &str) -> (&'static str, Vec<Session>) {
    let mut hostname = String::new();
    let mut username = String::new();
    let mut port_hex: Option<String> = None;
    let mut protocol = String::new();

    for line in content.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("S:\"Hostname\"=") {
            hostname = v.to_string();
        } else if let Some(v) = line.strip_prefix("S:\"Username\"=") {
            username = v.to_string();
        } else if let Some(v) = line.strip_prefix("D:\"[SSH2] Port\"=") {
            port_hex = Some(v.to_string());
        } else if let Some(v) = line.strip_prefix("S:\"Protocol Name\"=") {
            protocol = v.to_string();
        }
    }
    if hostname.is_empty() {
        return ("securecrt", Vec::new());
    }
    let protocol = protocol.to_ascii_uppercase();
    if !protocol.is_empty() && protocol != "SSH2" && protocol != "SSH1" && protocol != "TELNET" {
        return ("securecrt", Vec::new());
    }
    let kind = if protocol == "TELNET" {
        SessionKind::Telnet
    } else {
        SessionKind::Ssh
    };
    // 端口是十六进制 DWORD（如 00000016 = 22）
    let port = port_hex
        .and_then(|h| u32::from_str_radix(h.trim(), 16).ok())
        .map(|p| p as u16)
        .unwrap_or(22);

    let mut s = Session::new_empty();
    s.name = stem.to_string();
    s.host = hostname;
    s.port = port;
    s.user = if username.is_empty() { "root".to_string() } else { username };
    s.auth = AuthMethod::Password;
    s.group = group.to_string();
    s.kind = kind;
    ("securecrt", vec![s])
}

/// 极简 INI 扁平化：忽略节名，key=value 收集为大小写不敏感的 map（后值覆盖前值）。
fn parse_ini_flat(content: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('[') || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    map
}

// ---------------------------------------------------------------------------
// 导入：提交
// ---------------------------------------------------------------------------

/// 提交导入：由前端传入预览后勾选的会话列表。
/// - `conflict`: 冲突（host+port+user+kind 相同）处理策略 skip / rename / overwrite
/// - `group_prefix`: 非空时作为分组前缀（如 "导入/Xshell"）
#[tauri::command]
pub async fn import_sessions_parsed(
    state: State<'_, Arc<AppState>>,
    sessions: Vec<Session>,
    conflict: String,
    group_prefix: String,
) -> Result<ImportCommitResult, String> {
    let mut config = state.config.lock().await;

    // 冲突判定键：主机+端口+用户+类型
    let conflict_key = |s: &Session| format!("{}|{}|{}|{}", s.host, s.port, s.user, s.kind.as_str());
    let existing: Vec<(String, String)> = config
        .sessions()
        .iter()
        .map(|s| (s.id.clone(), conflict_key(s)))
        .collect();
    let existing_ids: Vec<String> = config.sessions().iter().map(|s| s.id.clone()).collect();

    let mut result = ImportCommitResult {
        added: 0,
        replaced: 0,
        renamed: 0,
        skipped: 0,
    };
    let mut new_groups: Vec<String> = Vec::new();
    // 第一遍：逐条处理
    let mut pending: Vec<Session> = Vec::new();
    for mut s in sessions {
        // 分组前缀
        if !group_prefix.is_empty() {
            s.group = if s.group.is_empty() {
                group_prefix.clone()
            } else {
                format!("{}/{}", group_prefix, s.group)
            };
        }
        if !s.group.is_empty() && !new_groups.contains(&s.group) {
            new_groups.push(s.group.clone());
        }
        // 名称兜底
        if s.name.is_empty() {
            s.name = s.host.clone();
        }

        let key = conflict_key(&s);
        match existing.iter().find(|(_, k)| *k == key) {
            Some((existing_id, _)) if conflict == "overwrite" => {
                // 覆盖：保留原会话 id，更新其字段（保持跳板机等引用有效）
                let mut replaced = s.clone();
                replaced.id = existing_id.clone();
                config.update_session(existing_id, replaced);
                result.replaced += 1;
            }
            Some(_) if conflict == "skip" => {
                result.skipped += 1;
            }
            Some(_) => {
                // rename：追加序号后缀
                let base = s.name.clone();
                let mut n = 2;
                while config
                    .sessions()
                    .iter()
                    .any(|e| e.host == s.host && e.name == format!("{base} ({n})"))
                {
                    n += 1;
                }
                s.name = format!("{base} ({n})");
                ensure_unique_id(&mut s, &existing_ids, &pending);
                pending.push(s);
                result.renamed += 1;
            }
            None => {
                // 无冲突：id 若与现存冲突则重新生成
                ensure_unique_id(&mut s, &existing_ids, &pending);
                pending.push(s);
                result.added += 1;
            }
        }
    }
    for s in pending {
        config.add_session(s);
    }

    // 第二遍：清理失效的跳板机引用（jumphost 指向的 id 不在导入后的会话集合中）
    let valid_ids: Vec<String> = config.sessions().iter().map(|s| s.id.clone()).collect();
    for s in config.data_mut().sessions.iter_mut() {
        if !s.jumphost.is_empty() && !valid_ids.contains(&s.jumphost) {
            s.jumphost = String::new();
        }
    }

    // 新分组并入已知分组列表
    let known = &mut config.data_mut().known_groups;
    for g in new_groups {
        if !known.contains(&g) {
            known.push(g);
        }
    }

    config.save().map_err(|e| e.to_string())?;
    Ok(result)
}

/// 保证新会话 id 不与现存/待加入会话冲突，冲突则重新生成 uuid。
fn ensure_unique_id(s: &mut Session, existing_ids: &[String], pending: &[Session]) {
    while existing_ids.contains(&s.id) || pending.iter().any(|p| p.id == s.id) {
        s.id = Uuid::new_v4().to_string();
    }
}
