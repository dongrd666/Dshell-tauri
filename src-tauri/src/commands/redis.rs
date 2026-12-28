//! Redis management commands — executes `redis-cli` on the remote server
//! via the existing SSH exec channel. GUI-oriented: scan keys, get value
//! by type, delete key, set value.

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::state::AppState;
use crate::commands::database::{build_sudo_cmd, exec_with_sudo_fallback};

// ---------------------------------------------------------------------------
//   Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct DockerRedisContainer {
    pub id: String,
    pub name: String,
    pub image: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RedisDetectResult {
    pub host_available: bool,
    pub docker_containers: Vec<DockerRedisContainer>,
}

/// One key entry from SCAN
#[derive(Debug, Clone, Serialize)]
pub struct RedisKeyEntry {
    pub key: String,
    pub key_type: String, // string, list, hash, set, zset, stream, none
    pub ttl: i64,          // -1 = no expiry, -2 = key doesn't exist
}

/// Value detail for a specific key
#[derive(Debug, Clone, Serialize)]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    pub ttl: i64,
    pub size: i64,         // LLEN / SCARD / ZCARD / HLEN / STRLEN
    pub value: String,    // formatted value (JSON or raw text)
    pub error: String,
}

// ---------------------------------------------------------------------------
//   detect_redis
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn detect_redis(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<RedisDetectResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let host_check = handle
        .exec_command("command -v redis-cli 2>/dev/null && redis-cli --version 2>/dev/null".to_string())
        .await
        .unwrap_or_default();
    let host_available = host_check.trim().len() > 0 && host_check.to_lowercase().contains("redis");

    // Auto-sudo retry for docker ps — handles both explicit "permission denied"
    // and empty output (when 2>/dev/null suppresses the error)
    let docker_ps_cmd = r#"docker ps --format '{{json .}}' 2>/dev/null || true"#;
    let mut docker_check = handle.exec_command(docker_ps_cmd.to_string()).await.unwrap_or_default();
    let need_sudo = docker_check.contains("permission denied") && docker_check.contains("docker.sock")
        || (docker_check.trim().is_empty() && {
            // Probe to check if it's a permission issue
            let probe = handle.exec_command("docker ps -q 2>&1 | head -1".to_string())
                .await
                .unwrap_or_default();
            probe.contains("permission denied") || probe.contains("docker.sock")
        });
    if need_sudo {
        docker_check = handle.exec_command(format!("sudo -n {}", docker_ps_cmd)).await.unwrap_or_default();
    }

    let mut docker_containers = Vec::new();
    for line in docker_check.lines() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        if let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) {
            let image = obj.get("Image").or_else(|| obj.get("image")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let img_lower = image.to_lowercase();
            let is_redis = img_lower.contains("redis")
                && !img_lower.contains("exporter")
                && !img_lower.contains("compass")
                && !img_lower.contains("commander");
            if !is_redis { continue; }
            let id = obj.get("ID").or_else(|| obj.get("Id")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = obj.get("Names").or_else(|| obj.get("names")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            docker_containers.push(DockerRedisContainer { id, name, image });
        }
    }

    Ok(RedisDetectResult { host_available, docker_containers })
}

// ---------------------------------------------------------------------------
//   Helpers — build redis-cli command
// ---------------------------------------------------------------------------

fn shell_escape(value: &str) -> String {
    value.replace('\'', "'\\''")
}

/// Build a redis-cli command string with connection params.
/// If `use_sudo` is true, wraps the entire command with sudo.
/// If `docker_container` is provided and non-empty, runs redis-cli inside the container.
fn build_redis_cmd(
    base_cmd: &str,
    host: &str,
    port: u16,
    password: &str,
    db_index: i32,
    docker_container: &Option<String>,
    cluster_mode: bool,
    _use_sudo: bool,
    _sudo_password: &str,
) -> String {
    // Treat empty string as None — avoids "docker exec '' redis-cli" errors
    let docker_container = docker_container.as_ref().filter(|s| !s.is_empty());
    let mut cmd = String::new();
    if let Some(container) = docker_container {
        cmd.push_str(&format!("docker exec '{}' redis-cli", shell_escape(container)));
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" {
            cmd.push_str(&format!(" -h '{}'", shell_escape(host)));
        }
        if port != 0 && port != 6379 {
            cmd.push_str(&format!(" -p {port}"));
        }
    } else {
        cmd.push_str(&format!("redis-cli -h '{}' -p {port}", shell_escape(host)));
    }
    if cluster_mode {
        cmd.push_str(" -c");
    }
    if !password.is_empty() {
        cmd.push_str(&format!(" -a '{}' --no-auth-warning", shell_escape(password)));
    }
    if db_index > 0 {
        cmd.push_str(&format!(" -n {db_index}"));
    }
    cmd.push_str(" --raw ");
    cmd.push_str(base_cmd);
    // Note: sudo wrapping is handled by the caller via exec_with_sudo_fallback
    cmd
}

