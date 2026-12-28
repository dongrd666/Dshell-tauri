**简体中文** | [English](README.md)

# Dshell (Tauri v2 + React)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Dshell 是一款现代化的一体化运维终端客户端，基于 **Rust + Tauri v2 + React + TypeScript** 构建。

集成了 SSH / 串口 / Telnet 终端、SFTP 文件管理、Docker 容器管理、MySQL / PostgreSQL / Redis 数据库操作、AI 运维助手、端口转发、ZMODEM 传输等运维全场景能力。

![Dshell 实连接会话：终端 + SFTP 文件管理 + AI 助手](./docs/screenshots/live-session.png)


## 架构

```
┌──────────────────────────────────────────────────────────────────┐
│  React + TypeScript (前端)                                        │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐          │
│  │ xterm.js │  │   CSS    │  │ Zustand  │  │ Allotment│          │
│  │ 终端渲染  │  │ 原生组件  │  │ 状态管理  │  │ 分屏布局  │          │
│  └────┬─────┘  └──────────┘  └──────────┘  └──────────┘          │
│       │ invoke() / listen()  —  Tauri IPC                         │
└───────┼──────────────────────────────────────────────────────────┘
        │
┌───────┼──────────────────────────────────────────────────────────┐
│  Rust 后端 (Tauri v2)                                             │
│  ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌───────────┐      │
│  │  Commands │  │   State   │  │  Event    │  │    AI     │      │
│  │ (71 个)   │  │  Manager  │  │  Pump     │  │  Agent    │      │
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

## 与旧架构的对比

| 维度 | 旧 (Slint) | 新 (Tauri + React) |
|------|-----------|-------------------|
| 终端渲染 | 手搓 vt100 + TermSpan 像素坐标 (~4000行) | xterm.js + WebGL 加速 (0 行，开箱即用) |
| UI 组件 | 全手写 Slint 组件 | 原生 CSS + 自研 React 组件 / 海量 React 生态 |
| 状态管理 | app.rs 7530 行回调地狱 | Zustand + Tauri commands/events |
| 调试 | 几乎无 DevTools | Chrome DevTools + React DevTools |
| HMR | 无（每次改 UI 要等 Rust 编译） | Vite HMR（CSS/TSX 秒级生效） |
| 后端复用 | — | ssh.rs / config.rs / system.rs 原样移植 |
| 分屏 | 不支持 | Allotment 左右分屏 + 独立终端 |
| 主题 | 单一深色 | 7 套主题 + 背景图片 |

## 技术栈

| 层 | 技术 |
|----|------|
| 桌面框架 | Tauri v2 (系统 WebView，不打包 Chromium) |
| 前端框架 | React 18 + TypeScript 5 |
| 构建工具 | Vite 5 |
| 终端模拟器 | @xterm/xterm + WebGL 渲染器 + Search / Fit / WebLinks / Serialize 插件 |
| UI 组件 | 原生 CSS + 自研 React 组件（无第三方 UI 库） |
| 状态管理 | Zustand 4 |
| 分屏布局 | Allotment |
| Markdown 渲染 | react-markdown + remark-gfm |
| 异步运行时 | tokio (Rust) |
| SSH 协议 | russh 0.49 + russh-sftp 2 (纯 Rust) |
| 串口通信 | serialport 4 |
| 系统监控 | sysinfo 0.33 |
| 密码加密 | chacha20poly1305 + zeroize |
| 代理隧道 | tokio-socks (SOCKS5) + HTTP CONNECT |
| AI / LLM | reqwest (OpenAI / Anthropic / Gemini / DeepSeek / Qwen / Ollama) |

## 目录结构

```
dshell-tauri/
├── package.json                  # npm 依赖
├── vite.config.ts                # Vite 配置 (端口 5173)
├── tsconfig.json                 # TypeScript 配置
├── index.html                    # HTML 入口
├── make_icon.py                  # 图标生成 (从 icon@512.png 生成全尺寸)
├── add_ico_sizes.py              # 补充 ICO 缺失尺寸 (24x24)
├── src/                          # React 前端
│   ├── main.tsx                  # React 入口
│   ├── App.tsx                   # 根组件 (Allotment 分屏布局)
│   ├── App.css                   # 全局样式
│   ├── types/index.ts            # TS 类型定义 (镜像 Rust Serde 结构体)
│   ├── store/appStore.ts         # Zustand 状态管理 (tabs / sessions / AI / SFTP)
│   ├── theme/
│   │   ├── tokens.ts             # 7 套主题 tokens (深色/浅色/石墨/海洋/纸张/薄荷/极光)
│   │   └── ThemePreview.tsx      # 主题预览组件
│   ├── assets/themes/            # 主题背景图片
│   ├── hooks/useDialogResize.ts  # 弹窗自适应 resize hook
│   ├── utils/
│   │   ├── connectedTabs.ts      # 防止 tab 切换时重复 connect
│   │   └── docker.ts             # Docker CLI 封装 (远程 SSH exec)
│   └── components/
│       ├── Terminal/
│       │   ├── TerminalView.tsx  # xterm.js 终端 (WebGL / 搜索 / 链接 / 选区)
│       │   └── terminal.css      # 终端样式
│       ├── Tabs/
│       │   └── TabBar.tsx        # 标签栏 (拖拽排序 / 右键菜单)
│       ├── Sidebar/
│       │   └── ResourceMonitor.tsx  # 本机 + 远程资源监控侧栏
│       ├── SessionManager/
│       │   ├── WelcomePage.tsx     # 欢迎页 / 会话列表 / 分组
│       │   ├── SessionDialog.tsx   # 新建/编辑会话 (SSH/Serial/Telnet/SFTP)
│       │   └── GroupManager.tsx    # 会话分组管理
│       ├── Sftp/
│       │   ├── SftpPanel.tsx       # SFTP 文件浏览器 (Tree + Table)
│       │   ├── SftpView.tsx        # SFTP 独立视图
│       │   └── TransferDialog.tsx  # 传输进度对话框
│       ├── Docker/
│       │   └── DockerPanel.tsx     # Docker 管理 (容器/镜像/Compose/网络/卷)
│       ├── Database/
│       │   ├── DatabasePanel.tsx   # MySQL 管理面板
│       │   ├── PgPanel.tsx         # PostgreSQL 管理面板
│       │   └── database.css        # 数据库样式
│       ├── Redis/
│       │   ├── RedisPanel.tsx      # Redis 管理面板 (Key 树 / 值查看)
│       │   └── redis.css           # Redis 样式
│       ├── Ftp/
│       │   └── FtpPanel.tsx        # FTP 文件管理面板
│       ├── AiAssistant/
│       │   ├── AiPanel.tsx         # AI 助手面板 (对话 / 工具调用 / 历史)
│       │   └── AiSettings.tsx      # AI 配置 (Provider / 模型 / 确认级别)
│       └── Common/
│           ├── TitleBar.tsx        # 自定义标题栏 (无系统装饰)
│           ├── Toolbar.tsx         # 工具栏
│           ├── SettingsDialog.tsx  # 全局设置
│           ├── AboutDialog.tsx     # 关于对话框
│           ├── ConfirmDialog.tsx   # 确认对话框
│           └── ErrorBoundary.tsx   # 错误边界
└── src-tauri/                     # Rust 后端
    ├── Cargo.toml                 # Rust 依赖
    ├── tauri.conf.json            # Tauri 配置 (NSIS 安装包 / 无装饰窗口)
    ├── build.rs                   # 构建脚本 (图标嵌入)
    ├── capabilities/              # Tauri v2 权限配置
    ├── icons/                     # 应用图标 (icon@512.png 为源文件)
    └── src/
        ├── main.rs                # 入口 (windows_subsystem)
        ├── lib.rs                 # Tauri Builder (插件 / 状态 / 71 命令)
        ├── state.rs               # AppState (ConfigStore + SessionManager + SystemSampler)
        ├── config.rs              # 会话配置 (ChaCha20-Poly1305 密码加密)
        ├── system.rs              # 本机资源监控
        ├── proxy.rs               # SOCKS5 / HTTP CONNECT 代理隧道
        ├── forward.rs             # SSH 端口转发 (-L / -R / -D)
        ├── zmodem.rs              # ZMODEM 接收器 (rz)
        ├── ssh_config.rs          # ~/.ssh/config 解析器
        ├── appdir.rs              # 应用数据目录
        ├── errlog.rs              # 错误日志
        ├── i18n.rs                # Rust 端国际化 (中/英)
        ├── ai/                    # AI 助手模块
        │   ├── mod.rs             # 核心类型 (AiMessage / AiProvider / AiStreamEvent)
        │   ├── provider.rs        # Provider trait + 工厂
        │   ├── openai.rs          # OpenAI 兼容 API
        │   ├── anthropic.rs       # Anthropic Claude API
        │   ├── agent.rs           # Agent 引擎 (工具调用循环)
        │   ├── tools.rs           # 工具执行器 (suggest_command / read_output / run_command)
        │   └── context.rs         # 终端上下文提取
        ├── ai_history.rs          # AI 对话历史持久化
        ├── transfer_history.rs    # 文件传输历史持久化
        ├── session/               # 会话工作线程
        │   ├── mod.rs             # 核心类型: SessionCommand / SessionEvent / SessionHandle
        │   ├── ssh.rs             # SSH 会话 (russh: 连接/认证/PTY/跳板机)
        │   ├── sftp.rs            # SFTP 会话 (russh-sftp)
        │   ├── serial.rs          # 串口会话 (serialport)
        │   └── telnet.rs          # Telnet 会话 (tokio TcpStream)
        └── commands/              # Tauri 命令模块
            ├── mod.rs
            ├── session.rs         # connect / send / resize / close / exec / serial ports
            ├── config.rs          # 会话 CRUD / 快捷命令 / 导入导出
            ├── sftp.rs            # SFTP 操作 (28 个命令)
            ├── system.rs          # 系统监控 / 打开文件
            ├── database.rs        # MySQL + PostgreSQL (远程 SSH exec)
            ├── redis.rs           # Redis (远程 SSH exec)
            ├── ai.rs              # AI 对话 / 配置 / 工具确认
            ├── ai_history.rs      # AI 历史记录
            ├── transfer_history.rs # 传输历史记录
            └── ssh_config.rs      # 导入 ~/.ssh/config
