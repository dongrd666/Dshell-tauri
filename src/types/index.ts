//! TypeScript types mirroring the Rust backend types.

// --- Session types ----------------------------------------------------------

export type SessionKind = "ssh" | "serial" | "telnet" | "sftp";

export type AuthMethod = "password" | "key";

export interface PortForward {
  kind: string; // "local" | "remote" | "dynamic"
  bind_addr: string;
  bind_port: number;
  host: string;
  host_port: number;
}

export interface Session {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  auth: AuthMethod;
  password: string;
  private_key_path: string;
  proxy: string;
  last_used: string | null;
  group: string;
  kind: SessionKind;
  serial_port: string;
  baud_rate: number;
  data_bits: number;
  stop_bits: number;
  parity: string;
  flow_control: string;
  forwards: PortForward[];
  jumphost: string; // 跳板机会话 ID（通过哪个会话连接）
  sudo_password: string;
  favorite?: boolean; // 收藏（常用）连接：欢迎页置顶
  home_path?: string; // 连接成功后自动切换的首页路径（终端 cd + SFTP 列目录），为空使用默认 home
}

export interface QuickCommand {
  name: string;
  command: string;
  group?: string;
  description?: string;
  /** 绑定的服务器（保存的连接配置 id）；缺省/空 = 全局通用 */
  session_id?: string | null;
}

export interface ConfigFile {
  sessions: Session[];
  download_dir: string;
  language: string;
  theme: string;
  font_family: string;
  font_size: number;
  quick_commands: QuickCommand[];
  ai_config?: string; // JSON string of AiConfig
  sftp_layout: string; // SFTP 面板位置："bottom" | "right"
}

// --- AI types ----------------------------------------------------------------

export type AiProviderKind = "claude" | "openai" | "gemini" | "deepseek" | "qwen" | "ollama" | "custom";

export interface DangerousCommandRule {
  pattern: string;
  label: string;
  locked: boolean;
  enabled: boolean;
}

/** 对应 Rust AiProfile：一个具名模型档案（提供商/端点/模型/Key 组合） */
export interface AiProfile {
  id: string;
  label: string;
  provider: AiProviderKind;
  endpoint: string;
  model: string;
  api_key: string;
  /** 模型上下文窗口（tokens）；0 或缺省 = 使用内置默认预算 */
  context_window?: number;
}

export interface AiConfig {
  provider: AiProviderKind;
  endpoint: string;
  model: string;
  api_key: string;
  local_endpoint: string;
  local_model: string;
  /** 模型档案列表；后端加载时由旧单模型字段自动迁移 */
  profiles: AiProfile[];
  /** 当前激活档案 id */
  active_profile_id: string;
  system_prompt: string;
  temperature: number;
  max_tokens: number;
  thinking_enabled: boolean;
  dangerous_commands: DangerousCommandRule[];
}

export interface AiMessage {
  role: string;
  content: string;
  /** 斜杠命令的行内反馈通知（role 为 system 但需在对话流中显示） */
  notice?: boolean;
  /** 用户消息附带的图片（base64 data URL），供视觉模型使用 */
  images?: string[];
  tool_call_id?: string;
  tool_calls?: AiToolCall[];
  name?: string;
  thinkingContent?: string;
  is_dangerous?: boolean;
  /** 本轮回答统计：耗时(ms) + token 用量（provider 回传时才有 input/output） */
  stats?: { ms: number; input: number; output: number };
}

export interface AiToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface TerminalContext {
    tab_id?: string;
  host: string;
  cwd: string;
  recent_output: string[];
  command_history: string[];
  shell: string;
  os: string;
}

export type AgentEvent =
  | { type: "new_round"; msg_id: string }
  | { type: "thinking"; active: boolean }
  | { type: "chunk"; msg_id: string; content: string }
  | { type: "thinking_chunk"; msg_id: string; content: string }
  | { type: "tool_confirm"; msg_id: string; tool_call_id: string; tool_name: string; command: string; auto_confirmed: boolean; is_dangerous: boolean }
  | { type: "tool_result"; tool_call_id: string; output: string }
  | { type: "usage"; input: number; output: number }
  | { type: "error"; message: string }
  | { type: "done" };

export interface AiEventPayload {
  session_id: string;
  event: AgentEvent;
}

export interface ImportedHost {
  alias: string;
  hostname: string;
  user: string;
  port: number;
  identity_file: string;
}

