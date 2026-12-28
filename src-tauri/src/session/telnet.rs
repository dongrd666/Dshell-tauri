//! Telnet session worker.
//!
//! Like `serial`, this mirrors `spawn_session`'s public surface so the terminal
//! UI is reused unchanged. Telnet is just a TCP byte stream with in-band option
//! negotiation (RFC 854/855).

use anyhow::{Context, Result};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

use crate::config::Session;
use crate::i18n::t;
use crate::session::{SessionCommand, SessionEvent};

const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;

const OPT_ECHO: u8 = 1;
const OPT_SGA: u8 = 3;
const OPT_NAWS: u8 = 31;

pub fn spawn_telnet_session(
    runtime: &tokio::runtime::Handle,
    tab_id: String,
    session: Session,
    initial_cols: u32,
    initial_rows: u32,
) -> (super::SessionHandle, UnboundedReceiver<SessionEvent>) {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<SessionCommand>();
    let (evt_tx, evt_rx) = mpsc::unbounded_channel::<SessionEvent>();

    let evt_for_task = evt_tx.clone();
    let join = runtime.spawn(async move {
        if let Err(err) =
            run_telnet(session, cmd_rx, evt_for_task.clone(), initial_cols, initial_rows).await
        {
            let _ = evt_for_task.send(SessionEvent::Closed {
                reason: format!("{err:#}"),
            });
        }
    });

    (
        super::SessionHandle {
            tab_id,
            commands: cmd_tx,
            join,
            sftp: None,
            label: String::new(),
            gen: 0,
        },
        evt_rx,
    )
}

enum TnState {
    Data,
    Iac,
    Opt(u8),
    Sub,
    SubIac,
}

fn naws_subneg(cols: u32, rows: u32) -> Vec<u8> {
    let w = (cols.clamp(1, u16::MAX as u32)) as u16;
    let h = (rows.clamp(1, u16::MAX as u32)) as u16;
    let mut v = vec![IAC, SB, OPT_NAWS];
    for b in [(w >> 8) as u8, (w & 0xff) as u8, (h >> 8) as u8, (h & 0xff) as u8] {
        v.push(b);
        if b == IAC {
            v.push(IAC);
        }
    }
    v.extend_from_slice(&[IAC, SE]);
    v
}

async fn run_telnet(
    session: Session,
    mut commands: UnboundedReceiver<SessionCommand>,
    events: UnboundedSender<SessionEvent>,
    initial_cols: u32,
    initial_rows: u32,
) -> Result<()> {
    let host = session.host.trim().to_string();
    let port = if session.port == 0 { 23 } else { session.port };
    let addr = format!("{host}:{port}");

    let _ = events.send(SessionEvent::status(format!(
        "{} {} ...",
        t("Telnet 连接中", "Telnet connecting"),
        addr
    )));

    let stream = match crate::proxy::resolve(&session.proxy) {
        Some(p) => {
            let _ = events.send(SessionEvent::status(format!(
                "{} {} → {}",
                t("经代理连接", "via proxy"),
                crate::proxy::describe(&p),
                addr
            )));
            crate::proxy::connect(&p, &host, port)
                .await
                .with_context(|| format!("proxy connect to {addr} failed"))?
        }
        None => TcpStream::connect(&addr)
            .await
            .with_context(|| format!("connect {addr} failed"))?,
    };
    let _ = stream.set_nodelay(true);

    let _ = events.send(SessionEvent::Connected);
    let _ = events.send(SessionEvent::status(format!(
        "{} {}",
        t("已连接", "Connected"),
        addr
    )));

    let (mut rd, mut wr) = tokio::io::split(stream);

    let mut hello = vec![IAC, WILL, OPT_SGA, IAC, WILL, OPT_NAWS];
    hello.extend_from_slice(&naws_subneg(initial_cols, initial_rows));
    wr.write_all(&hello).await.context("telnet write hello")?;
    wr.flush().await.ok();

    let mut state = TnState::Data;
    let mut buf = [0u8; 4096];

    loop {
        tokio::select! {
            cmd = commands.recv() => {
                match cmd {
                    Some(SessionCommand::RawInput(bytes)) => {
                        tracing::debug!("telnet write len={} bytes", bytes.len());
                        let mut out = Vec::with_capacity(bytes.len());
                        for b in bytes {
                            out.push(b);
                            if b == IAC { out.push(IAC); }
                        }
                        if wr.write_all(&out).await.is_err() {
                            let _ = events.send(SessionEvent::Closed {
                                reason: t("写入失败", "write failed").into(),
                            });
                            break;
                        }
                        let _ = wr.flush().await;
                    }
                    Some(SessionCommand::Resize(cols, rows)) => {
                        let _ = wr.write_all(&naws_subneg(cols, rows)).await;
                        let _ = wr.flush().await;
                    }
                    Some(SessionCommand::ExecCommand(_, tx)) => {
                        let _ = tx.send(Err("telnet session does not support exec".to_string()));
                    }
                    Some(SessionCommand::Close) | None => break,
                }
            }
            r = rd.read(&mut buf) => {
                match r {
                    Ok(0) => break,
                    Ok(n) => {
                        let mut data = Vec::with_capacity(n);
                        let mut replies: Vec<u8> = Vec::new();
                        process_incoming(&buf[..n], &mut state, &mut data, &mut replies);
                        if !replies.is_empty() {
                            let _ = wr.write_all(&replies).await;
                            let _ = wr.flush().await;
                        }
                        if !data.is_empty() {
                            let _ = events.send(SessionEvent::output(&data));
                        }
                    }
                    Err(e) => {
                        let _ = events.send(SessionEvent::Closed {
                            reason: format!("{}: {e}", t("读取错误", "read error")),
                        });
                        break;
                    }
                }
            }
        }
    }

    let _ = events.send(SessionEvent::Closed {
        reason: t("连接已关闭", "connection closed").into(),
    });
    Ok(())
}

fn process_incoming(input: &[u8], state: &mut TnState, data: &mut Vec<u8>, replies: &mut Vec<u8>) {
    for &b in input {
        match *state {
            TnState::Data => {
                if b == IAC {
                    *state = TnState::Iac;
                } else {
                    data.push(b);
                }
            }
            TnState::Iac => match b {
                IAC => {
                    data.push(IAC);
                    *state = TnState::Data;
                }
                DO | DONT | WILL | WONT => *state = TnState::Opt(b),
                SB => *state = TnState::Sub,
                _ => *state = TnState::Data,
            },
            TnState::Opt(cmd) => {
                respond_negotiation(cmd, b, replies);
                *state = TnState::Data;
            }
            TnState::Sub => {
                if b == IAC {
                    *state = TnState::SubIac;
                }
            }
            TnState::SubIac => {
                if b == SE {
                    *state = TnState::Data;
                } else {
                    *state = TnState::Sub;
                }
            }
        }
    }
}

fn respond_negotiation(cmd: u8, opt: u8, replies: &mut Vec<u8>) {
    match cmd {
        DO => {
            let accept = matches!(opt, OPT_SGA | OPT_NAWS);
            replies.extend_from_slice(&[IAC, if accept { WILL } else { WONT }, opt]);
        }
        DONT => replies.extend_from_slice(&[IAC, WONT, opt]),
        WILL => {
            let accept = matches!(opt, OPT_ECHO | OPT_SGA);
            replies.extend_from_slice(&[IAC, if accept { DO } else { DONT }, opt]);
        }
        WONT => replies.extend_from_slice(&[IAC, DONT, opt]),
        _ => {}
    }
}
