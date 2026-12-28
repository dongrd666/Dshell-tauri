//! Database management commands — executes `mysql` / `psql` CLI on the remote
//! server via the existing SSH exec channel. Supports both host-installed
//! and Docker-containerised databases.

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::state::AppState;

// ---------------------------------------------------------------------------
//   Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct DockerMysqlContainer {
    pub id: String,
    pub name: String,
    pub image: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MysqlDetectResult {
    pub host_available: bool,
    pub docker_containers: Vec<DockerMysqlContainer>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PgDetectResult {
    pub host_available: bool,
    pub docker_containers: Vec<DockerMysqlContainer>,
}

#[derive(Debug, Clone, Serialize)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub affected: i64,
    pub time_ms: u64,
    pub error: String,
    pub info: String,
}

fn shell_escape_single(value: &str) -> String {
    value.replace('\'', "'\\''")
}

fn empty_result() -> QueryResult {
    QueryResult {
        columns: vec![],
        rows: vec![],
        affected: 0,
        time_ms: 0,
        error: String::new(),
        info: String::new(),
    }
}

fn extract_affected(text: &str) -> i64 {
    for pattern in ["rows affected", "row affected"] {
        if let Some(idx) = text.find(pattern) {
            let prefix = &text[..idx];
            if let Some(num_str) = prefix.rsplit(|c: char| !c.is_ascii_digit()).next() {
                if let Ok(n) = num_str.parse::<i64>() {
                    return n;
                }
            }
        }
    }
    0
}

fn extract_time_ms(text: &str) -> u64 {
    if let (Some(start), Some(end)) = (text.rfind('('), text.rfind("sec")) {
        if end > start {
            let num_str: String = text[start + 1..end]
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if let Ok(secs) = num_str.parse::<f64>() {
                return (secs * 1000.0) as u64;
            }
        }
    }
    0
}

/// Build a sudo-prefixed version of any command (docker, mysql, psql, redis-cli, etc.).
/// - If sudo_password is provided: `echo 'pwd' | sudo -S <cmd>`
/// - If only use_sudo: `sudo -n <cmd>`
pub fn build_sudo_cmd(cmd: &str, use_sudo: bool, sudo_password: &str) -> String {
    if !use_sudo {
        return cmd.to_string();
    }
    if !sudo_password.is_empty() {
        let escaped_pwd = sudo_password.replace('\'', "'\\''");
        format!("echo '{}' | sudo -S {}", escaped_pwd, cmd)
    } else {
        format!("sudo -n {}", cmd)
    }
}

/// Execute a command with sudo-fallback logic.
/// 
/// When `use_sudo` is true:
/// 1. Try with sudo first.
/// 2. If the result is empty or contains sudo-related errors (e.g. "sudo: a password is required",
///    "sudo: unable to resolve", "[sudo] password"), retry WITHOUT sudo automatically.
/// 
/// This handles the case where a user accidentally enables sudo on a server that doesn't need it
/// (or doesn't have sudo privileges), so queries won't silently return empty results.
pub async fn exec_with_sudo_fallback(
    handle: &crate::session::SessionHandle,
    cmd_with_sudo: &str,
    cmd_without_sudo: &str,
    use_sudo: bool,
) -> String {
    if !use_sudo {
        return handle.exec_command(cmd_without_sudo.to_string()).await.unwrap_or_default();
    }

    let raw = handle.exec_command(cmd_with_sudo.to_string()).await.unwrap_or_default();
    let trimmed = raw.trim();

    // Detect sudo failure patterns — these mean sudo didn't actually work
    let sudo_failed = trimmed.is_empty()
        || trimmed.contains("a password is required")
        || trimmed.contains("[sudo] password")
        || trimmed.contains("sudo: unable to resolve")
        || trimmed.contains("user is not in the sudoers file")
        || trimmed.contains("not allowed to execute")
        || trimmed.contains("incident will be reported")
        || trimmed.contains("Sorry, try again")
        || trimmed.contains("incorrect password")
        || trimmed.contains("sudo: permission denied");

    if sudo_failed {
        // Fallback: retry without sudo
        handle.exec_command(cmd_without_sudo.to_string()).await.unwrap_or_default()
    } else {
        raw
    }
}