// --- 连接导入/导出 -----------------------------------------------------------

/// 单个导入文件的解析结果（对应后端 ParsedImportFile）
export interface ImportParsedFile {
  path: string;
  format: string; // dshell / ssh-config / xshell / securecrt
  error: string;
  sessions: Session[];
}

/// 导入提交结果统计（对应后端 ImportCommitResult）
export interface ImportCommitResult {
  added: number;
  replaced: number;
  renamed: number;
  skipped: number;
}

// --- Remote resource types --------------------------------------------------

export interface RemoteDiskInfo {
  mount: string;
  used_mib: number;
  total_mib: number;
}

export interface RemoteProcInfo {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  command: string;
}

export interface ThreadInfo {
  tid: number;
  cpu: number;
  command: string;
}

export interface NetIfaceStats {
  rx: number;
  tx: number;
}

export interface RemoteStats {
  cpu_percent: number;
  mem_used_mib: number;
  mem_total_mib: number;
  swap_used_mib: number;
  swap_total_mib: number;
  net_rx_per_sec: number;
  net_tx_per_sec: number;
  net_ifaces: string[];
  net_iface_stats: Record<string, NetIfaceStats>;
  disks: RemoteDiskInfo[];
  procs: RemoteProcInfo[];
}

// --- Session events ---------------------------------------------------------

export type SessionEvent =
  | { type: "status"; message: string }
  | { type: "output"; data: string } // base64-encoded
  | { type: "connected" }
  | { type: "closed"; reason: string }
  | {
      type: "resource_stats";
      cpu_percent: number;
      mem_used_mib: number;
      mem_total_mib: number;
      swap_used_mib: number;
      swap_total_mib: number;
      net_rx_per_sec: number;
      net_tx_per_sec: number;
      net_ifaces: string[];
      net_iface_stats: Record<string, NetIfaceStats>;
      disks: RemoteDiskInfo[];
      procs: RemoteProcInfo[];
    }
  | { type: "cwd_changed"; path: string }
  | { type: "sftp_entries"; path: string; entries: SftpEntry[]; tree_nodes: SftpTreeNode[] }
  | { type: "sftp_status"; message: string }
  | { type: "sftp_available"; available: boolean }
  | { type: "transfer_progress"; id: string; name: string; detail: string; percent: number; state: number; is_upload: boolean; timestamp: string }
  | { type: "sftp_file_text"; path: string; content: string; edit: boolean; encoding?: string; mtime?: number }
  | { type: "sftp_file_preview"; path: string; data: string; mime: string }
  | { type: "sftp_temp_file"; local_path: string; remote_path: string; edit: boolean };

export interface SessionEventPayload {
  tab_id: string;
  event: SessionEvent;
}

// --- System snapshot --------------------------------------------------------

export interface SystemSnapshot {
  cpu_percent: number;
  mem_percent: number;
  swap_percent: number;
  mem_used_mib: number;
  mem_total_mib: number;
  swap_used_mib: number;
  swap_total_mib: number;
  net_bytes_per_sec: number;
  net_rx_per_sec: number;
  net_tx_per_sec: number;
  disks: [string, number, number][];
}

// --- SFTP types -------------------------------------------------------------

export interface SftpEntry {
  name: string;
  full_path: string;
  is_dir: boolean;
  size: string;
  modified: string;
  mode: number;
  perm_string: string;
  /** 文件所有者（类似 ll）：用户名/数字 uid/"-" */
  owner: string;
  /** 文件所属分组（类似 ll）：组名/数字 gid/"-" */
  group: string;
}

export interface SftpTreeNode {
  path: string;
  name: string;
  depth: number;
  expanded: boolean;
  has_children: boolean;
}

// --- Tab types --------------------------------------------------------------

export interface Tab {
  id: string;
  title: string;
  kind: "welcome" | "terminal" | "docker" | "database" | "redis" | "pg" | "sftp";
  session?: Session;
  connected: boolean;
  status?: string;
  cwd?: string;
  /** For docker tabs: the source terminal tab ID whose SSH session is used */
  sourceTabId?: string;
  /** For terminal tabs: a command to auto-run once the SSH connection is established */
  pendingCommand?: string;
  /** True for terminal tabs created to enter a Docker container (hides sidebar) */
  isContainer?: boolean;
  /** Split panes for this tab (terminal only) */
  splits?: SplitPane[];
  /** 固定到标签栏最左侧：不被新标签挤走，且禁止直接关闭（防误关） */
  pinned?: boolean;
  /** 标签强调色（hex，如 "#ef4444"），用于一眼区分生产/测试等环境 */
  color?: string;
}

