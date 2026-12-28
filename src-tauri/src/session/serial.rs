//! Serial-port session worker.
//!
//! Mirrors the public surface of `spawn_session` so the rest of the
//! UI pipeline (terminal output, key input, tab lifecycle) is reused
//! unchanged.
//!
//! Unlike SSH there is no remote PTY, no SFTP and no resource monitor — a
//! serial line is just a raw byte pipe to a switch / router / MCU console.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use serialport::{DataBits, FlowControl, Parity, StopBits};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

use crate::config::Session;
use crate::i18n::t;
use crate::session::{SessionCommand, SessionEvent};

/// Spawn a serial-port session.
pub fn spawn_serial_session(
    runtime: &tokio::runtime::Handle,
    tab_id: String,
    session: Session,
) -> (super::SessionHandle, UnboundedReceiver<SessionEvent>) {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<SessionCommand>();
    let (evt_tx, evt_rx) = mpsc::unbounded_channel::<SessionEvent>();

    let evt_for_task = evt_tx.clone();
    let join = runtime.spawn(async move {
        if let Err(err) = run_serial(session, cmd_rx, evt_for_task.clone()).await {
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

fn parse_data_bits(n: u8) -> DataBits {
    match n {
        5 => DataBits::Five,
        6 => DataBits::Six,
        7 => DataBits::Seven,
        _ => DataBits::Eight,
    }
}

fn parse_stop_bits(n: u8) -> StopBits {
    match n {
        2 => StopBits::Two,
        _ => StopBits::One,
    }
}

fn parse_parity(s: &str) -> Parity {
    match s {
        "odd" => Parity::Odd,
        "even" => Parity::Even,
        _ => Parity::None,
    }
}

fn parse_flow(s: &str) -> FlowControl {
    match s {
        "hardware" => FlowControl::Hardware,
        "software" => FlowControl::Software,
        _ => FlowControl::None,
    }
}

async fn run_serial(
    session: Session,
    mut commands: UnboundedReceiver<SessionCommand>,
    events: UnboundedSender<SessionEvent>,
) -> Result<()> {
    let port_name = session.serial_port.trim().to_string();
    if port_name.is_empty() {
        return Err(anyhow::anyhow!(t("串口号为空", "serial port is empty")));
    }

    let _ = events.send(SessionEvent::status(format!(
        "{} {} @ {}",
        t("打开串口", "Opening serial"),
        port_name,
        session.baud_rate
    )));

    let open_name = port_name.clone();
    let baud = session.baud_rate;
    let data_bits = parse_data_bits(session.data_bits);
    let stop_bits = parse_stop_bits(session.stop_bits);
    let parity = parse_parity(&session.parity);
    let flow = parse_flow(&session.flow_control);
    let port = tokio::task::spawn_blocking(move || {
        serialport::new(&open_name, baud)
            .data_bits(data_bits)
            .stop_bits(stop_bits)
            .parity(parity)
            .flow_control(flow)
            .timeout(Duration::from_millis(50))
            .open()
    })
    .await
    .context("serial open task panicked")?
    .with_context(|| format!("{} {}", t("打开串口失败", "failed to open serial port"), port_name))?;

    let writer = port
        .try_clone()
        .context("failed to clone serial handle for writing")?;
    let writer = Arc::new(Mutex::new(writer));

    let _ = events.send(SessionEvent::Connected);
    let _ = events.send(SessionEvent::status(format!(
        "{} {} @ {} {}{}{}",
        t("已连接", "Connected"),
        port_name,
        session.baud_rate,
        session.data_bits,
        parity_letter(&session.parity),
        session.stop_bits,
    )));

    let running = Arc::new(AtomicBool::new(true));
    let reader_running = running.clone();
    let reader_events = events.clone();
    let reader_handle = std::thread::spawn(move || {
        let mut port = port;
        let mut buf = [0u8; 4096];
        while reader_running.load(Ordering::Relaxed) {
            match port.read(&mut buf) {
                Ok(0) => {}
                Ok(n) => {
                    let _ = reader_events.send(SessionEvent::output(&buf[..n]));
                }
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    let _ = reader_events.send(SessionEvent::Closed {
                        reason: format!("{}: {e}", t("串口读取错误", "serial read error")),
                    });
                    break;
                }
            }
        }
    });

    while let Some(cmd) = commands.recv().await {
        match cmd {
            SessionCommand::RawInput(bytes) => {
                tracing::debug!("serial write len={} bytes", bytes.len());
                let w = writer.clone();
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = w.lock().expect("serial writer lock poisoned");
                    guard.write_all(&bytes).and_then(|_| guard.flush())
                })
                .await;
                if let Ok(Err(e)) = res {
                    let _ = events.send(SessionEvent::Closed {
                        reason: format!("{}: {e}", t("串口写入失败", "serial write failed")),
                    });
                    break;
                }
            }
            SessionCommand::Resize(_, _) => {}
            SessionCommand::ExecCommand(_, tx) => {
                let _ = tx.send(Err("serial session does not support exec".to_string()));
            }
            SessionCommand::Close => break,
        }
    }

    running.store(false, Ordering::Relaxed);
    let _ = reader_handle.join();
    let _ = events.send(SessionEvent::Closed {
        reason: t("串口已关闭", "serial port closed").into(),
    });
    Ok(())
}

fn parity_letter(parity: &str) -> &'static str {
    match parity {
        "odd" => "O",
        "even" => "E",
        _ => "N",
    }
}
