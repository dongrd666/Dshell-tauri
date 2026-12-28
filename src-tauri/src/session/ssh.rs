//! SSH session implementation — full port from the original Dshell project.
//!
//! Features:
//!   ✅ SSH connect + auth (password / private key)
//!   ✅ Proxy support (SOCKS5 / HTTP CONNECT)
//!   ✅ PTY request + shell channel
//!   ✅ Bidirectional I/O (stdin/stdout)
//!   ✅ Terminal resize
//!   ✅ OSC 7 CWD notification
//!   ✅ ZMODEM receive (sz downloads)
//!   ✅ Remote resource monitoring (CPU/mem/swap/net/disk/procs)
//!   ✅ Port forwarding (local -L / dynamic -D / remote -R)

use std::path::Path;
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use async_trait::async_trait;
use russh::client::{self, Handler, Msg};
use serde::{Deserialize, Serialize};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::load_secret_key;
use russh::{Channel, ChannelId, ChannelMsg, Disconnect};
use ssh_key::{HashAlg, PublicKey};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use crate::config::{AuthMethod, Session};
use crate::i18n::t;
use crate::session::SessionEvent;

/// 本机时区转 POSIX TZ 字符串（如东八区 → "XXX-8"）。
/// 注入远端 shell 后 `ls`/`date` 显示的时间与 FTP 面板
/// （按本机时区格式化）保持一致，消除跨时区服务器的 8 小时偏差。
fn local_posix_tz() -> String {
    // %z 形如 "+0800" / "-0530"
    let off = chrono::Local::now().format("%z").to_string();
    if off.len() < 5 {
        return "XXX0".to_string();
    }
    let (sign, rest) = off.split_at(1);
    let hh: i32 = rest[..2].parse().unwrap_or(0);
    let mm: i32 = rest[2..].parse().unwrap_or(0);
    if hh == 0 && mm == 0 {
        return "XXX0".to_string();
    }
    // POSIX TZ 偏移符号与 UTC 相反：东八区写作 XXX-8（西五区写作 XXX+5）
    let sign = if sign == "+" { "-" } else { "+" };
    if mm == 0 {
        format!("XXX{sign}{hh}")
    } else {
        format!("XXX{sign}{hh}:{mm:02}")
    }
}

/// Extract the remote path from an OSC 7 sequence.
fn extract_osc7_path(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] != 0x1b || bytes[i + 1] != b']' {
            i += 1;
            continue;
        }
        let osc_start = i + 2;
        i += 2;
        let mut end = i;
        while end < bytes.len() {
            if bytes[end] == 0x07 {
                break;
            } else if bytes[end] == 0x1b && end + 1 < bytes.len() && bytes[end + 1] == b'\\' {
                break;
            }
            end += 1;
        }
        if end >= bytes.len() {
            break;
        }
        if let Ok(content) = std::str::from_utf8(&bytes[osc_start..end]) {
            if let Some(rest) = content.strip_prefix("7;file://") {
                let path = if rest.starts_with('/') {
                    rest.to_string()
                } else if let Some(slash) = rest.find('/') {
                    rest[slash..].to_string()
                } else {
                    "/".to_string()
                };
                return Some(url_decode(&path));
            }
        }
        i = end + 1;
    }
    None
}

fn url_decode(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '%' {
            let h1 = chars.next();
            let h2 = chars.next();
            match (h1, h2) {
                (Some(a), Some(b)) => {
                    let hex = format!("{a}{b}");
                    if let Ok(byte) = u8::from_str_radix(&hex, 16) {
                        result.push(byte as char);
                    } else {
                        result.push('%');
                        result.push(a);
                        result.push(b);
                    }
                }
                (Some(a), None) => {
                    result.push('%');
                    result.push(a);
                }
                _ => result.push('%'),
            }
        } else {
            result.push(c);
        }
    }
    result
}

/// The canonical ZMODEM abort sequence.
const ZMODEM_CANCEL: [u8; 16] = [
    0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
];

/// Detect the start of a ZMODEM transfer (sz/rz) in a raw channel chunk.
fn contains_zmodem_init(data: &[u8]) -> bool {
    data.windows(2)
        .any(|w| w[0] == 0x18 && (w[1] == b'B' || w[1] == b'C'))
}

/// One process row sampled from the remote `ps`.
#[derive(Debug, Clone)]
pub struct ProcInfo {
    pub pid: u32,
    pub user: String,
    pub cpu: f32,
    pub mem: f32,
    pub command: String,
}

/// SSH host key info for known_hosts verification.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct KnownHostEntry {
    pub host: String,       // "host:port"
    pub key_base64: String, // base64-encoded public key blob
}

/// Load known_hosts entries from the config directory.
pub(crate) fn load_known_hosts() -> Vec<KnownHostEntry> {
    let path = crate::appdir::app_data_dir().join(".keys").join("known_hosts.json");
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(entries) = serde_json::from_str::<Vec<KnownHostEntry>>(&raw) {
            return entries;
        }
    }
    Vec::new()
}

/// Append a new host key to known_hosts.
pub(crate) fn save_known_host(entry: KnownHostEntry) {
    let mut entries = load_known_hosts();
    // Remove any previous entry for the same host (key rotation)
    entries.retain(|e| e.host != entry.host);
    entries.push(entry);
    let key_dir = crate::appdir::app_data_dir().join(".keys");
    let _ = std::fs::create_dir_all(&key_dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&key_dir, std::fs::Permissions::from_mode(0o700));
    }
    let path = key_dir.join("known_hosts.json");
    if let Ok(json) = serde_json::to_string_pretty(&entries) {
        let _ = std::fs::write(&path, json);
    }
}

/// Client handler with known_hosts verification.
pub(crate) struct ClientHandler {
    pub remote_forwards: std::collections::HashMap<u32, (String, u16)>,
    pub events: UnboundedSender<SessionEvent>,
    pub host_id: String,
    pub known_hosts: Vec<KnownHostEntry>,
}

