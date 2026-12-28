import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import { THEME_LIST } from "../../theme/tokens";
import type { Session } from "../../types";
import { Icon } from "./icons";
import "./command-palette.css";

interface PaletteItem {
  id: string;
  group: "动作" | "标签" | "会话" | "快捷命令";
  label: string;
  hint?: string;
  /** Extra text that participates in fuzzy matching (host, group, command…) */
  keywords?: string;
  disabled?: boolean;
  run: () => void;
}

/**
 * Simple subsequence fuzzy match (case-insensitive).
 * Returns a score (higher = better match), or -1 when there is no match.
 */
function fuzzyScore(text: string, query: string): number {
  if (!query) return 0;
  let searchFrom = 0;
  let score = 0;
  let streak = 0;
  for (const ch of query) {
    if (ch === " ") continue;
    const idx = text.indexOf(ch, searchFrom);
    if (idx === -1) return -1;
    streak = idx === searchFrom ? streak + 1 : 1;
    score += streak + (idx === 0 ? 3 : 0);
    searchFrom = idx + 1;
  }
  return score;
}

interface QuickConnectTarget {
  user: string;
  host: string;
  port: number;
}

/**
 * Parse quick-connect strings: "user@host", "user@host:port",
 * "ssh://user@host:port", "host:port", "host".
 * Returns null when the text doesn't look like a connection address.
 */
function parseQuickConnect(text: string): QuickConnectTarget | null {
  const t = text.trim();
  if (!t || /\s/.test(t)) return null;
  let m = t.match(/^ssh:\/\/(?:([^@/]+)@)?([^:/]+)(?::(\d+))?\/?$/i);
  if (!m) m = t.match(/^([^@:\s]+@)?([a-zA-Z0-9.\-_]+)(?::(\d+))?$/);
  if (!m) return null;
  const user = (m[1] ?? "").replace(/@$/, "");
  const host = m[2];
  if (!host) return null;
  // Require either a user, a dotted hostname, an IP, or localhost — plain
  // words like "设置" must not parse as a host.
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host);
  const looksHost = host.includes(".") || host === "localhost" || isIp;
  if (!user && !looksHost) return null;
  const port = m[3] ? parseInt(m[3], 10) : 22;
  if (!port || port < 1 || port > 65535) return null;
  return { user, host, port };
}

/** Send a command line to a terminal tab's PTY (same transport as TerminalView). */
function sendToTerminal(tabId: string, text: string) {
  const bytes = new TextEncoder().encode(text + "\r");
  const b64 = btoa(String.fromCharCode(...bytes));
  invoke("send_input", { tabId, data: b64 }).catch((e) => {
    console.error("CommandPalette: failed to send input:", e);
  });
}

/** Open (or switch to) a welcome tab in the focused pane — the "新建连接" action. */
function openWelcomeTab() {
  const s = useAppStore.getState();
  const pane: "left" | "right" = s.splitActive ? s.focusedPane : "left";
  const welcome = s.tabs.find(
    (t) => t.kind === "welcome" && (s.tabPane[t.id] ?? "left") === pane,
  );
  if (welcome) {
    s.setPaneActiveTab(pane, welcome.id);
    return;
  }
  const newId = crypto.randomUUID();
  useAppStore.setState((st) => ({
    tabs: [...st.tabs, { id: newId, title: "主页", kind: "welcome" as const, connected: false }],
    activeTabId: pane === "right" ? st.activeTabId : newId,
    rightPaneActiveTabId: pane === "right" ? newId : st.rightPaneActiveTabId,
    tabPane: st.splitActive ? { ...st.tabPane, [newId]: pane } : st.tabPane,
  }));
}

/** Distinct badge color per item group. */
const GROUP_CLASS: Record<PaletteItem["group"], string> = {
  "动作": "g-action",
  "标签": "g-tab",
  "会话": "g-session",
  "快捷命令": "g-cmd",
};

interface CommandPaletteProps {
  /** Open the global settings dialog (App-level state) */
  onOpenSettings: () => void;
}

