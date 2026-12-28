import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon } from "@xterm/addon-search";
import { invoke } from "@tauri-apps/api/core";
import { save as dialogSave, open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { writeTextFile, readTextFile } from "@tauri-apps/plugin-fs";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useAppStore } from "../../store/appStore";
import { useShallow } from "zustand/react/shallow";
import { resolveTermTokens, buildTermFontStack } from "../../theme/tokens";
import type { SessionEventPayload, Session } from "../../types";
import { markConnected, isConnected, clearConnectedTab, drainPendingOutput, setScrollbackCache, getScrollbackCache } from "../../utils/connectedTabs";
import SftpPanel from "../Sftp/SftpPanel";
import ConfirmDialog from "../Common/ConfirmDialog";
import { Icon } from "../Common/icons";

// 行距密度 → 行高倍率（与设置页文案一一对应；xtight=1.0 供 opencode/tmux 等全屏 TUI 拼块字符用）
const DENSITY_FACTORS: Record<string, number> = { xtight: 1.0, compact: 1.1, normal: 1.35, loose: 1.6 };

/**
 * 把行高倍率吸附到“整数设备像素行高”。
 * xterm 按 fontSize × lineHeight 计算单元格高度；倍率为小数时（如 14px × 1.35 = 18.9px），
 * 每一行文字的基线会落在半像素上，经灰度抗锯齿后整体发虚（Windows 缩放下尤其明显）。
 * 返回修正后的倍率，使单元格高度恰好为整数设备像素。
 */
function crispLineHeight(fontSize: number, factor: number): number {
  const dpr = window.devicePixelRatio || 1;
  const deviceCell = Math.max(1, Math.round(fontSize * dpr * factor));
  // 取整后倍率可能略小于 1（如 13px × 1.25 = 16.25 → 16），而 xterm 强制 lineHeight ≥ 1
  return Math.max(1, deviceCell / (fontSize * dpr));
}
import "./terminal.css";

// Clipboard helpers — use Tauri clipboard plugin, fallback to navigator.clipboard
async function readClipboard(): Promise<string> {
  try {
    return await invoke<string>("plugin:clipboard-manager|read_text");
  } catch {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return "";
    }
  }
}

async function writeClipboard(text: string): Promise<void> {
  try {
    await invoke("plugin:clipboard-manager|write_text", { text });
  } catch {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // ignore
    }
  }
}

// ---- 终端输出背景色过滤 ----
// 远端部分输出（如 ls 的目录高亮、lsb_release 等）会携带 SGR 背景色码，
// 在终端主题下观感割裂。此处统一在写入 xterm 前移除所有背景色参数
// （40-47 / 100-107 / 48;5;n / 48;2;r;g;b），保留前景色与其他文字样式。