#[async_trait]
impl Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        // Encode the public key bytes for comparison
        let key_bytes = match server_public_key.to_bytes() {
            Ok(b) => b,
            Err(_) => return Ok(true), // Can't verify, accept anyway
        };
        let key_b64 = URL_SAFE_NO_PAD.encode(key_bytes);

        // Look for a known entry for this host
        if let Some(known) = self.known_hosts.iter().find(|e| e.host == self.host_id) {
            if known.key_base64 == key_b64 {
                return Ok(true); // Key matches
            }
            // Key mismatch — reject and notify
            let _ = self.events.send(SessionEvent::status(format!(
                "⚠ 主机密钥已变更: {}，连接已拒绝。如确认安全，请删除 known_hosts.json 中对应条目后重试。",
                self.host_id
            )));
            let _ = self.events.send(SessionEvent::Closed {
                reason: format!("主机密钥不匹配: {}", self.host_id),
            });
            return Ok(false);
        }

        // First time connecting to this host — save the key automatically
        save_known_host(KnownHostEntry {
            host: self.host_id.clone(),
            key_base64: key_b64,
        });

        Ok(true)
    }

    async fn data(
        &mut self,
        _channel: ChannelId,
        _data: &[u8],
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    /// Remote forward (-R): the server opened a channel for a connection.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let target = self.remote_forwards.get(&connected_port).cloned();
        let events = self.events.clone();
        let bind = connected_address.to_string();
        tokio::spawn(async move {
            let Some((host, port)) = target else {
                tracing::warn!("forwarded-tcpip on {bind}:{connected_port} with no mapping");
                return;
            };
            match tokio::net::TcpStream::connect((host.as_str(), port)).await {
                Ok(mut tcp) => {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                }
                Err(e) => {
                    let _ = events.send(SessionEvent::output(
                        format!(
                            "\r\n[Dshell] -R {host}:{port} connect failed: {e}\r\n"
                        )
                        .as_bytes(),
                    ));
                }
            }
        });
        Ok(())
    }
}