export interface SplitPane {
  id: string;
  direction: "horizontal" | "vertical";
  session?: Session;
  active: boolean;
}

/** A group of tabs closed together (a tab plus its cascade-closed dependent panels). */
export interface ClosedTabGroup {
  tabs: Tab[];
  /** Per-tab pane assignment at close time */
  panes: Record<string, "left" | "right">;
}

// --- Transfer info (file transfer progress) ---------------------------------

export interface TransferInfo {
  id: string;
  name: string;
  detail: string;
  percent: number;
  state: number; // 0 active / 1 done / 2 error
  is_upload: boolean;
  timestamp: string; // ISO格式时间戳，前端格式化显示
  tabId: string;
}

/// Persisted transfer record from backend (snake_case fields from serde).
export interface TransferRecord {
  id: string;
  name: string;
  detail: string;
  percent: number;
  state: number;
  is_upload: boolean;
  timestamp: string;
  tab_id: string;
  host: string;
}

// --- Docker types ------------------------------------------------------------

export interface DockerInfo {
  installed: boolean;
  running: boolean;
  version: string;
  apiVersion: string;
  containers: number;
  runningContainers: number;
  images: number;
  storageDriver: string;
  serverVersion: string;
  operatingSystem: string;
  kernelVersion: string;
  architecture: string;
  cpus: number;
  memory: number; // in bytes
  registryMirrors: string[]; // 镜像加速源（daemon.json registry-mirrors）
  dockerRootDir: string; // 数据根目录（Docker Root Dir）
  cgroupDriver: string; // cgroup 驱动（systemd / cgroupfs）
  proxy: string; // daemon 代理（HTTP/HTTPS 合并展示，可为空）
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  command: string;
  status: string;
  state: string; // running, exited, created, paused, etc.
  createdAt: string;
  ports: string;
  // computed fields
  cpuPercent?: number;
  memUsage?: string;
  memPercent?: number;
  netIO?: string;
  blockIO?: string;
}

export interface DockerImage {
  id: string;
  repository: string;
  tag: string;
  digest: string;
  created: string;
  size: string;
}

export interface DockerComposeProject {
  name: string;
  status: string; // running, exited, etc.
  configFiles: string;
  // services parsed from `docker compose ls` + `docker compose ps`
  services?: DockerComposeService[];
}

export interface DockerComposeService {
  name: string;
  container: string;
  image: string;
  status: string;
  state: string;
  ports: string;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  created: string;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  created: string;
  size: string;
}

// --- Database types ----------------------------------------------------------

export interface DockerMysqlContainer {
  id: string;
  name: string;
  image: string;
}

export interface MysqlDetectResult {
  host_available: boolean;
  docker_containers: DockerMysqlContainer[];
}

export interface PgDetectResult {
  host_available: boolean;
  docker_containers: DockerMysqlContainer[];
}

export interface QueryResult {
  columns: string[];
  rows: string[][];
  affected: number;
  time_ms: number;
  error: string;
  info: string;
}

// --- Redis types ----------------------------------------------------------

export type RedisQueryResult = QueryResult;

export interface DockerRedisContainer {
  id: string;
  name: string;
  image: string;
}

export interface RedisDetectResult {
  host_available: boolean;
  docker_containers: DockerRedisContainer[];
}

export interface RedisKeyEntry {
  key: string;
  key_type: string;
  ttl: number;
}

export interface RedisKeyDetail {
  key: string;
  key_type: string;
  ttl: number;
  size: number;
  value: string;
  error: string;
}

// --- SFTP search result ---

/// Remote file search result. Only path/name/dir are guaranteed; metadata is optional.
export interface SftpSearchResult {
  path: string;
  name: string;
  dir: string;
  size?: number;       // bytes
  mtime?: number;      // epoch seconds
  mode?: number;       // octal digits, e.g. 644
  owner?: string;
}

/// 远程搜索高级过滤条件：大小下限 / 修改天数上限 / 内容关键字
export interface SftpSearchOpts {
  minSize?: string;    // 如 "10M"、"500k"、"1G"、纯数字按字节
  withinDays?: number; // 最近 N 天内修改
  grep?: string;       // 文件内容包含的关键字（grep -li）
}
