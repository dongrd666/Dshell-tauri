//! Minimal ZMODEM **receiver** — the `rz` side of an `sz` transfer.
//!
//! When the user runs `sz <file>` in the terminal, the remote starts a ZMODEM
//! send. We implement just enough of the protocol to receive: reply to ZRQINIT
//! with ZRINIT, accept ZFILE, drive the transfer with ZRPOS/ZACK, collect the
//! ZDATA subpackets into a local file, and finish on ZEOF/ZFIN. Files land in
//! the user's Downloads directory.

use crate::i18n::t;
use crate::session::SessionEvent;
use anyhow::{bail, Context, Result};
use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::UnboundedSender;

const ZRQINIT: u8 = 0;
const ZRINIT: u8 = 1;
const ZACK: u8 = 3;
const ZFILE: u8 = 4;
const ZNAK: u8 = 6;
const ZABORT: u8 = 7;
const ZFIN: u8 = 8;
const ZRPOS: u8 = 9;
const ZDATA: u8 = 10;
const ZEOF: u8 = 11;
const ZCAN: u8 = 16;

const ZDLE: u8 = 0x18;
const ZPAD: u8 = b'*';
const ZBIN: u8 = b'A';
const ZHEX: u8 = b'B';
const ZBIN32: u8 = b'C';

const ZCRCE: u8 = b'h';
const ZCRCG: u8 = b'i';
const ZCRCQ: u8 = b'j';
const ZCRCW: u8 = b'k';
const ZRUB0: u8 = b'l';
const ZRUB1: u8 = b'm';

const CANFDX: u8 = 0x01;
const CANOVIO: u8 = 0x02;
const CANFC32: u8 = 0x20;

