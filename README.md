**English** | [简体中文](README.zh-CN.md)

# Dshell (Tauri v2 + React)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Dshell is a modern all-in-one DevOps terminal client, built with **Rust + Tauri v2 + React + TypeScript**.

It covers the full range of DevOps scenarios: SSH / Serial / Telnet terminals, SFTP file management, Docker container management, MySQL / PostgreSQL / Redis database operations, an AI DevOps assistant, port forwarding, ZMODEM transfer and more.

![Dshell live session: terminal, SFTP file browser and AI assistant](./docs/screenshots/live-session.png)


## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│  React + TypeScript (Frontend)                                    │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐          │
│  │ xterm.js │  │   CSS    │  │ Zustand  │  │ Allotment│          │
│  │ Terminal │  │ Native   │  │  State   │  │  Split   │          │
│  │ Renderer │  │ Styles   │  │  Store   │  │  Layout  │          │
│  └────┬─────┘  └──────────┘  └──────────┘  └──────────┘          │
│       │ invoke() / listen()  —  Tauri IPC                         │
└───────┼──────────────────────────────────────────────────────────┘
        │
┌───────┼──────────────────────────────────────────────────────────┐
│  Rust Backend (Tauri v2)                                          │
│  ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌───────────┐      │
│  │  Commands │  │   State   │  │  Event    │  │    AI     │      │
│  │ (71)      │  │  Manager  │  │  Pump     │  │  Agent    │      │
│  └─────┬─────┘  └───────────┘  └───────────┘  └───────────┘      │
│        │                                                         │
│  ┌─────┴─────────────────────────────────────────────────────┐  │
│  │  Session Workers (tokio async)                             │  │
│  │  ┌─────┐ ┌───────┐ ┌────────┐ ┌──────┐ ┌───────────────┐  │  │
│  │  │ SSH │ │Serial │ │ Telnet │ │ SFTP │ │ Port Forward  │  │  │
│  │  └─────┘ └───────┘ └────────┘ └──────┘ └───────────────┘  │  │
│  └───────────────────────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │  Proxy (SOCKS5/HTTP) · ZMODEM · DB/Redis (SSH exec)        ││
│  └─────────────────────────────────────────────────────────────┘│
└──────────────────────────────────────────────────────────────────┘
```

## Comparison with the Old Architecture

| Aspect | Old (Slint) | New (Tauri + React) |
|--------|-------------|---------------------|
| Terminal rendering | Hand-rolled vt100 + TermSpan pixel coordinates (~4000 lines) | xterm.js + WebGL acceleration (0 lines, works out of the box) |
| UI components | All hand-written Slint components | Native CSS + in-house React components / huge React ecosystem |
| State management | app.rs 7530-line callback hell | Zustand + Tauri commands/events |
| Debugging | Almost no DevTools | Chrome DevTools + React DevTools |
| HMR | None (every UI change waited on a Rust compile) | Vite HMR (CSS/TSX applied in seconds) |
| Backend reuse | — | ssh.rs / config.rs / system.rs ported as-is |
| Split view | Not supported | Allotment left/right split + independent terminals |
| Themes | Single dark theme | 7 themes + background images |

## Tech Stack

| Layer | Technology |
|-------|------------|
| Desktop framework | Tauri v2 (system WebView, no bundled Chromium) |
| Frontend framework | React 18 + TypeScript 5 |
| Build tool | Vite 5 |
| Terminal emulator | @xterm/xterm + WebGL renderer + Search / Fit / WebLinks / Serialize addons |
| UI components | Native CSS + in-house React components (no third-party UI library) |
| State management | Zustand 4 |
| Split layout | Allotment |
| Markdown rendering | react-markdown + remark-gfm |
| Async runtime | tokio (Rust) |
| SSH protocol | russh 0.49 + russh-sftp 2 (pure Rust) |
| Serial communication | serialport 4 |
| System monitoring | sysinfo 0.33 |
| Password encryption | chacha20poly1305 + zeroize |
| Proxy tunneling | tokio-socks (SOCKS5) + HTTP CONNECT |
| AI / LLM | reqwest (OpenAI / Anthropic / Gemini / DeepSeek / Qwen / Ollama) |

## Directory Structure

```
dshell-tauri/
├── package.json                  # npm dependencies
├── vite.config.ts                # Vite config (port 5173)
├── tsconfig.json                 # TypeScript config
├── index.html                    # HTML entry
├── make_icon.py                  # Icon generation (all sizes from icon@512.png)
├── add_ico_sizes.py              # Add missing ICO sizes (24x24)
├── src/                          # React frontend
│   ├── main.tsx                  # React entry
│   ├── App.tsx                   # Root component (Allotment split layout)
│   ├── App.css                   # Global styles
│   ├── types/index.ts            # TS type definitions (mirror Rust Serde structs)
│   ├── store/appStore.ts         # Zustand store (tabs / sessions / AI / SFTP)
│   ├── theme/
│   │   ├── tokens.ts             # 7 theme tokens (dark/light/graphite/ocean/paper/mint/aurora)
│   │   └── ThemePreview.tsx      # Theme preview component
│   ├── assets/themes/            # Theme background images
│   ├── hooks/useDialogResize.ts  # Dialog auto-resize hook
│   ├── utils/
│   │   ├── connectedTabs.ts      # Prevent duplicate connect on tab switch
│   │   └── docker.ts             # Docker CLI wrapper (remote SSH exec)
│   └── components/
│       ├── Terminal/
│       │   ├── TerminalView.tsx  # xterm.js terminal (WebGL / search / links / selection)
│       │   └── terminal.css      # Terminal styles
│       ├── Tabs/
│       │   └── TabBar.tsx        # Tab bar (drag reorder / context menu)
│       ├── Sidebar/
│       │   └── ResourceMonitor.tsx  # Local + remote resource monitor sidebar
│       ├── SessionManager/
│       │   ├── WelcomePage.tsx     # Welcome page / session list / groups
│       │   ├── SessionDialog.tsx   # Create/edit session (SSH/Serial/Telnet/SFTP)
│       │   └── GroupManager.tsx    # Session group management
│       ├── Sftp/
│       │   ├── SftpPanel.tsx       # SFTP file browser (Tree + Table)
│       │   ├── SftpView.tsx        # Standalone SFTP view
│       │   └── TransferDialog.tsx  # Transfer progress dialog
│       ├── Docker/
│       │   └── DockerPanel.tsx     # Docker management (containers/images/Compose/networks/volumes)
│       ├── Database/
│       │   ├── DatabasePanel.tsx   # MySQL management panel
│       │   ├── PgPanel.tsx         # PostgreSQL management panel
│       │   └── database.css        # Database styles
│       ├── Redis/
│       │   ├── RedisPanel.tsx      # Redis management panel (key tree / value viewer)
│       │   └── redis.css           # Redis styles
│       ├── Ftp/
│       │   └── FtpPanel.tsx        # FTP file management panel
│       ├── AiAssistant/
│       │   ├── AiPanel.tsx         # AI assistant panel (chat / tool calls / history)
│       │   └── AiSettings.tsx      # AI settings (provider / model / confirmation level)
│       └── Common/
│           ├── TitleBar.tsx        # Custom title bar (no system decorations)
│           ├── Toolbar.tsx         # Toolbar
│           ├── SettingsDialog.tsx  # Global settings
│           ├── AboutDialog.tsx     # About dialog
│           ├── ConfirmDialog.tsx   # Confirmation dialog
│           └── ErrorBoundary.tsx   # Error boundary
└── src-tauri/                     # Rust backend
    ├── Cargo.toml                 # Rust dependencies
    ├── tauri.conf.json            # Tauri config (NSIS installer / undecorated window)
    ├── build.rs                   # Build script (icon embedding)
    ├── capabilities/              # Tauri v2 permission config
    ├── icons/                     # App icons (icon@512.png is the source file)
    └── src/
        ├── main.rs                # Entry (windows_subsystem)
        ├── lib.rs                 # Tauri Builder (plugins / state / 71 commands)
        ├── state.rs               # AppState (ConfigStore + SessionManager + SystemSampler)
        ├── config.rs              # Session config (ChaCha20-Poly1305 password encryption)
        ├── system.rs              # Local resource monitoring
        ├── proxy.rs               # SOCKS5 / HTTP CONNECT proxy tunnel
        ├── forward.rs             # SSH port forwarding (-L / -R / -D)
        ├── zmodem.rs              # ZMODEM receiver (rz)
        ├── ssh_config.rs          # ~/.ssh/config parser
        ├── appdir.rs              # App data directory
        ├── errlog.rs              # Error log
        ├── i18n.rs                # Rust-side i18n (Chinese/English)
        ├── ai/                    # AI assistant module
        │   ├── mod.rs             # Core types (AiMessage / AiProvider / AiStreamEvent)
        │   ├── provider.rs        # Provider trait + factory
        │   ├── openai.rs          # OpenAI-compatible API
        │   ├── anthropic.rs       # Anthropic Claude API
        │   ├── agent.rs           # Agent engine (tool-call loop)
        │   ├── tools.rs           # Tool executor (suggest_command / read_output / run_command)
        │   └── context.rs         # Terminal context extraction
        ├── ai_history.rs          # AI chat history persistence
        ├── transfer_history.rs    # File transfer history persistence
        ├── session/               # Session workers
        │   ├── mod.rs             # Core types: SessionCommand / SessionEvent / SessionHandle
        │   ├── ssh.rs             # SSH session (russh: connect/auth/PTY/jumphost)
        │   ├── sftp.rs            # SFTP session (russh-sftp)
        │   ├── serial.rs          # Serial session (serialport)
        │   └── telnet.rs          # Telnet session (tokio TcpStream)
        └── commands/              # Tauri command modules
            ├── mod.rs
            ├── session.rs         # connect / send / resize / close / exec / serial ports
            ├── config.rs          # Session CRUD / quick commands / import-export
            ├── sftp.rs            # SFTP operations (28 commands)
            ├── system.rs          # System monitoring / open file
            ├── database.rs        # MySQL + PostgreSQL (remote SSH exec)
            ├── redis.rs           # Redis (remote SSH exec)
            ├── ai.rs              # AI chat / settings / tool confirmation
            ├── ai_history.rs      # AI history
            ├── transfer_history.rs # Transfer history
            └── ssh_config.rs      # Import ~/.ssh/config