/** 从一段文本中移除 SGR 序列里的背景色参数 */
function stripSgrBackground(text: string): string {
  return text.replace(/\x1b\[([0-9;]*)m/g, (full: string, paramStr: string) => {
    if (paramStr === "") return full; // \x1b[m 等价于重置，保留
    const params = paramStr.split(";");
    const kept: string[] = [];
    let removed = false;
    let i = 0;
    while (i < params.length) {
      const raw = params[i];
      const num = raw === "" ? 0 : parseInt(raw, 10);
      if (num >= 40 && num <= 47) {
        removed = true; // 标准背景色：丢弃
      } else if (num >= 100 && num <= 107) {
        removed = true; // 亮色背景色：丢弃
      } else if (num === 48) {
        // 扩展背景色 48;5;n / 48;2;r;g;b：整组丢弃
        if (params[i + 1] === "5" && i + 2 < params.length) {
          i += 2; removed = true;
        } else if (params[i + 1] === "2" && i + 4 < params.length) {
          i += 4; removed = true;
        } else {
          kept.push(raw); // 格式异常：原样保留避免破坏其他参数
        }
      } else {
        kept.push(raw);
      }
      i++;
    }
    if (!removed) return full;
    if (kept.length === 0) return ""; // 纯背景色序列：整体移除
    return `\x1b[${kept.join(";")}m`;
  });
}

/** 输出过滤器的跨块状态（流式 UTF-8 解码 + 末尾不完整序列暂存 + 静音回显） */
interface OutputFilterState {
  decoder: TextDecoder;
  // 暂存被分块截断的尾部（未完成的静音前缀或 CSI 转义序列）
  pending: string;
  // 需要隐藏回显的注入命令文本（如 alias 注入），找到并移除后清空
  mute: string;
  // 静音有效期（时间戳），超时后放弃，防止正常输出被无限扣留
  muteExpires: number;
}

/** 创建新的输出过滤器状态 */
function newOutputFilterState(): OutputFilterState {
  return { decoder: new TextDecoder(), pending: "", mute: "", muteExpires: 0 };
}

/**
 * 过滤一块输出字节：
 * 解码 → 移除注入命令的回显整行（含提示符，静音）→ 去背景色 → 暂存末尾被截断的序列
 */
function filterOutputChunk(state: OutputFilterState, bytes: Uint8Array): Uint8Array {
  // 静音超时：放弃本次静音，把扣留的文本放行
  if (state.mute && Date.now() > state.muteExpires) {
    state.mute = "";
  }
  let text = state.pending + state.decoder.decode(bytes, { stream: true });
  state.pending = "";
  // PTY 会回显我们注入的命令行（提示符+命令+换行），整行从输出流移除
  if (state.mute) {
    const idx = text.indexOf(state.mute);
    if (idx >= 0) {
      // 回显所在行的行首（提示符的起点）
      const lineStart = text.lastIndexOf("\n", idx) + 1;
      const prefix = text.slice(lineStart, idx); // 提示符或注入的前导空格
      let after = text.slice(idx + state.mute.length);
      // 吃掉紧跟命令的行尾换行，避免留下空行
      if (after.startsWith("\r\n")) after = after.slice(2);
      else if (after.startsWith("\n")) after = after.slice(1);
      // prefix 只有空白（如注入的前导空格）说明提示符此前已写入屏幕，
      // 需要输出 CR+清行序列把屏幕上那行提示符一并擦掉
      const clearSeq = prefix.trim() === "" ? "\r\x1b[K" : "";
      text = text.slice(0, lineStart) + clearSeq + after;
      state.mute = "";
    } else {
      // 未匹配到回显：扣留最后一个换行之后的未完成行（提示符可能分块到达），
      // 已完成的行正常放行
      const lastNL = text.lastIndexOf("\n");
      const tail = text.slice(lastNL + 1);
      if (tail.length > state.mute.length + 160) {
        // 未完成行已远超"提示符+命令"的可能长度，必定不是回显：
        // 放行全部并取消静音，避免扣住用户的正常输出
        state.mute = "";
      } else if (tail.length > 0) {
        state.pending = tail;
        text = text.slice(0, lastNL + 1);
      }
    }
  }
  let clean = stripSgrBackground(text);
  // 数据块末尾若是被截断的 CSI 序列，先暂存拼到下一块处理，
  // 避免漏过滤背景色或把残缺序列写进终端
  const m = clean.match(/\x1b\[[0-9;]*$/);
  if (m) {
    state.pending = clean.slice(clean.length - m[0].length) + state.pending;
    clean = clean.slice(0, clean.length - m[0].length);
  }
  return new TextEncoder().encode(clean);
}

interface TerminalViewProps {
  tabId: string;
  session: Session;
}

// (connection tracking moved to utils/connectedTabs.ts)

export default function TerminalView({ tabId, session }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const serializeRef = useRef<SerializeAddon | null>(null);
  // 当前挂载的 WebGL 渲染插件（DOM 渲染模式下为 null），用于设置切换时热卸载
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const { theme, termColorScheme, fontSize, setFontSize, fontFamily, lineDensity, termRenderer, collapseSftpDefault, sftpAvailable, sftpCollapsed, sftpPath, tabs, focusTerminalTick, quickCommands, loadQuickCommands, addQuickCommand, updateQuickCommand, deleteQuickCommand, moveQuickCommand, toggleAiPanel, aiPanelOpen, sendAiMessage, featureDocker, featureMysql, featureRedis, featurePg, openDockerTab, openDatabaseTab, openRedisTab, openPgTab, sendToAll, setSendToAll, sftpExpanded, setSftpExpanded, commandBarCollapsed, sftpHeights, setSftpHeight: setStoreSftpHeight, sftpReadText, sftpLayout, sftpRightWidth, setSftpRightWidth, activeTabId, aiConfig, aiExecuting, sessions, systemDark } = useAppStore(useShallow((s) => ({
    theme: s.theme, termColorScheme: s.termColorScheme, fontSize: s.fontSize, setFontSize: s.setFontSize, fontFamily: s.fontFamily, lineDensity: s.lineDensity, termRenderer: s.termRenderer, collapseSftpDefault: s.collapseSftpDefault, sftpAvailable: s.sftpAvailable, sftpCollapsed: s.sftpCollapsed, sftpPath: s.sftpPath, tabs: s.tabs, focusTerminalTick: s.focusTerminalTick, quickCommands: s.quickCommands, sessions: s.sessions, loadQuickCommands: s.loadQuickCommands, addQuickCommand: s.addQuickCommand, updateQuickCommand: s.updateQuickCommand, deleteQuickCommand: s.deleteQuickCommand, moveQuickCommand: s.moveQuickCommand, toggleAiPanel: s.toggleAiPanel, aiPanelOpen: s.aiPanelOpen, sendAiMessage: s.sendAiMessage, featureDocker: s.featureDocker, featureMysql: s.featureMysql, featureRedis: s.featureRedis, featurePg: s.featurePg, openDockerTab: s.openDockerTab, openDatabaseTab: s.openDatabaseTab, openRedisTab: s.openRedisTab, openPgTab: s.openPgTab, sendToAll: s.sendToAll, setSendToAll: s.setSendToAll, sftpExpanded: s.sftpExpanded, setSftpExpanded: s.setSftpExpanded, commandBarCollapsed: s.commandBarCollapsed, sftpHeights: s.sftpHeights, setSftpHeight: s.setSftpHeight, sftpReadText: s.sftpReadText, sftpLayout: s.sftpLayout, sftpRightWidth: s.sftpRightWidth, setSftpRightWidth: s.setSftpRightWidth, activeTabId: s.activeTabId, aiConfig: s.aiConfig, aiExecuting: s.aiExecuting, systemDark: s.systemDark,
  })));

  // SFTP 展开状态：右侧布局时默认展开（未手动记录过展开状态的前提下）
  const showSftp = sftpExpanded[tabId] ?? (sftpLayout === "right");
  const sftpHeight = sftpHeights[tabId] ?? 280;
  const tvRootRef = useRef<HTMLDivElement | null>(null);
  // 底部布局高度上限 = 容器高度 − 终端最小保留（200px）：
  // 固定 600 上限在小窗口下会让 SFTP 溢出挤没终端，且前段拖拽无视觉反馈像"失灵"
  const sftpMaxHeight = () => Math.max(120, Math.min(600, (tvRootRef.current?.clientHeight ?? 800) - 200));
  // 修正历史存储的超限值（窗口变小后遗留），否则首屏终端仍被挤没
  useEffect(() => {
    if (sftpLayout === "right") return;
    const clamp = () => {
      const stored = useAppStore.getState().sftpHeights[tabId];
      if (stored == null) return;
      const maxH = sftpMaxHeight();
      if (stored > maxH) setStoreSftpHeight(tabId, maxH);
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpLayout, tabId]);

  // 右侧布局同款修正：遗留超限宽度会把终端列压到保底宽，命令栏换行变形、SFTP 右缘溢出
  useEffect(() => {
    if (sftpLayout !== "right") return;
    const clamp = () => {
      const stored = useAppStore.getState().sftpRightWidth;
      if (stored == null) return;
      const rootW = tvRootRef.current?.clientWidth ?? 0;
      if (!rootW) return;
      const maxW = Math.max(220, rootW - 480);
      if (stored > maxW) setSftpRightWidth(maxW);
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpLayout]);

  // 收起/展开去抖（250ms）：避免连点/双击时两次切换互相抵消，看起来像“点了没反应”
  const sftpToggleAtRef = useRef(0);
  const toggleSftpPanel = () => {
    const now = Date.now();
    if (now - sftpToggleAtRef.current < 250) return;
    sftpToggleAtRef.current = now;
    setSftpExpanded(tabId, !showSftp);
  };

  const [commandInput, setCommandInput] = useState("");
  const [sftpResizing, setSftpResizing] = useState(false);
  const [sudoEnabled, setSudoEnabled] = useState(false);
  const sudoPasswordSentAt = useRef(0);

  // Tracks whether the connection has failed (or been lost) so that the
  // terminal can intercept Enter to trigger a reconnect.
  const connectionFailedRef = useRef(false);
  const mountedRef = useRef(true);
  // 输出背景色过滤器的跨块状态（挂载期间持久，重连后重新创建）
  const outputFilterRef = useRef<OutputFilterState | null>(null);

  // ---- 滚动锁 / 「回到最新输出」 ----
  // 用户往上翻看历史时 xterm 不会自动跟随新输出，这里累计新增行数并给出提示按钮。
  const [jumpPendingLines, setJumpPendingLines] = useState(0);
  const atBottomRef = useRef(true);
  const lastBaseYRef = useRef(0);
  const pendingLinesRef = useRef(0);

  // Command bar features — sendToAll is now global in store, no ref needed
  const [showHistory, setShowHistory] = useState(false);
  const [historySortByFreq, setHistorySortByFreq] = useState(false);
const [showQuickCmds, setShowQuickCmds] = useState(false);
// --- 命令速查手册 ---
const [showCmdCheat, setShowCmdCheat] = useState(false);
const [cheatSearch, setCheatSearch] = useState("");
const [cheatCategory, setCheatCategory] = useState<string>("all");
// --- 服务管理面板 ---
const [showSvrMgr, setShowSvrMgr] = useState(false);
const [svrLoading, setSvrLoading] = useState(false);
const [svrSearch, setSvrSearch] = useState("");
const [svrUnits, setSvrUnits] = useState<{ name: string; status: string; sub: string; description: string; enabled: string }[]>([]);
// --- 端口侦探 ---
const [showPortDetect, setShowPortDetect] = useState(false);
const [portInput, setPortInput] = useState("");
const [portLoading, setPortLoading] = useState(false);
const [portResults, setPortResults] = useState<{ pid: string; user: string; cmd: string; name: string }[]>([]);
// 端口是否处于监听（无特权 ss -ltn 结果），用于"查不到进程但端口在监听"的提示
const [portListen, setPortListen] = useState(false);
// --- 运维工具箱 ---
const [showToolbox, setShowToolbox] = useState(false);
// --- 防火墙助手 ---
const [showFirewall, setShowFirewall] = useState(false);
const [fwLoading, setFwLoading] = useState(false);
const [fwType, setFwType] = useState<"firewalld" | "iptables" | "none" | null>(null);
const [fwRunning, setFwRunning] = useState(false);
const [fwPorts, setFwPorts] = useState<string[]>([]);
const [fwServices, setFwServices] = useState<string[]>([]);
const [fwRules, setFwRules] = useState<{ num: string; target: string; proto: string; source: string; dest: string; port: string; action: string }[]>([]);
const [fwNewPort, setFwNewPort] = useState("");
const [fwNewProto, setFwNewProto] = useState("tcp");
const [fwNewService, setFwNewService] = useState("");
const [fwZone, setFwZone] = useState("");
const [fwZones, setFwZones] = useState<string[]>([]);
// --- IP 查看 ---
const [showIpInfo, setShowIpInfo] = useState(false);
const [ipLoading, setIpLoading] = useState(false);
const [ipData, setIpData] = useState<{ ips: string[] } | null>(null);
// --- crontab 可视化管理 ---
const [showCrontab, setShowCrontab] = useState(false);
const [cronLoading, setCronLoading] = useState(false);
const [cronEntries, setCronEntries] = useState<{ schedule: string; command: string; comment: string; enabled: boolean }[]>([]);
const [cronRaw, setCronRaw] = useState("");
const [cronEditIndex, setCronEditIndex] = useState<number | null>(null);
const [cronEditSchedule, setCronEditSchedule] = useState("");
const [cronEditCommand, setCronEditCommand] = useState("");
const [cronEditComment, setCronEditComment] = useState("");
const [cronShowEditor, setCronShowEditor] = useState(false);
const [cronToast, setCronToast] = useState<string | null>(null);
const cronToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
const showCronToast = useCallback((msg: string) => {
  setCronToast(msg);
  if (cronToastTimer.current) clearTimeout(cronToastTimer.current);
  cronToastTimer.current = setTimeout(() => setCronToast(null), 2500);
}, []);
// --- 危险粘贴检测 ---
const [dangerPaste, setDangerPaste] = useState<{ text: string; rules: string[] } | null>(null);
// 命令片段弹框动态限高：以命令栏上缘到终端可视区上缘的可用空间为上限，避免小窗口时弹框被裁剪
const cmdPopupRef = useRef<HTMLDivElement | null>(null);
const [cmdPopupMaxH, setCmdPopupMaxH] = useState<number>(440);
useLayoutEffect(() => {
  if (!showQuickCmds) return;
  const popup = cmdPopupRef.current;
  if (!popup) return;
  const measure = () => {
    // 裁剪根为 .terminal-view（overflow:hidden），弹框向上展开的可用高度即命令栏上缘到其上缘的距离
    const clipRoot = popup.closest(".terminal-view") as HTMLElement | null;
    const bar = popup.closest(".command-bar") as HTMLElement | null;
    if (!clipRoot || !bar) return;
    const avail = bar.getBoundingClientRect().top - clipRoot.getBoundingClientRect().top - 8;
    // 上限 440px，下限 160px 保证弹框至少可滚动浏览
    setCmdPopupMaxH(Math.max(160, Math.min(440, Math.floor(avail))));
  };
  measure();
  window.addEventListener("resize", measure);
  return () => window.removeEventListener("resize", measure);
}, [showQuickCmds]);
const [quickCmdSearch, setQuickCmdSearch] = useState("");
const [quickCmdGroup, setQuickCmdGroup] = useState<string>("");
const [quickCmdName, setQuickCmdName] = useState("");
const [quickCmdText, setQuickCmdText] = useState("");
const [quickCmdDesc, setQuickCmdDesc] = useState("");
const [quickCmdGroupInput, setQuickCmdGroupInput] = useState("");
// 片段适用范围："" = 全局通用；否则为绑定服务器（保存连接配置 id）
const [quickCmdScope, setQuickCmdScope] = useState<string>("");
// 当前终端可见的命令片段：全局 + 绑定本服务器（推荐/补全/面板/角标统一用它）
const visibleQuickCommands = useMemo(
  () => quickCommands.filter((c) => !c.session_id || c.session_id === session.id),
  [quickCommands, session.id],
);
const visibleQuickCmdGroups = useMemo(
  () => [...new Set(visibleQuickCommands.map((c) => c.group).filter(Boolean))],
  [visibleQuickCommands],
);
const [editingCmdIndex, setEditingCmdIndex] = useState<number | null>(null);
const [showCmdForm, setShowCmdForm] = useState(false);
const [cmdToast, setCmdToast] = useState<{ msg: string; type: "success" | "warning" | "error" } | null>(null);
const cmdToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
// 命令提示：type 区分成功/警告/错误，用于快捷命令导入导出等反馈
const showCmdToast = useCallback((msg: string, type: "success" | "warning" | "error" = "success") => {
  setCmdToast({ msg, type });
  if (cmdToastTimer.current) clearTimeout(cmdToastTimer.current);
  cmdToastTimer.current = setTimeout(() => setCmdToast(null), 2500);
}, []);
const [showCmdVars, setShowCmdVars] = useState(false);
const [cmdTemplate, setCmdTemplate] = useState("");
const [cmdVars, setCmdVars] = useState<{ name: string; defaultValue: string }[]>([]);
const [cmdVarsPos, setCmdVarsPos] = useState<{ x: number; y: number }>({ x: -1, y: -1 });
const cmdVarsDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  // 命令片段拖动排序状态：dragIndex 为拖动项的全局下标，dropHint 为目标项与插入方位
  // 注：WebView2 下 HTML5 DnD 事件不可靠，这里用 mousedown/mousemove/mouseup 自实现拖动
  const [cmdDragIndex, setCmdDragIndex] = useState<number | null>(null);
  const [cmdDropHint, setCmdDropHint] = useState<{ index: number; pos: "before" | "after" } | null>(null);
  const cmdPopupListRef = useRef<HTMLDivElement>(null);
  const cmdDropHintRef = useRef<{ index: number; pos: "before" | "after" } | null>(null);
  // 计算拖放后的最终插入位置：源项移除后，目标下标需要相应修正
  const calcMoveTarget = (src: number, dst: number, pos: "before" | "after"): number => {
    if (src < dst) return pos === "before" ? dst - 1 : dst;
    return pos === "before" ? dst : dst + 1;
  };
  // 拖动跟踪：mousemove 命中目标项并按上/下半区更新指示线，mouseup 落地重排
  useEffect(() => {
    if (cmdDragIndex === null) return;
    const srcIndex = cmdDragIndex;
    const onMove = (e: MouseEvent) => {
      const list = cmdPopupListRef.current;
      if (!list) return;
      const items = Array.from(list.querySelectorAll<HTMLElement>(".cmd-popup-item"));
      let hint: { index: number; pos: "before" | "after" } | null = null;
      for (const el of items) {
        const rect = el.getBoundingClientRect();
        if (e.clientY >= rect.top && e.clientY < rect.bottom) {
          const idx = Number(el.dataset.cmdIndex);
          if (!Number.isNaN(idx) && idx !== srcIndex) {
            hint = { index: idx, pos: e.clientY < rect.top + rect.height / 2 ? "before" : "after" };
          }
          break;
        }
      }
      cmdDropHintRef.current = hint;
      setCmdDropHint(hint);
    };
    const onUp = () => {
      const hint = cmdDropHintRef.current;
      cmdDropHintRef.current = null;
      setCmdDragIndex(null);
      setCmdDropHint(null);
      if (hint) {
        const to = calcMoveTarget(srcIndex, hint.index, hint.pos);
        if (to !== srcIndex) moveQuickCommand(srcIndex, to);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [cmdDragIndex, moveQuickCommand, calcMoveTarget]);
  // 历史命令持久化 key：按 host:port 区分不同服务器
  const historyKey = `cmd_history::${session.host}:${session.port}`;
  const commandHistoryRef = useRef<string[]>([]);
  // 组件挂载时从 localStorage 加载历史命令
  useEffect(() => {
    try {
      const raw = localStorage.getItem(historyKey);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) commandHistoryRef.current = arr;
      }
    } catch { /* ignore */ }
  }, [historyKey]);

  // Terminal context menu state
  const [termContextMenu, setTermContextMenu] = useState<{ x: number; y: number; hasSelection: boolean; selectedText: string; looksLikeFile: boolean } | null>(null);
  // Ref to cache the selection captured on mousedown, before the browser
  // contextmenu event fires (which may clear the xterm selection).
  const mousedownSelectionRef = useRef<string>("");

  // Terminal search state
  const [showSearch, setShowSearch] = useState(false);
  const showSearchRef = useRef(false);

  // --- 命令速查手册：内置常用命令分类 ---
  const CMD_CHEAT: { cat: string; cmds: { cmd: string; desc: string }[] }[] = [
    {
      cat: "文件操作",
      cmds: [
        { cmd: "find / -name '*.log' -mtime -7 -type f", desc: "查找7天内修改过的日志文件" },
        { cmd: "find . -type f -size +100M", desc: "查找当前目录下大于100M的文件" },
        { cmd: "find / -name 'nginx.conf' 2>/dev/null", desc: "全局搜索 nginx.conf 位置" },
        { cmd: "ls -lhS | head -20", desc: "当前目录按大小排序显示前20" },
        { cmd: "du -sh /* 2>/dev/null | sort -rh | head -10", desc: "查看根目录各文件夹占用" },
        { cmd: "du -sh ./* | sort -rh | head -10", desc: "当前目录各子目录占用" },
        { cmd: "stat filename", desc: "查看文件详细信息（权限/大小/时间）" },
        { cmd: "file filename", desc: "检测文件类型" },
        { cmd: "wc -l filename", desc: "统计文件行数" },
        { cmd: "diff file1 file2", desc: "比较两个文件差异" },
      ],
    },
    {
      cat: "文本处理",
      cmds: [
        { cmd: "grep -rn 'keyword' /path/", desc: "递归搜索关键词并显示行号" },
        { cmd: "grep -v '^#' file | grep -v '^$'", desc: "过滤注释行和空行" },
        { cmd: "sed -i 's/old/new/g' file", desc: "批量替换文件中的文本" },
        { cmd: "awk '{print $1,$4}' file", desc: "提取第1列和第4列" },
        { cmd: "tail -f /var/log/syslog", desc: "实时跟踪日志末尾" },
        { cmd: "head -20 file", desc: "查看文件前20行" },
        { cmd: "sort file | uniq -c | sort -rn", desc: "统计并排序重复行" },
        { cmd: "cut -d: -f1 /etc/passwd", desc: "提取所有用户名" },
        { cmd: "tar -zcvf archive.tar.gz dir/", desc: "压缩目录为 tar.gz" },
        { cmd: "tar -zxvf archive.tar.gz", desc: "解压 tar.gz" },
      ],
    },
    {
      cat: "网络诊断",
      cmds: [
        { cmd: "ss -tlnp", desc: "查看所有监听端口和进程" },
        { cmd: "ss -tnp | grep ':80'", desc: "查看80端口的连接" },
        { cmd: "netstat -an | grep ESTABLISHED | wc -l", desc: "统计活跃连接数" },
        { cmd: "curl -I http://localhost", desc: "查看HTTP响应头" },
        { cmd: "curl -o /dev/null -s -w '%{time_total}s\\n' URL", desc: "测量HTTP请求耗时" },
        { cmd: "dig domain.com", desc: "DNS查询" },
        { cmd: "traceroute domain.com", desc: "路由追踪" },
        { cmd: "iptables -L -n", desc: "查看防火墙规则" },
        { cmd: "tcpdump -i eth0 port 80 -nn", desc: "抓取80端口流量" },
      ],
    },
    {
      cat: "进程管理",
      cmds: [
        { cmd: "ps aux | grep nginx", desc: "查找nginx进程" },
        { cmd: "top -bn1 | head -20", desc: "一次性查看CPU/内存排行" },
        { cmd: "htop", desc: "交互式进程查看器" },
        { cmd: "lsof -i :8080", desc: "查看8080端口被哪个进程占用" },
        { cmd: "kill -9 PID", desc: "强制杀死进程" },
        { cmd: "pkill -f 'process_name'", desc: "按名称批量杀进程" },
        { cmd: "nohup command &", desc: "后台运行命令（不受挂断影响）" },
        { cmd: "jobs -l", desc: "查看后台任务" },
      ],
    },
    {
      cat: "磁盘管理",
      cmds: [
        { cmd: "df -h", desc: "查看磁盘使用情况" },
        { cmd: "du -sh /var/log/* | sort -rh | head -10", desc: "查看日志目录占用" },
        { cmd: "mount | column -t", desc: "查看挂载点（格式化显示）" },
        { cmd: "lsblk", desc: "查看块设备列表" },
        { cmd: "fdisk -l", desc: "查看磁盘分区" },
        { cmd: "iostat -x 1 3", desc: "查看磁盘IO统计" },
      ],
    },
    {
      cat: "系统信息",
      cmds: [
        { cmd: "uname -a", desc: "查看内核版本和系统信息" },
        { cmd: "cat /etc/os-release", desc: "查看发行版信息" },
        { cmd: "uptime", desc: "查看运行时间和负载" },
        { cmd: "free -h", desc: "查看内存使用" },
        { cmd: "nproc", desc: "查看CPU核心数" },
        { cmd: "lscpu", desc: "查看CPU详细信息" },
        { cmd: "who", desc: "查看当前登录用户" },
        { cmd: "last | head -10", desc: "查看最近登录记录" },
        { cmd: "dmesg | tail -20", desc: "查看内核日志末尾" },
      ],
    },
    {
      cat: "用户权限",
      cmds: [
        { cmd: "chmod 755 file", desc: "设置文件权限" },
        { cmd: "chown user:group file", desc: "修改文件所有者" },
        { cmd: "useradd -m -s /bin/bash username", desc: "创建用户" },
        { cmd: "passwd username", desc: "设置用户密码" },
        { cmd: "sudo usermod -aG docker username", desc: "将用户加入docker组" },
        { cmd: "id username", desc: "查看用户UID/GID/组" },
      ],
    },
    {
      cat: "服务管理",
      cmds: [
        { cmd: "systemctl list-units --type=service --state=running", desc: "列出运行中的服务" },
        { cmd: "systemctl status nginx", desc: "查看服务状态" },
        { cmd: "systemctl restart nginx", desc: "重启服务" },
        { cmd: "systemctl enable nginx", desc: "设置开机自启" },
        { cmd: "journalctl -u nginx -f", desc: "实时查看服务日志" },
        { cmd: "journalctl -xe", desc: "查看最近的系统日志" },
      ],
    },
    {
      cat: "Docker",
      cmds: [
        { cmd: "docker ps", desc: "列出运行中的容器" },
        { cmd: "docker ps -a", desc: "列出所有容器（含已停止）" },
        { cmd: "docker images", desc: "列出本地镜像" },
        { cmd: "docker logs -f --tail 100 容器名", desc: "实时查看容器日志最后100行" },
        { cmd: "docker stats --no-stream", desc: "一次性查看所有容器资源占用" },
        { cmd: "docker exec -it 容器名 /bin/bash", desc: "进入容器交互终端" },
        { cmd: "docker start 容器名", desc: "启动容器" },
        { cmd: "docker stop 容器名", desc: "停止容器" },
        { cmd: "docker restart 容器名", desc: "重启容器" },
        { cmd: "docker rm 容器名", desc: "删除已停止的容器" },
        { cmd: "docker rmi 镜像名", desc: "删除本地镜像" },
        { cmd: "docker build -t 名称:标签 .", desc: "根据 Dockerfile 构建镜像" },
        { cmd: "docker pull 镜像名:标签", desc: "拉取远程镜像" },
        { cmd: "docker system df", desc: "查看磁盘/镜像/容器占用" },
        { cmd: "docker system prune -a", desc: "清理所有未使用的镜像和容器" },
        { cmd: "docker inspect 容器名", desc: "查看容器详细配置信息" },
        { cmd: "docker cp 容器名:/路径 ./本地路径", desc: "从容器复制文件到宿主机" },
        { cmd: "docker network ls", desc: "列出 Docker 网络" },
        { cmd: "docker volume ls", desc: "列出数据卷" },
      ],
    },
    {
      cat: "Docker Compose",
      cmds: [
        { cmd: "docker compose up -d", desc: "后台启动所有服务" },
        { cmd: "docker compose up -d --build", desc: "重新构建镜像并后台启动" },
        { cmd: "docker compose down", desc: "停止并删除所有容器和网络" },
        { cmd: "docker compose down -v", desc: "停止并删除容器和数据卷" },
        { cmd: "docker compose restart", desc: "重启所有服务" },
        { cmd: "docker compose ps", desc: "查看 compose 管理的容器状态" },
        { cmd: "docker compose logs -f --tail 100 服务名", desc: "实时查看某服务日志" },
        { cmd: "docker compose exec 服务名 /bin/bash", desc: "进入某服务容器终端" },
        { cmd: "docker compose build", desc: "构建或重建服务镜像" },
        { cmd: "docker compose pull", desc: "拉取服务依赖的镜像" },
        { cmd: "docker compose config", desc: "查看解析后的 compose 配置" },
        { cmd: "docker compose top", desc: "查看各容器内运行进程" },
        { cmd: "docker compose stop", desc: "停止服务（不删除容器）" },
        { cmd: "docker compose start", desc: "启动已停止的服务" },
        { cmd: "docker compose run --rm 服务名 命令", desc: "一次性运行某服务并执行命令" },
      ],
    },
  ];

  // --- 智能命令推荐 ---
  type SuggestionSource = "历史" | "片段" | "速查" | "补全";
  interface Suggestion {
    cmd: string;
    desc: string;
    source: SuggestionSource;
    /** 补全候选：记录被替换 token 的起点，应用时只替换 token 而非整条输入 */
    tokenStart?: number;
  }
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [suggIndex, setSuggIndex] = useState(-1);
  const suggTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 扁平化 CMD_CHEAT 用于推荐（只做一次）
  const cheatFlatRef = useRef<Suggestion[]>([]);
  if (cheatFlatRef.current.length === 0) {
    cheatFlatRef.current = CMD_CHEAT.flatMap((c) =>
      c.cmds.map((item) => ({ cmd: item.cmd, desc: item.desc, source: "速查" as SuggestionSource }))
    );
  }

  // 匹配函数：输入 → 推荐列表
  const computeSuggestions = (input: string): Suggestion[] => {
    const q = input.trim().toLowerCase();
    if (!q) return [];

    const results: Suggestion[] = [];
    const seen = new Set<string>();

    const add = (cmd: string, desc: string, source: SuggestionSource) => {
      const key = cmd.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      results.push({ cmd, desc, source });
    };

    // 1. 历史命令（前缀优先，子串次之）
    const history = commandHistoryRef.current;
    const histPrefix = history.filter((c) => c.toLowerCase().startsWith(q));
    const histSubstr = history.filter((c) => !c.toLowerCase().startsWith(q) && c.toLowerCase().includes(q));
    [...histPrefix, ...histSubstr].forEach((c) => add(c, "最近使用", "历史"));

    // 2. 快捷命令片段（按名称或命令匹配；仅当前服务器可见的）
    for (const qc of visibleQuickCommands) {
      const name = qc.name.toLowerCase();
      const cmd = qc.command.toLowerCase();
      if (cmd.startsWith(q) || name.includes(q)) {
        add(qc.command, qc.description || qc.name, "片段");
      }
    }

    // 3. 内置速查词典（输入 >= 3 字符才启用，避免太嘈杂）
    if (q.length >= 3) {
      for (const item of cheatFlatRef.current) {
        const cmd = item.cmd.toLowerCase();
        const desc = item.desc.toLowerCase();
        if (cmd.startsWith(q) || desc.includes(q)) {
          add(item.cmd, item.desc, "速查");
        }
      }
    }

    return results.slice(0, 8);
  };

  // 输入变化时触发推荐（防抖 150ms）
  const onCommandInputChange = (val: string) => {
    setCommandInput(val);
    if (suggTimerRef.current) clearTimeout(suggTimerRef.current);
    suggTimerRef.current = setTimeout(() => {
      const sugg = computeSuggestions(val);
      setSuggestions(sugg);
      setSuggIndex(sugg.length > 0 ? 0 : -1);
    }, 150);
  };

  // 选中某条推荐
  const applySuggestion = (idx: number) => {
    if (idx < 0 || idx >= suggestions.length) return;
    const sugg = suggestions[idx];
    if (sugg.tokenStart !== undefined) {
      // 补全候选：仅替换最后一个 token
      setCommandInput(commandInput.slice(0, sugg.tokenStart) + sugg.cmd);
    } else {
      setCommandInput(sugg.cmd);
    }
    setSuggestions([]);
    setSuggIndex(-1);
  };

  // --- 命令栏 Tab 补全：路径补全（基于远程 ls）+ 命令名补全（历史/速查/片段） ---
  const handleTabComplete = useCallback(async () => {
    const input = commandInput;
    if (!input.trim()) return;
    // 取光标前的最后一个空白分隔 token（从简：以输入末尾为准）
    const tm = input.match(/(\S*)$/);
    const token = tm ? tm[1] : "";
    if (!token) return;
    const tokenStart = input.length - token.length;

    // 公共前缀工具（区分大小写，路径场景）
    const commonPrefix = (arr: string[]): string => {
      if (arr.length === 0) return "";
      let p = arr[0];
      for (const s of arr) {
        while (!s.startsWith(p)) p = p.slice(0, -1);
        if (!p) break;
      }
      return p;
    };

    // 组装补全建议：写入输入 + 弹出候选下拉
    const finish = (dirPart: string, names: string[], prefix: string) => {
      if (names.length === 0) return;
      const full = names.map((n) => dirPart + n);
      if (names.length === 1) {
        setCommandInput(input.slice(0, tokenStart) + full[0] + (names[0].endsWith("/") ? "" : " "));
        return;
      }
      const cp = commonPrefix(full);
      if (cp.length > token.length) setCommandInput(input.slice(0, tokenStart) + cp);
      setSuggestions(full.slice(0, 8).map((c) => ({ cmd: c, desc: c.endsWith("/") ? "目录" : "文件", source: "补全" as const, tokenStart })));
      setSuggIndex(0);
    };

    // --- 路径补全：token 含 / 或以 ~ 开头 ---
    if (token.includes("/") || token.startsWith("~")) {
      const slash = token.lastIndexOf("/");
      const dirPart = token.slice(0, slash + 1); // 含尾部斜杠
      const prefix = token.slice(slash + 1);
      // 解析基准目录：~ 开头交给远端 $HOME；相对路径基于 SFTP 当前目录
      let base = dirPart;
      let baseForShell = dirPart;
      const sftpCwd = useAppStore.getState().sftpPath[tabId] ?? "/";
      if (base.startsWith("~")) {
        baseForShell = base === "~" ? "$HOME" : `"${base.replace(/"/g, '\\"')}"`;
      } else if (!base.startsWith("/")) {
        base = sftpCwd === "/" ? `/${base}` : `${sftpCwd}/${base}`;
        baseForShell = `'${base.replace(/'/g, "'\\''")}'`;
      } else {
        baseForShell = `'${base.replace(/'/g, "'\\''")}'`;
      }
      // 基准目录恰为 SFTP 当前目录时直接用已加载列表，免一次 exec
      if (base === sftpCwd && prefix !== "..") {
        const entries = useAppStore.getState().sftpEntries[tabId] ?? [];
        const names = entries
          .filter((e) => e.name.startsWith(prefix) && (e.name !== "." && e.name !== ".."))
          .map((e) => e.name + (e.is_dir ? "/" : ""));
        finish(dirPart, names, prefix);
        return;
      }
      try {
        // ls -1Ap：每行一个名字，目录自动追加 /（含隐藏文件）
        const out = await invoke<string>("exec_remote_command", {
          tabId,
          command: `ls -1Ap ${baseForShell} 2>/dev/null | head -500`,
        });
        const names = out.split("\n").filter(Boolean).filter((n) => n.startsWith(prefix) && n !== "../");
        finish(dirPart, names, prefix);
      } catch { /* 目录不存在或 exec 失败：静默 */ }
      return;
    }

    // --- 命令名补全：仅当输入为单一 token 时（避免对参数噪音补全） ---
    if (tokenStart > 0) return;
    const lower = token.toLowerCase();
    const cands: string[] = [];
    const seen = new Set<string>();
    for (const h of commandHistoryRef.current) {
      const first = h.split(/\s+/)[0];
      if (first.toLowerCase().startsWith(lower) && !seen.has(first)) { seen.add(first); cands.push(first); }
    }
    for (const item of cheatFlatRef.current) {
      const first = item.cmd.split(/\s+/)[0];
      if (first.toLowerCase().startsWith(lower) && !seen.has(first)) { seen.add(first); cands.push(first); }
    }
    for (const qc of visibleQuickCommands) {
      const first = qc.command.split(/\s+/)[0];
      if (first.toLowerCase().startsWith(lower) && !seen.has(first)) { seen.add(first); cands.push(first); }
    }
    if (cands.length === 0) return;
    if (cands.length === 1) {
      setCommandInput(cands[0] + " ");
      return;
    }
    // 大小写不敏感场景取候选原文的最长公共前缀（按原文比较）
    let cp = cands[0];
    for (const s of cands) {
      while (!s.toLowerCase().startsWith(cp.toLowerCase())) cp = cp.slice(0, -1);
      if (!cp) break;
    }
    if (cp.length > token.length) setCommandInput(cp);
    setSuggestions(cands.slice(0, 8).map((c) => ({ cmd: c, desc: "命令", source: "补全" as const, tokenStart })));
    setSuggIndex(0);
  }, [commandInput, tabId, visibleQuickCommands]);

  // --- 服务管理：加载 systemd 服务列表 ---
  const loadSvrUnits = useCallback(async () => {
    if (session.kind !== "ssh") return;
    setSvrLoading(true);
    try {
      const cmd = "systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null | awk '{print $1, $3, $4, substr($0, index($0,$5))}'";
      const out = await invoke<string>("exec_remote_command", { tabId, command: cmd });
      const units: { name: string; status: string; sub: string; description: string; enabled: string }[] = [];
      for (const line of out.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const name = parts[0];
        const status = parts[1] || "unknown";
        const sub = parts[2] || "";
        const description = parts.slice(3).join(" ") || "";
        if (name.endsWith(".service")) units.push({ name, status, sub, description, enabled: "" });
      }
      // 批量获取 is-enabled 状态
      if (units.length > 0) {
        const enabledCmd = `for u in ${units.map((u) => u.name).join(" ")}; do echo "$u=$(systemctl is-enabled "$u" 2>/dev/null)"; done`;
        try {
          const enabledOut = await invoke<string>("exec_remote_command", { tabId, command: enabledCmd });
          const enabledMap: Record<string, string> = {};
          for (const line of enabledOut.split("\n")) {
            const m = line.match(/^(\S+?)=(.+)$/);
            if (m) enabledMap[m[1]] = m[2].trim();
          }
          for (const u of units) {
            u.enabled = enabledMap[u.name] || "unknown";
          }
        } catch { /* is-enabled 查询失败，保持空值 */ }
      }
      setSvrUnits(units);
    } catch (e) {
      console.error("Failed to load systemd units:", e);
      setSvrUnits([]);
    } finally {
      setSvrLoading(false);
    }
  }, [tabId, session.kind]);

  const openSvrMgr = useCallback(() => {
    setShowQuickCmds(false);
    setShowHistory(false);
    setShowFirewall(false);
    setShowIpInfo(false);
    setShowCrontab(false);
    setShowSvrMgr(true);
    loadSvrUnits();
  }, [loadSvrUnits]);

  // --- 危险粘贴检测：内置规则 ---
  // --- 危险粘贴检测：内置规则 + 用户自定义规则 ---
  const BUILTIN_DANGER_RULES: { pattern: RegExp; label: string }[] = [
    { pattern: /rm\s+-rf?\s+\/(\s|$|[*])/i, label: "rm -rf / 根目录递归删除" },
    { pattern: /rm\s+-rf?\s+\*/i, label: "rm -rf * 通配删除" },
    { pattern: /mkfs\.(ext[234]|btrfs|xfs|vfat|ntfs)/i, label: "mkfs 格式化磁盘" },
    { pattern: /dd\s+.*of=\/dev\/(sd|nvme|hd|vd)/i, label: "dd 写入磁盘设备" },
    { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/i, label: "fork 炸弹" },
    { pattern: /chmod\s+-R?\s+777\s+\//i, label: "chmod 777 / 全局权限开放" },
    { pattern: />\s*\/dev\/sd[a-z]/i, label: "覆盖写入磁盘设备" },
    { pattern: /shutdown|poweroff|halt|init\s+0/i, label: "关机命令" },
    { pattern: /reboot/i, label: "重启命令" },
    { pattern: /iptables\s+-F/i, label: "清空防火墙规则" },
  ];
  // 从 localStorage 加载自定义危险规则
  const [customDangerRules, setCustomDangerRules] = useState<{ pattern: string; label: string }[]>([]);
  useEffect(() => {
    try {
      const stored = localStorage.getItem("danger_paste_rules");
      if (stored) setCustomDangerRules(JSON.parse(stored));
    } catch { /* ignore */ }
  }, []);
  const allDangerRules = useMemo(() => {
    const custom: { pattern: RegExp; label: string; raw: string }[] = [];
    // 从 store 中的 aiConfig.dangerous_commands 加载已启用的规则
    if (aiConfig?.dangerous_commands) {
      for (const r of aiConfig.dangerous_commands) {
        if (r.enabled) {
          // 使用字符串包含匹配（转义正则特殊字符后构建 RegExp），避免用户输入的特殊字符被当作正则
          const escaped = r.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          try { custom.push({ pattern: new RegExp(escaped, "i"), label: r.label, raw: r.pattern }); } catch { /* invalid pattern skip */ }
        }
      }
    }
    // 从 localStorage 加载的自定义规则（向后兼容）
    for (const r of customDangerRules) {
      const escaped = r.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      try { custom.push({ pattern: new RegExp(escaped, "i"), label: r.label, raw: r.pattern }); } catch { /* invalid pattern skip */ }
    }
    return [...BUILTIN_DANGER_RULES, ...custom];
  }, [customDangerRules, aiConfig]);

  const checkDangerPaste = useCallback((text: string): string[] => {
    const matched: string[] = [];
    for (const rule of allDangerRules) {
      if (rule.pattern.test(text)) matched.push(rule.label);
    }
    return matched;
  }, [allDangerRules]);

  // 安全粘贴：检查后决定直接粘贴还是弹窗警告
  const safePasteText = useCallback(async (text: string): Promise<boolean> => {
    // AI agent 正在终端执行命令：禁止粘贴，避免污染输出捕获
    if (useAppStore.getState().aiExecuting[tabId]) return false;
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const dangers = checkDangerPaste(normalized);
    if (dangers.length > 0) {
      setDangerPaste({ text: normalized, rules: dangers });
      return false;
    }
    const bytes = new TextEncoder().encode(normalized);
    const b64 = btoa(String.fromCharCode(...bytes));
    await invoke("send_input", { tabId, data: b64 });
    return true;
  }, [tabId, checkDangerPaste]);

  // 保持 safePasteText 的最新引用，避免 term.attachCustomKeyEventHandler 中的闭包陷阱
  const safePasteRef = useRef(safePasteText);
  useEffect(() => { safePasteRef.current = safePasteText; }, [safePasteText]);

  // 确认粘贴危险命令
  const confirmDangerPaste = useCallback(async () => {
    if (!dangerPaste) return;
    const bytes = new TextEncoder().encode(dangerPaste.text);
    const b64 = btoa(String.fromCharCode(...bytes));
    await invoke("send_input", { tabId, data: b64 });
    setDangerPaste(null);
    termRef.current?.focus();
  }, [dangerPaste, tabId]);

  // --- 端口侦探：根据端口号查占用进程 ---
  const runPortDetect = useCallback(async (portOverride?: string) => {
    const port = (portOverride ?? portInput).trim();
    if (!port || !/^\d+$/.test(port)) return;
    setPortLoading(true);
    setPortResults([]);
    setPortListen(false);
    try {
      // 分段探测策略（一次 exec 聚合执行，段间用标记分隔）：
      // 1) ss/lsof/fuser：需要特权才能看到其他用户（root/docker-proxy）的进程
      // 2) LISTEN：无特权 ss -ltn，仅确认端口在监听（用于权限受限提示）
      // 3) DOCKER：docker ps 端口映射反查（Docker 暴露端口场景的正解，docker 组用户可用）
      // 4) PROC：/proc inode 匹配回退，可识别当前用户自己的进程（lsof 缺失时兜底）
      const procScript = [
        `sh -c 'P=${port};`,
        `I=$(awk -v p=":$P" "NR>1 && \\$2 ~ p\\"\\$\\" {print \\$10}" /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -u);`,
        `[ -n "$I" ] && for d in /proc/[0-9]*; do`,
        `for l in $(readlink $d/fd/* 2>/dev/null); do`,
        `case "$l" in socket:\\[*\\]) n=\${l#socket:[}; n=\${n%]}; case ";$I;" in *";$n;"*) echo \${d#/proc/};; esac;; esac; done; done | sort -un | while read pid; do`,
        `echo "$pid|$(ps -o user= -p $pid 2>/dev/null)|$(cat /proc/$pid/comm 2>/dev/null)|$(tr "\\0" " " < /proc/$pid/cmdline 2>/dev/null | cut -c1-100)"; done'`,
      ].join(" ");
      const cmd = [
        `ss -ltnp 2>/dev/null | grep ':${port}\\b'`,
        `echo "---LSOF---"`,
        `lsof -i :${port} -sTCP:LISTEN 2>/dev/null`,
        `echo "---FUSER---"`,
        `fuser ${port}/tcp 2>/dev/null`,
        `echo "---LISTEN---"`,
        `ss -ltn 2>/dev/null | grep ':${port}\\b'`,
        `echo "---DOCKER---"`,
        `docker ps --format '{{.ID}}|{{.Names}}|{{.Ports}}' 2>/dev/null | grep -F ':${port}->'`,
        `echo "---PROC---"`,
        procScript,
      ].join(" ; ");
      const out = await invoke<string>("exec_remote_command", { tabId, command: cmd });
      const results: { pid: string; user: string; cmd: string; name: string }[] = [];
      const seen = new Set<string>();

      // 按---XXX---标记切分各段
      const seg = (name: string): string => {
        const m = out.match(new RegExp(`---${name}---\\n?([\\s\\S]*?)(?=---[A-Z]+---|$)`));
        return m ? m[1].trim() : "";
      };
      const ssSection = seg("LSOF") ? out.split("---LSOF---")[0] : out;
      const lsofSection = seg("LSOF");
      const fuserSection = seg("FUSER");
      const listenSection = seg("LISTEN");
      const dockerSection = seg("DOCKER");
      const procSection = seg("PROC");

      // 0. 无特权监听确认（任何用户可见）
      if (listenSection) setPortListen(true);

      // 1. 从 ss 输出解析 pid
      for (const line of ssSection.split("\n")) {
        const m = line.match(/pid=(\d+)/);
        if (m) {
          const pid = m[1];
          if (!seen.has(pid)) {
            seen.add(pid);
            // 提取进程名
            const nameMatch = line.match(/users:\(\("([^"]+)"/);
            const procName = nameMatch ? nameMatch[1] : "";
            // 提取监听地址
            const addrMatch = line.match(/\*:(\d+)/);
            const addr = addrMatch ? `:${addrMatch[1]}` : "";
            results.push({ pid, user: "-", cmd: "", name: `${procName} ${addr}`.trim() });
          }
        }
      }

      // 2. 从 lsof 输出解析
      for (const line of lsofSection.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        // lsof 格式: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
        const cmdName = parts[0];
        const pid = parts[1];
        const user = parts[2] || "-";
        if (pid === "PID" || !/^\d+$/.test(pid)) continue;
        if (!seen.has(pid)) {
          seen.add(pid);
          results.push({ pid, user, cmd: "", name: cmdName });
        }
      }

      // 3. 从 fuser 输出解析（输出格式: pid1 pid2 pid3）
      if (results.length === 0 && fuserSection) {
        for (const pid of fuserSection.split(/\s+/)) {
          pid.trim();
          if (pid && /^\d+$/.test(pid) && !seen.has(pid)) {
            seen.add(pid);
            results.push({ pid, user: "-", cmd: "", name: "unknown" });
          }
        }
      }

      // 4. Docker 容器映射（docker ps 输出: 容器ID|名称|端口映射）
      for (const line of dockerSection.split("\n")) {
        const parts = line.trim().split("|");
        if (parts.length < 3) continue;
        const [id, names, ports] = parts;
        if (!id || !/^[0-9a-f]{6,}$/i.test(id)) continue;
        const key = `docker-${id}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({ pid: id.slice(0, 12), user: "docker", cmd: ports, name: names || "container" });
        }
      }

      // 5. /proc 回退（输出: pid|user|comm|cmdline），仅能识别当前用户自己的进程
      for (const line of procSection.split("\n")) {
        const parts = line.trim().split("|");
        if (parts.length < 4) continue;
        const [pid, user, name, pcmd] = parts;
        if (!/^\d+$/.test(pid) || seen.has(pid)) continue;
        seen.add(pid);
        results.push({ pid, user: user || "-", cmd: pcmd, name: name || "unknown" });
      }

      // 6. 兜底：netstat 拿 pid/进程名
      if (results.length === 0) {
        const fallbackCmd = `netstat -tlnp 2>/dev/null | grep ':${port} ' | awk '{print $7}'`;
        const fallbackOut = await invoke<string>("exec_remote_command", { tabId, command: fallbackCmd });
        for (const line of fallbackOut.split("\n")) {
          const m = line.match(/(\d+)\/(.+)/);
          if (m) {
            const pid = m[1];
            const procName = m[2];
            if (!seen.has(pid)) {
              seen.add(pid);
              results.push({ pid, user: "-", cmd: "", name: procName });
            }
          }
        }
      }

      setPortResults(results);
    } catch (e) {
      console.error("Port detect failed:", e);
      setPortResults([]);
    } finally {
      setPortLoading(false);
    }
  }, [portInput, tabId]);

  const openPortDetect = useCallback(() => {
    setShowQuickCmds(false);
    setShowHistory(false);
    setShowCmdCheat(false);
setShowSvrMgr(false);
setShowFirewall(false);
setShowIpInfo(false);
setShowCrontab(false);
    setShowToolbox(false);
    setShowPortDetect(true);
    setPortResults([]);
  }, []);

  // --- 防火墙助手：加载防火墙状态 ---
  const loadFirewall = useCallback(async () => {
    if (session.kind !== "ssh") return;
    setFwLoading(true);
    try {
      // 检测防火墙类型和状态
      const detectCmd = `command -v firewall-cmd &>/dev/null && echo "FIREWALLD" || (command -v iptables &>/dev/null && echo "IPTABLES" || echo "NONE")`;
      const detectOut = (await invoke<string>("exec_remote_command", { tabId, command: detectCmd })).trim();

      if (detectOut === "FIREWALLD") {
        setFwType("firewalld");
        const statusOut = await invoke<string>("exec_remote_command", { tabId, command: "firewall-cmd --state 2>/dev/null" });
        setFwRunning(statusOut.trim() === "running");
        // 获取当前 zone 和所有 zone 列表
        const zoneOut = await invoke<string>("exec_remote_command", { tabId, command: "firewall-cmd --get-active-zones 2>/dev/null" });
        const defaultZoneOut = await invoke<string>("exec_remote_command", { tabId, command: "firewall-cmd --get-default-zone 2>/dev/null" });
        setFwZone(defaultZoneOut.trim());
        const zonesOut = await invoke<string>("exec_remote_command", { tabId, command: "firewall-cmd --get-zones 2>/dev/null" });
        setFwZones(zonesOut.trim().split(/\s+/).filter(Boolean));
        // 获取开放端口和服务
        const listOut = await invoke<string>("exec_remote_command", { tabId, command: "firewall-cmd --list-all 2>/dev/null" });
        const ports: string[] = [];
        const services: string[] = [];
        for (const line of listOut.split("\n")) {
          const m = line.match(/^\s*(ports|services):\s*(.*)/);
          if (m) {
            const items = m[2].trim().split(/\s+/).filter(Boolean);
            if (m[1] === "ports") ports.push(...items);
            else services.push(...items);
          }
        }
        setFwPorts(ports);
        setFwServices(services);
        setFwRules([]);
      } else if (detectOut === "IPTABLES") {
        setFwType("iptables");
        setFwRunning(true);
        const rulesOut = await invoke<string>("exec_remote_command", { tabId, command: "iptables -L INPUT -n --line-numbers 2>/dev/null" });
        const rules: { num: string; target: string; proto: string; source: string; dest: string; port: string; action: string }[] = [];
        for (const line of rulesOut.split("\n")) {
          if (line.startsWith("Chain") || line.startsWith("num")) continue;
          const parts = line.trim().split(/\s+/);
          if (parts.length < 6) continue;
          rules.push({
            num: parts[0], target: parts[1], proto: parts[2],
            source: parts[4] || "", dest: parts[5] || "",
            port: parts[6] || "", action: parts[3] || "",
          });
        }
        setFwRules(rules);
        setFwPorts([]);
        setFwServices([]);
      } else {
        setFwType("none");
        setFwRunning(false);
        setFwPorts([]); setFwServices([]); setFwRules([]);
      }
    } catch (e) {
      console.error("Firewall load failed:", e);
      setFwType("none");
    } finally {
      setFwLoading(false);
    }
  }, [tabId, session.kind]);

  const openFirewall = useCallback(() => {
    setShowToolbox(false);
    setShowFirewall(true);
    loadFirewall();
  }, [loadFirewall]);

  // --- IP 查看：收集服务器所有 IP（外网出口 + 内网），列表展示 ---
  const loadIpInfo = useCallback(async () => {
    if (session.kind !== "ssh") return;
    setIpLoading(true);
    try {
      // 标记行后依次输出：外网 IP（curl，失败则空）、hostname -I 的所有内网 IP
      const cmd = `echo "__DSHELL_IP__"; curl -s --connect-timeout 5 ifconfig.me 2>/dev/null; echo; hostname -I 2>/dev/null`;
      const out = await invoke<string>("exec_remote_command", { tabId, command: cmd });
      // 只取最后一个标记之后的内容（命令回显中的标记在前，直接丢弃）
      const idx = out.lastIndexOf("__DSHELL_IP__");
      const body = idx >= 0 ? out.slice(idx + "__DSHELL_IP__".length) : out;
      // 正则提取合法 IPv4，天然过滤回显等号等杂讯，去重
      const ips = Array.from(new Set(body.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []))
        .filter((ip) => ip.split(".").every((n) => Number(n) <= 255));
      setIpData({ ips });
    } catch (e) {
      console.error("IP load failed:", e);
      setIpData({ ips: [] });
    } finally {
      setIpLoading(false);
    }
  }, [tabId, session.kind]);

  const openIpInfo = useCallback(() => {
    setShowToolbox(false);
    setShowIpInfo(true);
    loadIpInfo();
  }, [loadIpInfo]);

  // --- crontab 可视化管理 ---
  // 解析 crontab -l 输出为结构化条目
  const parseCrontab = useCallback((raw: string) => {
    const entries: { schedule: string; command: string; comment: string; enabled: boolean }[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        // 纯注释行（非被禁用的任务）跳过，但记录被 # 禁用的任务
        const disabledMatch = trimmed.match(/^#\s*((\S+\s+){5,}.*\S)\s*$/);
        if (disabledMatch) {
          const rest = disabledMatch[1];
          const parts = rest.split(/\s+/);
          if (parts.length >= 6) {
            const schedule = parts.slice(0, 5).join(" ");
            const command = parts.slice(5).join(" ");
            // 提取行尾注释
            const commentMatch = command.match(/\s+#\s*(.+)$/);
            const comment = commentMatch ? commentMatch[1] : "";
            const cleanCmd = commentMatch ? command.replace(/\s+#\s*.+$/, "") : command;
            entries.push({ schedule, command: cleanCmd, comment, enabled: false });
          }
        }
        continue;
      }
      const parts = trimmed.split(/\s+/);
      if (parts.length < 6) continue;
      const schedule = parts.slice(0, 5).join(" ");
      const rest = parts.slice(5).join(" ");
      // 提取行尾注释
      const commentMatch = rest.match(/\s+#\s*(.+)$/);
      const comment = commentMatch ? commentMatch[1] : "";
      const command = commentMatch ? rest.replace(/\s+#\s*.+$/, "") : rest;
      entries.push({ schedule, command, comment, enabled: true });
    }
    return entries;
  }, []);

  const loadCrontab = useCallback(async () => {
    if (session.kind !== "ssh") return;
    setCronLoading(true);
    try {
      const out = await invoke<string>("exec_remote_command", { tabId, command: "crontab -l 2>/dev/null" });
      setCronRaw(out);
      setCronEntries(parseCrontab(out));
    } catch {
      setCronEntries([]);
      setCronRaw("");
    } finally {
      setCronLoading(false);
    }
  }, [tabId, session.kind, parseCrontab]);

  const openCrontab = useCallback(() => {
    setShowToolbox(false);
    setShowCrontab(true);
    setCronShowEditor(false);
    loadCrontab();
  }, [loadCrontab]);

  // 保存整个 crontab（用编辑后的条目重建 crontab 文本，然后写入）
  const saveCrontab = useCallback(async (entries: typeof cronEntries) => {
    try {
      const lines: string[] = [];
      for (const e of entries) {
        const cmdWithComment = e.comment ? `${e.command} # ${e.comment}` : e.command;
        if (e.enabled) {
          lines.push(`${e.schedule} ${cmdWithComment}`);
        } else {
          lines.push(`# ${e.schedule} ${cmdWithComment}`);
        }
      }
      const content = lines.join("\n") + "\n";
      // 用管道写入 crontab
      const cmd = `cat <<'__DSHELL_CRON__' | crontab -
${content}__DSHELL_CRON__`;
      const out = await invoke<string>("exec_remote_command", { tabId, command: cmd });
      if (out && out.toLowerCase().includes("error")) {
        showCronToast(`保存失败: ${out.slice(0, 100)}`);
      } else {
        showCronToast("已保存");
        await loadCrontab();
      }
    } catch (e) {
      showCronToast(`保存失败: ${e}`);
    }
  }, [tabId, loadCrontab, showCronToast]);

  // 切换某条任务的启用/禁用
  const toggleCronEntry = useCallback(async (index: number) => {
    const updated = cronEntries.map((e, i) => i === index ? { ...e, enabled: !e.enabled } : e);
    setCronEntries(updated);
    await saveCrontab(updated);
  }, [cronEntries, saveCrontab]);

  // 删除某条任务
  const deleteCronEntry = useCallback(async (index: number) => {
    const updated = cronEntries.filter((_, i) => i !== index);
    setCronEntries(updated);
    await saveCrontab(updated);
  }, [cronEntries, saveCrontab]);

  // 保存编辑/新建的条目
  const saveCronEntry = useCallback(async () => {
    if (!cronEditSchedule.trim() || !cronEditCommand.trim()) {
      showCronToast("调度表达式和命令不能为空");
      return;
    }
    // 基本校验调度格式（5 个字段）
    const parts = cronEditSchedule.trim().split(/\s+/);
    if (parts.length !== 5) {
      showCronToast("调度格式应为 5 个字段（分 时 日 月 周）");
      return;
    }
    let updated: typeof cronEntries;
    if (cronEditIndex !== null) {
      updated = cronEntries.map((e, i) => i === cronEditIndex ? {
        schedule: cronEditSchedule.trim(),
        command: cronEditCommand.trim(),
        comment: cronEditComment.trim(),
        enabled: e.enabled,
      } : e);
    } else {
      updated = [...cronEntries, {
        schedule: cronEditSchedule.trim(),
        command: cronEditCommand.trim(),
        comment: cronEditComment.trim(),
        enabled: true,
      }];
    }
    setCronEntries(updated);
    setCronShowEditor(false);
    setCronEditIndex(null);
    await saveCrontab(updated);
  }, [cronEditSchedule, cronEditCommand, cronEditComment, cronEditIndex, cronEntries, saveCrontab, showCronToast]);

  // 计算下次执行时间（简化版：解析 5 字段 cron 表达式，从当前时间开始逐分钟试算）
  const nextRunTime = useCallback((schedule: string): string => {
    const parts = schedule.trim().split(/\s+/);
    if (parts.length !== 5) return "—";
    const parseField = (field: string, min: number, max: number): number[] | null => {
      if (field === "*") return Array.from({ length: max - min + 1 }, (_, i) => min + i);
      const vals: number[] = [];
      for (const part of field.split(",")) {
        const stepMatch = part.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/);
        const rangeMatch = part.match(/^(\d+)-(\d+)$/);
        if (stepMatch) {
          const base = stepMatch[1] === "*" ? min : parseInt(stepMatch[1]);
          const step = parseInt(stepMatch[2]);
          for (let v = base; v <= max; v += step) { if (v >= min) vals.push(v); }
        } else if (rangeMatch) {
          const s = parseInt(rangeMatch[1]), e = parseInt(rangeMatch[2]);
          for (let v = s; v <= e; v++) vals.push(v);
        } else if (/^\d+$/.test(part)) {
          const v = parseInt(part);
          if (v >= min && v <= max) vals.push(v);
        }
      }
      return vals.length > 0 ? [...new Set(vals)].sort((a, b) => a - b) : null;
    };
    const minutes = parseField(parts[0], 0, 59);
    const hours = parseField(parts[1], 0, 23);
    const doms = parseField(parts[2], 1, 31);
    const months = parseField(parts[3], 1, 12);
    const dows = parseField(parts[4], 0, 7); // 0 和 7 都是周日
    if (!minutes || !hours || !doms || !months || !dows) return "格式错误";
    // 将 dow 7 映射为 0
    const dowsNorm = [...new Set(dows.map(d => d === 7 ? 0 : d))];
    const now = new Date();
    const test = new Date(now.getTime() + 60000); // 从下一分钟开始
    test.setSeconds(0, 0);
    // 最多检查 366 天
    for (let i = 0; i < 366 * 24 * 60; i++) {
      if (months.includes(test.getMonth() + 1) &&
          doms.includes(test.getDate()) &&
          dowsNorm.includes(test.getDay()) &&
          hours.includes(test.getHours()) &&
          minutes.includes(test.getMinutes())) {
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${test.getFullYear()}-${pad(test.getMonth() + 1)}-${pad(test.getDate())} ${pad(test.getHours())}:${pad(test.getMinutes())}`;
      }
      test.setMinutes(test.getMinutes() + 1);
    }
    return "—";
  }, []);


  const [searchText, setSearchText] = useState("");
  const searchAddonRef = useRef<SearchAddon | null>(null);

  const sftpAvail = sftpAvailable[tabId] ?? false;
  const sftpCol = sftpCollapsed[tabId] ?? collapseSftpDefault;
  // Container terminal tabs (docker exec) should not show the SFTP panel
  const currentTab = tabs.find((t) => t.id === tabId);
  const isContainerTab = currentTab?.isContainer === true;
  // SSH 会话 tab（terminal 类型）：SFTP 按钮不依赖连接状态，避免状态短暂丢失时按钮消失
  const isSshTab = currentTab?.kind === "terminal";
  // shell 当前目录（OSC7 上报），用于"FTP 跳到当前目录"手动同步
  const shellCwd = currentTab?.cwd;

  // 终端 → FTP：让 SFTP 面板跳到 shell 当前目录（手动触发，与 sftpFollowCd 自动跟随互不影响）
  const handleFtpGoto = useCallback(() => {
    if (!shellCwd) return;
    const st = useAppStore.getState();
    // 面板收起时先展开（复用 showSftp 的默认值判断逻辑），再跳转
    if (!(st.sftpExpanded[tabId] ?? (st.sftpLayout === "right"))) {
      st.setSftpExpanded(tabId, true);
    }
    st.navigateSftp(tabId, shellCwd);
  }, [tabId, shellCwd]);

  // --- Upload local files to the terminal's current remote directory ---
  // Shared by drag-and-drop onto the terminal and the right-click "粘贴上传"
  // menu item. Mirrors the SFTP panel flow: the target directory is listed
  // first, a conflicting name asks the user (覆盖/跳过), and progress shows in
  // the transfer list via transfer_progress events like any other upload.
  const uploadQueueRef = useRef<string[]>([]);
  const uploadDirRef = useRef<string>("");
  const [uploadConflict, setUploadConflict] = useState<{ localPath: string; filename: string; remotePath: string } | null>(null);

  // Transient feedback for upload start/skip/failure. Never written into the
  // PTY view — a local term.write would visually swallow the shell prompt
  // (the remote shell doesn't know we printed and won't re-render it).
  const [termToast, setTermToast] = useState<string | null>(null);
  const termToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showTermToast = (msg: string) => {
    setTermToast(msg);
    if (termToastTimer.current) clearTimeout(termToastTimer.current);
    termToastTimer.current = setTimeout(() => setTermToast(null), 2600);
  };
  useEffect(() => () => {
    if (termToastTimer.current) clearTimeout(termToastTimer.current);
  }, []);

  const resolveUploadDir = (): string => {
    const s = useAppStore.getState();
    const rawDir = s.tabs.find((t) => t.id === tabId)?.cwd || s.sftpPath[tabId] || "";
    return rawDir ? (rawDir.replace(/\/+$/, "") || "/") : ".";
  };

  /** List a remote directory; waits briefly for the sftp_entries event. */
  const listRemoteDir = async (dir: string): Promise<{ name: string; is_dir: boolean }[]> => {
    try {
      await invoke("sftp_list_dir", { tabId, path: dir });
    } catch {
      return [];
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const s = useAppStore.getState();
      if (s.sftpPath[tabId] === dir) return s.sftpEntries[tabId] ?? [];
    }
    return useAppStore.getState().sftpEntries[tabId] ?? [];
  };

  const doUpload = async (localPath: string, remotePath: string) => {
    const filename = localPath.replace(/^.*[/\\]/, "");
    try {
      showTermToast(`开始上传 ${filename} → ${remotePath}`);
      await invoke("sftp_upload_from_path", { tabId, localPath, remotePath });
    } catch (e) {
      console.error("Terminal upload failed:", e);
      showTermToast(`上传失败 ${filename}: ${e}`);
    }
  };

  const processNextUpload = async (): Promise<void> => {
    const next = uploadQueueRef.current.shift();
    if (!next) return;
    const filename = next.replace(/^.*[/\\]/, "");
    const dir = uploadDirRef.current;
    const remotePath = dir === "." ? `./${filename}` : `${dir}/${filename}`;

    // "." (cwd unknown) can't be listed reliably — upload without conflict check
    if (dir !== ".") {
      const entries = await listRemoteDir(dir);
      const existing = entries.find((e) => e.name === filename);
      if (existing) {
        let isDir = false;
        try { isDir = await invoke<boolean>("sftp_path_is_dir", { localPath: next }); } catch { /* treat as file */ }
        if (existing.is_dir !== isDir) {
          showTermToast(`已跳过 ${filename}: 远端存在同名${existing.is_dir ? "文件夹" : "文件"},类型不匹配`);
          await processNextUpload();
          return;
        }
        // Ask the user; the queue resumes from the dialog callbacks
        setUploadConflict({ localPath: next, filename, remotePath });
        return;
      }
    }
    await doUpload(next, remotePath);
    await processNextUpload();
  };

  const startUploads = useCallback((localPaths: string[]) => {
    if (localPaths.length === 0) return;
    uploadDirRef.current = resolveUploadDir();
    uploadQueueRef.current = [...localPaths];
    processNextUpload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // Keep a stable reference so the drag listener effect doesn't resubscribe
  const startUploadsRef = useRef(startUploads);
  startUploadsRef.current = startUploads;

  /** User answered the overwrite dialog: overwrite → delete remote + upload, else skip. */
  const resolveUploadConflict = async (overwrite: boolean) => {
    const c = uploadConflict;
    setUploadConflict(null);
    if (c && overwrite) {
      try {
        await useAppStore.getState().sftpDelete(tabId, c.remotePath);
      } catch (e) {
        console.error("Delete remote file failed:", e);
        showTermToast(`覆盖失败: 删除远端 ${c.filename} 出错`);
      }
      await doUpload(c.localPath, c.remotePath);
    } else if (c) {
      showTermToast(`已跳过 ${c.filename}`);
    }
    await processNextUpload();
  };

  // Drag-and-drop upload: dropping files on the terminal uploads them to the
  // current remote directory. Tauri native drag events (the webview's HTML5
  // drop is disabled by Tauri's dragDropEnabled); positions are physical
  // pixels, converted to logical before hit-testing the container.
  const [dropOverlayDir, setDropOverlayDir] = useState<string | null>(null);
  useEffect(() => {
    if (session.kind !== "ssh" || isContainerTab) return;
    let unlistenCancelled = false;
    let unlistenDrop: UnlistenFn | undefined;
    let unlistenOver: UnlistenFn | undefined;
    let unlistenLeave: UnlistenFn | undefined;

    const isOverTerminal = (pos: { x: number; y: number }) => {
      const el = containerRef.current;
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const x = pos.x / window.devicePixelRatio;
      const y = pos.y / window.devicePixelRatio;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };

    const setup = async () => {
      unlistenOver = await listen<{ position: { x: number; y: number } }>("tauri://drag-over", (e) => {
        if (e.payload?.position && isOverTerminal(e.payload.position)) {
          const s = useAppStore.getState();
          const rawDir = s.tabs.find((t) => t.id === tabId)?.cwd || s.sftpPath[tabId] || "";
          setDropOverlayDir(rawDir || "~");
        } else {
          setDropOverlayDir(null);
        }
      });
      unlistenLeave = await listen("tauri://drag-leave", () => setDropOverlayDir(null));
      unlistenDrop = await listen<{ paths: string[]; position: { x: number; y: number } }>("tauri://drag-drop", (e) => {
        setDropOverlayDir(null);
        if (!e.payload?.paths?.length) return;
        if (!e.payload.position || !isOverTerminal(e.payload.position)) return;
        startUploadsRef.current(e.payload.paths);
      });
    };
    setup().then(() => {
      // setup 是 async：若组件在监听注册完成前已卸载，cleanup 已空跑过，这里补删，否则监听器永久残留
      if (unlistenCancelled) { unlistenDrop?.(); unlistenOver?.(); unlistenLeave?.(); }
    });

    return () => {
      unlistenCancelled = true;
      unlistenDrop?.();
      unlistenOver?.();
      unlistenLeave?.();
    };
  }, [tabId, session.kind, isContainerTab]);

  // Local file path(s) detected on the clipboard (a file copied in Explorer,
  // or its 复制文件地址 text), enabling the right-click "粘贴上传" menu item.
  const [clipboardFilePaths, setClipboardFilePaths] = useState<string[] | null>(null);
  const uploadClipboardFile = () => {
    setTermContextMenu(null);
    const fps = clipboardFilePaths;
    setClipboardFilePaths(null);
    if (fps && fps.length > 0) startUploads(fps);
  };

  // Initialize terminal + connect to SSH session
  useEffect(() => {
    mountedRef.current = true;
    if (!containerRef.current) return;

    const tokens = resolveTermTokens(theme, termColorScheme);
    webglAddonRef.current = null;

    // Create xterm.js terminal
    const term = new Terminal({
      fontFamily: buildTermFontStack(fontFamily),
      fontSize: fontSize,
      lineHeight: crispLineHeight(fontSize, DENSITY_FACTORS[lineDensity] ?? 1.35),
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "bar",
      allowProposedApi: true,
      // VS Code terminal.integrated.minimumContrastRatio 同款对比度护栏
      minimumContrastRatio: 4.5,
      theme: {
        background: tokens.termBg,
        foreground: tokens.termFg,
        cursor: tokens.termCursor,
        selectionBackground: tokens.termSelection,
        black: tokens.termAnsi[0],
        red: tokens.termAnsi[1],
        green: tokens.termAnsi[2],
        yellow: tokens.termAnsi[3],
        blue: tokens.termAnsi[4],
        magenta: tokens.termAnsi[5],
        cyan: tokens.termAnsi[6],
        white: tokens.termAnsi[7],
        brightBlack: tokens.termAnsi[8],
        brightRed: tokens.termAnsi[9],
        brightGreen: tokens.termAnsi[10],
        brightYellow: tokens.termAnsi[11],
        brightBlue: tokens.termAnsi[12],
        brightMagenta: tokens.termAnsi[13],
        brightCyan: tokens.termAnsi[14],
        brightWhite: tokens.termAnsi[15],
      },
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    const serializeAddon = new SerializeAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.loadAddon(serializeAddon);
    term.loadAddon(searchAddon);

    term.open(containerRef.current);

    // 渲染引擎：auto 优先 GPU（WebGL）加速；"dom" 用 xterm 内置 DOM 渲染器，
    // 文字走系统原生渲染（ClearType），在 Windows 缩放下比纹理采样更锐利。
    if (termRenderer === "auto") {
      try {
        const webgl = new WebglAddon();
        webglAddonRef.current = webgl;
        term.loadAddon(webgl);
      } catch {
        console.warn("WebGL renderer failed, falling back to built-in DOM renderer");
      }
    }

    fitAddon.fit();
    termRef.current = term;
    fitRef.current = fitAddon;
    serializeRef.current = serializeAddon;
    searchAddonRef.current = searchAddon;

    searchAddon.onDidChangeResults((results) => {
      if (results.resultCount > 0) {
        setSearchResults(results.resultCount);
      } else {
        setSearchResults(0);
      }
    });

    // --- 终端文件路径链接 ---
    // 识别输出中的路径/文件名并在 SFTP 面板中定位，覆盖以下形态：
    //   1) 绝对路径    /var/log/nginx/error.log
    //   2) 家目录路径  ~/.bashrc
    //   3) 相对路径    ./build、../logs/app.log、src/main.rs
    //   4) 裸文件名    info.2026-10-14.log、README.md（要求扩展名以字母开头，
    //                  以此排除 1.2.3、192.168.1.1、e.g. 这类非文件文本）
    //   5) ls -l 行    从左权限串所在行的末段取文件名（可覆盖 src、Makefile
    //                  这类无扩展名的目录/文件）
    // 以 // 开头的片段（URL 协议/UNC）一律忽略，URL 交由 WebLinksAddon 处理。
    // 相对/裸文件名在 store 里按终端 cwd（拿不到时用 SFTP 面板当前目录）解析。
    const pathLinkDisposable = term.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const text = line.translateToString(true);
        // startX(0-based) -> 路径文本；用 Map 去重，避免同一位置被多条规则重复命中
        const found = new Map<number, string>();
        const addCandidate = (startX: number, raw: string) => {
          if (startX < 0 || found.has(startX)) return;
          // 去掉包裹符与尾随标点（如 `"path":`、`(path)` 里的引号与 : )）
          const cleaned = raw.replace(/^["'(<[{]+/, "").replace(/["')>\]}.,;:!?]+$/, "");
          if (!cleaned || cleaned.startsWith("//")) return;
          found.set(startX, cleaned);
        };

        let match: RegExpExecArray | null;
        // 1~3：绝对 / ~/ / ./ ../ / 多级相对路径
        const pathRe =
          /(?:^|[\s"'(=<\[{,:])((?:\/|~\/|\.{1,2}\/)[^\s"'<>|:()\[\]{}]+|[A-Za-z0-9_.@+%-]+(?:\/[A-Za-z0-9_.@+%-]+)+)/g;
        while ((match = pathRe.exec(text)) !== null) {
          const candidate = match[1];
          const explicit =
            candidate.startsWith("/") ||
            candidate.startsWith("~/") ||
            candidate.startsWith("./") ||
            candidate.startsWith("../");
          // 无显式前缀的相对候选：必须多级且末段带扩展名才算路径
          if (!explicit && !/\.[A-Za-z0-9]{1,6}$/.test(candidate)) continue;
          addCandidate(match.index + match[0].length - candidate.length, candidate);
        }

        // 4：裸文件名（不含 @ 以避免把邮件地址 user@example.com 当成文件）
        const bareRe =
          /(?:^|[\s"'(=<\[{,;])([A-Za-z0-9_.+%-][A-Za-z0-9_.+%-]*\.[A-Za-z][A-Za-z0-9_-]{1,7})(?=$|[\s"')>\]}.,;:!?])/g;
        while ((match = bareRe.exec(text)) !== null) {
          addCandidate(match.index + match[0].length - match[1].length, match[1]);
        }

        // 5：ls -l 长格式行，末段即为文件名（此处允许无扩展名，如 build、Makefile）
        if (/^[-dlbcps][-rwxSsTt]{9}[.+@]?\s+\d+\s/.test(text)) {
          const lastField = /(\S+)$/.exec(text);
          if (lastField) addCandidate(text.length - lastField[1].length, lastField[1]);
        }

        const links: ILink[] = [];
        for (const [startX, path] of found) {
          links.push({
            text: path,
            range: {
              start: { x: startX + 1, y: bufferLineNumber },
              end: { x: startX + path.length, y: bufferLineNumber },
            },
            decorations: { pointerCursor: true, underline: true },
            activate: () => {
              useAppStore.getState().openPathInSftp(tabId, path);
            },
          });
        }
        callback(links.length > 0 ? links : undefined);
      },
    });

    // ---- 滚动锁跟踪 ----
    // xterm 在用户往上翻时不会自动跟随新输出（已验证），这里只负责统计新增行数，
    // 由「回到最新输出」悬浮按钮提示；用户手动滚回底部或点击按钮即清零。
    // 视口元素的原生 scroll 事件用于捕捉「手动滚回底部」，仅靠写入回调无法感知该动作。
    const isViewportAtBottom = () => {
      const buf = term.buffer.active;
      return buf.viewportY >= buf.baseY;
    };
    const syncViewport = () => {
      const atBottom = isViewportAtBottom();
      atBottomRef.current = atBottom;
      if (atBottom && pendingLinesRef.current !== 0) {
        pendingLinesRef.current = 0;
        setJumpPendingLines(0);
      }
    };
    const viewportEl = containerRef.current?.querySelector<HTMLElement>(".xterm-viewport") ?? null;
    viewportEl?.addEventListener("scroll", syncViewport, { passive: true });
    lastBaseYRef.current = term.buffer.active.baseY;
    atBottomRef.current = true;
    const writeWithTracking = (chunk: string | Uint8Array) => {
      term.write(chunk, () => {
        const buf = term.buffer.active;
        const delta = Math.max(0, buf.baseY - lastBaseYRef.current);
        lastBaseYRef.current = buf.baseY;
        // 备用屏幕（vim/top 等）不做提示
        if (buf.type !== "normal") return;
        const atBottom = buf.viewportY >= buf.baseY;
        atBottomRef.current = atBottom;
        if (atBottom) {
          if (pendingLinesRef.current !== 0) {
            pendingLinesRef.current = 0;
            setJumpPendingLines(0);
          }
          return;
        }
        if (delta === 0) return;
        pendingLinesRef.current += delta;
        setJumpPendingLines(pendingLinesRef.current);
      });
    };

    // Restore cached scrollback if available (preserves colors)
    const cached = getScrollbackCache(tabId);
    if (cached) {
      term.write(cached, () => {
        lastBaseYRef.current = term.buffer.active.baseY;
        term.scrollToBottom();
        term.focus();
      });
    }

    // Drain any pending output that arrived while this tab was unmounted
    // （经过背景色过滤器后写入）
    if (!outputFilterRef.current) {
      outputFilterRef.current = newOutputFilterState();
    }
    const pending = drainPendingOutput(tabId);
    if (pending) {
      for (const data of pending) {
        try {
          const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          writeWithTracking(filterOutputChunk(outputFilterRef.current, bytes));
        } catch {
          writeWithTracking(data);
        }
      }
      term.scrollToBottom();
    }

    const cols = term.cols;
    const rows = term.rows;

    // Helper: (re)connect to the SSH server.
    const doConnect = () => {
      if (isConnected(tabId)) return;
      term.reset();
      // 重置「回到最新输出」计数（重连后缓冲区清空）
      pendingLinesRef.current = 0;
      setJumpPendingLines(0);
      // 重置输出过滤器状态，避免上一连接遗留的解码缓冲影响新输出
      outputFilterRef.current = newOutputFilterState();
      markConnected(tabId);
      connectionFailedRef.current = false;
      // Re-fit before connecting to ensure cols/rows are accurate — the container
      // may have been resized while this tab was unmounted or still animating.
      try { fitAddon.fit(); } catch { /* ignore */ }
      const c = termRef.current?.cols ?? cols;
      const r = termRef.current?.rows ?? rows;
      invoke<string>("connect_session", {
        tabId,
        sessionConfig: session,
        cols: c,
        rows: r,
      }).then(() => {
        // After connection is established, re-fit and send the final size.
        // This handles cases where the container was still laying out during
        // the initial fit (e.g. Allotment split panel animation), resulting
        // in a stale cols value being sent to the PTY. Without the correct
        // cols, commands like `docker ps` wrap output to the wrong width.
        setTimeout(() => {
          try {
            fitAddon.fit();
            const tc = termRef.current?.cols;
            const tr = termRef.current?.rows;
            if (tc && tr && (tc !== c || tr !== r)) {
              invoke("resize_session", { tabId, cols: tc, rows: tr }).catch(() => {});
            }
          } catch { /* ignore */ }
        }, 200);
      }).catch((e) => {
        clearConnectedTab(tabId); // allow retry on failure
        connectionFailedRef.current = true;
        term.writeln(`\r\n\x1b[31m连接失败: ${e}\x1b[0m`);
        term.writeln(`\r\n\x1b[33m按 Enter 键重新连接...\x1b[0m`);
      });
    };

    // Connect to SSH — only if this tab hasn't already connected.
    // Tab switches unmount/remount TerminalView, but the backend session
    // persists; calling connect_session again would close and re-open it.
    if (!isConnected(tabId)) {
      doConnect();
    }

    // --- 命令完成提示线 ---
    // 用户按 Enter 提交命令后，输出静默 700ms 视为命令结束，在容器底部闪一条
    // 细高亮线（motion.css 的 term-done-flash 动画）。仅在提交后总耗时 ≥ 900ms
    // 时触发（过滤纯回车/极快命令的噪音）；备用屏（vim/less/htop 等 TUI）不触发。
    const cmdTracker = { pending: false, startedAt: 0 };
    let doneTimer: ReturnType<typeof setTimeout> | null = null;
    const flashCommandDone = () => {
      const container = containerRef.current;
      if (!container) return;
      container.querySelector(".term-done-flash-line")?.remove();
      const line = document.createElement("div");
      line.className = "term-done-flash-line";
      container.appendChild(line);
      line.addEventListener("animationend", () => line.remove());
    };

    // Handle keyboard input → send to PTY
    const inputDisposable = term.onData((data) => {
      // AI agent 正在终端执行命令：吞掉用户键入，避免污染输出捕获（用 getState 避免闭包旧值）
      if (useAppStore.getState().aiExecuting[tabId]) return;
      // If the connection has failed (or been lost), intercept Enter to
      // trigger a reconnect instead of sending input to a dead session.
      if (connectionFailedRef.current) {
        if (data === "\r" || data === "\n") {
          term.writeln("\r");
          doConnect();
        }
        return; // swallow all other keys until reconnected
      }
      // 键盘 Enter（单个 \r）标记命令开始；粘贴的多行 \r\n 已被下方归一化为 \n，不会误标
      if (data === "\r") {
        cmdTracker.pending = true;
        cmdTracker.startedAt = Date.now();
        // 通知 store：该标签有命令在执行，供后台"命令完成"标记判定
        useAppStore.getState().notifyCommandSubmitted(tabId);
      }
      // Normalize Windows line endings (\r\n → \n) in pasted text.
      // PTY interprets \r as Enter, so \r\n causes multi-line commands with
      // backslash continuation (e.g. "docker run ... \") to be split and
      // executed separately. Single \r from keyboard Enter is preserved.
      let normalized = data;
      if (normalized.includes("\r\n")) {
        normalized = normalized.replace(/\r\n/g, "\n");
      }
      // Encode to base64 for safe binary transport
      const bytes = new TextEncoder().encode(normalized);
      const b64 = btoa(String.fromCharCode(...bytes));
      invoke("send_input", { tabId, data: b64 }).catch((e) => {
        console.error("Failed to send input:", e);
      });
    });

    // Custom key handler: Ctrl+C copies selection, Ctrl+V pastes, Ctrl+F search
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type === "keydown") {
        // Ctrl+C: if text is selected, copy instead of sending SIGINT
        if (event.ctrlKey && event.key === "c" && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            writeClipboard(sel);
            term.clearSelection();
          }
          return false;
        }
        // Ctrl+V or Shift+Insert: paste from clipboard
        if ((event.ctrlKey && event.key === "v") || (event.shiftKey && event.key === "Insert")) {
          event.preventDefault();
          readClipboard().then((text) => {
            if (text) {
              safePasteRef.current(text);
            }
          });
          return false;
        }
        // Ctrl+F: open search
        if (event.ctrlKey && event.key === "f") {
          event.preventDefault();
          if (termRef.current?.hasSelection()) {
            const sel = termRef.current.getSelection().trim();
            setSearchText(sel);
            if (sel) {
              setTimeout(() => {
                searchAddonRef.current?.findNext(sel, searchOptions);
              }, 100);
            }
          }
          setShowSearch(true);
          showSearchRef.current = true;
          setTimeout(() => document.getElementById(`search-input-${tabId}`)?.focus(), 50);
          return false;
        }
        // Escape: close search
        if (event.key === "Escape" && showSearchRef.current) {
          setShowSearch(false);
          showSearchRef.current = false;
          setSearchText("");
          return false;
        }
      }
      return true;
    });

    // 输出落屏后重置静默计时：静默 700ms 且距 Enter ≥ 900ms 时判定命令完成
    const doneWriteDisposable = term.onWriteParsed(() => {
      if (doneTimer) {
        clearTimeout(doneTimer);
        doneTimer = null;
      }
      if (!cmdTracker.pending) return;
      doneTimer = setTimeout(() => {
        doneTimer = null;
        if (!cmdTracker.pending) return;
        cmdTracker.pending = false;
        if (Date.now() - cmdTracker.startedAt < 900) return;
        if (term.buffer.active.type === "alternate") return;
        flashCommandDone();
      }, 700);
    });

    // Handle resize → notify backend
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      invoke("resize_session", { tabId, cols, rows }).catch((e) => {
        console.error("Failed to resize:", e);
      });
    });

    // Listen for session events from the backend
    const unlistenPromise = listen<SessionEventPayload>("session-event", (e) => {
      if (!mountedRef.current) return;
      const payload = e.payload;
      if (payload.tab_id !== tabId) return;

      const event = payload.event;
      switch (event.type) {
        case "output": {
          // Decode base64 → 去除背景色 → write to terminal
          try {
            const bytes = Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0));
            if (outputFilterRef.current) {
              writeWithTracking(filterOutputChunk(outputFilterRef.current, bytes));
            } else {
              writeWithTracking(bytes);
            }
          } catch {
            writeWithTracking(event.data);
          }
          break;
        }
        case "status":
          // Suppress "连接中" and "已连接" messages — don't write them to the terminal.
          if (event.message.includes("连接中") || event.message.includes("已连接") || event.message.includes("Connected")) {
            break;
          }
          term.writeln(`\r\n\x1b[33m${event.message}\x1b[0m`);
          break;
        case "connected":
          connectionFailedRef.current = false;
          term.focus();
          // 连接成功后若输出内容（MOTD/欢迎信息等）超出一屏，自动滚动到最底部
          term.scrollToBottom();
          // 在滚动后重新聚焦，确保 MOTD 输出不会抢走焦点
          setTimeout(() => { termRef.current?.scrollToBottom(); termRef.current?.focus(); }, 500);
          setTimeout(() => { termRef.current?.scrollToBottom(); termRef.current?.focus(); }, 1500);
          {
            const state = useAppStore.getState();
            // If there's a pending command (e.g. from entering a Docker container),
            // send it to the terminal after a short delay to ensure the shell prompt
            // is ready.
            const pendingCmd = state.tabs.find(
              (t) => t.id === tabId,
            )?.pendingCommand;
            if (pendingCmd) {
              useAppStore.getState().clearPendingCommand(tabId);
              setTimeout(() => {
                const bytes = new TextEncoder().encode(pendingCmd + "\r");
                const b64 = btoa(String.fromCharCode(...bytes));
                invoke("send_input", { tabId, data: b64 }).catch((e) => {
                  console.error("Failed to send pending command:", e);
                });
              }, 500);
            }
            // alias ll 注入已移至 Rust 端（ssh.rs），随注入脚本一起静音执行，
            // 避免前端定时器与回显到达的时序竞态导致回显偶尔可见。
          }
          break;
        case "closed":
          clearConnectedTab(tabId); // allow reconnect
          connectionFailedRef.current = true;
          term.writeln(`\r\n\x1b[31m${event.reason}\x1b[0m`);
          term.writeln(`\r\n\x1b[33m按 Enter 键重新连接...\x1b[0m`);
          break;
        case "cwd_changed":
          // CWD is updated in the store by the global listener
          break;
        case "resource_stats":
          // Remote resource stats — could display in sidebar
          break;
        case "sftp_available": {
          // 仅在首次可用时按默认值决定是否展开；之后 SFTP 断线/重连（例如 60s keepalive
          // 失败触发 sftp.rs 的 SftpAvailable{false}）不再强制改面板显隐——否则面板会
          // 自己收起/展开，用户点收起/展开按钮就像“没反应、要点很多次”。
          const st = useAppStore.getState();
          if (event.available && st.sftpExpanded[tabId] === undefined) {
            st.setSftpExpanded(tabId, !st.collapseSftpDefault);
          }
          break;
        }
      }
    });

    // Handle container resize
    const resizeObserver = new ResizeObserver(() => {
      if (fitRef.current && termRef.current) {
        try {
          fitRef.current.fit();
        } catch {
          // ignore fit errors during teardown
        }
      }
    });
    resizeObserver.observe(containerRef.current);

    // Focus the terminal
    term.focus();

    // Cleanup
    return () => {
      mountedRef.current = false;
      // Only save scrollback cache if the tab is still alive (switching away,
      // not closing). When a tab is closed, closeTab() already calls
      // clearConnectedTab() which clears the cache; we must not re-save stale
      // content here or a new tab with the same id would see it.
      const tabStillExists = useAppStore.getState().tabs.some((t) => t.id === tabId && t.kind === "terminal");
      if (tabStillExists) {
        try {
          const serialized = serializeRef.current?.serialize() ?? "";
          if (serialized) {
            setScrollbackCache(tabId, serialized);
          }
        } catch {
          // ignore
        }
      }
      if (doneTimer) clearTimeout(doneTimer);
      doneWriteDisposable.dispose();
      viewportEl?.removeEventListener("scroll", syncViewport);
      pathLinkDisposable.dispose();
      inputDisposable.dispose();
      resizeDisposable.dispose();
      resizeObserver.disconnect();
      unlistenPromise.then((fn) => fn());
      searchAddonRef.current?.clearDecorations();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      serializeRef.current = null;
      searchAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // Restore terminal focus after a dialog closes.
  // xterm.js changes the cursor to a hollow block when unfocused;
  // without this, the cursor stays as a block after dialog dismissal
  // until the user clicks the terminal again.
  // We use a tick counter from the store instead of window focus events
  // because dialogs are in-DOM overlays — the window never loses focus.
  useEffect(() => {
    if (focusTerminalTick > 0 && termRef.current) {
      // Only refocus if this tab is the active one.
      if (tabId === useAppStore.getState().activeTabId) {
        // Defer so dialog unmount / overlay cleanup completes first.
        setTimeout(() => termRef.current?.focus(), 50);
      }
    }
  }, [focusTerminalTick, tabId]);

  // When this tab becomes active (tab switch), immediately focus the terminal.
  // This ensures keyboard input goes to the shell as soon as the user sees it,
  // without needing an extra click. Also refocus after the terminal container
  // is clicked but no text was selected (prevents focus loss to the command bar).
  useEffect(() => {
    if (activeTabId === tabId && termRef.current) {
      // Slight delay to allow DOM layout / tab transition to settle
      const id = setTimeout(() => termRef.current?.focus(), 60);
      return () => clearTimeout(id);
    }
  }, [activeTabId, tabId]);

  // Update font size when it changes
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.fontSize = fontSize;
      // 字号变化后重新把行高吸附到整数设备像素，避免半像素发虚
      termRef.current.options.lineHeight = crispLineHeight(fontSize, DENSITY_FACTORS[lineDensity] ?? 1.35);
      fitRef.current?.fit();
    }
  }, [fontSize, lineDensity]);

  // Update font family when it changes
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.fontFamily = buildTermFontStack(fontFamily);
    }
  }, [fontFamily]);

  // Update line density when it changes
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.lineHeight = crispLineHeight(fontSize, DENSITY_FACTORS[lineDensity] ?? 1.35);
      fitRef.current?.fit();
    }
  }, [lineDensity, fontSize]);

  // Update renderer engine when it changes — hot-swap on the live terminal:
  // disposing the WebGL addon makes xterm fall back to the built-in DOM
  // renderer immediately; loading it swaps GPU rendering back in.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (termRenderer === "auto") {
      if (!webglAddonRef.current) {
        try {
          const webgl = new WebglAddon();
          webglAddonRef.current = webgl;
          term.loadAddon(webgl);
        } catch {
          console.warn("WebGL renderer failed, keeping DOM renderer");
        }
      }
    } else if (webglAddonRef.current) {
      webglAddonRef.current.dispose();
      webglAddonRef.current = null;
    }
  }, [termRenderer]);

  // Update theme when it changes
  // xterm.js ThemeService._setTheme() ignores ANSI fields, so we
  // directly update the internal IColorSet.ansi array and force a redraw.
  useEffect(() => {
    if (termRef.current) {
      const term = termRef.current;
      const tokens = resolveTermTokens(theme, termColorScheme);

      // 1. Set via options (handles fg / bg / cursor / selection)
      term.options.theme = {
        background: tokens.termBg,
        foreground: tokens.termFg,
        cursor: tokens.termCursor,
        selectionBackground: tokens.termSelection,
        black: tokens.termAnsi[0],
        red: tokens.termAnsi[1],
        green: tokens.termAnsi[2],
        yellow: tokens.termAnsi[3],
        blue: tokens.termAnsi[4],
        magenta: tokens.termAnsi[5],
        cyan: tokens.termAnsi[6],
        white: tokens.termAnsi[7],
        brightBlack: tokens.termAnsi[8],
        brightRed: tokens.termAnsi[9],
        brightGreen: tokens.termAnsi[10],
        brightYellow: tokens.termAnsi[11],
        brightBlue: tokens.termAnsi[12],
        brightMagenta: tokens.termAnsi[13],
        brightCyan: tokens.termAnsi[14],
        brightWhite: tokens.termAnsi[15],
      };

      // 2. Directly update ANSI + foreground/background in ThemeService._colors
      try {
        const core = (term as any)._core;
        const colors = core?._themeService?._colors;
        if (colors) {
          // foreground
          if (colors.foreground) {
            const fgRgba = (
              (parseInt(tokens.termFg.slice(1, 3), 16) << 24) |
              (parseInt(tokens.termFg.slice(3, 5), 16) << 16) |
              (parseInt(tokens.termFg.slice(5, 7), 16) << 8) |
              0xff
            ) >>> 0;
            colors.foreground.css = tokens.termFg;
            colors.foreground.rgba = fgRgba;
          }
          // background
          if (colors.background) {
            const bgRgba = (
              (parseInt(tokens.termBg.slice(1, 3), 16) << 24) |
              (parseInt(tokens.termBg.slice(3, 5), 16) << 16) |
              (parseInt(tokens.termBg.slice(5, 7), 16) << 8) |
              0xff
            ) >>> 0;
            colors.background.css = tokens.termBg;
            colors.background.rgba = bgRgba;
          }
          // ansi
          const ansiColors = colors.ansi;
          if (ansiColors) {
            for (let i = 0; i < 16; i++) {
              const hex = tokens.termAnsi[i];
              const rgba = (
                (parseInt(hex.slice(1, 3), 16) << 24) |
                (parseInt(hex.slice(3, 5), 16) << 16) |
                (parseInt(hex.slice(5, 7), 16) << 8) |
                0xff
              ) >>> 0;
              if (ansiColors[i]) {
                ansiColors[i].css = hex;
                ansiColors[i].rgba = rgba;
              }
            }
          }
        }
      } catch { /* ignore if internal API changed */ }

      // 3. Force full redraw of visible rows
      term.refresh(0, term.rows - 1);
      // 注意：禁止在此回放序列化缓冲区——term.clear()+write 会重复触发远端提示符，
      // 导致每切一次主题顶部多出一条 prompt；refresh 已让全部内容按新配色重渲染
    }
  }, [theme, termColorScheme, systemDark]);

  // 实际发送命令到远端（含 sudo 处理）；危险命令确认后也走这里
  const performSend = useCallback((rawInput: string, toAll: boolean) => {
    // AI agent 正在终端执行命令：命令栏发送一并拦截
    if (useAppStore.getState().aiExecuting[tabId]) return;
    const sudoPass = sudoEnabled ? session.sudo_password : "";
    const finalInput = sudoEnabled
      ? (sudoPass && Date.now() - sudoPasswordSentAt.current > 240000
        ? (sudoPasswordSentAt.current = Date.now(), `sudo -S ${rawInput}\r${sudoPass}`)
        : `sudo ${rawInput}`)
      : rawInput;
    const cmd = finalInput + "\r";
    const bytes = new TextEncoder().encode(cmd);
    const b64 = btoa(String.fromCharCode(...bytes));

    if (toAll) {
      // Use backend command to send to ALL sessions directly
      invoke<number>("send_input_to_all", { data: b64 }).catch((e) => {
        console.error("send_input_to_all failed:", e);
      });
    } else {
      invoke("send_input", { tabId, data: b64 }).catch((e) => {
        console.error(`Failed to send to current tab ${tabId}:`, e);
      });
    }
  }, [sudoEnabled, session.sudo_password, tabId]);

  // 危险命令二次确认状态（命令栏发送拦截）
  const [dangerSend, setDangerSend] = useState<{ text: string; rules: string[]; toAll: boolean } | null>(null);
  const commandInputRef = useRef<HTMLInputElement>(null);

  // AI 聊天代码块"填入命令栏"事件桥：仅本 tab 响应，填入并聚焦，由用户确认回车
  useEffect(() => {
    const onAiInsert = (e: Event) => {
      const d = (e as CustomEvent<{ tabId?: string; command?: string }>).detail;
      if (!d || d.tabId !== tabId || !d.command) return;
      setCommandInput(d.command.trim());
      commandInputRef.current?.focus();
    };
    window.addEventListener("ai-insert-command", onAiInsert);
    return () => window.removeEventListener("ai-insert-command", onAiInsert);
  }, [tabId]);

  const sendCommand = () => {
    if (!commandInput.trim()) return;
    // 危险命令拦截：命中规则时弹自定义确认框，不直接发送
    const dangers = checkDangerPaste(commandInput);
    if (dangers.length > 0) {
      setSuggestions([]);
      setSuggIndex(-1);
      setDangerSend({ text: commandInput, rules: dangers, toAll: sendToAll });
      return;
    }
    // Add to history (persisted to localStorage per host:port)
    commandHistoryRef.current = [commandInput, ...commandHistoryRef.current.filter(c => c !== commandInput)].slice(0, 50);
    try { localStorage.setItem(historyKey, JSON.stringify(commandHistoryRef.current)); } catch { /* ignore quota */ }

    performSend(commandInput, sendToAll);
    setCommandInput("");
  };

  const handleCommandKeyDown = (e: React.KeyboardEvent) => {
    // Tab 补全：路径（远程 ls）+ 命令名（历史/速查/片段）
    if (e.key === "Tab") {
      e.preventDefault();
      handleTabComplete();
      return;
    }
    // 智能推荐键盘导航
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSuggIndex((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSuggIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter") {
        // 有推荐时 Enter 选中当前高亮项（不发送命令）
        e.preventDefault();
        if (suggIndex >= 0 && suggIndex < suggestions.length) {
          applySuggestion(suggIndex);
        } else {
          // 没有选中项时正常发送
          setSuggestions([]);
          setSuggIndex(-1);
          sendCommand();
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSuggestions([]);
        setSuggIndex(-1);
        return;
      }
      // Tab 也选中当前高亮项
      if (e.key === "Tab") {
        e.preventDefault();
        if (suggIndex >= 0) applySuggestion(suggIndex);
        return;
      }
    }
    if (e.key === "Enter") {
      setSuggestions([]);
      setSuggIndex(-1);
      sendCommand();
    }
  };

  // Terminal right-click context menu
  const handleTerminalMouseDown = (e: React.MouseEvent) => {
    // Left-click: ensure the terminal grabs focus immediately, even if no
    // text is selected. Without this, clicking blank areas of the terminal
    // can leave focus on the command bar or other elements.
    if (e.button === 0) {
      termRef.current?.focus();
      return;
    }
    // Capture the current selection on right-click mousedown, before the
    // browser contextmenu event clears it.
    if (e.button === 2) {
      mousedownSelectionRef.current = termRef.current?.getSelection()?.trim() ?? "";
    }
  };

  const handleTerminalContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Try live selection first, then fall back to the mousedown capture.
    let sel = termRef.current?.getSelection()?.trim() ?? "";
    if (!sel) sel = mousedownSelectionRef.current;
    mousedownSelectionRef.current = ""; // consume
    const hasSelection = sel.length > 0;
    const looksLikeFile = hasSelection && looksLikeFilePath(sel);
    // Boundary detection: keep menu within viewport
const MENU_W = 180;
const MENU_H = 480;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x = e.clientX;
    let y = e.clientY;
    if (x + MENU_W > vw) x = vw - MENU_W - 4;
    if (y + MENU_H > vh) y = Math.max(4, vh - MENU_H - 4);
    if (x < 0) x = 4;
    if (y < 0) y = 4;
    setTermContextMenu({ x, y, hasSelection, selectedText: sel, looksLikeFile });

    // Async: detect local file path(s) on the clipboard — a file copied in
    // Explorer (CF_HDROP, returned by sftp_read_clipboard as \r\n-joined
    // paths) or a path string from 复制文件地址. If present, the "粘贴上传"
    // item appears in the menu.
    if (session.kind === "ssh" && !isContainerTab) {
      invoke<string>("sftp_read_clipboard").then(async (text) => {
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^"(.*)"$/, "$1"))
          .filter(Boolean);
        const pathLike = lines.filter(
          (t) => /^([a-zA-Z]:[\\/][^?*<>|"]*|\\\\[^?*<>|"]*)$/.test(t) || t.startsWith("/"),
        );
        if (pathLike.length === 0) { setClipboardFilePaths(null); return; }
        const existing: string[] = [];
        for (const p of pathLike) {
          try {
            // file_exists is a general check (file_mtime is temp-dir scoped)
            const ok = await invoke<boolean>("file_exists", { path: p });
            if (ok) existing.push(p);
          } catch { /* not a local file — skip */ }
        }
        setClipboardFilePaths(existing.length > 0 ? existing : null);
      }).catch(() => setClipboardFilePaths(null));
    }
  };

const pasteToTerminal = async () => {
try {
const text = await readClipboard();
if (text) {
await safePasteText(text);
}
} catch {
// ignore
}
setTermContextMenu(null);
termRef.current?.focus();
};

  const copySelection = () => {
    const sel = termContextMenu?.selectedText;
    if (sel) {
      writeClipboard(sel);
    }
    setTermContextMenu(null);
  };

  const selectAll = () => {
    termRef.current?.selectAll();
    setTermContextMenu(null);
  };

  const clearTerminal = () => {
    termRef.current?.clear();
    setTermContextMenu(null);
  };

  const askAi = () => {
    const sel = termContextMenu?.selectedText;
    if (sel && sel.trim()) {
      if (!aiPanelOpen[tabId]) {
        toggleAiPanel(tabId);
      }
      sendAiMessage(tabId, sel.trim());
    }
    setTermContextMenu(null);
  };

  // Heuristic: does the selected text look like a file path?
  // Excludes text with spaces or shell special characters.
  const looksLikeFilePath = (text: string): boolean => {
    const t = text.trim();
    if (!t || t.length > 256) return false;
    // Reject if contains spaces, tabs, or shell special characters
    if (/\s|[|<>&;{}$`'"\\]/.test(t)) return false;
    return true;
  };

  // Resolve a selected file name to an absolute remote path.
  // Uses the terminal's tracked cwd (from OSC7 sequences) instead of
  // opening a new SSH exec channel (which would start in the home dir).
  const resolveFilePath = (sel: string): string => {
    const trimmed = sel.trim();
    // Already an absolute path
    if (trimmed.startsWith("/")) return trimmed;
    // Use the tracked terminal cwd, fall back to sftpPath
    let cwd = currentTab?.cwd ?? sftpPath[tabId] ?? "/";
    // Handle ./ and ../ prefixes
    if (trimmed.startsWith("./")) {
      return cwd.replace(/\/+$/, "") + "/" + trimmed.slice(2);
    }
    if (trimmed.startsWith("../")) {
      const parts = cwd.split("/").filter(Boolean);
      parts.pop(); // go up one level
      return "/" + parts.join("/") + "/" + trimmed.slice(3);
    }
    // Plain file name
    return cwd.replace(/\/+$/, "") + "/" + trimmed;
  };

  // Read a remote file's content via SSH exec (cat), then show the text dialog.
  // Works even when SFTP is not available.
  const openFileInDialog = async (sel: string, edit: boolean) => {
    try {
      const remotePath = resolveFilePath(sel);
      // Use SSH exec to read the file content
      const content = await invoke<string>("exec_remote_command", {
        tabId,
        command: `cat '${remotePath.replace(/'/g, "'\\''")}'`,
      });
      // Show the text dialog via store state（encoding 由 FileViewerDialog 按内容检测）
      useAppStore.getState().setSftpTextDialog({ path: remotePath, content, edit, tabId, encoding: "utf-8" });
    } catch (e) {
      alert(`读取文件失败: ${e}`);
    }
  };

  const viewSelectedFile = async () => {
    const sel = termContextMenu?.selectedText;
    if (sel) {
      await openFileInDialog(sel, false);
    } else {
      alert("没有选中文本，无法查看文件");
    }
    setTermContextMenu(null);
  };

  const editSelectedFile = async () => {
    const sel = termContextMenu?.selectedText;
    if (sel) {
      await openFileInDialog(sel, true);
    } else {
      alert("没有选中文本，无法编辑文件");
    }
    setTermContextMenu(null);
  };

  // --- Search functions ---
  const searchOptions = {
    incremental: true,
    decorations: {
      matchBackground: "#3a3a5c",
      matchBorder: "#5656a0",
      matchOverviewRuler: "#5656a0",
      activeMatchBackground: "#6a6a9c",
      activeMatchBorder: "#8888cc",
      activeMatchColorOverviewRuler: "#8888cc",
    },
  };

  const [searchResults, setSearchResults] = useState<number | null>(null);

  const doSearch = (text: string, dir: "next" | "prev" = "next") => {
    const sa = searchAddonRef.current;
    if (!sa || !text.trim()) {
      setSearchResults(null);
      return;
    }
    if (dir === "next") {
      sa.findNext(text, searchOptions);
    } else {
      sa.findPrevious(text, searchOptions);
    }
  };

  const handleSearchInput = (text: string) => {
    setSearchText(text);
    if (!text.trim()) {
      setSearchResults(null);
      searchAddonRef.current?.clearDecorations();
      return;
    }
    const sa = searchAddonRef.current;
    if (sa) {
      sa.findNext(text, searchOptions);
    }
  };

  const handleSearchNext = () => {
    doSearch(searchText, "next");
  };

  const handleSearchPrev = () => {
    doSearch(searchText, "prev");
  };

  const handleSearchClose = () => {
    setShowSearch(false);
    showSearchRef.current = false;
    setSearchText("");
    setSearchResults(null);
    searchAddonRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.shiftKey ? handleSearchPrev() : handleSearchNext();
    } else if (e.key === "Escape") {
      handleSearchClose();
    }
  };

  const openSearch = () => {
    let selText = "";
    if (termRef.current?.hasSelection()) {
      selText = termRef.current.getSelection().trim();
      setSearchText(selText);
    }
    setShowSearch(true);
    showSearchRef.current = true;
    setTermContextMenu(null);
    if (selText) {
      setTimeout(() => {
        searchAddonRef.current?.findNext(selText, searchOptions);
      }, 100);
    }
    setTimeout(() => document.getElementById(`search-input-${tabId}`)?.focus(), 50);
  };

  // Handle SFTP panel vertical resize
  const handleSftpResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    setSftpResizing(true);
    const startY = e.clientY;
    // 动态上限并钳制起始高度：存储值超限时，第一帧拖动即直接回落合法高度
    const maxH = sftpMaxHeight();
    const startHeight = Math.min(sftpHeight, maxH);

    const handleMouseMove = (e: MouseEvent) => {
      const delta = startY - e.clientY;
      const newHeight = Math.max(120, Math.min(maxH, startHeight + delta));
      setStoreSftpHeight(tabId, newHeight);
    };

    const handleMouseUp = () => {
      setSftpResizing(false);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      // Refit terminal after resize
      setTimeout(() => fitRef.current?.fit(), 50);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // 右侧模式下拖拽手柄调整 SFTP 面板宽度（手柄在面板左侧，向左拖增大宽度）。
  // 用位移阈值区分「点击」与「拖拽」：位移小于阈值按点击处理 → 切换面板显隐。
  // 之前只要 mousedown 后有一像素抖动就被当成拖拽，导致点击收起/展开时灵时不灵。
  const handleSftpWidthResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sftpRightWidth;
    let dragging = false;

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 4) return; // 阈值内不算拖拽
        dragging = true;
        setSftpResizing(true);
      }
      // 夹取宽度：下限保证 SFTP 面板可用，上限给终端列留至少 480px，防止拖没终端
      const rootW = tvRootRef.current?.getBoundingClientRect().width ?? 0;
      const maxW = rootW > 0 ? Math.max(220, rootW - 480) : 4000;
      setSftpRightWidth(Math.min(Math.max(220, startWidth + (startX - ev.clientX)), maxW));
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      if (!dragging) {
        toggleSftpPanel(); // 视为点击 → 收起/展开
        return;
      }
      setSftpResizing(false);
      // Refit terminal after resize
      setTimeout(() => fitRef.current?.fit(), 50);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // 命令栏收起时关闭栏内所有弹框，避免重新展开时弹框残留
  useEffect(() => {
    if (!commandBarCollapsed) return;
    setShowQuickCmds(false);
    setShowHistory(false);
    setShowCmdCheat(false);
    setShowToolbox(false);
    setShowPortDetect(false);
    setShowSvrMgr(false);
    setShowCrontab(false);
    setShowFirewall(false);
    setShowIpInfo(false);
  }, [commandBarCollapsed]);

  // 回到底部并清除「新输出」提示
  const jumpToLatest = () => {
    pendingLinesRef.current = 0;
    setJumpPendingLines(0);
    atBottomRef.current = true;
    termRef.current?.scrollToBottom();
    termRef.current?.focus();
  };

  return (
    <div className={`terminal-view${sftpLayout === "right" ? " sftp-right" : ""}`} ref={tvRootRef}>
      <div className="tv-main">
      <div className="terminal-main">
        <div ref={containerRef} className="terminal-container" onMouseDown={handleTerminalMouseDown} onContextMenu={handleTerminalContextMenu} onWheel={(e) => { if (e.ctrlKey) { e.preventDefault(); setFontSize(fontSize + (e.deltaY > 0 ? -1 : 1)); } }} />
        {/* 往上翻查看历史时出现：提示新输出行数，一键回到底部 */}
        {jumpPendingLines > 0 && (
          <button className="term-jump-bottom" onClick={jumpToLatest} title="回到最新输出">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><polyline points="19 12 12 19 5 12" /></svg>
            <span>{jumpPendingLines} 行新输出</span>
          </button>
        )}
        {/* Drag-and-drop upload overlay — shown while files hover the terminal */}
        {dropOverlayDir !== null && (
          <div className="terminal-drop-overlay">
            <div className="terminal-drop-overlay-inner">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></svg>
              <span>释放以上传到 {dropOverlayDir}</span>
            </div>
          </div>
        )}
        {/* AI 执行命令期间锁定输入提示 */}
        {aiExecuting[tabId] && <div className="term-ai-lock">AI 正在执行命令，终端输入已临时锁定…</div>}
        {/* Transient upload feedback toast (does not touch the PTY view) */}
        {termToast && <div className="terminal-toast">{termToast}</div>}
        {/* Search bar overlay */}
        {showSearch && (
          <div className="terminal-search-bar">
            <svg className="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input
              id={`search-input-${tabId}`}
              type="text"
              className="search-input"
              value={searchText}
              onChange={(e) => handleSearchInput(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="查找..."
            />
            <span className="search-count">{searchResults !== null ? `${searchResults}个匹配` : searchText.trim() ? "无匹配" : ""}</span>
            <button className="search-nav-btn" onClick={handleSearchPrev} title="上一个 (Shift+Enter)"><Icon name="chevronUp" size={11} /></button>
            <button className="search-nav-btn" onClick={handleSearchNext} title="下一个 (Enter)"><Icon name="chevronDown" size={11} /></button>
            <button className="search-close-btn" onClick={handleSearchClose} title="关闭 (Escape)"><Icon name="x" size={11} /></button>
          </div>
        )}
      </div>
      </div>
      {/* Command input bar - always visible */}
        <div className={`command-bar${commandBarCollapsed ? " collapsed" : ""}`}>
          {/* Sudo mode toggle */}
          <button
            className={`cmd-bar-icon-btn ${sudoEnabled ? "sudo-active" : ""}`}
            title={sudoEnabled ? "sudo 模式已开启" : "sudo 模式"}
            onClick={() => setSudoEnabled(!sudoEnabled)}
          >
            <span style={{ fontSize: 13, fontWeight: 700 }}>$</span>
          </button>

          {/* Quick commands button */}
          <div className="command-bar-group">
            <button
              className={`cmd-bar-icon-btn${showQuickCmds ? " active" : ""}`}
              title="快捷命令"
              onClick={() => { setShowQuickCmds(!showQuickCmds); setShowHistory(false); setShowCmdCheat(false); setShowSvrMgr(false); setShowCrontab(false); }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            </button>
            {/* 命令速查手册 */}
            <button
              className={`cmd-bar-icon-btn${showCmdCheat ? " active" : ""}`}
              title="命令速查手册 — 常用命令分类速查"
              onClick={() => { if (showCmdCheat) { setShowCmdCheat(false); } else { setShowQuickCmds(false); setShowHistory(false); setShowSvrMgr(false); setShowCrontab(false); setShowCmdCheat(true); } }}
            >
              <Icon name="book" size={14} />
            </button>
            {/* 服务管理 — 移入工具箱 */}
            {/* 端口侦探 */}
            {isSshTab && session.kind === "ssh" && (
              <button
                className={`cmd-bar-icon-btn${showPortDetect ? " active" : ""}`}
                title="端口侦探 — 输入端口号查出占用进程"
                onClick={() => { if (showPortDetect) { setShowPortDetect(false); } else { openPortDetect(); setShowToolbox(false); setShowCrontab(false); } }}
              >
                <Icon name="portDetective" size={14} />
              </button>
            )}
            {/* 运维工具箱（按钮 + 弹框锚定，弹框精确出现在按钮上方） */}
            {isSshTab && session.kind === "ssh" && (
              <div className="toolbox-anchor">
                <button
                  className={`cmd-bar-icon-btn${showToolbox ? " active" : ""}`}
                  title="运维工具箱"
                  onClick={() => { if (showToolbox) { setShowToolbox(false); } else { setShowToolbox(true); setShowQuickCmds(false); setShowHistory(false); setShowCmdCheat(false); setShowPortDetect(false); setShowCrontab(false); } }}
                >
                  <Icon name="wrench" size={14} />
                </button>
                {/* 运维工具箱菜单 */}
                {showToolbox && (
                  <>
                    <div className="cmd-popup-backdrop" onClick={() => setShowToolbox(false)} />
                    <div className="toolbox-panel">
                  <div className="toolbox-header">
                    <span className="toolpop-icon toolpop-icon-accent"><Icon name="wrench" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">运维工具箱</span>
                      <span className="toolpop-sub">服务器运维快捷工具</span>
                    </div>
                    <button className="cmd-popup-close" onClick={() => setShowToolbox(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="toolbox-list">
                    <div className="toolbox-item" onClick={() => { setShowToolbox(false); openSvrMgr(); }}>
                      <span className="toolbox-item-icon ti-green"><Icon name="serverCog" size={15} /></span>
                      <div className="toolbox-item-text">
                        <span className="toolbox-item-name">服务管理</span>
                        <span className="toolbox-item-desc">查看/重启/停止 systemd 服务</span>
                      </div>
                      <span className="toolbox-item-arrow">›</span>
                    </div>
                    <div className="toolbox-item" onClick={openFirewall}>
                      <span className="toolbox-item-icon ti-orange"><Icon name="shield" size={15} /></span>
                      <div className="toolbox-item-text">
                        <span className="toolbox-item-name">防火墙管理</span>
                        <span className="toolbox-item-desc">查看/开放/关闭端口与服务</span>
                      </div>
                      <span className="toolbox-item-arrow">›</span>
                    </div>
                    <div className="toolbox-item" onClick={openIpInfo}>
                      <span className="toolbox-item-icon ti-blue"><Icon name="globe" size={15} /></span>
                      <div className="toolbox-item-text">
                        <span className="toolbox-item-name">IP 查看</span>
                        <span className="toolbox-item-desc">外网/内网 IP、主机名、网关、DNS</span>
                      </div>
                      <span className="toolbox-item-arrow">›</span>
                    </div>
                    <div className="toolbox-item" onClick={openCrontab}>
                      <span className="toolbox-item-icon ti-purple"><Icon name="clock" size={15} /></span>
                      <div className="toolbox-item-text">
                        <span className="toolbox-item-name">定时任务管理</span>
                        <span className="toolbox-item-desc">crontab 可视化编辑/启停/下次执行预览</span>
                      </div>
                      <span className="toolbox-item-arrow">›</span>
                    </div>
                  </div>
                </div>
                  </>
                )}
              </div>
            )}
            {/* 防火墙管理面板（命令栏上方弹出） */}
            {showFirewall && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowFirewall(false)} />
                <div className="firewall-panel">
                  <div className="firewall-header">
                    <span className="toolpop-icon toolpop-icon-warning"><Icon name="shield" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">防火墙管理</span>
                      <span className="toolpop-sub">操作将写入命令栏，回车执行</span>
                    </div>
                    {fwType && <span className={`firewall-type-badge badge-${fwType}`}>{fwType === "firewalld" ? "firewalld" : fwType === "iptables" ? "iptables" : "未安装"}</span>}
                    {fwType && fwType !== "none" && <span className={`firewall-status ${fwRunning ? "status-running" : "status-stopped"}`}>{fwRunning ? "运行中" : "已停止"}</span>}
                    <button className="probe-refresh-btn" title="刷新" onClick={() => loadFirewall()} disabled={fwLoading}>
                      <Icon name="refresh" size={13} />
                    </button>
                    <button className="cmd-popup-close" onClick={() => setShowFirewall(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="firewall-body">
                    {fwLoading ? (
                      <div className="probe-loading">
                        <div className="probe-spinner" />
                        <span>正在加载防火墙信息…</span>
                      </div>
                    ) : fwType === "none" ? (
                      <div className="probe-empty">未检测到 firewalld 或 iptables，可能未安装防火墙</div>
                    ) : fwType === "firewalld" ? (
                      fwRunning ? (
                      <>
                        {/* Zone 选择器 */}
                        <div className="firewall-zone-row">
                          <span className="firewall-zone-label">当前 Zone:</span>
                          <select
                            className="firewall-zone-select"
                            value={fwZone}
                            onChange={(e) => { setFwZone(e.target.value); setCommandInput(`sudo firewall-cmd --set-default-zone=${e.target.value}`); }}
                          >
                            {fwZones.map((z) => (
                              <option key={z} value={z}>{z}</option>
                            ))}
                          </select>
                        </div>
                        {/* 开放端口 */}
                        <div className="firewall-section">
                          <div className="firewall-section-title">开放端口</div>
                          {fwPorts.length > 0 ? (
                            <div className="firewall-tag-list">
                              {fwPorts.map((p) => (
                                <div key={p} className="firewall-tag-item">
                                  <span>{p}</span>
                                  <button className="firewall-tag-remove" title="移除端口" onClick={() => setCommandInput(`sudo firewall-cmd --permanent --remove-port=${p} && sudo firewall-cmd --reload`)}><Icon name="x" size={12} /></button>
                                </div>
                              ))}
                            </div>
                          ) : <div className="probe-empty-sm">无开放端口</div>}
                          {/* 添加端口 */}
                          <div className="firewall-add-row">
                            <input type="text" className="firewall-add-input" placeholder="端口号 如 8080" value={fwNewPort} onChange={(e) => setFwNewPort(e.target.value)} />
                            <select className="firewall-select" value={fwNewProto} onChange={(e) => setFwNewProto(e.target.value)}>
                              <option value="tcp">tcp</option>
                              <option value="udp">udp</option>
                            </select>
                            <button className="firewall-add-btn" disabled={!fwNewPort.trim()} onClick={() => { setCommandInput(`sudo firewall-cmd --permanent --add-port=${fwNewPort.trim()}/${fwNewProto} && sudo firewall-cmd --reload`); setFwNewPort(""); }}>添加</button>
                          </div>
                        </div>
                        {/* 开放服务 */}
                        <div className="firewall-section">
                          <div className="firewall-section-title">开放服务</div>
                          {fwServices.length > 0 ? (
                            <div className="firewall-tag-list">
                              {fwServices.map((s) => (
                                <div key={s} className="firewall-tag-item">
                                  <span>{s}</span>
                                  <button className="firewall-tag-remove" title="移除服务" onClick={() => setCommandInput(`sudo firewall-cmd --permanent --remove-service=${s} && sudo firewall-cmd --reload`)}><Icon name="x" size={12} /></button>
                                </div>
                              ))}
                            </div>
                          ) : <div className="probe-empty-sm">无开放服务</div>}
                          {/* 添加服务 */}
                          <div className="firewall-add-row">
                            <input type="text" className="firewall-add-input" placeholder="服务名 如 mysql" value={fwNewService} onChange={(e) => setFwNewService(e.target.value)} />
                            <button className="firewall-add-btn" disabled={!fwNewService.trim()} onClick={() => { setCommandInput(`sudo firewall-cmd --permanent --add-service=${fwNewService.trim()} && sudo firewall-cmd --reload`); setFwNewService(""); }}>添加</button>
                          </div>
                        </div>
                      </>
                      ) : (
                        /* firewalld 已停止：查询类命令全部失败，空列表无意义，给出启动引导 */
                        <div className="firewall-stopped">
                          <div className="firewall-stopped-text">firewalld 服务未运行，无法读取 zone 与开放规则</div>
                          <div className="firewall-stopped-actions">
                            <code className="firewall-stopped-cmd">sudo systemctl start firewalld</code>
                            <button className="firewall-add-btn" onClick={() => setCommandInput("sudo systemctl start firewalld")}>填入命令栏</button>
                          </div>
                        </div>
                      )
                    ) : (
                      // iptables 模式
                      <div className="firewall-section">
                        <div className="firewall-section-title">INPUT 链规则</div>
                        {fwRules.length > 0 ? (
                          <div className="firewall-rule-list">
                            <div className="firewall-rule-row firewall-rule-header">
                              <span>#</span><span>动作</span><span>协议</span><span>来源</span><span>端口</span><span></span>
                            </div>
                            {fwRules.map((r) => (
                              <div key={r.num} className="firewall-rule-row">
                                <span>{r.num}</span>
                                <span className={`fw-action-${r.action.toLowerCase()}`}>{r.action}</span>
                                <span>{r.proto}</span>
                                <span>{r.source}</span>
                                <span>{r.port}</span>
                                <button className="firewall-tag-remove" title="删除规则" onClick={() => setCommandInput(`sudo iptables -D INPUT ${r.num}`)}><Icon name="x" size={12} /></button>
                              </div>
                            ))}
                          </div>
                        ) : <div className="probe-empty-sm">无规则</div>}
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}
            {/* IP 查看面板（命令栏上方弹出） */}
            {showIpInfo && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowIpInfo(false)} />
                <div className="ipinfo-panel">
                  <div className="ipinfo-header">
                    <span className="toolpop-icon toolpop-icon-accent"><Icon name="globe" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">IP 查看</span>
                      <span className="toolpop-sub">本机所有 IP，点击复制</span>
                    </div>
                    <button className="probe-refresh-btn" title="刷新" onClick={() => loadIpInfo()} disabled={ipLoading}>
                      <Icon name="refresh" size={13} />
                    </button>
                    <button className="cmd-popup-close" onClick={() => setShowIpInfo(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="ipinfo-body">
                    {ipLoading ? (
                      <div className="probe-loading">
                        <div className="probe-spinner" />
                        <span>正在获取 IP 信息…</span>
                      </div>
                    ) : ipData && ipData.ips.length > 0 ? (
                      /* 纯 IP 列表：整行点击复制，第一个为外网出口 IP */
                      <div className="ipinfo-list">
                        {ipData.ips.map((ip, i) => (
                          <div key={ip} className="ipinfo-list-row" title={`点击复制 ${ip}`} onClick={() => { navigator.clipboard?.writeText(ip); }}>
                            <span className="ipinfo-list-idx ipinfo-mono">{i + 1}</span>
                            <span className="ipinfo-list-ip ipinfo-mono">{ip}</span>
                            <Icon name="copy" size={13} />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="probe-empty">未获取到 IP，请重试</div>
                    )}
                  </div>
                </div>
              </>
            )}
            {/* crontab 定时任务管理面板（命令栏上方弹出） */}
            {showCrontab && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => { setShowCrontab(false); setCronShowEditor(false); setCronEditIndex(null); }} />
                <div className="crontab-panel">
                  <div className="crontab-header">
                    <span className="toolpop-icon toolpop-icon-accent"><Icon name="clock" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">定时任务管理</span>
                      <span className="toolpop-sub">crontab 可视化编辑 · 启停 · 下次执行预览</span>
                    </div>
                    {cronEntries.length > 0 && <span className="toolpop-badge">{cronEntries.length} 条</span>}
                    <button className="probe-refresh-btn" title="刷新" onClick={() => loadCrontab()} disabled={cronLoading}>
                      <Icon name="refresh" size={13} />
                    </button>
                    <button className="cmd-popup-close" onClick={() => { setShowCrontab(false); setCronShowEditor(false); setCronEditIndex(null); }}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="crontab-body">
                    {cronLoading ? (
                      <div className="probe-loading">
                        <div className="probe-spinner" />
                        <span>正在加载定时任务…</span>
                      </div>
                    ) : cronShowEditor ? (
                      <div className="crontab-editor">
                        <div className="crontab-editor-row">
                          <label className="crontab-editor-label">调度表达式</label>
                          <input
                            type="text"
                            className="crontab-editor-input mono"
                            placeholder="分 时 日 月 周  例: */5 * * * *"
                            value={cronEditSchedule}
                            onChange={(e) => setCronEditSchedule(e.target.value)}
                            autoFocus
                          />
                          {cronEditSchedule.trim() && (
                            <span className="crontab-next-preview">
                              下次: {nextRunTime(cronEditSchedule)}
                            </span>
                          )}
                        </div>
                        <div className="crontab-editor-row">
                          <label className="crontab-editor-label">命令</label>
                          <input
                            type="text"
                            className="crontab-editor-input mono"
                            placeholder="要执行的命令  例: /opt/backup.sh"
                            value={cronEditCommand}
                            onChange={(e) => setCronEditCommand(e.target.value)}
                          />
                        </div>
                        <div className="crontab-editor-row">
                          <label className="crontab-editor-label">备注</label>
                          <input
                            type="text"
                            className="crontab-editor-input"
                            placeholder="可选备注"
                            value={cronEditComment}
                            onChange={(e) => setCronEditComment(e.target.value)}
                          />
                        </div>
                        <div className="crontab-editor-hint">
                          字段说明：分钟(0-59) 小时(0-23) 日(1-31) 月(1-12) 周(0-7, 0和7=周日) · 支持 * / , -
                        </div>
                        <div className="crontab-editor-actions">
                          <button
                            className="crontab-btn-cancel"
                            onClick={() => { setCronShowEditor(false); setCronEditIndex(null); }}
                          >取消</button>
                          <button
                            className="crontab-btn-save"
                            disabled={!cronEditSchedule.trim() || !cronEditCommand.trim()}
                            onClick={saveCronEntry}
                          >{cronEditIndex !== null ? "保存修改" : "添加任务"}</button>
                        </div>
                      </div>
                    ) : cronEntries.length === 0 ? (
                      <div className="probe-empty">
                        <div>暂无定时任务</div>
                        <button
                          className="crontab-btn-add"
                          onClick={() => {
                            setCronEditIndex(null);
                            setCronEditSchedule("");
                            setCronEditCommand("");
                            setCronEditComment("");
                            setCronShowEditor(true);
                          }}
                        >+ 新建定时任务</button>
                      </div>
                    ) : (
                      <>
                        <div className="crontab-table">
                          <div className="crontab-table-header">
                            <span className="cron-col-schedule">调度</span>
                            <span className="cron-col-command">命令</span>
                            <span className="cron-col-next">下次执行</span>
                            <span className="cron-col-comment">备注</span>
                            <span className="cron-col-actions">操作</span>
                          </div>
                          <div className="crontab-table-body">
                            {cronEntries.map((entry, i) => (
                              <div key={i} className={`crontab-table-row${!entry.enabled ? " disabled" : ""}`}>
                                <span className="cron-col-schedule mono" title={entry.schedule}>{entry.schedule}</span>
                                <span className="cron-col-command mono" title={entry.command}>{entry.command}</span>
                                <span className="cron-col-next">{entry.enabled ? nextRunTime(entry.schedule) : "已禁用"}</span>
                                <span className="cron-col-comment" title={entry.comment}>{entry.comment || "—"}</span>
                                <span className="cron-col-actions">
                                  <button
                                    className={`cron-action-btn ${entry.enabled ? "stop" : "start"}`}
                                    title={entry.enabled ? "禁用" : "启用"}
                                    onClick={() => toggleCronEntry(i)}
                                  >{entry.enabled ? <Icon name="stop" size={13} /> : <Icon name="start" size={13} />}</button>
                                  <button
                                    className="cron-action-btn"
                                    title="编辑"
                                    onClick={() => {
                                      setCronEditIndex(i);
                                      setCronEditSchedule(entry.schedule);
                                      setCronEditCommand(entry.command);
                                      setCronEditComment(entry.comment);
                                      setCronShowEditor(true);
                                    }}
                                  ><Icon name="edit" size={13} /></button>
                                  <button
                                    className="cron-action-btn danger"
                                    title="删除"
                                    onClick={() => deleteCronEntry(i)}
                                  ><Icon name="remove" size={13} /></button>
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="crontab-footer">
                          <button
                            className="crontab-btn-add"
                            onClick={() => {
                              setCronEditIndex(null);
                              setCronEditSchedule("");
                              setCronEditCommand("");
                              setCronEditComment("");
                              setCronShowEditor(true);
                            }}
                          >+ 新建定时任务</button>
                        </div>
                      </>
                    )}
                    {cronToast && <div className="crontab-toast">{cronToast}</div>}
                  </div>
                </div>
              </>
            )}
            {showQuickCmds && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => { setShowQuickCmds(false); setShowCmdForm(false); setEditingCmdIndex(null); }} />
                <div ref={cmdPopupRef} className="cmd-popup cmd-popup-up cmd-popup-wide" style={{ maxHeight: cmdPopupMaxH }}>
                  <div className="cmd-popup-header">
                    <span className="toolpop-icon toolpop-icon-warning"><Icon name="zap" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">命令片段</span>
                      <span className="toolpop-sub">点击插入 · 拖动排序</span>
                    </div>
                    {visibleQuickCommands.length > 0 && (
                      <span className="toolpop-badge">{visibleQuickCommands.length} 条</span>
                    )}
                    <button className="cmd-popup-close" onClick={() => { setShowQuickCmds(false); setShowCmdForm(false); setEditingCmdIndex(null); }}><Icon name="x" size={12} /></button>
                  </div>
                  {/* Search + group filter */}
                  <div className="cmd-popup-filter">
                    <span className="cmd-search-field">
                      <span className="toolpop-search-icon"><Icon name="search" size={13} /></span>
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder="搜索名称或命令..."
                        value={quickCmdSearch}
                        onChange={(e) => setQuickCmdSearch(e.target.value)}
                      />
                    </span>
                    {visibleQuickCmdGroups.length > 0 && (
                      <select
                        className="cmd-group-select"
                        value={quickCmdGroup}
                        onChange={(e) => setQuickCmdGroup(e.target.value)}
                      >
                        <option value="">全部分组</option>
                        {visibleQuickCmdGroups.map((g) => (
                          <option key={g} value={g}>{g}</option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div ref={cmdPopupListRef} className="cmd-popup-list">
                    {(() => {
                      const filtered = visibleQuickCommands
                        .map((cmd) => ({ cmd, i: quickCommands.indexOf(cmd) }))
                        .filter(({ cmd }) => {
                          if (quickCmdGroup && cmd.group !== quickCmdGroup) return false;
                          if (quickCmdSearch) {
                            const q = quickCmdSearch.toLowerCase();
                            return cmd.name.toLowerCase().includes(q) ||
                                   cmd.command.toLowerCase().includes(q) ||
                                   (cmd.description ?? "").toLowerCase().includes(q);
                          }
                          return true;
                        });
                      if (filtered.length === 0) {
                        return <div className="cmd-popup-empty">{visibleQuickCommands.length === 0 ? "暂无命令片段" : "无匹配结果"}</div>;
                      }
                      // Group by group field
                      const grouped: Record<string, typeof filtered> = {};
                      for (const item of filtered) {
                        const g = item.cmd.group || "默认";
                        if (!grouped[g]) grouped[g] = [];
                        grouped[g].push(item);
                      }
                      return Object.entries(grouped).map(([gName, items]) => (
                        <div key={gName} className="cmd-group-section">
                          {Object.keys(grouped).length > 1 && (
                            <div className="cmd-group-label">{gName}</div>
                          )}
                          {items.map(({ cmd, i }) => (
                            <div
                              key={i}
                              data-cmd-index={i}
                              className={`cmd-popup-item${cmdDragIndex === i ? " cmd-dragging" : ""}${cmdDropHint?.index === i ? ` drop-${cmdDropHint.pos}` : ""}`}
                            >
                              <span
                                className="cmd-item-drag"
                                title="拖动调整顺序"
                                onMouseDown={(e) => {
                                  // 阻止默认行为避免拖动时选中文本
                                  e.preventDefault();
                                  setCmdDragIndex(i);
                                }}
                              ><Icon name="grip" size={13} /></span>
                              <div
                                className="cmd-item-info"
                                onClick={() => {
                                  // Parse {{var}} or {{var:default}} placeholders
                                  const placeholders = [...cmd.command.matchAll(/\{\{(\w+)(?::([^}]+))?\}\}/g)];
                                  if (placeholders.length === 0) {
                                    setCommandInput(cmd.command);
                                    setShowQuickCmds(false);
                                  } else {
                                    // Store the command template and trigger the variable dialog
setCmdTemplate(cmd.command);
setCmdVars(placeholders.map(m => ({ name: m[1], defaultValue: m[2] || "" })));
setCmdVarsPos({ x: -1, y: -1 });
setShowQuickCmds(false);
setShowCmdVars(true);
}
                                }}
                              >
                                <span className="cmd-item-name">{cmd.name}</span>
                                <span className="cmd-item-text">{cmd.command}</span>
                                {cmd.description && (
                                  <span className="cmd-item-desc">{cmd.description}</span>
                                )}
                              </div>
                              <button
                                className="cmd-item-edit"
                                title="编辑"
                                onClick={() => {
                                  setEditingCmdIndex(i);
                                  setQuickCmdName(cmd.name);
                                  setQuickCmdText(cmd.command);
                                  setQuickCmdDesc(cmd.description || "");
                                  setQuickCmdGroupInput(cmd.group || "");
                                  setQuickCmdScope(cmd.session_id || "");
                                setShowCmdForm(true);
                              }}
                            ><Icon name="edit" size={12} /></button>
                              <button
                                className="cmd-item-delete"
                                title="删除"
                                onClick={() => deleteQuickCommand(i)}
                              ><Icon name="x" size={12} /></button>
                            </div>
                          ))}
                        </div>
                      ));
                    })()}
                  </div>
                  {/* Add/Edit form */}
                  {showCmdForm ? (
                    <div className="cmd-popup-form">
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder="名称 *"
                        value={quickCmdName}
                        onChange={(e) => setQuickCmdName(e.target.value)}
                      />
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder="分组（可选）"
                        value={quickCmdGroupInput}
                        onChange={(e) => setQuickCmdGroupInput(e.target.value)}
                      />
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder="命令 *  支持变量 {{name}} 或 {{name:默认值}}"
                        value={quickCmdText}
                        onChange={(e) => setQuickCmdText(e.target.value)}
                      />
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder="描述（可选）"
                        value={quickCmdDesc}
                        onChange={(e) => setQuickCmdDesc(e.target.value)}
                      />
                      {/* 适用范围：全局通用或仅当前服务器（非当前服务器的终端不可见） */}
                      <select
                        className="cmd-group-select"
                        style={{ width: "100%" }}
                        value={quickCmdScope}
                        onChange={(e) => setQuickCmdScope(e.target.value)}
                      >
                        <option value="">全局通用</option>
                        <option value={session.id}>{`仅当前服务器${session.name ? `：${session.name}` : ""}`}</option>
                      </select>
                      <div className="cmd-form-actions">
                        <button
                          className="cmd-cancel-btn"
                          onClick={() => { setShowCmdForm(false); setEditingCmdIndex(null); setQuickCmdScope(""); }}
                        >取消</button>
                        <button
                          className="cmd-add-btn"
                          disabled={!quickCmdName.trim() || !quickCmdText.trim()}
                          onClick={() => {
                            if (editingCmdIndex !== null) {
                              updateQuickCommand(editingCmdIndex, quickCmdName.trim(), quickCmdText.trim(), quickCmdGroupInput.trim() || undefined, quickCmdDesc.trim() || undefined, quickCmdScope || undefined);
                            } else {
                              addQuickCommand(quickCmdName.trim(), quickCmdText.trim(), quickCmdGroupInput.trim() || undefined, quickCmdDesc.trim() || undefined, quickCmdScope || undefined);
                            }
                            setQuickCmdName(""); setQuickCmdText(""); setQuickCmdDesc(""); setQuickCmdGroupInput(""); setQuickCmdScope("");
                            setEditingCmdIndex(null); setShowCmdForm(false);
                          }}
                        >{editingCmdIndex !== null ? "保存" : "添加"}</button>
                      </div>
                    </div>
                  ) : (
                    <div className="cmd-popup-footer">
                      <button
                        className="cmd-add-btn"
                        onClick={() => {
                          setQuickCmdName(""); setQuickCmdText(""); setQuickCmdDesc(""); setQuickCmdGroupInput("");
                          // 新建默认绑定当前服务器（可在表单里改为全局）
                          setQuickCmdScope(session.id);
                          setEditingCmdIndex(null); setShowCmdForm(true);
                        }}
                      >+ 新建片段</button>
                      <div className="cmd-popup-footer-actions">
                        <button
                          className="cmd-popup-icon-btn"
                          title="导出全部快捷命令为 JSON 文件"
                          onClick={async () => {
                            try {
                              if (quickCommands.length === 0) { showCmdToast("暂无可导出的命令", "warning"); return; }
                              const data = JSON.stringify(quickCommands, null, 2);
                              const defaultName = `quick-commands-${new Date().toISOString().slice(0, 10)}.json`;
                              const path = await dialogSave({
                                defaultPath: defaultName,
                                filters: [{ name: "JSON", extensions: ["json"] }],
                              });
                              if (path) {
                                await writeTextFile(path, data);
                                showCmdToast(`已导出 ${quickCommands.length} 条命令`, "success");
                              }
                            } catch (e) {
                              showCmdToast(`导出失败: ${e}`, "error");
                            }
                          }}
                        ><Icon name="download" size={14} /></button>
                        <button
                          className="cmd-popup-icon-btn"
                          title="从 JSON 文件导入快捷命令"
                          onClick={async () => {
                            try {
                              const path = await dialogOpen({
                                filters: [{ name: "JSON", extensions: ["json"] }],
                                multiple: false,
                              });
                              if (!path || typeof path !== "string") return;
                              const text = await readTextFile(path);
                              const arr = JSON.parse(text);
                              if (!Array.isArray(arr)) { showCmdToast("JSON 格式错误：应为数组", "error"); return; }
                              let ok = 0, skip = 0, dup = 0;
                              for (const item of arr) {
                                if (item && typeof item.name === "string" && typeof item.command === "string") {
                                  // 检查是否已存在同名且同命令的片段
                                  const exists = quickCommands.some(c => c.name === item.name && c.command === item.command);
                                  if (exists) { dup++; continue; }
                                  await addQuickCommand(
                                    item.name,
                                    item.command,
                                    typeof item.group === "string" ? item.group : undefined,
                                    typeof item.description === "string" ? item.description : undefined,
                                    // 绑定的连接在本机不存在（如从别的机器导入）时降级为全局，避免导入后不可见
                                    typeof item.session_id === "string" && sessions.some((sv) => sv.id === item.session_id) ? item.session_id : undefined,
                                  );
                                  ok++;
                                } else {
                                  skip++;
                                }
                              }
                              await loadQuickCommands();
                              const parts = [`新增 ${ok} 条`];
                              if (dup > 0) parts.push(`跳过 ${dup} 条已存在`);
                              if (skip > 0) parts.push(`跳过 ${skip} 条无效数据`);
                              showCmdToast(parts.join("，"), ok > 0 ? "success" : "warning");
                            } catch (e) {
                              showCmdToast(`导入失败: ${e}`, "error");
                            }
                          }}
                        ><Icon name="upload" size={14} /></button>
                      </div>
                    </div>
                  )}
                  {cmdToast && (
                    <div className={`cmd-popup-toast toast-${cmdToast.type}`} key={cmdToast.msg + cmdToast.type}>
                      <span className="cmd-popup-toast-icon">
                        <Icon name={cmdToast.type === "success" ? "check" : cmdToast.type === "warning" ? "alert" : "x"} size={13} />
                      </span>
                      <span className="cmd-popup-toast-text">{cmdToast.msg}</span>
                    </div>
                  )}
                </div>
              </>
            )}
            {showCmdVars && (
              <div
                className="cmd-vars-dialog"
                style={cmdVarsPos.x >= 0 ? { left: `${cmdVarsPos.x}px`, top: `${cmdVarsPos.y}px`, transform: "none" } : undefined}
              >
                <div
                  className="cmd-popup-header"
                  onMouseDown={(e) => {
                    const dialog = (e.currentTarget.parentElement as HTMLElement);
                    if (!dialog) return;
                    const rect = dialog.getBoundingClientRect();
                    cmdVarsDragRef.current = { startX: e.clientX, startY: e.clientY, origX: rect.left, origY: rect.top };
                    const onMouseMove = (ev: MouseEvent) => {
                      if (!cmdVarsDragRef.current) return;
                      const nx = cmdVarsDragRef.current.origX + (ev.clientX - cmdVarsDragRef.current.startX);
                      const ny = cmdVarsDragRef.current.origY + (ev.clientY - cmdVarsDragRef.current.startY);
                      setCmdVarsPos({ x: Math.max(0, Math.min(window.innerWidth - 200, nx)), y: Math.max(0, Math.min(window.innerHeight - 80, ny)) });
                    };
                    const onMouseUp = () => {
                      cmdVarsDragRef.current = null;
                      document.removeEventListener("mousemove", onMouseMove);
                      document.removeEventListener("mouseup", onMouseUp);
                    };
                    document.addEventListener("mousemove", onMouseMove);
                    document.addEventListener("mouseup", onMouseUp);
                  }}
                >
                  <span>填写参数</span>
                  <button className="cmd-popup-close" onClick={() => setShowCmdVars(false)}><Icon name="x" size={12} /></button>
                </div>
                <div className="cmd-vars-body">
                  {cmdVars.map((v) => (
                    <div key={v.name} className="cmd-var-row">
                      <label className="cmd-var-label">{v.name}</label>
                      <input
                        type="text"
                        className="cmd-add-input"
                        placeholder={v.defaultValue || `输入 ${v.name}`}
                        data-varname={v.name}
                        defaultValue={v.defaultValue}
                      />
                    </div>
                  ))}
                </div>
                <div className="cmd-form-actions">
                  <button className="cmd-cancel-btn" onClick={() => setShowCmdVars(false)}>取消</button>
                  <button
                    className="cmd-add-btn"
                    onClick={() => {
                      let result = cmdTemplate;
                      document.querySelectorAll<HTMLInputElement>('[data-varname]').forEach((el) => {
                        const name = el.dataset.varname!;
                        const val = el.value || el.placeholder || "";
                        result = result.split(`{{${name}}}`).join(val).split(`{{${name}:${el.placeholder}}}`).join(val);
                      });
                      setCommandInput(result);
                      setShowCmdVars(false);
                    }}
                  >执行</button>
                </div>
              </div>
            )}
            {/* 命令速查手册 */}
            {showCmdCheat && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowCmdCheat(false)} />
                <div className="cheat-panel">
                  <div className="cheat-header">
                    <span className="toolpop-icon toolpop-icon-accent"><Icon name="book" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">命令速查</span>
                      <span className="toolpop-sub">点击命令填入输入框</span>
                    </div>
                    <button className="cmd-popup-close" onClick={() => setShowCmdCheat(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="cheat-search-wrap">
                    <span className="toolpop-search-icon"><Icon name="search" size={13} /></span>
                    <input
                      type="text"
                      className="cheat-search-input"
                      placeholder="搜索命令或描述…"
                      value={cheatSearch}
                      onChange={(e) => setCheatSearch(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setCheatSearch("")}
                    />
                  </div>
                  <div className="cheat-categories">
                    <button
                      className={`cheat-cat-btn${cheatCategory === "all" ? " active" : ""}`}
                      onClick={() => setCheatCategory("all")}
                    >全部</button>
                    {CMD_CHEAT.map((c) => (
                      <button
                        key={c.cat}
                        className={`cheat-cat-btn${cheatCategory === c.cat ? " active" : ""}`}
                        onClick={() => setCheatCategory(c.cat)}
                      >{c.cat}</button>
                    ))}
                  </div>
                  <div className="cheat-body">
                    {CMD_CHEAT
                      .filter((c) => cheatCategory === "all" || c.cat === cheatCategory)
                      .flatMap((c) => c.cmds)
                      .filter((item) => {
                        const q = cheatSearch.trim().toLowerCase();
                        if (!q) return true;
                        return item.cmd.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q);
                      })
                      .map((item, i) => (
                        <div
                          key={i}
                          className="cheat-row"
                          title={item.desc}
                          onClick={() => { setCommandInput(item.cmd); setShowCmdCheat(false); }}
                        >
                          <span className="cheat-row-cmd">{item.cmd}</span>
                          <span className="cheat-row-desc">{item.desc}</span>
                          <button
                            className="cheat-copy-btn"
                            title="复制到剪贴板"
                            onClick={(e) => { e.stopPropagation(); navigator.clipboard?.writeText(item.cmd); }}
                          >
                            <Icon name="copy" size={12} />
                          </button>
                        </div>
                      ))}
                  </div>
                </div>
              </>
            )}
            {/* 服务管理面板 */}
            {showSvrMgr && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowSvrMgr(false)} />
                <div className="svrmgr-panel">
                  <div className="svrmgr-header">
                    <span className="toolpop-icon toolpop-icon-success"><Icon name="serverCog" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">服务管理</span>
                      <span className="toolpop-sub">systemd 服务快捷操作</span>
                    </div>
                    {svrUnits.length > 0 && (
                      <>
                        {svrUnits.some((u) => u.status === "failed") && (
                          <span className="toolpop-badge tb-danger">失败 {svrUnits.filter((u) => u.status === "failed").length}</span>
                        )}
                        <span className="toolpop-badge tb-success">运行 {svrUnits.filter((u) => u.status === "active").length}</span>
                      </>
                    )}
                    <button className="probe-refresh-btn" title="刷新" onClick={() => loadSvrUnits()} disabled={svrLoading}>
                      <Icon name="refresh" size={13} />
                    </button>
                    <button className="cmd-popup-close" onClick={() => setShowSvrMgr(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="svrmgr-search-wrap">
                    <input
                      type="text"
                      className="svrmgr-search-input"
                      placeholder="搜索服务名…"
                      value={svrSearch}
                      onChange={(e) => setSvrSearch(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setSvrSearch("")}
                    />
                  </div>
                  <div className="svrmgr-body">
                    {svrLoading ? (
                      <div className="probe-loading">
                        <div className="probe-spinner" />
                        <span>正在加载服务列表…</span>
                      </div>
                    ) : (
                      (() => {
                        const q = svrSearch.trim().toLowerCase();
                        const filtered = q
                          ? svrUnits.filter((u) => u.name.toLowerCase().includes(q) || u.description.toLowerCase().includes(q))
                          : svrUnits;
                        const running = filtered.filter((u) => u.status === "active");
                        const failed = filtered.filter((u) => u.status === "failed");
                        const others = filtered.filter((u) => u.status !== "active" && u.status !== "failed");
                        return (
                          <>
                            {failed.length > 0 && (
                              <div className="svrmgr-group">
                                <div className="svrmgr-group-title" style={{ color: "var(--accent-danger, #f38ba8)" }}>失败 ({failed.length})</div>
                                {failed.map((u) => (
                                  <div key={u.name} className="svrmgr-row">
                                    <span className={`svrmgr-status svrmgr-status-failed`} title={u.sub} />
                                    <span className="svrmgr-name" title={u.description}>{u.name}</span>
                                    <span className={`svrmgr-enabled-tag${u.enabled === "enabled" ? " tag-on" : u.enabled === "disabled" ? " tag-off" : " tag-unknown"}`} title={`开机自启: ${u.enabled}`}>{u.enabled === "enabled" ? "自启" : u.enabled === "disabled" ? "未启" : "—"}</span>
                                    <button className="svrmgr-action-btn act-restart" title="重启" onClick={() => setCommandInput(`sudo systemctl restart ${u.name}`)}>restart</button>
                                    <button className="svrmgr-action-btn act-status" title="查看状态" onClick={() => setCommandInput(`systemctl status ${u.name}`)}>status</button>
                                    {u.enabled === "enabled" ? (
                                      <button className="svrmgr-action-btn act-disable" title="关闭开机自启" onClick={() => setCommandInput(`sudo systemctl disable ${u.name}`)}>disable</button>
                                    ) : u.enabled === "disabled" ? (
                                      <button className="svrmgr-action-btn act-enable" title="开启开机自启" onClick={() => setCommandInput(`sudo systemctl enable ${u.name}`)}>enable</button>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            )}
                            {running.length > 0 && (
                              <div className="svrmgr-group">
                                <div className="svrmgr-group-title" style={{ color: "var(--accent-success, #a6e3a1)" }}>运行中 ({running.length})</div>
                                {running.map((u) => (
                                  <div key={u.name} className="svrmgr-row">
                                    <span className="svrmgr-status svrmgr-status-running" title={u.sub} />
                                    <span className="svrmgr-name" title={u.description}>{u.name}</span>
                                    <span className={`svrmgr-enabled-tag${u.enabled === "enabled" ? " tag-on" : u.enabled === "disabled" ? " tag-off" : " tag-unknown"}`} title={`开机自启: ${u.enabled}`}>{u.enabled === "enabled" ? "自启" : u.enabled === "disabled" ? "未启" : "—"}</span>
                                    <button className="svrmgr-action-btn act-restart" title="重启" onClick={() => setCommandInput(`sudo systemctl restart ${u.name}`)}>restart</button>
                                    <button className="svrmgr-action-btn act-stop" title="停止" onClick={() => setCommandInput(`sudo systemctl stop ${u.name}`)}>stop</button>
                                    <button className="svrmgr-action-btn act-status" title="查看状态" onClick={() => setCommandInput(`systemctl status ${u.name}`)}>status</button>
                                    <button className="svrmgr-action-btn act-logs" title="查看日志" onClick={() => setCommandInput(`journalctl -u ${u.name} -f`)}>logs</button>
                                    {u.enabled === "enabled" ? (
                                      <button className="svrmgr-action-btn act-disable" title="关闭开机自启" onClick={() => setCommandInput(`sudo systemctl disable ${u.name}`)}>disable</button>
                                    ) : u.enabled === "disabled" ? (
                                      <button className="svrmgr-action-btn act-enable" title="开启开机自启" onClick={() => setCommandInput(`sudo systemctl enable ${u.name}`)}>enable</button>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            )}
                            {others.length > 0 && (
                              <div className="svrmgr-group">
                                <div className="svrmgr-group-title" style={{ color: "var(--text-tertiary, #6c7086)" }}>其他 ({others.length})</div>
                                {others.map((u) => (
                                  <div key={u.name} className="svrmgr-row">
                                    <span className="svrmgr-status svrmgr-status-other" title={u.sub} />
                                    <span className="svrmgr-name" title={u.description}>{u.name}</span>
                                    <span className={`svrmgr-enabled-tag${u.enabled === "enabled" ? " tag-on" : u.enabled === "disabled" ? " tag-off" : " tag-unknown"}`} title={`开机自启: ${u.enabled}`}>{u.enabled === "enabled" ? "自启" : u.enabled === "disabled" ? "未启" : "—"}</span>
                                    <button className="svrmgr-action-btn act-start" title="启动" onClick={() => setCommandInput(`sudo systemctl start ${u.name}`)}>start</button>
                                    <button className="svrmgr-action-btn act-status" title="查看状态" onClick={() => setCommandInput(`systemctl status ${u.name}`)}>status</button>
                                    {u.enabled === "enabled" ? (
                                      <button className="svrmgr-action-btn act-disable" title="关闭开机自启" onClick={() => setCommandInput(`sudo systemctl disable ${u.name}`)}>disable</button>
                                    ) : u.enabled === "disabled" ? (
                                      <button className="svrmgr-action-btn act-enable" title="开启开机自启" onClick={() => setCommandInput(`sudo systemctl enable ${u.name}`)}>enable</button>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            )}
                            {filtered.length === 0 && <div className="probe-empty">{q ? "无匹配结果" : "未发现服务"}</div>}
                          </>
                        );
                      })()
                    )}
                  </div>
                </div>
              </>
            )}
            {/* 端口侦探面板 */}
            {showPortDetect && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowPortDetect(false)} />
                <div className="portdetect-panel">
                  <div className="portdetect-header">
                    <span className="toolpop-icon toolpop-icon-warning"><Icon name="portDetective" size={14} /></span>
                    <div className="toolpop-titles">
                      <span className="toolpop-title">端口侦探</span>
                      <span className="toolpop-sub">输入端口号查出占用进程</span>
                    </div>
                    <button className="cmd-popup-close" onClick={() => setShowPortDetect(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="portdetect-input-wrap">
                    <input
                      type="text"
                      className="portdetect-input"
                      placeholder="输入端口号，如 8080"
                      value={portInput}
                      onChange={(e) => setPortInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") runPortDetect(); }}
                      autoFocus
                    />
                    <button className="portdetect-go-btn" onClick={() => runPortDetect()} disabled={portLoading || !portInput.trim()}>
                      {portLoading ? "查询中…" : "查询"}
                    </button>
                  </div>
                  <div className="portdetect-quick-ports">
                    {[
                      { p: "22", l: "SSH" },
                      { p: "80", l: "HTTP" },
                      { p: "443", l: "HTTPS" },
                      { p: "3306", l: "MySQL" },
                      { p: "5432", l: "PG" },
                      { p: "6379", l: "Redis" },
                      { p: "8080", l: "Web" },
                      { p: "27017", l: "Mongo" },
                      { p: "9090", l: "Prom" },
                    ].map((qp) => (
                      <button
                        key={qp.p}
                        className="portdetect-quick-tag"
                        title={`${qp.l} (${qp.p})`}
                        onClick={() => { setPortInput(qp.p); runPortDetect(qp.p); }}
                      >
                        <span className="portdetect-quick-port">{qp.p}</span>
                        <span className="portdetect-quick-label">{qp.l}</span>
                      </button>
                    ))}
                  </div>
                  <div className="portdetect-body">
                    {portLoading ? (
                      <div className="probe-loading">
                        <div className="probe-spinner" />
                        <span>正在查询端口占用…</span>
                      </div>
                    ) : portResults.length > 0 ? (
                      portResults.map((r) => (
                        <div key={r.pid} className="portdetect-row">
                          <div className="portdetect-row-info">
                            <span className="portdetect-pid">{r.user === "docker" ? "容器" : `PID: ${r.pid}`}</span>
                            <span className="portdetect-user">{r.user}</span>
                            <span className="portdetect-name" title={r.cmd}>{r.name}</span>
                          </div>
                          {r.user === "docker" ? (
                            <>
                              <button className="svrmgr-action-btn act-logs" title="查看容器日志" onClick={() => setCommandInput(`docker logs -f ${r.pid}`)}>logs</button>
                              <button className="svrmgr-action-btn act-ps" title="进入容器" onClick={() => setCommandInput(`docker exec -it ${r.pid} sh`)}>exec</button>
                            </>
                          ) : (
                            <>
                              <button className="portdetect-kill-btn act-kill" title="杀死进程" onClick={() => setCommandInput(`kill -9 ${r.pid}`)}>kill</button>
                              <button className="svrmgr-action-btn act-ps" title="查看进程详情" onClick={() => setCommandInput(`ps aux | grep ${r.pid}`)}>ps</button>
                            </>
                          )}
                        </div>
                      ))
                    ) : portInput.trim() && !portLoading ? (
                      portListen ? (
                        <div className="probe-empty">
                          端口处于监听状态，但进程归属其他用户（如 root/Docker），当前权限无法识别
                        </div>
                      ) : (
                        <div className="probe-empty">未找到占用该端口的进程</div>
                      )
                    ) : (
                      <div className="probe-empty">输入端口号后点击查询</div>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Command input with smart suggestions */}
          <div className="command-bar-group" style={{ flex: 1 }}>
            {suggestions.length > 0 && (
              <div className="suggestion-panel">
                {suggestions.map((s, i) => (
                  <div
                    key={i}
                    className={`suggestion-row${i === suggIndex ? " active" : ""}`}
                    onMouseEnter={() => setSuggIndex(i)}
                    onClick={() => applySuggestion(i)}
                  >
                    <span className="suggestion-cmd">{s.cmd}</span>
                    <span className="suggestion-desc">{s.desc}</span>
                    <span className={`suggestion-tag tag-${s.source}`}>{s.source}</span>
                  </div>
                ))}
              </div>
            )}
            <input
              type="text"
              ref={commandInputRef}
              className={`command-input${sudoEnabled ? " sudo-active-input" : ""}${sendToAll ? " send-all-active-input" : ""}`}
              style={{ flex: 1, width: "100%" }}
              value={commandInput}
              disabled={aiExecuting[tabId] === true}
              onChange={(e) => onCommandInputChange(e.target.value)}
              onKeyDown={handleCommandKeyDown}
              placeholder={aiExecuting[tabId] ? "AI 正在执行命令，输入已锁定…" : sudoEnabled && sendToAll ? "sudo 模式 · 发送到所有连接" : sudoEnabled ? "sudo 模式 — 命令将自动以 sudo 执行" : sendToAll ? "发送到所有连接 — 输入命令并按回车发送" : "输入命令并按回车发送..."}
            />
          </div>

          {/* History button */}
          <div className="command-bar-group">
            <button
              className={`cmd-bar-icon-btn${showHistory ? " active" : ""}`}
              title="历史命令"
              onClick={() => { setShowHistory(!showHistory); setShowQuickCmds(false); }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
            </button>
            {showHistory && (
              <>
                <div className="cmd-popup-backdrop" onClick={() => setShowHistory(false)} />
                <div className="cmd-popup cmd-popup-up cmd-popup-right">
                  <div className="cmd-popup-header">
                    <span>历史命令</span>
                    {commandHistoryRef.current.length > 0 && (
                      <button
                        className={`cmd-popup-sort-btn${historySortByFreq ? " active" : ""}`}
                        title={historySortByFreq ? "按时间排序" : "按频率排序"}
                        onClick={() => setHistorySortByFreq(!historySortByFreq)}
                      >
                        {historySortByFreq ? "时间" : "频率"}
                      </button>
                    )}
                    {commandHistoryRef.current.length > 0 && (
                      <button className="cmd-popup-clear-btn" title="清空历史" onClick={() => { commandHistoryRef.current = []; try { localStorage.removeItem(historyKey); } catch { /* ignore */ } setShowHistory(false); }}>清空</button>
                    )}
                    <button className="cmd-popup-close" onClick={() => setShowHistory(false)}><Icon name="x" size={12} /></button>
                  </div>
                  <div className="cmd-popup-list">
                    {commandHistoryRef.current.length === 0 ? (
                      <div className="cmd-popup-empty">暂无历史命令</div>
                    ) : (
                      (() => {
                        const cmds = commandHistoryRef.current;
                        if (historySortByFreq) {
                          // 统计频率并按频率降序排列
                          const freqMap: Record<string, number> = {};
                          for (const c of cmds) freqMap[c] = (freqMap[c] || 0) + 1;
                          const sorted = Object.entries(freqMap)
                            .sort((a, b) => b[1] - a[1])
                            .map(([cmd, count]) => ({ cmd, count }));
                          return sorted.map(({ cmd, count }) => (
                            <div
                              key={cmd}
                              className="cmd-popup-item"
                              onClick={() => {
                                setCommandInput(cmd);
                                setShowHistory(false);
                              }}
                            >
                              <span className="cmd-item-text">{cmd}</span>
                              <span className="cmd-item-count">{count}</span>
                            </div>
                          ));
                        } else {
                          return cmds.map((cmd, i) => (
                            <div
                              key={i}
                              className="cmd-popup-item"
                              onClick={() => {
                                setCommandInput(cmd);
                                setShowHistory(false);
                              }}
                            >
                              <span className="cmd-item-text">{cmd}</span>
                            </div>
                          ));
                        }
                      })()
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* All sessions toggle */}
          <label className="toggle-send-all" title="向所有已连接的连接发送命令">
            <span className={`toggle-track ${sendToAll ? 'on' : ''}`}>
              <span className="toggle-thumb" />
            </span>
            <span className="toggle-label">所有</span>
            <input
              type="checkbox"
              checked={sendToAll}
              onChange={(e) => setSendToAll(tabId, e.target.checked)}
              style={{ display: 'none' }}
            />
          </label>

          <button className="command-send-btn" onClick={sendCommand}>
            发送
          </button>

{/* FTP 跳到当前目录：让 SFTP 面板定位到 shell 所在目录（与 SFTP 开关相邻，面板联动操作集中；cwd 未上报前置灰） */}
        {isSshTab && session.kind === "ssh" && (
            <button
              className="cmd-bar-icon-btn"
              title={shellCwd ? "FTP 跳到当前目录 — 让文件面板定位到终端所在目录" : "等待 shell 上报目录后可用"}
              disabled={!shellCwd}
              onClick={handleFtpGoto}
            >
              <Icon name="folderInput" size={16} />
            </button>
          )}
        </div>
      {isSshTab && !isContainerTab && (
        <div
          className={`sftp-area ${sftpLayout === "right" && !showSftp ? "collapsed" : ""}${sftpLayout === "right" ? "" : " sftp-area-bottom"}`}
          style={{
            // 底部模式收起时彻底隐藏（零残留），展开入口在标题栏 SFTP 开关；
            // 右侧模式折叠保留 0 宽悬浮按钮（拖拽条上）
            display: showSftp || sftpLayout === "right" ? "flex" : "none",
            ...(sftpLayout === "right"
              // 折叠时不占列宽（0）：展开按钮改为悬浮内缩，避免贴窗口右缘被系统缩放宽吞点击
              ? { width: showSftp ? sftpRightWidth : 0 }
              : { height: sftpHeight }),
          }}
        >
          {/* Resize handle：底部模式拖高度；右侧模式拖宽度并附带展开/收起按钮 */}
          <div
            className={`sftp-resize-handle ${sftpResizing ? 'resizing' : ''}`}
            onMouseDown={sftpLayout === "right" ? (showSftp ? handleSftpWidthResizeStart : undefined) : handleSftpResizeStart}
            data-tip={sftpLayout === "right" ? (showSftp ? "拖动调整宽度 · 点击收起" : "点击展开") : "拖动调整高度"}
          >
            {sftpLayout === "right" && (
              <button
                className="sftp-handle-toggle"
                data-tip={showSftp ? "隐藏 SFTP 面板" : "显示 SFTP 面板"}
                onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); toggleSftpPanel(); }}
              >
                {showSftp ? <Icon name="chevronRight" size={12} /> : <Icon name="chevronLeft" size={12} />}
              </button>
            )}
          </div>
          <SftpPanel tabId={tabId} height={sftpLayout === "right" ? 0 : (showSftp ? sftpHeight : 0)} sessionKey={`${session.host}:${session.port}`} onClose={sftpLayout === "right" ? undefined : () => setSftpExpanded(tabId, false)} />
        </div>
      )}

      {/* Upload conflict confirm (drag-drop / paste upload onto the terminal) */}
      {uploadConflict && (
        <ConfirmDialog
          title="文件已存在"
          message={`远程目录中已存在「${uploadConflict.filename}」，是否覆盖？`}
          confirmLabel="覆盖"
          cancelLabel="跳过"
          onConfirm={() => resolveUploadConflict(true)}
          onCancel={() => resolveUploadConflict(false)}
        />
      )}

      {/* Terminal right-click context menu */}
      {termContextMenu && (
        <>
          <div className="cmd-popup-backdrop" onClick={() => setTermContextMenu(null)} onContextMenu={(e) => { e.preventDefault(); setTermContextMenu(null); }} />
          <div
            className="sftp-context-menu term-context-menu"
            style={{ left: termContextMenu.x, top: termContextMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ctx-item" onClick={openSearch}>搜索</div>
            <div className="ctx-item" onClick={pasteToTerminal}>粘贴</div>
            {session.kind === "ssh" && !isContainerTab && clipboardFilePaths && (
              <div className="ctx-item" onClick={uploadClipboardFile} title={clipboardFilePaths.join("\n")}>
                粘贴上传: {clipboardFilePaths[0].replace(/^.*[/\\]/, "")}
                {clipboardFilePaths.length > 1 ? ` 等 ${clipboardFilePaths.length} 个文件` : ""}
              </div>
            )}
            <div className={`ctx-item${!termContextMenu.hasSelection ? ' ctx-disabled' : ''}`} onClick={termContextMenu.hasSelection ? copySelection : undefined}>复制选中文本</div>
            <div className="ctx-divider" />
            <div className="ctx-item" onClick={selectAll}>全选文字</div>
            <div className="ctx-item" onClick={clearTerminal}>清屏</div>
            {session.kind === "ssh" && <div className="ctx-divider" />}
            {session.kind === "ssh" && <div className={`ctx-item${!termContextMenu.looksLikeFile ? ' ctx-disabled' : ''}`} onClick={termContextMenu.looksLikeFile ? viewSelectedFile : undefined}>查看文件</div>}
            {session.kind === "ssh" && <div className={`ctx-item${!termContextMenu.looksLikeFile ? ' ctx-disabled' : ''}`} onClick={termContextMenu.looksLikeFile ? editSelectedFile : undefined}>编辑文件</div>}
            {session.kind === "ssh" && <div className={`ctx-item${!shellCwd ? ' ctx-disabled' : ''}`} onClick={shellCwd ? () => { setTermContextMenu(null); handleFtpGoto(); } : undefined}>FTP 跳到当前目录</div>}
            <div className="ctx-divider" />
            <div className={`ctx-item${!termContextMenu.hasSelection ? ' ctx-disabled' : ''}`} onClick={termContextMenu.hasSelection ? askAi : undefined}>问AI</div>
            {(featureDocker || featureMysql || featureRedis || featurePg) && <div className="ctx-divider" />}
            {featureDocker && <div className="ctx-item" onClick={() => { setTermContextMenu(null); openDockerTab(tabId, session.host); }}>Docker 管理</div>}
            {featureMysql && <div className="ctx-item" onClick={() => { setTermContextMenu(null); openDatabaseTab(tabId, session.host); }}>MySQL 管理</div>}
            {featurePg && <div className="ctx-item" onClick={() => { setTermContextMenu(null); openPgTab(tabId, session.host); }}>PostgreSQL 管理</div>}
            {featureRedis && <div className="ctx-item" onClick={() => { setTermContextMenu(null); openRedisTab(tabId, session.host); }}>Redis 管理</div>}
          </div>
        </>
      )}

      {/* 危险粘贴警告弹窗 */}
      {dangerPaste && (
        <>
          <div className="cmd-popup-backdrop" onClick={() => setDangerPaste(null)} />
          <div className="danger-paste-dialog">
            <div className="danger-paste-header">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--accent-danger, #f38ba8)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              <span>危险命令警告</span>
            </div>
            <div className="danger-paste-body">
              <div className="danger-paste-rules">
                {dangerPaste.rules.map((rule, i) => (
                  <div key={i} className="danger-paste-rule-item">• {rule}</div>
                ))}
              </div>
              <div className="danger-paste-preview-label">即将粘贴的内容：</div>
              <pre className="danger-paste-preview">{dangerPaste.text.length > 300 ? dangerPaste.text.slice(0, 300) + "…" : dangerPaste.text}</pre>
            </div>
            <div className="danger-paste-actions">
              <button className="danger-paste-cancel-btn" onClick={() => { setDangerPaste(null); termRef.current?.focus(); }}>取消</button>
              <button className="danger-paste-confirm-btn" onClick={confirmDangerPaste}>仍然粘贴</button>
            </div>
          </div>
        </>
      )}

      {/* 危险命令二次确认弹窗（命令栏发送拦截） */}
      {dangerSend && (
        <>
          <div className="cmd-popup-backdrop" onClick={() => setDangerSend(null)} />
          <div className="danger-paste-dialog">
            <div className="danger-paste-header">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--accent-danger, #f38ba8)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              <span>危险命令确认</span>
            </div>
            <div className="danger-paste-body">
              <div className="danger-paste-rules">
                {dangerSend.rules.map((rule, i) => (
                  <div key={i} className="danger-paste-rule-item">• {rule}</div>
                ))}
              </div>
              <div className="danger-paste-preview-label">{dangerSend.toAll ? "即将发送到所有已连接会话：" : "即将执行："}</div>
              <pre className="danger-paste-preview">{dangerSend.text.length > 300 ? dangerSend.text.slice(0, 300) + "…" : dangerSend.text}</pre>
            </div>
            <div className="danger-paste-actions">
              <button
                className="danger-paste-cancel-btn"
                onClick={() => { setDangerSend(null); commandInputRef.current?.focus(); }}
              >取消</button>
              <button
                className="danger-paste-confirm-btn"
                onClick={() => {
                  // 确认执行：写入历史并真实发送
                  commandHistoryRef.current = [dangerSend.text, ...commandHistoryRef.current.filter(c => c !== dangerSend.text)].slice(0, 50);
                  try { localStorage.setItem(historyKey, JSON.stringify(commandHistoryRef.current)); } catch { /* ignore quota */ }
                  performSend(dangerSend.text, dangerSend.toAll);
                  setCommandInput("");
                  setDangerSend(null);
                  commandInputRef.current?.focus();
                }}
              >仍然执行</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