pub async fn receive(
    channel: &mut Channel<Msg>,
    first: &[u8],
    events: &UnboundedSender<SessionEvent>,
) -> Result<Vec<u8>> {
    let dest = download_dir();
    tokio::fs::create_dir_all(&dest)
        .await
        .with_context(|| format!("create download dir {}", dest.display()))?;

    let mut rx = Rx::new(channel, first);
    let mut received = 0u32;
    let mut cur: Option<CurFile> = None;

    loop {
        let (ftype, hdr) = rx.read_header().await?;
        tracing::debug!("zmodem rx header type={ftype} data={hdr:02x?}");
        match ftype {
            ZRQINIT => rx.send_hex(ZRINIT, [0, 0, 0, CANFDX | CANOVIO | CANFC32]).await?,
            ZFILE => {
                let (sub, _end) = rx.read_subpacket(true).await?;
                let nul = sub.iter().position(|&b| b == 0).unwrap_or(sub.len());
                let name = sanitize(&String::from_utf8_lossy(&sub[..nul]));
                let size = sub
                    .get(nul + 1..)
                    .map(|rest| String::from_utf8_lossy(rest))
                    .and_then(|s| s.split_whitespace().next().map(str::to_owned))
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                let path = dest.join(&name);
                let file = tokio::fs::File::create(&path)
                    .await
                    .with_context(|| format!("create {}", path.display()))?;
                let id = format!("zmodem-{}", uuid::Uuid::new_v4());
                emit(events, &id, &name, 0, size, 0, "");
                cur = Some(CurFile {
                    file,
                    name,
                    id,
                    size,
                    written: 0,
                });
                rx.send_hex(ZRPOS, 0u32.to_le_bytes()).await?;
            }
            ZDATA => {
                loop {
                    let (chunk, end) = rx.read_subpacket(true).await?;
                    if let Some(c) = cur.as_mut() {
                        c.file.write_all(&chunk).await.context("write file")?;
                        c.written += chunk.len() as u64;
                        emit(events, &c.id, &c.name, c.written, c.size.max(c.written), 0, "");
                    }
                    match end {
                        ZCRCG => continue,
                        ZCRCQ => {
                            let pos = cur.as_ref().map(|c| c.written).unwrap_or(0) as u32;
                            rx.send_hex(ZACK, pos.to_le_bytes()).await?;
                        }
                        ZCRCE => break,
                        ZCRCW => {
                            let pos = cur.as_ref().map(|c| c.written).unwrap_or(0) as u32;
                            rx.send_hex(ZACK, pos.to_le_bytes()).await?;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            ZEOF => {
                if let Some(mut c) = cur.take() {
                    c.file.flush().await.context("flush file")?;
                    emit(events, &c.id, &c.name, c.written, c.size.max(c.written), 1, "");
                    received += 1;
                }
                break;
            }
            ZFIN => break,
            ZCAN | ZABORT => bail!("{}", t("传输被远端取消", "transfer aborted by sender")),
            ZNAK => {}
            _ => tracing::debug!("zmodem: ignoring unhandled frame type {ftype}"),
        }
    }

    if received > 0 {
        let _ = rx
            .send_hex(ZRINIT, [0, 0, 0, CANFDX | CANOVIO | CANFC32])
            .await;
        let _ = rx.send_hex(ZFIN, [0, 0, 0, 0]).await;
        let _ = tokio::time::timeout(Duration::from_millis(800), async {
            for _ in 0..64 {
                match rx.byte().await {
                    Ok(b) if is_close_byte(b) => continue,
                    Ok(b) => {
                        rx.buf.push_front(b);
                        break;
                    }
                    Err(_) => break,
                }
            }
        })
        .await;
    }

    let _ = events.send(SessionEvent::output(
        format!(
            "\r\n[Dshell] {} {} → {}\r\n",
            received,
            t("个文件已通过 sz 下载到", "file(s) downloaded via sz to"),
            dest.display()
        )
        .as_bytes(),
    ));
    Ok(rx.buf.drain(..).collect())
}

struct CurFile {
    file: tokio::fs::File,
    name: String,
    id: String,
    size: u64,
    written: u64,
}

struct Rx<'a> {
    ch: &'a mut Channel<Msg>,
    buf: VecDeque<u8>,
    closed: bool,
}

impl<'a> Rx<'a> {
    fn new(ch: &'a mut Channel<Msg>, first: &[u8]) -> Self {
        Rx {
            ch,
            buf: first.iter().copied().collect(),
            closed: false,
        }
    }

    async fn byte(&mut self) -> Result<u8> {
        loop {
            if let Some(b) = self.buf.pop_front() {
                return Ok(b);
            }
            if self.closed {
                bail!("channel closed during ZMODEM");
            }
            let msg = tokio::time::timeout(Duration::from_secs(30), self.ch.wait())
                .await
                .map_err(|_| anyhow::anyhow!("ZMODEM read timed out"))?;
            match msg {
                Some(ChannelMsg::Data { data }) => self.buf.extend(data.iter().copied()),
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    self.buf.extend(data.iter().copied())
                }
                Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => self.closed = true,
                _ => {}
            }
        }
    }

    async fn zbyte(&mut self) -> Result<u8> {
        let b = self.byte().await?;
        if b != ZDLE {
            return Ok(b);
        }
        let e = self.byte().await?;
        Ok(match e {
            ZRUB0 => 0x7f,
            ZRUB1 => 0xff,
            _ => e ^ 0x40,
        })
    }

    async fn read_header(&mut self) -> Result<(u8, [u8; 4])> {
        loop {
            if self.byte().await? != ZDLE {
                continue;
            }
            match self.byte().await? {
                ZHEX => return self.read_hex_header().await,
                ZBIN => return self.read_bin_header(false).await,
                ZBIN32 => return self.read_bin_header(true).await,
                _ => continue,
            }
        }
    }

    async fn read_hex_header(&mut self) -> Result<(u8, [u8; 4])> {
        let mut bytes = [0u8; 5];
        for b in bytes.iter_mut() {
            *b = self.hex_byte().await?;
        }
        let crc_hi = self.hex_byte().await?;
        let crc_lo = self.hex_byte().await?;
        let crc = u16::from_be_bytes([crc_hi, crc_lo]);
        if crc16(&bytes) != crc {
            bail!("hex header CRC mismatch");
        }
        for _ in 0..3 {
            match self.byte().await? {
                b'\n' => break,
                _ => continue,
            }
        }
        Ok((bytes[0], [bytes[1], bytes[2], bytes[3], bytes[4]]))
    }

    async fn read_bin_header(&mut self, crc32: bool) -> Result<(u8, [u8; 4])> {
        let mut bytes = [0u8; 5];
        for b in bytes.iter_mut() {
            *b = self.zbyte().await?;
        }
        if crc32 {
            let mut c = [0u8; 4];
            for b in c.iter_mut() {
                *b = self.zbyte().await?;
            }
            if crc32_of(&bytes) != u32::from_le_bytes(c) {
                bail!("bin32 header CRC mismatch");
            }
        } else {
            let hi = self.zbyte().await?;
            let lo = self.zbyte().await?;
            if crc16(&bytes) != u16::from_be_bytes([hi, lo]) {
                bail!("bin16 header CRC mismatch");
            }
        }
        Ok((bytes[0], [bytes[1], bytes[2], bytes[3], bytes[4]]))
    }

    async fn read_subpacket(&mut self, crc32: bool) -> Result<(Vec<u8>, u8)> {
        let mut data = Vec::new();
        loop {
            let b = self.byte().await?;
            if b != ZDLE {
                data.push(b);
                continue;
            }
            let e = self.byte().await?;
            match e {
                ZCRCE | ZCRCG | ZCRCQ | ZCRCW => {
                    let mut crcbuf = data.clone();
                    crcbuf.push(e);
                    if crc32 {
                        let mut c = [0u8; 4];
                        for x in c.iter_mut() {
                            *x = self.zbyte().await?;
                        }
                        if crc32_of(&crcbuf) != u32::from_le_bytes(c) {
                            bail!("subpacket CRC-32 mismatch");
                        }
                    } else {
                        let hi = self.zbyte().await?;
                        let lo = self.zbyte().await?;
                        if crc16(&crcbuf) != u16::from_be_bytes([hi, lo]) {
                            bail!("subpacket CRC-16 mismatch");
                        }
                    }
                    return Ok((data, e));
                }
                ZRUB0 => data.push(0x7f),
                ZRUB1 => data.push(0xff),
                _ => data.push(e ^ 0x40),
            }
        }
    }

    async fn hex_byte(&mut self) -> Result<u8> {
        let hi = from_hex(self.byte().await?)?;
        let lo = from_hex(self.byte().await?)?;
        Ok((hi << 4) | lo)
    }

    async fn send_hex(&mut self, ftype: u8, data: [u8; 4]) -> Result<()> {
        let payload = [ftype, data[0], data[1], data[2], data[3]];
        let crc = crc16(&payload);
        let mut out = vec![ZPAD, ZPAD, ZDLE, ZHEX];
        for &b in &payload {
            out.extend_from_slice(&hex_digits(b));
        }
        out.extend_from_slice(&hex_digits((crc >> 8) as u8));
        out.extend_from_slice(&hex_digits((crc & 0xff) as u8));
        out.extend_from_slice(b"\r\n");
        if ftype != ZACK && ftype != ZFIN {
            out.push(0x11);
        }
        self.ch.data(&out[..]).await.context("zmodem send header")?;
        Ok(())
    }
}

fn is_close_byte(b: u8) -> bool {
    matches!(b,
        b'*' | ZDLE | b'A' | b'B' | b'C' | b'O'
        | b'\r' | b'\n' | 0x8a | 0x11
        | b'0'..=b'9' | b'a'..=b'f')
}

fn download_dir() -> PathBuf {
    directories::UserDirs::new()
        .and_then(|u| u.download_dir().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| std::env::temp_dir().join("Dshell"))
}

fn sanitize(name: &str) -> String {
    let base = name.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(name);
    let cleaned: String = base
        .chars()
        .filter(|c| !matches!(c, '\0' | '/' | '\\'))
        .collect();
    let cleaned = cleaned
        .trim_end_matches(|c| c == '.' || c == ' ')
        .trim_start_matches(' ');
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        "download".to_string()
    } else {
        cleaned.to_string()
    }
}

fn emit(
    events: &UnboundedSender<SessionEvent>,
    id: &str,
    name: &str,
    transferred: u64,
    total: u64,
    state: u8,
    msg: &str,
) {
    let percent = if total > 0 {
        (transferred as f32 / total as f32) * 100.0
    } else {
        0.0
    };
    // 生成当前时间戳
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let _ = events.send(SessionEvent::TransferProgress {
        id: id.to_string(),
        name: name.to_string(),
        detail: msg.to_string(),
        percent,
        state,
        is_upload: false,
        timestamp,
    });
}

fn hex_digits(b: u8) -> [u8; 2] {
    const H: &[u8; 16] = b"0123456789abcdef";
    [H[(b >> 4) as usize], H[(b & 0x0f) as usize]]
}

fn from_hex(c: u8) -> Result<u8> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => bail!("invalid hex digit {c:#x}"),
    }
}

fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn crc32_of(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}