```

## Running

### Prerequisites

- **Node.js** 18+
- **Rust** 1.75+ (install: https://rustup.rs)
- **Windows**: WebView2 Runtime (preinstalled on Win11; separate install required on Win10)
- **Linux**: webkit2gtk (Ubuntu: `sudo apt install libwebkit2gtk-4.1-dev libssl-dev`)
- **macOS**: Xcode Command Line Tools

### Development Mode

```bash
cd dshell-tauri
npm install                  # Install frontend dependencies
npm run tauri dev            # Start full-stack dev (Rust + Vite HMR, opens DevTools automatically)
```

### Frontend-only Development (without the Tauri backend)

```bash
npm run dev                  # Vite dev server (localhost:5173)
```

### Rust-only Compilation

```bash
cd src-tauri
cargo check                  # Fast type check
cargo build                  # Full build (debug)
cargo build --release        # Release build (opt-level=3, LTO, strip symbols)
```

### Production Build — Installer

```bash
npm run tauri build          # Generate NSIS installer (Windows .exe installer)
```

Build artifacts are located under `src-tauri/target/release/bundle/`.

### Production Build — Portable (no installation)

```bash
npm run tauri build -- --no-bundle
```

This command skips bundling the installer and only compiles a standalone `.exe` executable, **which runs directly without installation**. The artifact is located at:

```
src-tauri/target/release/dshell-tauri.exe
```

Ideal for a green portable build — copy it to any directory and use it.

### Frontend Build (TypeScript + Vite only)

```bash
npm run build                # tsc type check + vite build → dist/
```

## UI Preview

**Dark theme**

![Welcome page in dark theme](./docs/screenshots/welcome-dark.png)

**Settings · Theme picker**

![Settings and theme picker](./docs/screenshots/settings-appearance.png)

**Light theme**

![Welcome page in light theme](./docs/screenshots/welcome-light.png)

**Midnight theme**

![Welcome page in midnight theme](./docs/screenshots/welcome-midnight.png)

**AI assistant settings**

![AI assistant settings page](./docs/screenshots/ai-settings.png)

## Implemented Features

### Terminal & Sessions

- ✅ **SSH connections** — password / private-key authentication, jumphost support
- ✅ **Serial connections** — configurable baud rate / data bits / stop bits / parity / flow control
- ✅ **Telnet connections** — based on tokio TcpStream
- ✅ **xterm.js terminal rendering** — WebGL acceleration, search, Web link clicking, selection copy
- ✅ **Multiple tabs** — drag reorder, context menu, status display
- ✅ **Left/right split view** — Allotment split, independent terminal sessions, focus switching
- ✅ **Terminal auto-resize** — ResizeObserver → remote PTY resize
- ✅ **OSC 7** — working directory notification
- ✅ **Send input to all tabs** — batch command execution
- ✅ **Connection test** — verify reachability before connecting
- ✅ **Remote command execution** — dedicated SSH exec channel

### File Transfer

- ✅ **SFTP file management** — browse / upload / download / delete / rename / new folder / new file
- ✅ **SFTP permissions** — chmod to modify file permissions
- ✅ **SFTP inline editing** — download to temp file → edit → auto upload back
- ✅ **SFTP extract / compress** — remote tar/unzip execution over SSH
- ✅ **Transfer progress** — real-time progress bar, cancellable transfers
- ✅ **Transfer history** — persisted transfer records (on-disk JSON, up to 100 entries)
- ✅ **FTP file management** — standalone FTP panel, browse / upload / download
- ✅ **ZMODEM receive** — supports files sent via `sz`, auto-received into the download directory

### Docker Management

- ✅ **Container management** — list / start / stop / restart / remove / inspect details
- ✅ **Image management** — list / remove
- ✅ **Docker Compose** — project list / service details
- ✅ **Networks & volumes** — list / remove
- ✅ **Container terminal** — exec into a container
- ✅ **Sudo support** — automatic sudo retry (password / passwordless)

### Database Management

- ✅ **MySQL** — auto-detection / connection test / database list / SQL queries / batch script execution
- ✅ **PostgreSQL** — auto-detection / connection test / database list / SQL queries / batch script execution
- ✅ **Docker container databases** — auto-detection of MySQL / PostgreSQL containers in Docker
- ✅ **SQL history** — records execution history
- ✅ **Result export** — cell copy, tabular result display

### Redis Management

- ✅ **Auto-detection** — host install / Docker container
- ✅ **Key browsing** — tree structure by `:`-separated namespaces
- ✅ **Key operations** — scan / view details / delete
- ✅ **Command execution** — freely execute Redis commands
- ✅ **Command history** — records execution history

### AI DevOps Assistant

- ✅ **Multi-provider support** — OpenAI / Claude / Gemini / DeepSeek / Qwen / Ollama / custom
- ✅ **Agent mode** — tool-call loop (suggest_command / read_output / run_command)
- ✅ **Chat mode** — pure conversation mode
- ✅ **Terminal context** — auto-injects working directory / recent output / command history
- ✅ **Streaming responses** — real-time streaming output, supports Claude thinking blocks
- ✅ **Command confirmation** — configurable confirmation level (all / none), dangerous commands force confirmation
- ✅ **Chat history** — persisted AI conversation records, supports restore / delete
- ✅ **Markdown rendering** — react-markdown + GFM tables / code blocks

### Network & Proxy

- ✅ **Port forwarding** — local forwarding (-L) / remote forwarding (-R) / dynamic forwarding (-D / SOCKS5)
- ✅ **Proxy support** — SOCKS5 / HTTP CONNECT proxy tunnels (SSH / Telnet)
- ✅ **Environment-variable proxy** — automatically reads `ALL_PROXY` / `all_proxy`

### Session Management

- ✅ **Session CRUD** — create / edit / delete, passwords stored encrypted with ChaCha20-Poly1305
- ✅ **Session groups** — organize sessions by group, with group management
- ✅ **Quick commands** — custom quick commands, one-click execution
- ✅ **Import / export** — batch import and export of session configurations
- ✅ **Import ~/.ssh/config** — automatic parsing of the SSH config file
- ✅ **Sudo password** — per-session configurable sudo password

### UI & Themes

- ✅ **7 themes** — dark / light / graphite / ocean / paper / mint / aurora
- ✅ **Background images** — supported by some themes
- ✅ **Custom title bar** — undecorated window without system chrome
- ✅ **Resource monitor sidebar** — local CPU / memory / swap / network / disk, remote resource monitoring
- ✅ **Collapsible sidebar** — collapsed by default / expansion configurable
- ✅ **Global settings** — font / font size / download directory / default sidebar state
- ✅ **About dialog** — version information
- ✅ **Error boundary** — React ErrorBoundary prevents blank screens

## Tauri IPC Patterns

- **`invoke("command_name", { args })`** — bidirectional RPC, 71 commands registered in `lib.rs`
- **`listen("session-event", cb)`** — server→client events: terminal output / SFTP progress / AI streaming
- Output data: base64-encoded in `SessionEvent::Output`, decoded on the frontend
- **Event pump**: `commands/session.rs` spawns a tokio task that consumes from `UnboundedReceiver<SessionEvent>` and pushes via `app_handle.emit()`
- **ConnectedTabs guard**: tab switches unmount/remount TerminalView; `connectedTabs.ts` prevents duplicate `connect_session` calls

## Key Conventions

- **No tests / no lint config** — GitHub Actions CI exists (`.github/workflows/ci.yml`): on PR / push it runs frontend `npm ci + npm run build` and backend `cargo check`
- **No `@/` path alias** — defined in tsconfig but imports use relative paths
- **Password encryption**: ChaCha20-Poly1305 encrypted storage (`config.rs` `Secret` struct, zeroize on drop)
- **debug_assertions**: automatically opens DevTools in debug mode (`lib.rs`)
- **Vite**: port 5173 enforced, HMR ignores `src-tauri/`
- **Profile dev**: `opt-level=0`, `debug=0`, `panic="abort"`, fast iteration
- **Profile release**: `opt-level=3`, `lto="thin"`, `panic="abort"`, `strip="symbols"`

## Icon Generation

```bash
pip install pillow
python make_icon.py           # Regenerate all icon sizes from icon@512.png
python add_ico_sizes.py        # Add the missing 24x24 size to the ICO
```

- Source file: `src-tauri/icons/icon@512.png` (original design, do not overwrite)
- ICO is embedded at Rust compile time (`tauri_build::build()` in `build.rs`)
- The Windows taskbar requires 24x24; the original ICO lacked it → `add_ico_sizes.py`
- Restore original icons: `git restore src-tauri/icons/`

## License

[MIT](./LICENSE) © 2026 dongrd666