```

## 运行

### 前置要求

- **Node.js** 18+
- **Rust** 1.75+ (安装: https://rustup.rs)
- **Windows**: WebView2 Runtime (Win11 预装；Win10 需单独安装)
- **Linux**: webkit2gtk (Ubuntu: `sudo apt install libwebkit2gtk-4.1-dev libssl-dev`)
- **macOS**: Xcode Command Line Tools

### 开发模式

```bash
cd dshell-tauri
npm install                  # 安装前端依赖
npm run tauri dev            # 启动全栈开发 (Rust + Vite HMR，自动打开 DevTools)
```

### 仅前端开发 (不带 Tauri 后端)

```bash
npm run dev                  # Vite 开发服务器 (localhost:5173)
```

### 仅 Rust 编译

```bash
cd src-tauri
cargo check                  # 快速类型检查
cargo build                  # 完整构建 (debug)
cargo build --release        # 发布构建 (opt-level=3, LTO, strip symbols)
```

### 生产构建 — 安装包

```bash
npm run tauri build          # 生成 NSIS 安装包 (Windows .exe 安装程序)
```

构建产物位于 `src-tauri/target/release/bundle/` 下。

### 生产构建 — 免安装便携版

```bash
npm run tauri build -- --no-bundle
```

此命令跳过打包安装程序，仅编译生成独立的 `.exe` 可执行文件，**无需安装即可直接运行**。产物位于：

```
src-tauri/target/release/dshell-tauri.exe
```

适合制作绿色便携版，拷贝到任意目录即可使用。

### 前端构建 (仅 TypeScript + Vite)

```bash
npm run build                # tsc 类型检查 + vite build → dist/
```

## 界面预览

**深色主题**

![深色主题欢迎页](./docs/screenshots/welcome-dark.png)

**设置 · 主题选择**

![设置与主题选择](./docs/screenshots/settings-appearance.png)

**浅色主题**

![浅色主题欢迎页](./docs/screenshots/welcome-light.png)

**海洋主题**

![海洋主题欢迎页](./docs/screenshots/welcome-midnight.png)

**AI 助手配置**

![AI 助手配置页](./docs/screenshots/ai-settings.png)

## 已实现功能

### 终端 & 会话

- ✅ **SSH 连接** — 密码 / 私钥认证，跳板机 (jumphost) 支持
- ✅ **串口连接** — 可配置波特率 / 数据位 / 停止位 / 校验 / 流控
- ✅ **Telnet 连接** — 基于 tokio TcpStream
- ✅ **xterm.js 终端渲染** — WebGL 加速，搜索，Web 链接点击，选区复制
- ✅ **多标签页** — 拖拽排序，右键菜单，状态显示
- ✅ **左右分屏** — Allotment 分屏，独立终端会话，焦点切换
- ✅ **终端自适应** — ResizeObserver → 远程 PTY resize
- ✅ **OSC 7** — 工作目录通知
- ✅ **发送输入到所有标签** — 批量命令执行
- ✅ **连接测试** — 连接前验证可达性
- ✅ **远程命令执行** — 独立 SSH exec 通道

### 文件传输

- ✅ **SFTP 文件管理** — 浏览 / 上传 / 下载 / 删除 / 重命名 / 新建文件夹 / 新建文件
- ✅ **SFTP 权限管理** — chmod 修改文件权限
- ✅ **SFTP 在线编辑** — 临时文件下载 → 编辑 → 自动回传
- ✅ **SFTP 解压 / 压缩** — 通过 SSH 远程执行 tar/unzip
- ✅ **传输进度** — 实时进度条，可取消传输
- ✅ **传输历史** — 持久化传输记录 (磁盘 JSON，最多 100 条)
- ✅ **FTP 文件管理** — 独立 FTP 面板，浏览 / 上传 / 下载
- ✅ **ZMODEM 接收** — 支持 `sz` 发送文件，自动接收至下载目录

### Docker 管理

- ✅ **容器管理** — 列表 / 启动 / 停止 / 重启 / 删除 / 检查详情
- ✅ **镜像管理** — 列表 / 删除
- ✅ **Docker Compose** — 项目列表 / 服务详情
- ✅ **网络 & 卷** — 列表 / 删除
- ✅ **容器终端** — exec 进入容器
- ✅ **Sudo 支持** — 自动 sudo 重试 (密码 / 免密)

### 数据库管理

- ✅ **MySQL** — 自动检测 / 连接测试 / 数据库列表 / SQL 查询 / 脚本批量执行
- ✅ **PostgreSQL** — 自动检测 / 连接测试 / 数据库列表 / SQL 查询 / 脚本批量执行
- ✅ **Docker 容器数据库** — 自动检测 Docker 中的 MySQL / PostgreSQL 容器
- ✅ **SQL 历史** — 记录执行历史
- ✅ **结果导出** — 单元格复制，结果表格展示

### Redis 管理

- ✅ **自动检测** — 主机安装 / Docker 容器
- ✅ **Key 浏览** — 按 `:` 分隔的命名空间树形结构
- ✅ **Key 操作** — 扫描 / 查看详情 / 删除
- ✅ **命令执行** — 自由执行 Redis 命令
- ✅ **命令历史** — 记录执行历史

### AI 运维助手

- ✅ **多 Provider 支持** — OpenAI / Claude / Gemini / DeepSeek / Qwen / Ollama / 自定义
- ✅ **Agent 模式** — 工具调用循环 (suggest_command / read_output / run_command)
- ✅ **Chat 模式** — 纯对话模式
- ✅ **终端上下文** — 自动注入工作目录 / 最近输出 / 命令历史
- ✅ **流式响应** — 实时流式输出，支持 Claude thinking 块
- ✅ **命令确认** — 可配置确认级别 (all / none)，危险命令强制确认
- ✅ **对话历史** — 持久化 AI 对话记录，支持恢复 / 删除
- ✅ **Markdown 渲染** — react-markdown + GFM 表格 / 代码块

### 网络 & 代理

- ✅ **端口转发** — 本地转发 (-L) / 远程转发 (-R) / 动态转发 (-D / SOCKS5)
- ✅ **代理支持** — SOCKS5 / HTTP CONNECT 代理隧道 (SSH / Telnet)
- ✅ **环境变量代理** — 自动读取 `ALL_PROXY` / `all_proxy`

### 会话管理

- ✅ **会话 CRUD** — 新建 / 编辑 / 删除，密码 ChaCha20-Poly1305 加密存储
- ✅ **会话分组** — 按分组组织会话，分组管理
- ✅ **快捷命令** — 自定义快捷命令，一键执行
- ✅ **导入 / 导出** — 会话配置批量导入导出
- ✅ **导入 ~/.ssh/config** — 自动解析 SSH 配置文件
- ✅ **Sudo 密码** — 每会话可配置 sudo 密码

### UI & 主题

- ✅ **7 套主题** — 深色 / 浅色 / 石墨 / 海洋 / 纸张 / 薄荷 / 极光
- ✅ **背景图片** — 部分主题支持背景图
- ✅ **自定义标题栏** — 无系统装饰窗口
- ✅ **资源监控侧栏** — 本机 CPU / 内存 / 交换 / 网络 / 磁盘，远程资源监控
- ✅ **可折叠侧栏** — 默认折叠 / 展开可配置
- ✅ **全局设置** — 字体 / 字号 / 下载目录 / 侧栏默认状态
- ✅ **关于对话框** — 版本信息
- ✅ **错误边界** — React ErrorBoundary 防止白屏

## Tauri IPC 模式

- **`invoke("command_name", { args })`** — 双向 RPC，共 71 个命令注册在 `lib.rs`
- **`listen("session-event", cb)`** — 服务端→客户端事件：终端输出 / SFTP 进度 / AI 流式响应
- 输出数据: base64 编码在 `SessionEvent::Output` 中，前端解码
- **事件泵**: `commands/session.rs` 启动 tokio 任务，从 `UnboundedReceiver<SessionEvent>` 消费并通过 `app_handle.emit()` 推送
- **ConnectedTabs 守卫**: tab 切换会卸载/重挂载 TerminalView，`connectedTabs.ts` 防止重复 `connect_session` 调用

## 关键约定

- **无测试 / 无 lint 配置** — 已有 GitHub Actions CI（`.github/workflows/ci.yml`）：PR / push 时跑前端 `npm ci + npm run build` 与后端 `cargo check`
- **无 `@/` 路径别名** — tsconfig 定义了但 import 使用相对路径
- **密码加密**: ChaCha20-Poly1305 加密存储 (`config.rs` `Secret` 结构体，drop 时 zeroize)
- **debug_assertions**: debug 模式自动打开 DevTools (`lib.rs`)
- **Vite**: 端口 5173 强制，忽略 `src-tauri/` 的 HMR
- **Profile dev**: `opt-level=0`，`debug=0`，`panic="abort"`，快速迭代
- **Profile release**: `opt-level=3`，`lto="thin"`，`panic="abort"`，`strip="symbols"`

## 图标生成

```bash
pip install pillow
python make_icon.py           # 从 icon@512.png 重新生成全尺寸图标
python add_ico_sizes.py        # 补充 ICO 缺失的 24x24 尺寸
```

- 源文件: `src-tauri/icons/icon@512.png` (原始设计，不要覆盖)
- ICO 在 Rust 编译时嵌入 (`tauri_build::build()` in `build.rs`)
- Windows 任务栏需要 24x24；原始 ICO 缺失 → `add_ico_sizes.py`
- 恢复原始图标: `git restore src-tauri/icons/`

## License

[MIT](./LICENSE) © 2026 dongrd666