/// Filter out MySQL warning lines (e.g. "mysql: [Warning] World-writable config file...")
/// from command output so they don't get misinterpreted as errors.
fn filter_mysql_warnings(raw: &str) -> String {
    raw
        .lines()
        .filter(|line| {
            let t = line.trim();
            !t.starts_with("mysql: [Warning]")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Execute a docker command with auto-sudo fallback.
/// - If use_sudo is true, always use sudo (with password if provided)
/// - If false, try without sudo. If empty output or "permission denied",
///   retry with sudo automatically.
macro_rules! exec_docker_cmd {
    ($handle:expr, $cmd:expr, $use_sudo:expr, $sudo_pwd:expr) => {{
        let cmd_str = build_sudo_cmd(&$cmd, $use_sudo, &$sudo_pwd);
        let raw = $handle.exec_command(cmd_str).await.unwrap_or_default();
        // If already using sudo, just return
        if $use_sudo {
            raw
        }
        // Case 1: explicit permission denied in output
        else if raw.contains("permission denied") && raw.contains("docker.sock") {
            $handle.exec_command(build_sudo_cmd(&$cmd, true, &$sudo_pwd)).await.unwrap_or_default()
        }
        // Case 2: empty output — 2>/dev/null suppressed the error. Probe.
        else if raw.trim().is_empty() && $cmd.starts_with("docker ") {
            let probe = $handle.exec_command("docker ps -q 2>&1 | head -1".to_string())
                .await
                .unwrap_or_default();
            if probe.contains("permission denied") || probe.contains("docker.sock") {
                $handle.exec_command(build_sudo_cmd(&$cmd, true, &$sudo_pwd)).await.unwrap_or_default()
            } else {
                raw
            }
        } else {
            raw
        }
    }};
}

// ===========================================================================
//   MySQL commands
// ===========================================================================

#[tauri::command]
pub async fn detect_mysql(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<MysqlDetectResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let host_check = handle
        .exec_command("command -v mysql 2>/dev/null && mysql --version 2>/dev/null".to_string())
        .await
        .unwrap_or_default();
    let host_available = host_check.trim().len() > 0
        && (host_check.contains("mysql") || host_check.contains("MariaDB"));

    let docker_check = exec_docker_cmd!(handle, r#"docker ps --format '{{json .}}' 2>/dev/null || true"#, false, "");

    let mut docker_containers = Vec::new();
    for line in docker_check.lines() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        if let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) {
            let image = obj
                .get("Image")
                .or_else(|| obj.get("image"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let img_lower = image.to_lowercase();
            let is_mysql = img_lower.contains("mysql")
                || img_lower.contains("mariadb")
                || img_lower.contains("percona");
            if !is_mysql {
                continue;
            }

            let id = obj
                .get("ID")
                .or_else(|| obj.get("Id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = obj
                .get("Names")
                .or_else(|| obj.get("names"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            docker_containers.push(DockerMysqlContainer { id, name, image });
        }
    }

    Ok(MysqlDetectResult {
        host_available,
        docker_containers,
    })
}

#[tauri::command]
pub async fn test_mysql_connection(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e MYSQL_PWD='{escaped_pwd}' '{escaped_container}' mysql -u '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
    } else {
        let mysql_cmd = format!(
            "MYSQL_PWD='{escaped_pwd}' mysql -u '{escaped_user}' -h '{}' -P {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&mysql_cmd);
    }
    if !database.is_empty() {
        cmd_base.push_str(&format!(" '{}'", shell_escape_single(&database)));
    }
    cmd_base.push_str(" --default-character-set=utf8mb4 -e 'SELECT 1' 2>&1");

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let filtered = filter_mysql_warnings(&raw);
    let trimmed = filtered.trim();
    if trimmed.contains("ERROR") || trimmed.contains("Can't connect") || trimmed.contains("denied") {
        Err(trimmed.to_string())
    } else {
        Ok(true)
    }
}

/// List MySQL databases — returns a simple Vec<String>
#[tauri::command]
pub async fn list_mysql_databases(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    database: Option<String>,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<Vec<String>, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e MYSQL_PWD='{escaped_pwd}' '{escaped_container}' mysql -u '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
    } else {
        let mysql_cmd = format!(
            "MYSQL_PWD='{escaped_pwd}' mysql -u '{escaped_user}' -h '{}' -P {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&mysql_cmd);
    }
    if let Some(ref db) = database {
        if !db.is_empty() {
            cmd_base.push_str(&format!(" '{}'", shell_escape_single(db)));
        }
    }
    cmd_base.push_str(" --default-character-set=utf8mb4 --batch --raw -e 'SHOW DATABASES' 2>&1");

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let filtered = filter_mysql_warnings(&raw);
    let trimmed = filtered.trim();
    if trimmed.contains("ERROR") || trimmed.contains("denied") {
        return Err(trimmed.to_string());
    }

    let mut dbs = Vec::new();
    for line in trimmed.lines().skip(1) {
        let db = line.trim();
        if !db.is_empty() {
            dbs.push(db.to_string());
        }
    }
    Ok(dbs)
}

#[tauri::command]
pub async fn exec_mysql_query(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    query: String,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<QueryResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_query = shell_escape_single(&query);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e MYSQL_PWD='{escaped_pwd}' '{escaped_container}' mysql -u '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" {
            cmd_base.push_str(&format!(" -h '{}'", shell_escape_single(&host)));
        }
        if port != 0 && port != 3306 {
            cmd_base.push_str(&format!(" -P {port}"));
        }
    } else {
        let mysql_cmd = format!(
            "MYSQL_PWD='{escaped_pwd}' mysql -u '{escaped_user}' -h '{}' -P {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&mysql_cmd);
    }

    if !database.is_empty() {
        cmd_base.push_str(&format!(" '{}'", shell_escape_single(&database)));
    }

    cmd_base.push_str(&format!(
        " --default-character-set=utf8mb4 --batch --raw -e '{}' 2>&1",
        escaped_query
    ));

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let filtered = filter_mysql_warnings(&raw);
    Ok(parse_mysql_output(&filtered))
}

fn parse_mysql_output(raw: &str) -> QueryResult {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return empty_result();
    }
    if trimmed.starts_with("ERROR ") {
        return QueryResult {
            error: trimmed.to_string(),
            ..empty_result()
        };
    }
    if !trimmed.contains('\t') {
        if trimmed.starts_with("Query OK") {
            return QueryResult {
                affected: extract_affected(trimmed),
                time_ms: extract_time_ms(trimmed),
                info: trimmed.to_string(),
                ..empty_result()
            };
        }
        if trimmed.starts_with("Records:") || trimmed.starts_with("Changed:") {
            return QueryResult {
                info: trimmed.to_string(),
                ..empty_result()
            };
        }
    }

    let lines: Vec<&str> = trimmed.lines().collect();
    if lines.is_empty() {
        return empty_result();
    }

    // MySQL --batch --raw outputs tab-separated values where NULL is \N.
    // The problem: text fields containing tab characters break column alignment.
    // We need to use a proper CSV-compatible approach. MySQL --batch already
    // escapes tabs in field values as \t, newlines as \n, and backslashes as \\.
    // So we split by literal tab, then unescape \t, \n, \\, and \N (NULL).
    let unescape_mysql_field = |c: &str| -> String {
        if c == "\\N" {
            return String::new();
        }
        c.replace("\\t", "\t")
            .replace("\\n", "\n")
            .replace("\\r", "\r")
            .replace("\\\\", "\\")
            .replace("\\0", "\0")
    };

    let columns: Vec<String> = lines[0].split('\t').map(|s| s.to_string()).collect();
    let mut rows = Vec::new();
    for line in &lines[1..] {
        let row: Vec<String> = line
            .split('\t')
            .map(unescape_mysql_field)
            .collect();
        // Only push rows that have the correct number of columns
        if row.len() == columns.len() {
            rows.push(row);
        }
    }

    let affected = rows.len() as i64;
    QueryResult {
        columns,
        rows,
        affected,
        ..empty_result()
    }
}

// ===========================================================================
//   PostgreSQL commands
// ===========================================================================

#[tauri::command]
pub async fn detect_pg(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<PgDetectResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    // Check host psql CLI
    let host_check = handle
        .exec_command("command -v psql 2>/dev/null && psql --version 2>/dev/null".to_string())
        .await
        .unwrap_or_default();
    let host_available = host_check.trim().len() > 0 && host_check.contains("PostgreSQL");

    // Check Docker containers for postgres images
    let docker_check = exec_docker_cmd!(handle, r#"docker ps --format '{{json .}}' 2>/dev/null || true"#, false, "");

    let mut docker_containers = Vec::new();
    for line in docker_check.lines() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        if let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) {
            let image = obj
                .get("Image")
                .or_else(|| obj.get("image"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let img_lower = image.to_lowercase();
            if !img_lower.contains("postgres") {
                continue;
            }

            let id = obj
                .get("ID")
                .or_else(|| obj.get("Id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = obj
                .get("Names")
                .or_else(|| obj.get("names"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            docker_containers.push(DockerMysqlContainer { id, name, image });
        }
    }

    Ok(PgDetectResult {
        host_available,
        docker_containers,
    })
}

#[tauri::command]
pub async fn test_pg_connection(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<bool, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e PGPASSWORD='{escaped_pwd}' '{escaped_container}' psql -U '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" {
            cmd_base.push_str(&format!(" -h '{}'", shell_escape_single(&host)));
        }
        if port != 0 && port != 5432 {
            cmd_base.push_str(&format!(" -p {port}"));
        }
    } else {
        let psql_cmd = format!(
            "PGPASSWORD='{escaped_pwd}' psql -U '{escaped_user}' -h '{}' -p {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&psql_cmd);
    }
    // Default to "postgres" database when none specified — psql otherwise tries
    // to connect to a database named after the user, which may not exist.
    let effective_db = if database.is_empty() { "postgres" } else { &database };
    cmd_base.push_str(&format!(" -d '{}'", shell_escape_single(effective_db)));
    cmd_base.push_str(" -c 'SELECT 1' 2>&1");

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let trimmed = raw.trim();
    if trimmed.contains("ERROR") || trimmed.contains("FATAL") || trimmed.contains("could not connect") {
        Err(trimmed.to_string())
    } else {
        Ok(true)
    }
}

/// List PostgreSQL databases
#[tauri::command]
pub async fn list_pg_databases(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    database: Option<String>,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<Vec<String>, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e PGPASSWORD='{escaped_pwd}' '{escaped_container}' psql -U '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" {
            cmd_base.push_str(&format!(" -h '{}'", shell_escape_single(&host)));
        }
        if port != 0 && port != 5432 {
            cmd_base.push_str(&format!(" -p {port}"));
        }
    } else {
        let psql_cmd = format!(
            "PGPASSWORD='{escaped_pwd}' psql -U '{escaped_user}' -h '{}' -p {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&psql_cmd);
    }
    // Connect to the specified database (defaults to user-name database if not provided).
    // This is critical: if the user connected with a specific database, we must
    // list databases from that same connection — otherwise psql tries to connect
    // to a default database that may not exist.
    // Default to "postgres" database when none specified.
    let effective_db = database.as_deref().filter(|d| !d.is_empty()).unwrap_or("postgres");
    cmd_base.push_str(&format!(" -d '{}'", shell_escape_single(effective_db)));
    cmd_base.push_str(" -t -A -c 'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY 1' 2>&1");

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let trimmed = raw.trim();
    if trimmed.contains("ERROR") || trimmed.contains("FATAL") || trimmed.contains("could not connect") {
        return Err(trimmed.to_string());
    }

    let mut dbs = Vec::new();
    for line in trimmed.lines() {
        let db = line.trim();
        if !db.is_empty() {
            dbs.push(db.to_string());
        }
    }
    Ok(dbs)
}

#[tauri::command]
pub async fn exec_pg_query(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    query: String,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<QueryResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions
        .get(&tab_id)
        .ok_or_else(|| format!("session not found: {tab_id}"))?;

    let escaped_user = shell_escape_single(&user);
    let escaped_query = shell_escape_single(&query);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();

    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let escaped_container = shell_escape_single(container);
        let docker_exec = format!(
            "docker exec -e PGPASSWORD='{escaped_pwd}' '{escaped_container}' psql -U '{escaped_user}'"
        );
        cmd_base.push_str(&docker_exec);
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" {
            cmd_base.push_str(&format!(" -h '{}'", shell_escape_single(&host)));
        }
        if port != 0 && port != 5432 {
            cmd_base.push_str(&format!(" -p {port}"));
        }
    } else {
        let psql_cmd = format!(
            "PGPASSWORD='{escaped_pwd}' psql -U '{escaped_user}' -h '{}' -p {port}",
            shell_escape_single(&host)
        );
        cmd_base.push_str(&psql_cmd);
    }

    // Default to "postgres" database when none specified.
    let effective_db = if database.is_empty() { "postgres" } else { &database };
    cmd_base.push_str(&format!(" -d '{}'", shell_escape_single(effective_db)));

    // --csv: output in CSV format (available since psql 12 / PG 12, released Oct 2019).
    //   CSV properly quotes fields containing commas, quotes, tabs, and newlines,
    //   which prevents column misalignment that occurs with --no-align + tab separator.
    //   NULL values are output as empty strings in CSV (the standard behavior).
    // No --tuples-only: we need column headers as the first line for parsing
    cmd_base.push_str(&format!(
        " --csv -c '{}' 2>&1",
        escaped_query
    ));

    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    Ok(parse_pg_output(&raw))
}

/// A psql command-tag line that precedes the actual result output
/// (e.g. "SET", "BEGIN", "COMMIT", "START", "END"). Such single-token
/// uppercase lines must be skipped before reading the column header.
fn is_pg_command_tag(line: &str) -> bool {
    let t = line.trim();
    matches!(t, "SET" | "BEGIN" | "COMMIT" | "ROLLBACK" | "START" | "END")
}

/// Parse a single CSV line into fields.
/// Handles quoted fields, escaped quotes (""), embedded commas, and newlines within quotes
/// (when called with multi-line joined input for text columns containing newlines).
fn parse_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                // Check for escaped quote (double quote)
                if chars.peek() == Some(&'"') {
                    current.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(c);
            }
        } else {
            match c {
                '"' => { in_quotes = true; }
                ',' => {
                    fields.push(current.clone());
                    current.clear();
                }
                _ => { current.push(c); }
            }
        }
    }
    fields.push(current);
    fields
}

fn parse_pg_output(raw: &str) -> QueryResult {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return empty_result();
    }

    // Error detection
    if trimmed.starts_with("ERROR:") || trimmed.starts_with("FATAL:") || trimmed.contains("could not connect") {
        return QueryResult {
            error: trimmed.to_string(),
            ..empty_result()
        };
    }

    let lines: Vec<&str> = trimmed.lines().collect();
    if lines.is_empty() {
        return empty_result();
    }

    // Skip leading psql command-tag lines emitted by statements executed before
    // the actual result — e.g. the "SET" tag from a `SET search_path TO ...;`
    // prepended by the frontend for non-public PG schemas. Treating "SET" as the
    // column header collapses the result into a single column named "set".
    let mut header_idx = 0;
    while header_idx < lines.len() && is_pg_command_tag(lines[header_idx]) {
        header_idx += 1;
    }
    let body: Vec<&str> = lines[header_idx..].to_vec();
    if body.is_empty() {
        return empty_result();
    }

    // Detect psql errors that appear after a prepended command-tag line
    // (e.g. a `SET search_path` emitted before the real statement), where the
    // error is NOT the first line of the output. The would-be header / command
    // tag in body[0] is checked first (a real psql error message may itself
    // contain a comma, so no comma guard here); remaining lines are only
    // treated as errors if they are plain text (no comma) to avoid mistaking
    // legitimate CSV data rows that begin with "ERROR:" for an error.
    let first = body[0].trim();
    if first.starts_with("ERROR:") || first.starts_with("FATAL:") || first.starts_with("SQLSTATE:") || first.starts_with("psql:") {
        return QueryResult {
            error: first.to_string(),
            ..empty_result()
        };
    }
    for line in &body[1..] {
        let t = line.trim();
        if (t.starts_with("ERROR:") || t.starts_with("FATAL:") || t.starts_with("SQLSTATE:") || t.starts_with("psql:"))
            && !t.contains(',')
        {
            return QueryResult {
                error: t.to_string(),
                ..empty_result()
            };
        }
    }

    // Non-SELECT info output (e.g. "CREATE TABLE", "INSERT 0 1", "UPDATE 3", "DELETE 2")
    // In CSV mode, these appear as plain text without commas
    if !body[0].contains(',') {
        // Check for command tags like "INSERT 0 1", "UPDATE 3", etc.
        let first_line = body[0];
        if first_line.starts_with("INSERT")
            || first_line.starts_with("UPDATE")
            || first_line.starts_with("DELETE")
            || first_line.starts_with("CREATE")
            || first_line.starts_with("ALTER")
            || first_line.starts_with("DROP")
            || first_line.starts_with("SET")
            || first_line.starts_with("BEGIN")
            || first_line.starts_with("COMMIT")
            || first_line.starts_with("ROLLBACK")
            || first_line.starts_with("TRUNCATE")
            || first_line.starts_with("GRANT")
            || first_line.starts_with("REVOKE")
            || first_line.starts_with("VACUUM")
            || first_line.starts_with("ANALYZE")
            || first_line.starts_with("COPY")
        {
            // Try to extract affected count from tags like "INSERT 0 5", "UPDATE 3"
            let affected = first_line
                .split_whitespace()
                .last()
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            return QueryResult {
                affected,
                info: first_line.to_string(),
                ..empty_result()
            };
        }
    }

    // First non-tag line = column headers (CSV format)
    let columns: Vec<String> = parse_csv_line(body[0]);

    // Data rows: all lines except the first (header)
    // In CSV mode, there is no psql footer like "(N rows)"
    // Handle multi-line CSV fields (text columns with embedded newlines):
    // Track whether we're inside a quoted field across multiple lines.
    let mut rows = Vec::new();
    let mut current_lines: Vec<&str> = Vec::new();
    let mut inside_quote = false;

    for line in &body[1..] {
        // Skip psql footer: matches "(N rows)" or "(1 row)"
        // Only skip when NOT inside a multi-line quoted field
        if !inside_quote && line.starts_with('(') && (line.ends_with(" rows)") || line.ends_with(" row)")) {
            continue;
        }

        // Process each character to track quote state
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == '"' {
                if inside_quote {
                    // Check for escaped quote ("")
                    if i + 1 < chars.len() && chars[i + 1] == '"' {
                        i += 2; // skip both
                        continue;
                    } else {
                        inside_quote = false;
                    }
                } else {
                    inside_quote = true;
                }
            }
            i += 1;
        }

        current_lines.push(line);

        // When not inside a quote, we have a complete row
        if !inside_quote {
            let joined = current_lines.join("\n");
            current_lines.clear();
            let row: Vec<String> = parse_csv_line(&joined);
            // Only push rows that have the correct number of columns
            if row.len() == columns.len() {
                rows.push(row);
            }
        }
    }
    // Handle any remaining buffered lines (shouldn't happen with well-formed CSV)
    if !inside_quote && !current_lines.is_empty() {
        let joined = current_lines.join("\n");
        let row: Vec<String> = parse_csv_line(&joined);
        if row.len() == columns.len() {
            rows.push(row);
        }
    }

    let affected = rows.len() as i64;
    QueryResult {
        columns,
        rows,
        affected,
        ..empty_result()
    }
}

// ===========================================================================
//   Execute SQL script file (MySQL)
// ===========================================================================

#[tauri::command]
pub async fn exec_mysql_script(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    sql_content: String,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<QueryResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id).ok_or_else(|| format!("session not found: {tab_id}"))?;
    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();
    let tmp_file = format!("/tmp/dshell_sql_{}.sql", uuid::Uuid::new_v4());
    let write_cmd = format!("cat > '{}' << 'DSQL_EOF'\n{}\nDSQL_EOF", tmp_file, sql_content);
    handle.exec_command(write_cmd).await.map_err(|e| e.to_string())?;
    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let ec = shell_escape_single(container);
        let de = format!("docker exec -i -e MYSQL_PWD='{}' '{}' mysql -u '{}' --default-character-set=utf8mb4", escaped_pwd, ec, escaped_user);
        cmd_base.push_str(&de);
    } else {
        cmd_base.push_str(&format!("MYSQL_PWD='{}' mysql -u '{}' -h '{}' -P {port} --default-character-set=utf8mb4", escaped_pwd, escaped_user, shell_escape_single(&host)));
    }
    if !database.is_empty() { cmd_base.push_str(&format!(" '{}'", shell_escape_single(&database))); }
    cmd_base.push_str(&format!(" < '{}' 2>&1", tmp_file));
    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let _ = handle.exec_command(format!("rm -f '{}'", tmp_file)).await;
    let trimmed = raw.trim();
    if trimmed.contains("ERROR") || trimmed.starts_with("mysql:") {
        return Ok(QueryResult { error: trimmed.to_string(), ..empty_result() });
    }
    Ok(QueryResult { info: trimmed.to_string(), ..empty_result() })
}