/// Main session loop: connect, authenticate, open PTY + shell, pump I/O.
pub async fn run_session(
    session: Session,
    mut commands: UnboundedReceiver<crate::session::SessionCommand>,
    events: UnboundedSender<SessionEvent>,
    initial_cols: u32,
    initial_rows: u32,
    ll_alias: bool,
) -> Result<()> {
    let _ = events.send(SessionEvent::status(format!(
        "{} {}@{}:{} ...",
        t("连接中", "Connecting"),
        session.user, session.host, session.port
    )));

    let config = Arc::new(client::Config {
        inactivity_timeout: Some(std::time::Duration::from_secs(60 * 10)),
        keepalive_interval: Some(std::time::Duration::from_secs(30)),
        ..<_>::default()
    });

    let remote_forwards: std::collections::HashMap<u32, (String, u16)> = session
        .forwards
        .iter()
        .filter(|f| f.kind == "remote")
        .map(|f| (f.bind_port as u32, (f.host.clone(), f.host_port)))
        .collect();
    let addr = format!("{}:{}", session.host, session.port);

    const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
    const MAX_RETRIES: u32 = 4;
    const RECONNECT_DELAY: std::time::Duration = std::time::Duration::from_secs(3);
    const MAX_RECONNECT_ATTEMPTS: u32 = 5;

    let mut handle = 'retry: {
        for attempt in 0..=MAX_RETRIES {
            if attempt > 0 {
                // Exponential backoff with jitter: 1s, 2s, 3s, 5s
                let base_secs = [1u64, 2, 3, 5][(attempt - 1).min(3) as usize];
                let jitter = rand::random::<u64>() % 1000;
                let wait = std::time::Duration::from_secs(base_secs) + std::time::Duration::from_millis(jitter);
                tokio::time::sleep(wait).await;
                let _ = events.send(SessionEvent::status(format!(
                    "{} ({}/{})",
                    t("重试连接中", "Retrying connection"),
                    attempt,
                    MAX_RETRIES
                )));
            }

            let handler = ClientHandler {
                remote_forwards: remote_forwards.clone(),
                events: events.clone(),
                host_id: addr.clone(),
                known_hosts: load_known_hosts(),
            };

            let result = match crate::proxy::resolve(&session.proxy) {
                Some(p) => {
                    let _ = events.send(SessionEvent::status(format!(
                        "{} {} → {}",
                        t("经代理连接", "via proxy"),
                        crate::proxy::describe(&p),
                        addr
                    )));
                    let stream = tokio::time::timeout(CONNECT_TIMEOUT, crate::proxy::connect(&p, &session.host, session.port))
                        .await
                        .with_context(|| format!("proxy connect to {} timed out", addr))?
                        .with_context(|| format!("proxy connect to {} failed", addr))?;
                    tokio::time::timeout(
                        CONNECT_TIMEOUT,
                        client::connect_stream(config.clone(), stream, handler),
                    )
                    .await
                }
                None => {
                    tokio::time::timeout(
                        CONNECT_TIMEOUT,
                        client::connect(config.clone(), addr.as_str(), handler),
                    )
                    .await
                }
            };

            match result {
                Ok(Ok(h)) => break 'retry h,
                Ok(Err(e)) => {
                    if attempt < MAX_RETRIES {
                        tracing::warn!("connect attempt {} failed: {e:#}", attempt + 1);
                        continue;
                    }
                    return Err(anyhow!(e).context(format!("connect {} failed after {} attempts", addr, MAX_RETRIES + 1)));
                }
                Err(_) => {
                    if attempt < MAX_RETRIES {
                        tracing::warn!("connect attempt {} timed out", attempt + 1);
                        continue;
                    }
                    return Err(anyhow!(t("连接超时", "connection timed out")).context(format!("connect {} timed out after {} attempts", addr, MAX_RETRIES + 1)));
                }
            }
        }
        unreachable!()
    };

    // --- Auth ----------------------------------------------------------
    let authed = match session.auth {
        AuthMethod::Password => handle
            .authenticate_password(&session.user, session.password.as_str())
            .await
            .context("password auth failed")?,
        AuthMethod::Key => {
            let raw = session.private_key_path.trim();
            if raw.is_empty() {
                return Err(anyhow!(t("私钥路径为空", "private key path is empty")));
            }
            let normalised = raw.replace('\\', "/");
            let key_path = normalised
                .strip_suffix(".pub")
                .map(str::to_string)
                .unwrap_or(normalised);
            let pass = session.password.as_str();
            let keypair = load_secret_key(
                Path::new(&key_path),
                if pass.is_empty() { None } else { Some(pass) },
            )
            .with_context(|| format!("failed to load key {key_path}"))?;
            let hash = if keypair.algorithm().is_rsa() {
                Some(HashAlg::Sha256)
            } else {
                None
            };
            let key_with_hash = PrivateKeyWithHashAlg::new(Arc::new(keypair), hash)
                .context("invalid private key / hash algorithm combination")?;
            handle
                .authenticate_publickey(&session.user, key_with_hash)
                .await
                .context("publickey auth failed")?
        }
    };

    if !authed {
        tracing::warn!("ssh authentication failed for {}@{}", session.user, session.host);
        let _ = events.send(SessionEvent::Closed {
            reason: t("认证失败", "authentication failed").into(),
        });
        let _ = handle
            .disconnect(Disconnect::ByApplication, "auth failed", "")
            .await;
        return Ok(());
    }

    // --- Session loop (with auto-reconnect) -----------------------------
    // 提示符注入命令（动态构造）：先对齐远端时区与本机（POSIX shell 用
    // export，fish 用 set -gx），再挂 OSC7 cwd 上报。TZ 注入后 ls/date
    // 显示的时间与 FTP 面板（按本机时区格式化）一致。
    // alias ll 合并在同一条命令行内（eval 字符串里用双引号定义）：
    // 单行单回显，整行被既有 needle 删除，不存在独立的时序缝隙。
    let tz = local_posix_tz();
    let alias_part = if ll_alias {
        "; alias ll=\"ls -lh --time-style=long-iso\""
    } else {
        ""
    };
    let prompt_setup = format!(
        " test -z \"$FISH_VERSION\" && export TZ={tz} || set -gx TZ {tz} 2>/dev/null; test -z \"$FISH_VERSION\" && eval '__ms7(){{ printf \"\\033]7;file://%s%s\\007\" \"$HOSTNAME\" \"$PWD\"; }}; if [ -n \"$ZSH_VERSION\" ]; then autoload -Uz add-zsh-hook 2>/dev/null; add-zsh-hook precmd __ms7; else PROMPT_COMMAND=\"__ms7${{PROMPT_COMMAND:+;$PROMPT_COMMAND}}\"; fi; __ms7{alias_part}'\r"
    );
    // 静音匹配 needle：去掉前导空格、行尾 \r 与闭合单引号（宽松匹配，
    // 远端回显为逐字文本，needle 作为整行的前缀子串匹配）
    let echo_needle = prompt_setup
        .trim_end_matches(|c| c == '\r' || c == '\'')
        .trim_start()
        .to_string();
    // Inject a `docker` shell wrapper that uses --format with awk to produce
    // a fixed-width table, completely bypassing terminal-width detection.
    // This ensures CONTAINER ID and NAMES are always fully visible.
    // Skip in fish shell (incompatible syntax).
    const DOCKER_WRAPPER: &[u8] = b" test -z \"$FISH_VERSION\" && docker(){ if [ \"$1\" = ps ] && [ \"$2\" = \"\" ]; then command docker ps --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}\" | awk -F'\\t' 'BEGIN{print \"CONTAINER ID   IMAGE                          STATUS                         NAMES                          PORTS\"}{printf \"%-14s %-30s %-30s %-30s %s\\n\",$1,$3,$4,$2,$5}'; else command docker \"$@\"; fi; }; echo __DOCKER_FN_OK__\r";
    const DOCKER_WRAPPER_NEEDLE: &str = "test -z \"$FISH_VERSION\" && docker(){ if [ \"$1\" = ps ] && [ \"$2\" = \"\" ]; then command docker ps --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}\" | awk -F'\\t' 'BEGIN{print \"CONTAINER ID   IMAGE                          STATUS                         NAMES                          PORTS\"}{printf \"%-14s %-30s %-30s %-30s %s\\n\",$1,$3,$4,$2,$5}'; else command docker \"$@\"; fi; }; echo __DOCKER_FN_OK__";
    const MON_CMD: &[u8] = b"LC_ALL=C PATH=/usr/bin:/bin:/usr/sbin:/sbin; export LC_ALL PATH; while :; do awk '/^cpu /{print}' /proc/stat; awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/{print}' /proc/meminfo; cat /proc/net/dev; echo __DF__; df -kP 2>/dev/null; echo __PS__; top -b -n 2 -d 1 2>/dev/null; echo __MSTICK__; sleep 1; done\n";

    // LS_COLORS 注入值：按文件扩展名/类型给 ls 输出着色（目录/链接/可执行/
    // 压缩包/图片/视频/音频/代码/配置/文档/日志等），配合 alias 强制
    // ls/grep 自动彩色。256 色码（38;5;N）让颜色层次更丰富。
    const LSCOLORS_VALUE: &str = "di=01;34:ln=01;36:so=01;35:do=01;35:pi=40;33:ex=01;32:bd=40;33;01:cd=40;33;01:su=37;41:sg=30;43:tw=30;42:ow=34;42:or=40;31;01:mi=05;41:*.tar=01;31:*.tgz=01;31:*.gz=01;31:*.bz2=01;31:*.xz=01;31:*.zst=01;31:*.zip=01;31:*.7z=01;31:*.rar=01;31:*.jar=01;31:*.war=01;31:*.jpg=38;5;183:*.jpeg=38;5;183:*.png=38;5;183:*.gif=38;5;183:*.webp=38;5;183:*.svg=38;5;183:*.ico=38;5;183:*.bmp=38;5;183:*.mp4=38;5;208:*.mkv=38;5;208:*.avi=38;5;208:*.mov=38;5;208:*.webm=38;5;208:*.mp3=38;5;176:*.flac=38;5;176:*.wav=38;5;176:*.js=38;5;220:*.mjs=38;5;220:*.ts=38;5;220:*.jsx=38;5;220:*.tsx=38;5;220:*.py=38;5;70:*.rs=38;5;202:*.go=38;5;44:*.java=38;5;196:*.c=38;5;81:*.h=38;5;81:*.cpp=38;5;81:*.hpp=38;5;81:*.sh=38;5;71:*.bash=38;5;71:*.json=38;5;214:*.yaml=38;5;214:*.yml=38;5;214:*.toml=38;5;214:*.ini=38;5;214:*.conf=38;5;214:*.html=38;5;203:*.htm=38;5;203:*.css=38;5;75:*.scss=38;5;75:*.vue=38;5;114:*.sql=38;5;140:*.php=38;5;105:*.lua=38;5;51:*.rb=38;5;196:*.pl=38;5;105:*.pdf=38;5;196:*.doc=38;5;51:*.docx=38;5;51:*.xls=38;5;46:*.xlsx=38;5;46:*.ppt=38;5;202:*.pptx=38;5;202:*.md=38;5;253:*.log=38;5;240:*.lock=38;5;240:*.bak=38;5;240:*.tmp=38;5;240:*.patch=38;5;136:*.iso=38;5;129:*.deb=38;5;129:*.rpm=38;5;129:*.apk=38;5;129:*.bin=01;33:*.so=01;33:*.o=38;5;240:*.a=38;5;240";
    // fish 语法不兼容（export/alias），用 && 短路跳过；echo 确认信号放 ; 后总执行
    // 豪华彩色提示符（参考 starship/bash-it 注入式做法，零依赖）：仅 bash、且服务器
    // PS1 本身无色彩码时才覆盖。双行树形：
    //   ┌──(user@host) (分支)
    //   └── ~/path ✗1 $
    // 退出码经 PROMPT_COMMAND 的 $? 取；git 分支用 symbolic-ref（不读 index，网络盘安全）。
    // 刻意不做耗时统计：preexec 需 DEBUG trap，会污染 $? 且干扰用户单步调试，收益不抵风险。
    // 全套 shell 增强（仅 bash）：便利 alias、history 放大+实时落盘+时间戳、
    // man 彩色（LESS_TERMCAP，零依赖）、readline 按键（前缀搜历史/Ctrl+方向按词移动）。
    // 已知取舍：bind 覆盖 ↑/↓ 与用户自定义键位（用户确认接受）；autocd 需 bash4，
    // 单独 2>/dev/null 防老版本报错噪音。
    let lscolors_cmd = format!(
        " test -z \"$FISH_VERSION\" && export LS_COLORS=\"{}\" ; alias ls=\"ls --color=auto\" ; alias grep=\"grep --color=auto\" ; alias diff=\"diff --color=auto\" ; [ -n \"$BASH_VERSION\" ] && {{ alias ll=\"ls -lh\" la=\"ls -lha\" lh=\"ls -lht\" df=\"df -h\" free=\"free -h\" mkdir=\"mkdir -p\" cp=\"cp -i\" mv=\"mv -i\" ; export HISTSIZE=100000 HISTFILESIZE=100000 HISTCONTROL=ignoreboth HISTTIMEFORMAT=\"%F %T  \" ; shopt -s histappend extglob checkwinsize ; shopt -s autocd 2>/dev/null ; export LESS_TERMCAP_mb=$'\\e[1;31m' LESS_TERMCAP_md=$'\\e[1;34m' LESS_TERMCAP_me=$'\\e[0m' LESS_TERMCAP_so=$'\\e[1;44;33m' LESS_TERMCAP_se=$'\\e[0m' LESS_TERMCAP_us=$'\\e[1;32m' LESS_TERMCAP_ue=$'\\e[0m' ; bind '\"\\e[A\":history-search-backward' ; bind '\"\\e[B\":history-search-forward' ; bind '\"\\e[1;5C\":forward-word' ; bind '\"\\e[1;5D\":backward-word' ; bind '\"\\e[3;5~\":kill-word' ; bind '\"\\e[127;5u\":backward-kill-word' ; }} ; [ -n \"$BASH_VERSION\" ] && case \"$PS1\" in *'033['*|*'\\e['*) : ;; *) __ms_pc(){{ local ec=$? g ; __ms_rc=\"\" ; [ $ec -ne 0 ] && __ms_rc=\" \\[\\e[1;31m\\]✗$ec\" ; g=$(git symbolic-ref -q --short HEAD 2>/dev/null) ; __ms_git=\"\" ; [ -n \"$g\" ] && __ms_git=\" \\[\\e[1;35m\\]($g)\" ; }} ; PROMPT_COMMAND=\"__ms_pc;history -a${{PROMPT_COMMAND:+;$PROMPT_COMMAND}}\" ; export PS1='\\[\\e[1;32m\\]┌──(\\u@\\h)$__ms_git\\[\\e[0m\\]\\n\\[\\e[1;32m\\]└── \\[\\e[1;34m\\]\\w$__ms_rc \\[\\e[1;32m\\]\\$ \\[\\e[0m\\]';; esac ; echo __MSCOLOR_OK__\r",
        LSCOLORS_VALUE
    );
    // 静音匹配 needle：去掉前导空格与行尾 \r（与 echo_needle 同规则）
    let lscolors_needle = lscolors_cmd
        .trim_end_matches(|c| c == '\r')
        .trim_start()
        .to_string();

    // 首页路径 cd 命令：连接成功后自动切换到用户配置的 home_path。
    // 使用 2>/dev/null 静默 cd 错误（目录不存在时不报错），
    // echo __MSHOME_OK__ 作为确认标记用于回显静音删除。
    // home_path 为空时不注入此命令，使用服务器默认 home 目录。
    let home_path_trimmed = session.home_path.trim();
    let (cd_home_cmd, cd_home_needle) = if !home_path_trimmed.is_empty() {
        // 转义路径中的单引号，防止注入
        let escaped = home_path_trimmed.replace('\'', "'\\\''");
        let cmd = format!(" cd '{}' 2>/dev/null; echo __MSHOME_OK__\r", escaped);
        let needle = cmd
            .trim_end_matches(|c| c == '\r')
            .trim_start()
            .to_string();
        (Some(cmd), Some(needle))
    } else {
        (None, None)
    };

    let mut handle = Arc::new(handle);
    let mut reconnect_count = 0u32;

    'session: loop {
        // --- Shell channel --------------------------------------------------
        let mut channel = match handle.channel_open_session().await {
            Ok(ch) => ch,
            Err(e) => {
                tracing::warn!("channel_open_session failed: {e}");
                // The SSH connection itself might be dead — break the inner loop
                // to trigger reconnection logic below.
                // We need to set a flag so the reconnect logic knows this was
                // not user-initiated.
                if reconnect_count >= MAX_RECONNECT_ATTEMPTS { break 'session; }
                // Fall through to reconnect logic by breaking the main pump loop.
                // Since we haven't entered the main pump yet, we'll handle
                // reconnection directly here.
                reconnect_count += 1;
                let _ = events.send(SessionEvent::status(format!(
                    "{} ({}/{})", t("通道打开失败，重连中", "channel open failed, reconnecting"),
                    reconnect_count, MAX_RECONNECT_ATTEMPTS
                )));
                tokio::time::sleep(RECONNECT_DELAY).await;
                // Check if user closed during delay
                if let Ok(cmd) = commands.try_recv() {
                    if matches!(cmd, crate::session::SessionCommand::Close) { break 'session; }
                }
                // Reconnect
                let handler = ClientHandler {
                    remote_forwards: remote_forwards.clone(),
                    events: events.clone(),
                    host_id: addr.clone(),
                    known_hosts: load_known_hosts(),
                };
                let reconnect_result = match crate::proxy::resolve(&session.proxy) {
                    Some(p) => {
                        match tokio::time::timeout(CONNECT_TIMEOUT, crate::proxy::connect(&p, &session.host, session.port)).await {
                            Ok(Ok(stream)) => tokio::time::timeout(CONNECT_TIMEOUT, client::connect_stream(config.clone(), stream, handler)).await,
                            _ => { continue 'session; }
                        }
                    }
                    None => {
                        tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config.clone(), addr.as_str(), handler)).await
                    }
                };
                let mut new_handle = match reconnect_result {
                    Ok(Ok(h)) => h,
                    _ => { continue 'session; }
                };
                // Re-authenticate
                let authed = match session.auth {
                    AuthMethod::Password => new_handle.authenticate_password(&session.user, session.password.as_str()).await.unwrap_or(false),
                    AuthMethod::Key => {
                        let raw = session.private_key_path.trim();
                        if raw.is_empty() { continue 'session; }
                        let normalised = raw.replace('\\', "/");
                        let key_path = normalised.strip_suffix(".pub").map(str::to_string).unwrap_or(normalised);
                        let pass = session.password.as_str();
                        match load_secret_key(Path::new(&key_path), if pass.is_empty() { None } else { Some(pass) }) {
                            Ok(keypair) => {
                                let hash = if keypair.algorithm().is_rsa() { Some(HashAlg::Sha256) } else { None };
                                match PrivateKeyWithHashAlg::new(Arc::new(keypair), hash) {
                                    Ok(kwh) => new_handle.authenticate_publickey(&session.user, kwh).await.unwrap_or(false),
                                    Err(_) => false,
                                }
                            }
                            Err(_) => false,
                        }
                    }
                };
                if !authed { continue 'session; }
                handle = Arc::new(new_handle);
                continue 'session;
            }
        };

        if let Err(e) = channel.request_pty(true, "xterm-256color", initial_cols, initial_rows, 0, 0, &[]).await {
            tracing::warn!("request_pty failed: {e}");
            if reconnect_count >= MAX_RECONNECT_ATTEMPTS { break 'session; }
            reconnect_count += 1;
            tokio::time::sleep(RECONNECT_DELAY).await;
            continue 'session;
        }
        if let Err(e) = channel.request_shell(true).await {
            tracing::warn!("request_shell failed: {e}");
            if reconnect_count >= MAX_RECONNECT_ATTEMPTS { break 'session; }
            reconnect_count += 1;
            tokio::time::sleep(RECONNECT_DELAY).await;
            continue 'session;
        }

        if reconnect_count == 0 {
            let _ = events.send(SessionEvent::Connected);
            let _ = events.send(SessionEvent::status(format!(
                "{} {}@{}", t("已连接", "Connected"), session.user, session.host
            )));
        } else {
            let _ = events.send(SessionEvent::Connected);
            let _ = events.send(SessionEvent::status(format!(
                "{} {}@{}", t("已重连", "Reconnected"), session.user, session.host
            )));
            let _ = events.send(SessionEvent::output(
                format!("\r\n\x1b[32m[Dshell] {} {}@{}\x1b[0m\r\n",
                    t("已重连", "Reconnected"), session.user, session.host).as_bytes(),
            ));
        }

        let mut prompt_injected = false;
        let mut suppress_echo = false;
        // 注入命令的回显静音状态：跨数据块累积，直到三段 needle 全部删除
        let mut mute_buffer = String::new();
        let mut mute_echo_removed = false;
        let mut mute_docker_removed = false;
        let mut mute_ok_removed = false;
        let mut mute_colors_removed = false;
        let mut mute_colors_ok_removed = false;
        let mut mute_cdhome_removed = false;
        let mut mute_cdhome_ok_removed = false;
        let mut mute_started = std::time::Instant::now();
        let mut zmodem_done_at: Option<std::time::Instant> = None;
        // 上次 OSC7 上报的 cwd：提示符钩子每条命令执行后都会发 OSC7，
        // 目录未变化时不重复上报，否则前端无法区分 cd 与任意命令，
        // 会导致 SFTP 面板误跟随（如 SFTP 浏览了别的目录后被任意命令拉回）
        let mut last_cwd: Option<String> = None;

        // --- Remote resource monitor (separate exec channel) ----------------
        let mut mon_channel = match handle.channel_open_session().await {
            Ok(ch) => match ch.exec(true, MON_CMD).await {
                Ok(()) => Some(ch),
                Err(e) => { tracing::warn!("monitor exec failed: {e}"); None }
            },
            Err(e) => { tracing::warn!("monitor channel open failed: {e}"); None }
        };
        let mut mon_buf = String::new();
        let mut prev_cpu: Option<(u64, u64)> = None;
        let mut prev_net: std::collections::HashMap<String, (u64, u64)> = std::collections::HashMap::new();
        let mut prev_net_at = std::time::Instant::now();

        // --- Port forwarding / tunnels --------------------------------
        if reconnect_count == 0 {
            if let Some(h) = Arc::get_mut(&mut handle) {
                for f in session.forwards.iter().filter(|f| f.kind == "remote") {
                    let bind = if f.bind_addr.trim().is_empty() { "127.0.0.1".to_string() } else { f.bind_addr.trim().to_string() };
                    match h.tcpip_forward(bind.clone(), f.bind_port as u32).await {
                        Ok(_) => { let _ = events.send(SessionEvent::output(format!("\r\n[Dshell] -R {bind}:{} → {}:{}\r\n", f.bind_port, f.host, f.host_port).as_bytes())); }
                        Err(e) => { let _ = events.send(SessionEvent::output(format!("\r\n[Dshell] -R {bind}:{} request failed: {e}\r\n", f.bind_port).as_bytes())); }
                    }
                }
            }
        }
        let mut forward_tasks: Vec<JoinHandle<()>> = Vec::new();
        for f in &session.forwards {
            match f.kind.as_str() {
                "local" => forward_tasks.push(crate::forward::spawn_local(handle.clone(), f.bind_addr.clone(), f.bind_port, f.host.clone(), f.host_port, events.clone())),
                "dynamic" => forward_tasks.push(crate::forward::spawn_dynamic(handle.clone(), f.bind_addr.clone(), f.bind_port, events.clone())),
                _ => {}
            }
        }

        let mut user_initiated_exit = false;
        let mut exit_status_received = false;

        // --- Main pump ------------------------------------------------------
        loop {
            tokio::select! {
                cmd = commands.recv() => {
                    match cmd {
                        Some(crate::session::SessionCommand::RawInput(bytes)) => {
                            tracing::debug!("ssh channel.data len={} bytes", bytes.len());
                            if let Err(err) = channel.data(&bytes[..]).await {
                                let _ = events.send(SessionEvent::Closed {
                                    reason: format!("{}: {err}", t("写入失败", "write failed")),
                                });
                                break;
                            }
                        }
                        Some(crate::session::SessionCommand::Resize(cols, rows)) => {
                            let _ = channel.window_change(cols, rows, 0, 0).await;
                        }
                        Some(crate::session::SessionCommand::ExecCommand(cmd, result_tx)) => {
                            let h = handle.clone();
                            tokio::spawn(async move {
                                let ch = match h.channel_open_session().await {
                                    Ok(ch) => ch,
                                    Err(e) => { let _ = result_tx.send(Err(format!("open exec channel failed: {e}"))); return; }
                                };
                                let mut ch = match ch.exec(true, cmd.as_bytes()).await {
                                    Ok(()) => ch,
                                    Err(e) => { let _ = result_tx.send(Err(format!("exec request failed: {e}"))); return; }
                                };
                                let mut output = String::new();
                                let mut exit_code: Option<u32> = None;
                                loop {
                                    match ch.wait().await {
                                        Some(ChannelMsg::Data { data }) => { output.push_str(&String::from_utf8_lossy(&data)); }
                                        Some(ChannelMsg::ExtendedData { data, ext: _ }) => { output.push_str(&String::from_utf8_lossy(&data)); }
                                        Some(ChannelMsg::ExitStatus { exit_status }) => { exit_code = Some(exit_status); }
                                        Some(ChannelMsg::Close) | None => break,
                                        _ => {}
                                    }
                                }
                                // 非零退出码追加到输出尾部：调用方（如 MCP）可据此判断命令成败，
                                // 成功路径输出保持原样不影响既有解析逻辑
                                if matches!(exit_code, Some(c) if c != 0) {
                                    output.push_str(&format!("\n[exit code: {}]", exit_code.unwrap()));
                                }
                                let _ = result_tx.send(Ok(output));
                            });
                        }
                        Some(crate::session::SessionCommand::Close) => {
                            user_initiated_exit = true;
                            let _ = channel.eof().await;
                            break;
                        }
                        None => {
                            // Sender dropped — frontend closed the session
                            user_initiated_exit = true;
                            break;
                        }
                    }
                }
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let zmodem_cooldown = zmodem_done_at.is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(2));
                            if !zmodem_cooldown && contains_zmodem_init(&data) {
                                let result = crate::zmodem::receive(&mut channel, &data, &events).await;
                                zmodem_done_at = Some(std::time::Instant::now());
                                match result {
                                    Ok(leftover) => {
                                        if !leftover.is_empty() {
                                            let text = String::from_utf8_lossy(&leftover).into_owned();
                                            if let Some(cwd) = extract_osc7_path(&text) {
                                                if last_cwd.as_deref() != Some(cwd.as_str()) {
                                                    last_cwd = Some(cwd.clone());
                                                    let _ = events.send(SessionEvent::CwdChanged { path: cwd });
                                                }
                                            }
                                            let _ = events.send(SessionEvent::output(text.as_bytes()));
                                        }
                                    }
                                    Err(e) => {
                                        tracing::warn!("zmodem receive failed: {e:#}");
                                        let _ = channel.data(&ZMODEM_CANCEL[..]).await;
                                        let _ = events.send(SessionEvent::output(
                                            format!("\r\n[Dshell] {}: {e}\r\n", t("ZMODEM 接收失败,已取消", "ZMODEM receive failed; cancelled")).as_bytes(),
                                        ));
                                    }
                                }
                                continue;
                            }
                            let mut text = String::from_utf8_lossy(&data).into_owned();
                            if !prompt_injected && !text.trim().is_empty() {
                                prompt_injected = true;
                                suppress_echo = true;
                                mute_started = std::time::Instant::now();
                                let _ = channel.data(prompt_setup.as_bytes()).await;
                                tracing::info!("Injecting DOCKER_WRAPPER shell function");
                                let _ = channel.data(DOCKER_WRAPPER).await;
                                tracing::info!("Injecting LS_COLORS shell integration");
                                let _ = channel.data(lscolors_cmd.as_bytes()).await;
                                // 注入首页路径 cd 命令（仅在 home_path 非空时）
                                if let Some(ref cd_cmd) = cd_home_cmd {
                                    tracing::info!("Injecting home_path cd command: {}", home_path_trimmed);
                                    let _ = channel.data(cd_cmd.as_bytes()).await;
                                }
                            }
                            if suppress_echo {
                                // 注入命令的回显可能被 SSH 分块截断（docker wrapper
                                // 超过 300 字符），必须跨块累积后整体匹配删除。
                                // 静音期间扣留输出，三段 needle 全部删除后一次性放行。
                                mute_buffer.push_str(&text);
                                // 依次删除各 needle 所在整行（含行首提示符）
                                while let Some(pos) = mute_buffer.find(echo_needle.as_str()) {
                                    let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                    let after = pos + echo_needle.len();
                                    let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                    mute_buffer.replace_range(line_start..line_end, "");
                                    mute_echo_removed = true;
                                }
                                while let Some(pos) = mute_buffer.find(DOCKER_WRAPPER_NEEDLE) {
                                    let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                    let after = pos + DOCKER_WRAPPER_NEEDLE.len();
                                    let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                    mute_buffer.replace_range(line_start..line_end, "");
                                    mute_docker_removed = true;
                                }
                                // echo 的输出结果行（可能晚于回显若干块到达）
                                while let Some(pos) = mute_buffer.find("__DOCKER_FN_OK__") {
                                    let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                    let after = pos + "__DOCKER_FN_OK__".len();
                                    let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                    mute_buffer.replace_range(line_start..line_end, "");
                                    mute_ok_removed = true;
                                }
                                // LS_COLORS 注入命令的回显行与确认输出行
                                while let Some(pos) = mute_buffer.find(lscolors_needle.as_str()) {
                                    let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                    let after = pos + lscolors_needle.len();
                                    let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                    mute_buffer.replace_range(line_start..line_end, "");
                                    mute_colors_removed = true;
                                }
                                while let Some(pos) = mute_buffer.find("__MSCOLOR_OK__") {
                                    let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                    let after = pos + "__MSCOLOR_OK__".len();
                                    let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                    mute_buffer.replace_range(line_start..line_end, "");
                                    mute_colors_ok_removed = true;
                                }
                                // 首页路径 cd 命令的回显行与确认标记行
                                if let Some(ref needle) = cd_home_needle {
                                    while let Some(pos) = mute_buffer.find(needle.as_str()) {
                                        let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                        let after = pos + needle.len();
                                        let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                        mute_buffer.replace_range(line_start..line_end, "");
                                        mute_cdhome_removed = true;
                                    }
                                    while let Some(pos) = mute_buffer.find("__MSHOME_OK__") {
                                        let line_start = mute_buffer[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                                        let after = pos + "__MSHOME_OK__".len();
                                        let line_end = mute_buffer[after..].find('\n').map(|i| after + i + 1).unwrap_or(mute_buffer.len());
                                        mute_buffer.replace_range(line_start..line_end, "");
                                        mute_cdhome_ok_removed = true;
                                    }
                                } else {
                                    // home_path 为空时直接标记为已删除
                                    mute_cdhome_removed = true;
                                    mute_cdhome_ok_removed = true;
                                }
                                let done = mute_echo_removed && mute_docker_removed && mute_ok_removed
                                    && mute_colors_removed && mute_colors_ok_removed
                                    && mute_cdhome_removed && mute_cdhome_ok_removed;
                                // 兜底：远端禁用回显时 needle 不会出现，超时/超量后放行
                                let give_up = mute_started.elapsed() > std::time::Duration::from_secs(8)
                                    || mute_buffer.len() > 64 * 1024;
                                if done || give_up {
                                    if !done {
                                        tracing::warn!("injection echo mute gave up, releasing {} bytes", mute_buffer.len());
                                    }
                                    suppress_echo = false;
                                    text = std::mem::take(&mut mute_buffer);
                                } else {
                                    // 继续扣留，等待后续数据块补全回显
                                    continue;
                                }
                            }
                            if let Some(cwd) = extract_osc7_path(&text) {
                                // 目录未变化时不重复上报（避免 SFTP 面板被任意命令误跟随）
                                if last_cwd.as_deref() != Some(cwd.as_str()) {
                                    last_cwd = Some(cwd.clone());
                                    let _ = events.send(SessionEvent::CwdChanged { path: cwd });
                                }
                            }
                            let _ = events.send(SessionEvent::output(text.as_bytes()));
                        }
                        Some(ChannelMsg::ExtendedData { data, ext: _ }) => {
                            let text = String::from_utf8_lossy(&data);
                            let _ = events.send(SessionEvent::output(text.as_bytes()));
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            let _ = events.send(SessionEvent::status(format!(
                                "{} (code {exit_status})", t("远程进程退出", "remote process exited")
                            )));
                            // User typed exit — don't auto-reconnect
                            exit_status_received = true;
                        }
                        Some(ChannelMsg::Close) | None => {
                            break;
                        }
                        _ => {}
                    }
                }
                mon = async {
                    match mon_channel.as_mut() {
                        Some(ch) => ch.wait().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match mon {
                        Some(ChannelMsg::Data { data }) => {
                            mon_buf.push_str(&String::from_utf8_lossy(&data));
                            while let Some(idx) = mon_buf.find("__MSTICK__") {
                                let block = mon_buf[..idx].to_string();
                                let rest = mon_buf[idx + "__MSTICK__".len()..].trim_start_matches(['\r', '\n']).to_string();
                                mon_buf = rest;
                                if let Some(stats) = parse_monitor_block(&block, &mut prev_cpu, &mut prev_net, &mut prev_net_at) {
                                    let _ = events.send(stats);
                                }
                            }
                            const MON_BUF_CAP: usize = 1 << 20;
                            if mon_buf.len() > MON_BUF_CAP { mon_buf.clear(); }
                        }
                        Some(ChannelMsg::Close) | None => { mon_channel = None; }
                        _ => {}
                    }
                }
            }
        }

        // Tear down port-forward listeners
        for task in forward_tasks { task.abort(); }
        let _ = handle.disconnect(Disconnect::ByApplication, "bye", "").await;
        tracing::warn!("ssh connection closed ({}@{})", session.user, session.host);

        // Don't reconnect if the user initiated the exit (Close command, exit command, or sender dropped)
        if user_initiated_exit || exit_status_received {
            break 'session;
        }

        // --- Auto-reconnect ---
        reconnect_count += 1;
        if reconnect_count > MAX_RECONNECT_ATTEMPTS {
            break 'session;
        }

        let _ = events.send(SessionEvent::status(format!(
            "{} ({}/{}) {}s 后重连...",
            t("连接断开", "Connection lost"), reconnect_count, MAX_RECONNECT_ATTEMPTS, RECONNECT_DELAY.as_secs()
        )));

        tokio::time::sleep(RECONNECT_DELAY).await;

        // Check if user closed during delay
        if let Ok(cmd) = commands.try_recv() {
            if matches!(cmd, crate::session::SessionCommand::Close) { break 'session; }
        }

        let _ = events.send(SessionEvent::status(format!(
            "{} ({}/{})", t("重连中", "Reconnecting"), reconnect_count, MAX_RECONNECT_ATTEMPTS
        )));

        // Reconnect
        let handler = ClientHandler {
            remote_forwards: remote_forwards.clone(),
            events: events.clone(),
            host_id: addr.clone(),
            known_hosts: load_known_hosts(),
        };

        let reconnect_result = match crate::proxy::resolve(&session.proxy) {
            Some(p) => {
                match tokio::time::timeout(CONNECT_TIMEOUT, crate::proxy::connect(&p, &session.host, session.port)).await {
                    Ok(Ok(stream)) => tokio::time::timeout(CONNECT_TIMEOUT, client::connect_stream(config.clone(), stream, handler)).await,
                    _ => { continue 'session; }
                }
            }
            None => {
                tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config.clone(), addr.as_str(), handler)).await
            }
        };

        let mut new_handle = match reconnect_result {
            Ok(Ok(h)) => h,
            _ => { continue 'session; }
        };

        // Re-authenticate
        let authed = match session.auth {
            AuthMethod::Password => new_handle.authenticate_password(&session.user, session.password.as_str()).await.unwrap_or(false),
            AuthMethod::Key => {
                let raw = session.private_key_path.trim();
                if raw.is_empty() { continue 'session; }
                let normalised = raw.replace('\\', "/");
                let key_path = normalised.strip_suffix(".pub").map(str::to_string).unwrap_or(normalised);
                let pass = session.password.as_str();
                match load_secret_key(Path::new(&key_path), if pass.is_empty() { None } else { Some(pass) }) {
                    Ok(keypair) => {
                        let hash = if keypair.algorithm().is_rsa() { Some(HashAlg::Sha256) } else { None };
                        match PrivateKeyWithHashAlg::new(Arc::new(keypair), hash) {
                            Ok(kwh) => new_handle.authenticate_publickey(&session.user, kwh).await.unwrap_or(false),
                            Err(_) => false,
                        }
                    }
                    Err(_) => false,
                }
            }
        };

        if !authed { continue 'session; }

        handle = Arc::new(new_handle);
        // continue 'session to restart shell + main loop with the new handle
    }

    let _ = events.send(SessionEvent::Closed {
        reason: t("连接已关闭", "connection closed").into(),
    });
    Ok(())
}

/// Parse one monitor sample into a SessionEvent::ResourceStats.
fn parse_monitor_block(
    block: &str,
    prev: &mut Option<(u64, u64)>,
    prev_net: &mut std::collections::HashMap<String, (u64, u64)>,
    prev_net_at: &mut std::time::Instant,
) -> Option<SessionEvent> {
    use crate::session::{DiskInfoSerde, ProcInfoSerde};

    let mut cpu_total = 0u64;
    let mut cpu_idle = 0u64;
    let mut have_cpu = false;
    let mut mem_total = 0u64;
    let mut mem_avail = 0u64;
    let mut swap_total = 0u64;
    let mut swap_free = 0u64;
    let mut net_now: Vec<(String, u64, u64)> = Vec::new();
    let mut disks: Vec<DiskInfoSerde> = Vec::new();
    let mut procs: Vec<ProcInfoSerde> = Vec::new();

    enum Section {
        Top,
        Df,
        Ps,
    }
    let mut section = Section::Top;
    const MAX_MON_ENTRIES: usize = 64;
    let mut df_header_seen = false;
    let mut top_header_count = 0u32;

    for line in block.lines() {
        if line == "__DF__" {
            section = Section::Df;
            df_header_seen = false;
            continue;
        }
        if line == "__PS__" {
            section = Section::Ps;
            top_header_count = 0;
            continue;
        }
        match section {
            Section::Df => {
                if !df_header_seen {
                    df_header_seen = true;
                    continue;
                }
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() >= 6 {
                    let total_kb: u64 = parts[1].parse().unwrap_or(0);
                    let used_kb: u64 = parts[2].parse().unwrap_or(0);
                    if total_kb > 0 {
                        disks.push(DiskInfoSerde {
                            mount: parts[5].to_string(),
                            used_mib: used_kb / 1024,
                            total_mib: total_kb / 1024,
                        });
                    }
                }
                continue;
            }
            Section::Ps => {
                // With `top -b -n 2 -d 1`, the first iteration shows
                // cumulative CPU% since boot; the second shows real-time
                // CPU% over the 1-second interval. We only keep the second
                // iteration's data by clearing procs when the header appears
                // again.
                if line.trim_start().starts_with("PID") {
                    top_header_count += 1;
                    if top_header_count >= 2 {
                        // Second iteration — discard first-iteration data
                        procs.clear();
                    }
                    continue;
                }
                // Only parse process lines from the second iteration
                if top_header_count < 2 {
                    continue;
                }
                if procs.len() >= 30 {
                    continue;
                }
                let trimmed = line.trim();
                // Only parse lines that start with a number (PID)
                let first_char = trimmed.chars().next();
                if !first_char.is_some_and(|c| c.is_ascii_digit()) {
                    continue;
                }
                let parts: Vec<&str> = trimmed.split_whitespace().collect();
                if parts.len() >= 12 {
                    let pid: u32 = parts[0].parse().unwrap_or(0);
                    let cpu: f32 = parts[8].parse().unwrap_or(0.0);
                    let mem: f32 = parts[9].parse().unwrap_or(0.0);
                    if pid > 0 {
                        let command = parts[11..].join(" ");
                        procs.push(ProcInfoSerde {
                            pid,
                            user: parts[1].to_string(),
                            cpu,
                            mem,
                            command: if command.len() > 200 {
                                // 必须按字符截断：按字节切片落在多字节字符中间会 panic（panic=abort 整应用闪退）
                                command.chars().take(200).collect()
                            } else {
                                command
                            },
                        });
                    }
                }
                continue;
            }
            Section::Top => {}
        }
        if let Some(rest) = line.strip_prefix("cpu ") {
            let nums: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|x| x.parse().ok())
                .collect();
            if nums.len() >= 4 {
                cpu_total = nums.iter().copied().fold(0u64, u64::saturating_add);
                cpu_idle = nums[3].saturating_add(nums.get(4).copied().unwrap_or(0));
                have_cpu = true;
            }
        } else if let Some(v) = line.strip_prefix("MemTotal:") {
            mem_total = parse_meminfo_kib(v);
        } else if let Some(v) = line.strip_prefix("MemAvailable:") {
            mem_avail = parse_meminfo_kib(v);
        } else if let Some(v) = line.strip_prefix("SwapTotal:") {
            swap_total = parse_meminfo_kib(v);
        } else if let Some(v) = line.strip_prefix("SwapFree:") {
            swap_free = parse_meminfo_kib(v);
        } else if net_now.len() < MAX_MON_ENTRIES {
            if let Some((iface, counters)) = parse_net_dev_line(line) {
                net_now.push((iface, counters.0, counters.1));
            }
        }
    }

    let now = std::time::Instant::now();
    let elapsed = now.duration_since(*prev_net_at).as_secs_f64().max(0.001);
    let mut net_rx_per_sec: u64 = 0;
    let mut net_tx_per_sec: u64 = 0;
    if !net_now.is_empty() {
        for (iface, rx, tx) in &net_now {
            if let Some((prx, ptx)) = prev_net.get(iface) {
                net_rx_per_sec = net_rx_per_sec.saturating_add((rx.saturating_sub(*prx) as f64 / elapsed) as u64);
                net_tx_per_sec = net_tx_per_sec.saturating_add((tx.saturating_sub(*ptx) as f64 / elapsed) as u64);
            }
        }
        prev_net.clear();
        for (iface, rx, tx) in &net_now {
            prev_net.insert(iface.clone(), (*rx, *tx));
        }
        *prev_net_at = now;
    }

    let cpu_percent = if have_cpu {
        let result = match *prev {
            Some((ptotal, pidle)) => {
                let dt = cpu_total.saturating_sub(ptotal);
                let di = cpu_idle.saturating_sub(pidle);
                if dt > 0 {
                    (1.0 - di as f32 / dt as f32).clamp(0.0, 1.0)
                } else {
                    0.0
                }
            }
            None => 0.0,
        };
        *prev = Some((cpu_total, cpu_idle));
        result
    } else {
        0.0
    };

    if mem_total == 0 {
        return None;
    }

    let mem_used_kib = mem_total.saturating_sub(mem_avail);
    let swap_used_kib = swap_total.saturating_sub(swap_free);

    // Build network interface stats
    let mut net_ifaces = Vec::new();
    let mut net_iface_stats = std::collections::HashMap::new();
    for (iface, rx, tx) in &net_now {
        if iface != "lo" {
            net_ifaces.push(iface.clone());
            net_iface_stats.insert(
                iface.clone(),
                crate::session::NetIfaceStats {
                    rx: (*rx as f64 / elapsed) as u64,
                    tx: (*tx as f64 / elapsed) as u64,
                },
            );
        }
    }

Some(SessionEvent::ResourceStats {
cpu_percent: cpu_percent * 100.0,
        mem_used_mib: mem_used_kib / 1024,
        mem_total_mib: mem_total / 1024,
        swap_used_mib: swap_used_kib / 1024,
        swap_total_mib: swap_total / 1024,
        net_rx_per_sec,
        net_tx_per_sec,
        net_ifaces,
        net_iface_stats,
        disks,
        procs,
    })
}

fn parse_meminfo_kib(s: &str) -> u64 {
    s.split_whitespace()
        .next()
        .and_then(|x| x.parse().ok())
        .unwrap_or(0)
}

fn parse_net_dev_line(line: &str) -> Option<(String, (u64, u64))> {
    let (name, rest) = line.split_once(':')?;
    let iface = name.trim();
    if iface.is_empty() || iface == "lo" || iface.contains(' ') {
        return None;
    }
    let nums: Vec<u64> = rest
        .split_whitespace()
        .filter_map(|x| x.parse().ok())
        .collect();
    if nums.len() < 9 {
        return None;
    }
    Some((iface.to_string(), (nums[0], nums[8])))
}