export default function CommandPalette({ onOpenSettings }: CommandPaletteProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const {
    tabs,
    tabPane,
    splitActive,
    activeTabId,
    rightPaneActiveTabId,
    focusedPane,
    sessions,
    quickCommands,
    theme,
    recentlyClosed,
    setPaneActiveTab,
    addTerminalTab,
    addSftpTab,
    toggleSplit,
    setTheme,
    reopenClosedTab,
    closeTab,
  } = useAppStore();

  // Global shortcut: Ctrl+P / Ctrl+Shift+P toggles the palette. Capture phase
  // so it fires even while the xterm terminal is focused and beats the
  // browser's print shortcut.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        e.stopPropagation();
        setOpen((v) => !v);
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);

  // Reset state whenever the palette opens
  useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  // Keep the selected row in view
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-idx="${selected}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // --- Item sources ------------------------------------------------------------

  const actionItems = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = [];
    result.push({
      id: "act:new-conn",
      group: "动作",
      label: "新建连接",
      hint: "打开主页",
      run: openWelcomeTab,
    });
    result.push({
      id: "act:split",
      group: "动作",
      label: splitActive ? "关闭分屏" : "开启分屏",
      run: toggleSplit,
    });
    result.push({
      id: "act:reopen",
      group: "动作",
      label: "撤销关闭标签",
      hint: "Ctrl+Shift+T",
      disabled: recentlyClosed.length === 0,
      run: reopenClosedTab,
    });
    result.push({
      id: "act:settings",
      group: "动作",
      label: "打开设置",
      run: onOpenSettings,
    });

    // 关闭当前标签 (焦点分屏的活动标签)
    const currentId = focusedPane === "right" ? rightPaneActiveTabId : activeTabId;
    const currentTab = tabs.find((t) => t.id === currentId && t.kind !== "welcome");
    if (currentTab && (currentTab.kind === "terminal" || currentTab.kind === "sftp") && currentTab.session) {
      result.push({
        id: "act:clone-current",
        group: "动作",
        label: `克隆标签: ${currentTab.title}`,
        hint: "同一连接再开一个",
        keywords: "clone duplicate 克隆 复制连接",
        run: () => useAppStore.getState().cloneSessionTab(currentTab),
      });
    }
    if (currentTab) {
      result.push({
        id: "act:close-current",
        group: "动作",
        label: `关闭标签: ${currentTab.title}`,
        hint: "Ctrl+Shift+W",
        run: () => closeTab(currentTab.id),
      });
    }

    for (const t of THEME_LIST) {
      result.push({
        id: `act:theme:${t.id}`,
        group: "动作",
        label: `切换主题: ${t.name}`,
        hint: theme === t.id ? "当前" : undefined,
        keywords: "theme 主题",
        run: () => setTheme(t.id),
      });
    }
    return result;
  }, [
    splitActive, recentlyClosed, focusedPane, rightPaneActiveTabId, activeTabId,
    tabs, theme, toggleSplit, reopenClosedTab, closeTab, onOpenSettings, setTheme,
  ]);

  const tabItems = useMemo<PaletteItem[]>(() => {
    return tabs
      .filter((t) => t.kind !== "welcome")
      .map((t) => ({
        id: `tab:${t.id}`,
        group: "标签" as const,
        label: t.title,
        hint: splitActive
          ? (tabPane[t.id] ?? "left") === "right" ? "右分屏" : "左分屏"
          : undefined,
        keywords: t.session ? `${t.session.user}@${t.session.host}` : t.kind,
        run: () => setPaneActiveTab(splitActive ? (tabPane[t.id] ?? "left") : "left", t.id),
      }));
  }, [tabs, tabPane, splitActive, setPaneActiveTab]);

  const sessionItems = useMemo<PaletteItem[]>(() => {
    const connectSession = (session: Session) => {
      const title = session.name || `${session.user}@${session.host}`;
      if (session.kind === "sftp") {
        addSftpTab(session, title, crypto.randomUUID());
      } else {
        addTerminalTab(session, title, crypto.randomUUID());
      }
    };
    // Sorted by most recent use; never-used sessions sink to the end
    const sorted = [...sessions].sort((a, b) =>
      (b.last_used || "").localeCompare(a.last_used || ""),
    );
    return sorted.map((s) => {
      const kindLabel =
        s.kind === "ssh" ? "SSH" : s.kind === "sftp" ? "SFTP" : s.kind === "serial" ? "串口" : "Telnet";
      return {
        id: `session:${s.id}`,
        group: "会话" as const,
        label: s.name || `${s.user}@${s.host}`,
        hint: `${kindLabel}${s.group ? ` · ${s.group}` : ""} · ${s.user}@${s.host}`,
        keywords: `${s.name} ${s.user}@${s.host} ${s.group ?? ""}`,
        run: () => connectSession(s),
      };
    });
  }, [sessions, addTerminalTab, addSftpTab]);

  const quickCmdItems = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = [];
    // Quick commands execute in the focused pane's active terminal tab
    const targetTab = tabs.find(
      (t) => t.id === (focusedPane === "right" ? rightPaneActiveTabId : activeTabId)
        && t.kind === "terminal"
        && !!t.session,
    );
    if (!targetTab) return result;
    quickCommands.forEach((cmd, i) => {
      // 含 {{变量}} 模板的命令需要终端工具栏的变量填写弹窗,不进面板
      if (/\{\{/.test(cmd.command)) return;
      result.push({
        id: `qc:${i}`,
        group: "快捷命令",
        label: cmd.name,
        hint: cmd.command,
        keywords: `${cmd.name} ${cmd.command} ${cmd.group ?? ""}`,
        run: () => sendToTerminal(targetTab.id, cmd.command),
      });
    });
    return result;
  }, [tabs, focusedPane, rightPaneActiveTabId, activeTabId, quickCommands]);

  // --- Smart quick connect -----------------------------------------------------

  const quickConnectItem = useMemo<PaletteItem | null>(() => {
    const qc = parseQuickConnect(query);
    if (!qc) return null;
    const display = `${qc.user ? qc.user + "@" : ""}${qc.host}${qc.port !== 22 ? `:${qc.port}` : ""}`;
    return {
      id: "quick-connect",
      group: "动作",
      label: `快速连接 ${display}`,
      hint: "已保存的会话直连,新主机打开表单",
      keywords: "ssh connect 连接",
      run: () => {
        const s = useAppStore.getState();
        // Saved session with the same user@host (prefer exact port) → direct connect
        const candidates = s.sessions.filter(
          (x) => x.host === qc.host && (!qc.user || x.user === qc.user),
        );
        const saved =
          candidates.find((x) => x.port === qc.port)
          ?? (qc.port === 22 ? candidates[0] : undefined);
        if (saved) {
          const title = saved.name || `${saved.user}@${saved.host}`;
          s.addTerminalTab(saved, title, crypto.randomUUID());
          return;
        }
        // Unknown host: prefill the connection form for the user to add credentials
        const prefill: Session = {
          id: crypto.randomUUID(),
          name: "",
          host: qc.host,
          port: qc.port,
          user: qc.user || "root",
          auth: "password",
          password: "",
          private_key_path: "",
          proxy: "",
          last_used: null,
          group: "",
          kind: "ssh",
          serial_port: "",
          baud_rate: 115200,
          data_bits: 8,
          stop_bits: 1,
          parity: "none",
          flow_control: "none",
          forwards: [],
          jumphost: "",
          sudo_password: "",
        };
        openWelcomeTab();
        useAppStore.setState({ prefillSession: prefill });
      },
    };
  }, [query]);

  // --- Filter + rank ------------------------------------------------------------

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Empty query: keep the list short — only the 10 most recently used sessions
    const sessionsForList = q ? sessionItems : sessionItems.slice(0, 10);
    let base = [...actionItems, ...tabItems, ...sessionsForList, ...quickCmdItems];
    if (quickConnectItem) base = [quickConnectItem, ...base];
    if (!q) return base.slice(0, 80);
    const scored = base
      .map((item) => ({
        item,
        score: Math.max(
          fuzzyScore(item.label.toLowerCase(), q),
          fuzzyScore((item.keywords ?? "").toLowerCase(), q),
        ),
      }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score);
    return scored.slice(0, 80).map((x) => x.item);
  }, [actionItems, tabItems, sessionItems, quickCmdItems, quickConnectItem, query]);

  // Clamp selection when the result list changes
  useEffect(() => {
    setSelected(0);
  }, [query]);
  useEffect(() => {
    if (selected > filtered.length - 1) setSelected(Math.max(0, filtered.length - 1));
  }, [filtered.length, selected]);

  if (!open) return null;

  const runItem = (item: PaletteItem) => {
    if (item.disabled) return;
    setOpen(false);
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((i) => Math.min(i + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = filtered[selected];
      if (item) runItem(item);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div className="command-palette-backdrop" onMouseDown={() => setOpen(false)}>
      <div
        className="command-palette"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 搜索行：左侧放大镜图标 + 输入框 + 右侧 Esc 提示 */}
        <div className="command-palette-search">
          <Icon name="search" size={16} className="command-palette-search-icon" />
          <input
            ref={inputRef}
            className="command-palette-input"
            value={query}
            placeholder="搜索会话、标签、快捷命令、动作… 或粘贴 user@host:port 快速连接"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {query && (
            <button
              className="command-palette-clear"
              title="清空"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { setQuery(""); inputRef.current?.focus(); }}
            >
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
        <div className="command-palette-list" ref={listRef}>
          {filtered.length === 0 && (
            <div className="command-palette-empty">
              <Icon name="search" size={22} className="command-palette-empty-icon" />
              <div>没有匹配的结果</div>
            </div>
          )}
          {filtered.map((item, idx) => (
            <div
              key={item.id}
              data-idx={idx}
              className={`command-palette-item ${idx === selected ? "selected" : ""} ${item.disabled ? "disabled" : ""}`}
              onMouseEnter={() => setSelected(idx)}
              onClick={() => runItem(item)}
            >
              <span className={`command-palette-group ${GROUP_CLASS[item.group]}`}>{item.group}</span>
              <span className="command-palette-label" title={item.label}>{item.label}</span>
              {item.hint && <span className="command-palette-hint" title={item.hint}>{item.hint}</span>}
            </div>
          ))}
        </div>
        <div className="command-palette-footer">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 执行</span>
          <span><kbd>Esc</kbd> 关闭</span>
          <span className="command-palette-footer-right"><kbd>Ctrl</kbd>+<kbd>P</kbd> 呼出</span>
        </div>
      </div>
    </div>
  );
}