// ===========================================================================
//   Execute SQL script file (PostgreSQL)
// ===========================================================================

#[tauri::command]
pub async fn exec_pg_script(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    user: String,
    password: String,
    database: String,
    host: String,
    port: u16,
    docker_container: Option<String>,
    sql_content: String,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> Result<QueryResult, String> {
    let sessions = state.sessions.lock().await;
    let handle = sessions.get(&tab_id).ok_or_else(|| format!("session not found: {tab_id}"))?;
    let escaped_user = shell_escape_single(&user);
    let escaped_pwd = shell_escape_single(&password);
    let use_sudo = use_sudo.unwrap_or(false);
    let sudo_pwd = sudo_password.unwrap_or_default();
    let tmp_file = format!("/tmp/dshell_pg_{}.sql", uuid::Uuid::new_v4());
    let write_cmd = format!("cat > '{}' << 'DPG_EOF'\n{}\nDPG_EOF", tmp_file, sql_content);
    handle.exec_command(write_cmd).await.map_err(|e| e.to_string())?;
    let mut cmd_base = String::new();
    if let Some(ref container) = docker_container.as_ref().filter(|s| !s.is_empty()) {
        let ec = shell_escape_single(container);
        let de = format!("docker exec -i -e PGPASSWORD='{}' '{}' psql -U '{}'", escaped_pwd, ec, escaped_user);
        let mut exec_cmd = de;
        if !host.is_empty() && host != "localhost" && host != "127.0.0.1" { exec_cmd.push_str(&format!(" -h '{}'", shell_escape_single(&host))); }
        if port != 0 && port != 5432 { exec_cmd.push_str(&format!(" -p {port}")); }
        cmd_base.push_str(&exec_cmd);
    } else {
        let psql_cmd = format!("PGPASSWORD='{}' psql -U '{}' -h '{}' -p {port}", escaped_pwd, escaped_user, shell_escape_single(&host));
        cmd_base.push_str(&psql_cmd);
    }
    // Default to "postgres" database when none specified.
    let effective_db = if database.is_empty() { "postgres" } else { &database };
    cmd_base.push_str(&format!(" -d '{}'", shell_escape_single(effective_db)));
    cmd_base.push_str(&format!(" < '{}' 2>&1", tmp_file));
    let cmd_with_sudo = build_sudo_cmd(&cmd_base, use_sudo, &sudo_pwd);
    let raw = exec_with_sudo_fallback(&handle, &cmd_with_sudo, &cmd_base, use_sudo).await;
    let _ = handle.exec_command(format!("rm -f '{}'", tmp_file)).await;
    let trimmed = raw.trim();
    if trimmed.contains("ERROR:") || trimmed.contains("FATAL:") {
        return Ok(QueryResult { error: trimmed.to_string(), ..empty_result() });
    }
    Ok(QueryResult { info: trimmed.to_string(), ..empty_result() })
}