/// Execute a redis-cli command with sudo-fallback logic.
/// If use_sudo is true but sudo fails (empty result or sudo error), retries without sudo.
async fn exec_redis(
    handle: &crate::session::SessionHandle,
    base_cmd: &str,
    use_sudo: bool,
    sudo_password: &str,
) -> String {
    let sudo_cmd = build_sudo_cmd(base_cmd, use_sudo, sudo_password);
    exec_with_sudo_fallback(handle, &sudo_cmd, base_cmd, use_sudo).await
}

// ---------------------------------------------------------------------------
//   test_redis_connection — test if Redis credentials work
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn test_redis_connection(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);

    // Step 1: Probe without password to check if Redis requires authentication
let probe_cmd = build_redis_cmd("'PING'", &host, port, "", db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let probe_raw = exec_redis(&handle, &probe_cmd, use_sudo, &sudo_password).await;
    let probe_trimmed = probe_raw.trim();

    // If PONG without password → Redis has no password set
    if probe_trimmed.contains("PONG") {
        // Redis doesn't require a password
        if !password.is_empty() {
            return Err("Redis 未设置密码，请清空密码后再连接".to_string());
        }
        return Ok(true);
    }

    // If NOAUTH → Redis requires a password
    if probe_trimmed.contains("NOAUTH") || probe_trimmed.contains("AUTH") {
        if password.is_empty() {
            return Err("Redis 需要密码，请填写密码后再连接".to_string());
        }
        // Step 2: Test with the provided password
let cmd_str = build_redis_cmd("'PING'", &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
        let trimmed = raw.trim();
        if trimmed.contains("PONG") {
            Ok(true)
        } else if trimmed.contains("WRONGPASS") || trimmed.contains("invalid") {
            Err("密码错误".to_string())
        } else {
            Err(trimmed.to_string())
        }
    } else {
        // Some other error (connection refused, etc.)
        Err(probe_trimmed.to_string())
    }
}

// ---------------------------------------------------------------------------
//   redis_scan_keys — scan keys with optional pattern
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_scan_keys(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    pattern: Option<String>,
) -> Result<Vec<RedisKeyEntry>, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);

    let pat = pattern.unwrap_or_default();
    let pat = if pat.is_empty() { "*".to_string() } else { pat };

    // Use --scan --pattern (without --count, which is unsupported in some redis-cli versions)
    let scan_cmd = format!("--scan --pattern '{}'", shell_escape(&pat));
let cmd_str = build_redis_cmd(&scan_cmd, &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;

    // 直接返回 key 列表，TYPE/TTL 在用户点击 key 时按需获取（大幅提升扫描速度）
    // 限制最多返回 10000 个键，防止超大 Redis 导致前端内存溢出
    let max_keys = 10000;
    let mut entries = Vec::new();
    for line in raw.lines() {
        let key = line.trim().to_string();
        if key.is_empty() { continue; }
        entries.push(RedisKeyEntry { key, key_type: String::new(), ttl: 0 });
        if entries.len() >= max_keys { break; }
    }

    Ok(entries)
}

// ---------------------------------------------------------------------------
//   redis_get_detail — get full value of a key by its type
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_get_detail(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    key: String,
) -> Result<RedisKeyDetail, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);

    let esc_key = shell_escape(&key);

    // TYPE
let type_cmd = build_redis_cmd(&format!("TYPE '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let key_type = exec_redis(&handle, &type_cmd, use_sudo, &sudo_password).await.trim().to_string();

    // TTL
let ttl_cmd = build_redis_cmd(&format!("TTL '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let ttl: i64 = exec_redis(&handle, &ttl_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(-1);

    // SIZE + VALUE depending on type
    let (size, value) = match key_type.as_str() {
        "string" => {
let sz_cmd = build_redis_cmd(&format!("STRLEN '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let sz: i64 = exec_redis(&handle, &sz_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(0);
let val_cmd = build_redis_cmd(&format!("GET '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (sz, val.trim().to_string())
        }
        "list" => {
let sz_cmd = build_redis_cmd(&format!("LLEN '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let sz: i64 = exec_redis(&handle, &sz_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(0);
// LRANGE 0 -1 (limit to 200 elements)
let val_cmd = build_redis_cmd(&format!("LRANGE '{esc_key}' 0 199"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (sz, format_list_value(&val, sz))
        }
        "hash" => {
let sz_cmd = build_redis_cmd(&format!("HLEN '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let sz: i64 = exec_redis(&handle, &sz_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(0);
let val_cmd = build_redis_cmd(&format!("HGETALL '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (sz, format_hash_value(&val, sz))
        }
        "set" => {
let sz_cmd = build_redis_cmd(&format!("SCARD '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let sz: i64 = exec_redis(&handle, &sz_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(0);
let val_cmd = build_redis_cmd(&format!("SMEMBERS '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (sz, format_set_value(&val, sz))
        }
        "zset" => {
let sz_cmd = build_redis_cmd(&format!("ZCARD '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let sz: i64 = exec_redis(&handle, &sz_cmd, use_sudo, &sudo_password).await.trim().parse().unwrap_or(0);
let val_cmd = build_redis_cmd(&format!("ZRANGE '{esc_key}' 0 199 WITHSCORES"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (sz, format_zset_value(&val, sz))
        }
        "none" => {
            (0, String::new())
        }
        other => {
let val_cmd = build_redis_cmd(&format!("DUMP '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let val = exec_redis(&handle, &val_cmd, use_sudo, &sudo_password).await;
            (0, format!("(type: {other}, raw: {})", val.chars().take(200).collect::<String>()))
        }
    };

    Ok(RedisKeyDetail { key, key_type, ttl, size, value, error: String::new() })
}

// ---------------------------------------------------------------------------
//   redis_delete_key
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_delete_key(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    key: String,
) -> Result<i64, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);
    let esc_key = shell_escape(&key);
let cmd_str = build_redis_cmd(&format!("DEL '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
    let deleted: i64 = raw.trim().parse().unwrap_or(0);
    Ok(deleted)
}

// ---------------------------------------------------------------------------
//   redis_exec_cmd — raw command execution (for the command bar)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_exec_cmd(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    command: String,
) -> Result<String, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);
    // Split command into parts (e.g. "INFO keyspace" -> "INFO" + "keyspace"),
    // each part shell-escaped and quoted separately so redis-cli parses them correctly
    let parts: Vec<String> = command
        .split_whitespace()
        .map(|p| format!("'{}'", shell_escape(p)))
        .collect();
let cmd_str = build_redis_cmd(&parts.join(" "), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
    Ok(raw.trim().to_string())
}

// ---------------------------------------------------------------------------
//   redis_set_ttl — set TTL on a key
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_set_ttl(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    key: String,
    ttl_seconds: i64,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);
    let esc_key = shell_escape(&key);
    let cmd_str = if ttl_seconds > 0 {
        build_redis_cmd(&format!("EXPIRE '{esc_key}' {ttl_seconds}"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password)
    } else {
        build_redis_cmd(&format!("PERSIST '{esc_key}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password)
    };
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
    let trimmed = raw.trim();
    if trimmed == "1" || trimmed == "0" {
        Ok(true)
    } else if trimmed.starts_with("(error)") {
        Err(trimmed.to_string())
    } else {
        Ok(true)
    }
}

// ---------------------------------------------------------------------------
//   redis_rename_key — rename a key
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_rename_key(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    key: String,
    new_key: String,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);
    let esc_key = shell_escape(&key);
    let esc_new = shell_escape(&new_key);
let cmd_str = build_redis_cmd(&format!("RENAME '{esc_key}' '{esc_new}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
    let trimmed = raw.trim();
    if trimmed == "OK" {
        Ok(true)
    } else {
        Err(trimmed.to_string())
    }
}

// ---------------------------------------------------------------------------
//   redis_set_value — set value for a string key (for editing)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn redis_set_value(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    password: String,
    db_index: i32,
    host: String,
    port: u16,
    docker_container: Option<String>,
    cluster_mode: Option<bool>,
    use_sudo: Option<bool>,
    sudo_password: String,
    key: String,
    value: String,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;
    let cluster_mode = cluster_mode.unwrap_or(false);
    let use_sudo = use_sudo.unwrap_or(false);
    let esc_key = shell_escape(&key);
    let esc_val = shell_escape(&value);
let cmd_str = build_redis_cmd(&format!("SET '{esc_key}' '{esc_val}'"), &host, port, &password, db_index, &docker_container, cluster_mode, use_sudo, &sudo_password);
let raw = exec_redis(&handle, &cmd_str, use_sudo, &sudo_password).await;
    let trimmed = raw.trim();
    if trimmed == "OK" {
        Ok(true)
    } else {
        Err(trimmed.to_string())
    }
}

// ---------------------------------------------------------------------------
//   Value formatters
// ---------------------------------------------------------------------------

fn format_list_value(raw: &str, size: i64) -> String {
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let shown = lines.len();
    let mut json = format!("[\n");
    for (i, line) in lines.iter().enumerate() {
        json.push_str(&format!("  {}{}", serde_json::Value::String(line.to_string()), if i + 1 < shown { "," } else { "" }));
        json.push('\n');
    }
    if size > shown as i64 {
        json.push_str(&format!("  // ... {} more items\n", size - shown as i64));
    }
    json.push_str("]");
    json
}

fn format_hash_value(raw: &str, size: i64) -> String {
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut json = String::from("{\n");
    let mut shown = 0;
    for chunk in lines.chunks(2) {
        if chunk.len() < 2 { break; }
        let k = chunk[0].trim();
        let v = chunk[1].trim();
        json.push_str(&format!("  \"{}\": {}", k, serde_json::Value::String(v.to_string())));
        json.push_str(",\n");
        shown += 1;
    }
    if shown > 0 { json.pop(); json.pop(); } // remove last ",\n"
    json.push('\n');
    if size > shown as i64 {
        json.push_str(&format!("  // ... {} more fields\n", size - shown as i64));
    }
    json.push_str("}");
    json
}

fn format_set_value(raw: &str, size: i64) -> String {
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let shown = lines.len();
    let mut json = String::from("[\n");
    for (i, line) in lines.iter().enumerate() {
        json.push_str(&format!("  {}", serde_json::Value::String(line.trim().to_string())));
        json.push_str(if i + 1 < shown { ",\n" } else { "\n" });
    }
    if size > shown as i64 {
        json.push_str(&format!("  // ... {} more members\n", size - shown as i64));
    }
    json.push_str("]");
    json
}

fn format_zset_value(raw: &str, size: i64) -> String {
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut json = String::from("[\n");
    let mut shown = 0;
    for chunk in lines.chunks(2) {
        if chunk.len() < 2 { break; }
        let member = chunk[0].trim();
        let score = chunk[1].trim();
        json.push_str(&format!("  {{\"score\": {}, \"member\": {}}},\n", score, serde_json::Value::String(member.to_string())));
        shown += 1;
    }
    if shown > 0 { json.pop(); } // remove trailing \n
    if size > shown as i64 {
        json.push_str(&format!("\n  // ... {} more members", size - shown as i64));
    }
    json.push_str("\n]");
    json
}
