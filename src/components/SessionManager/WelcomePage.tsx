import { useState, useEffect, useMemo, useRef } from "react";
import { useAppStore } from "../../store/appStore";
import SessionDialog from "./SessionDialog";
import GroupManager from "./GroupManager";
import ConfirmDialog from "../Common/ConfirmDialog";
import ImportExportDialog from "./ImportExportDialog";
import { Icon } from "../Common/icons";
import { getThemeMode, resolveThemeId } from "../../theme/tokens";
import type { Session, SessionKind } from "../../types";

const GROUP_ALL = "全部";
// 收藏筛选的特殊分组值（不与真实分组名冲突）
const GROUP_FAV = "__fav__";
type TypeFilter = "all" | SessionKind;

// 按色相环顺序排列的调色板（红→橙→黄→绿→青→蓝→紫），
// 配合 assignGroupColors 的跨步分配，让相邻分组必然落在远距色相区
const GROUP_COLORS = [
  "#ef4444", "#f97316", "#f59e0b", "#84cc16",
  "#22c55e", "#14b8a6", "#06b6d4", "#0ea5e9",
  "#3b82f6", "#8b5cf6", "#a855f7", "#e11d48",
];

function hashGroup(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = ((h << 5) - h) + name.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

function groupColor(group: string): string {
  return GROUP_COLORS[hashGroup(group) % GROUP_COLORS.length];
}

// 为当前分组集合确定性分配颜色：按名称排序后以跨步 5 扫描色相环调色板，
// 前 12 个分组两两不同色、且列表相邻的分组横跨色轮，避免多个分组挤进同色系
function assignGroupColors(groupNames: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  [...groupNames]
    .sort((a, b) => a.localeCompare(b))
    .forEach((g, i) => {
      map[g] = GROUP_COLORS[(i * 5) % GROUP_COLORS.length];
    });
  return map;
}

// Per-type color + gradient for icon backgrounds
const TYPE_THEME: Record<string, { color: string; bg: string }> = {
  ssh:     { color: "#0a84ff", bg: "rgba(10, 132, 255, 0.12)" },
  sftp:    { color: "#30d158", bg: "rgba(48, 209, 88, 0.12)" },
  ftp:     { color: "#30d158", bg: "rgba(48, 209, 88, 0.12)" },
  serial:  { color: "#ff9f0a", bg: "rgba(255, 159, 10, 0.12)" },
  telnet:  { color: "#bf5af2", bg: "rgba(191, 90, 242, 0.12)" },
};

function typeTheme(kind: string) {
  return TYPE_THEME[kind] || TYPE_THEME.ssh;
}

function getIcon(kind: string) {
  switch (kind) {
    case "serial": return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
    );
    case "telnet": return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
    );
    case "sftp":
    case "ftp": return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><polyline points="9 14 12 11 15 14"/></svg>
    );
    default: return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>
    );
  }
}

function typeLabel(kind: string): string {
  switch (kind) {
    case "ssh": return "SSH";
    case "serial": return "串口";
    case "telnet": return "Telnet";
    case "sftp":
    case "ftp": return "SFTP";
    default: return kind;
  }
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return "";
  const diff = Date.now() - d.getTime();
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}天前`;
  return d.toLocaleDateString();
}

// Brand logo SVG
function BrandLogo({ size = 28 }: { size?: number }) {
  return (
    <div className="welcome-brand-logo" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none">
        <rect width="32" height="32" rx="8" fill="url(#dshell-grad)" />
        <path d="M9 11l5 5-5 5" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        <line x1="17" y1="22" x2="24" y2="22" stroke="white" strokeWidth="2.5" strokeLinecap="round" />
        <defs>
          <linearGradient id="dshell-grad" x1="0" y1="0" x2="32" y2="32">
            <stop offset="0%" stopColor="#0a84ff" />
            <stop offset="100%" stopColor="#38bdf8" />
          </linearGradient>
        </defs>
      </svg>
    </div>
  );
}

// 深色模式专用高亮变体（Tailwind 400 系）：实心标签文字用固定深色即可保证对比度，
// 但小色点/图标在暗底上仍需要更亮的色相才醒目
const DARK_COLOR_VARIANTS: Record<string, string> = {
  "#3b82f6": "#60a5fa", "#22c55e": "#4ade80", "#f59e0b": "#fbbf24", "#ef4444": "#f87171",
  "#a855f7": "#c084fc", "#06b6d4": "#22d3ee", "#f97316": "#fb923c", "#14b8a6": "#2dd4bf",
  "#e11d48": "#fb7185", "#8b5cf6": "#a78bfa", "#0ea5e9": "#38bdf8", "#84cc16": "#a3e635",
  "#0a84ff": "#409cff", "#30d158": "#63e685", "#ff9f0a": "#ffbf5c", "#bf5af2": "#d3a4ff",
};

// 胶囊标签形态：轻染底 + 同色描边 + 高亮彩色文字
// 底色 alpha 基于高亮变体色计算（而非 500 系深色），在暗底上更清透不发闷
const TAG_BG_ALPHA = "30"; // 19%
const TAG_BORDER_ALPHA = "73"; // 45%

export default function WelcomePage({ tabId }: { tabId?: string }) {
  // 深色模式下小色点/图标仍走高亮变体；标签为实心形态不再需要提亮
  // 订阅 systemDark，"跟随系统"下系统切换时这里同步重渲染
  const welcomeThemeMode = useAppStore((s) => getThemeMode(resolveThemeId(s.theme, s.systemDark)));
  const isDarkTags = welcomeThemeMode === "dark";
  const bright = (hex: string) => (isDarkTags ? DARK_COLOR_VARIANTS[hex] ?? hex : hex);
  const tagColor = (hex: string) => bright(hex);
  const { sessions, loadSessions, deleteSession, addTerminalTab, addSftpTab, saveSession, prefillSession } = useAppStore();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSession, setEditingSession] = useState<Session | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [showGroupManager, setShowGroupManager] = useState(false);
  const [showImportExport, setShowImportExport] = useState<"export" | "import" | null>(null);
  const [search, setSearch] = useState("");
  const [activeGroup, setActiveGroup] = useState(GROUP_ALL);
  const [activeType, setActiveType] = useState<TypeFilter>("all");
  // 视图模式：网格 / 列表，持久化到 localStorage
  const [viewMode, setViewMode] = useState<"grid" | "list">(
    () => (localStorage.getItem("welcome-view-mode") === "list" ? "list" : "grid")
  );
  const [contextMenu, setContextMenu] = useState<{
    x: number; y: number; session: Session;
  } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // 视图模式写入本地偏好
  useEffect(() => {
    localStorage.setItem("welcome-view-mode", viewMode);
  }, [viewMode]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (!prefillSession) return;
    const s = useAppStore.getState();
    if (tabId && s.activeTabId !== tabId && s.rightPaneActiveTabId !== tabId) return;
    setEditingSession(prefillSession);
    setDialogOpen(true);
    useAppStore.setState({ prefillSession: null });
  }, [prefillSession, tabId]);

  // Close context menu on outside click / Escape.
  // Uses mousedown so it fires before click events, avoiding races.
  // Also stops propagation so the menu doesn't close immediately.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    // Delay adding the mousedown listener by one tick so the
    // contextmenu event that opened the menu doesn't immediately close it.
    const timer = setTimeout(() => {
      window.addEventListener("mousedown", close);
      window.addEventListener("keydown", onKey);
    }, 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  // Ctrl/Cmd+K to focus search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const groups = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sessions) {
      const g = s.group || "默认分组";
      map.set(g, (map.get(g) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => {
      if (a[0] === "默认分组") return -1;
      if (b[0] === "默认分组") return 1;
      return a[0].localeCompare(b[0]);
    });
  }, [sessions]);

  // 分组 → 颜色映射（跨步分配保证区分度），未命中时回退哈希取色
  const groupColorMap = useMemo(() => assignGroupColors(groups.map(([g]) => g)), [groups]);
  const groupColorOf = (g: string) => groupColorMap[g] ?? groupColor(g);

  const typeCounts = useMemo(() => {
    const map: Record<string, number> = { ssh: 0, serial: 0, telnet: 0, sftp: 0, ftp: 0 };
    for (const s of sessions) {
      map[s.kind] = (map[s.kind] || 0) + 1;
    }
    return map;
  }, [sessions]);

  const recent = useMemo(() =>
    sessions
      .filter(s => s.last_used)
      .sort((a, b) => (b.last_used || "").localeCompare(a.last_used || ""))
      .slice(0, 6)
  , [sessions]);

  const filtered = useMemo(() => {
    let list = sessions;
    if (activeGroup === GROUP_FAV) {
      // 收藏视图：只显示常用连接
      list = list.filter(s => s.favorite);
    } else if (activeGroup !== GROUP_ALL) {
      list = list.filter(s => (s.group || "默认分组") === activeGroup);
    }
    if (activeType !== "all") {
      list = list.filter(s => s.kind === activeType);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(s =>
        (s.name || "").toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.user.toLowerCase().includes(q)
      );
    }
    // 收藏置顶（sort 稳定，不打乱原有相对顺序）
    return [...list].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
  }, [sessions, activeGroup, activeType, search]);

  // 收藏数量（侧边栏徽标）
  const favCount = useMemo(() => sessions.filter(s => s.favorite).length, [sessions]);

  const showRecent = recent.length > 0 && !search && activeGroup === GROUP_ALL && activeType === "all";

  const handleConnect = (session: Session) => {
    const title = session.name || `${session.user}@${session.host}`;
    if (session.kind === "sftp") {
      addSftpTab(session, title, tabId ?? crypto.randomUUID());
    } else {
      addTerminalTab(session, title, tabId ?? crypto.randomUUID());
    }
  };

  // 键盘可达：Enter / 空格 触发连接
  const handleRowKeyDown = (e: React.KeyboardEvent, session: Session) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleConnect(session);
    }
  };

  const handleNewSession = () => {
    setEditingSession(null);
    setDialogOpen(true);
  };

  const handleEditSession = (session: Session) => {
    setEditingSession(session);
    setDialogOpen(true);
  };

  const handleDuplicateSession = async (session: Session) => {
    const dup: Session = {
      ...session,
      id: crypto.randomUUID(),
      name: session.name ? `${session.name} (副本)` : "",
    };
    await saveSession(dup);
  };

  const handleDeleteSession = (id: string) => {
    setConfirmDelete(id);
  };

  const confirmDeleteAction = async () => {
    if (confirmDelete) {
      await deleteSession(confirmDelete);
      setConfirmDelete(null);
    }
  };

  const handleMoveToGroup = async (session: Session, group: string) => {
    await saveSession({ ...session, group });
  };

  // 切换收藏状态（常用连接置顶显示）
  const handleToggleFavorite = async (session: Session) => {
    await saveSession({ ...session, favorite: !session.favorite });
  };

  const allGroupNames = groups.map(([g]) => g);

  const typeFilters: { key: TypeFilter; label: string; count: number }[] = [
    { key: "ssh" as TypeFilter, label: "SSH", count: typeCounts.ssh || 0 },
    { key: "sftp" as TypeFilter, label: "SFTP", count: typeCounts.sftp || 0 },
    { key: "serial" as TypeFilter, label: "串口", count: typeCounts.serial || 0 },
    { key: "telnet" as TypeFilter, label: "Telnet", count: typeCounts.telnet || 0 },
  ].filter(t => t.count > 0);

  // 主列表标题：收藏视图 / 分组视图 / 类型视图 / 全部
  const listTitle = activeGroup === GROUP_FAV
    ? "收藏连接"
    : activeGroup !== GROUP_ALL
      ? activeGroup
      : activeType !== "all"
        ? typeLabel(activeType)
        : "全部连接";

  // 当前生效的筛选条件（用于标题行可关闭 chips）
  const activeFilters = [
    ...(activeGroup === GROUP_FAV
      ? [{ key: "fav", label: "收藏", clear: () => setActiveGroup(GROUP_ALL) }]
      : []),
    ...(activeGroup !== GROUP_ALL && activeGroup !== GROUP_FAV
      ? [{ key: "group", label: activeGroup, clear: () => setActiveGroup(GROUP_ALL) }]
      : []),
    ...(activeType !== "all"
      ? [{ key: "type", label: typeLabel(activeType), clear: () => setActiveType("all") }]
      : []),
  ];

  return (
    <div className="welcome-page">
      {/* Top bar */}
      <div className="welcome-topbar">
        <div className="welcome-topbar-left">
          <BrandLogo size={28} />
          <h1 className="welcome-title">Dshell</h1>
          <span className="welcome-subtitle">终端 & 文件管理客户端</span>
        </div>
        {/* 搜索框：顶栏居中（有会话时才显示） */}
        {sessions.length > 0 && (
          <div className="welcome-topbar-center">
            <div className="welcome-search-wrap">
              <svg className="welcome-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input
                ref={searchRef}
                className="welcome-search"
                type="text"
                placeholder="搜索连接名称、主机地址..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search ? (
                <button className="welcome-search-clear" onClick={() => setSearch("")}><Icon name="x" size={12} /></button>
              ) : (
                <span className="welcome-search-kbd">Ctrl K</span>
              )}
            </div>
          </div>
        )}
        <div className="welcome-topbar-right">
          <button
            className="btn-secondary welcome-new-btn"
            onClick={() => setShowImportExport("import")}
            title="从 Dshell / OpenSSH / Xshell / SecureCRT 导入，或导出为 .dshell.json"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            导入/导出
          </button>
          <button className="welcome-new-btn welcome-btn-primary" onClick={handleNewSession}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            新建连接
          </button>
        </div>
      </div>

      <div className="welcome-body">
        {/* Left sidebar（无会话时隐藏，空状态 hero 全宽居中） */}
        {sessions.length > 0 && (
        <aside className="welcome-sidebar">
          {/* Stats card */}
          <div className="welcome-sidebar-stats">
            <div className="welcome-stats-total">{sessions.length}</div>
            <div className="welcome-stats-label">总连接</div>
            <div className="welcome-stats-bar">
              {typeFilters.map(t => (
                <div
                  key={t.key}
                  className="welcome-stats-bar-seg"
                  style={{
                    width: `${(t.count / sessions.length) * 100}%`,
                    background: bright(typeTheme(t.key).color),
                  }}
                  title={`${t.label}: ${t.count}`}
                />
              ))}
            </div>
          </div>

          {/* Group section */}
          <div className="welcome-sidebar-section">
            <div className="welcome-sidebar-label">分组</div>
            {/* 收藏（常用连接）快捷筛选 */}
            <div
              className={`welcome-sidebar-item ${activeGroup === GROUP_FAV ? "active" : ""}`}
              onClick={() => setActiveGroup(GROUP_FAV)}
            >
              <span className="welcome-sidebar-item-name welcome-sidebar-fav-name">
                <Icon name="star" size={12} />
                收藏
              </span>
              <span className="welcome-sidebar-item-count">{favCount}</span>
            </div>
            <div
              className={`welcome-sidebar-item ${activeGroup === GROUP_ALL ? "active" : ""}`}
              onClick={() => setActiveGroup(GROUP_ALL)}
            >
              <span className="welcome-sidebar-item-name">全部</span>
              <span className="welcome-sidebar-item-count">{sessions.length}</span>
            </div>
            {groups.map(([g, count]) => (
              <div
                key={g}
                className={`welcome-sidebar-item ${activeGroup === g ? "active" : ""}`}
                onClick={() => setActiveGroup(g)}
              >
                <span
                  className="welcome-sidebar-item-dot"
                  style={{ background: bright(groupColorOf(g)) }}
                />
                <span className="welcome-sidebar-item-name">{g}</span>
                <span className="welcome-sidebar-item-count">{count}</span>
              </div>
            ))}
          </div>

          {/* Type section */}
          {typeFilters.length > 0 && (
            <div className="welcome-sidebar-section">
              <div className="welcome-sidebar-label">类型</div>
              <div
                className={`welcome-sidebar-item ${activeType === "all" ? "active" : ""}`}
                onClick={() => setActiveType("all")}
              >
                <span className="welcome-sidebar-item-name">全部</span>
                <span className="welcome-sidebar-item-count">{sessions.length}</span>
              </div>
              {typeFilters.map(t => (
                <div
                  key={t.key}
                  className={`welcome-sidebar-item ${activeType === t.key ? "active" : ""}`}
                  onClick={() => setActiveType(t.key)}
                >
                  <span className="welcome-sidebar-item-name">{t.label}</span>
                  <span className="welcome-sidebar-item-count">{t.count}</span>
                </div>
              ))}
            </div>
          )}

          {/* Bottom: group manager */}
          <div className="welcome-sidebar-bottom">
            <button
              className="welcome-sidebar-manage-btn"
              onClick={() => setShowGroupManager(true)}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              管理分组
            </button>
          </div>
        </aside>
        )}

        {/* Right content area */}
        <div className="welcome-content">
          {sessions.length === 0 ? (
            /* ── Empty state with brand hero ── */
            <div className="welcome-empty">
              <div className="welcome-empty-hero">
                <BrandLogo size={64} />
                <h2 className="welcome-empty-title">Dshell</h2>
                <p className="welcome-empty-desc">现代化的 SSH 终端、SFTP 文件管理与远程监控工具</p>
              </div>
              <div className="welcome-empty-cards">
                <div className="welcome-empty-card" onClick={handleNewSession}>
                  <div className="welcome-empty-card-icon" style={{ background: "var(--pastel-periwinkle)", color: "#25335e" }}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>
                  </div>
                  <div className="welcome-empty-card-title">新建 SSH 连接</div>
                  <div className="welcome-empty-card-hint">快速创建第一个连接</div>
                </div>
                <div className="welcome-empty-card" onClick={() => setShowImportExport("import")}>
                  <div className="welcome-empty-card-icon" style={{ background: "var(--pastel-green)", color: "#0c3a2b" }}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  </div>
                  <div className="welcome-empty-card-title">导入配置</div>
                  <div className="welcome-empty-card-hint">从 Xshell / SecureCRT 迁移</div>
                </div>
                <div className="welcome-empty-card" onClick={() => setShowImportExport("export")}>
                  <div className="welcome-empty-card-icon" style={{ background: "var(--pastel-violet)", color: "#392258" }}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  </div>
                  <div className="welcome-empty-card-title">导出备份</div>
                  <div className="welcome-empty-card-hint">备份你的连接配置</div>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Recent connections — 紧凑横向 chip 条 */}
              {showRecent && (
                <section className="welcome-section">
                  <h2 className="welcome-section-title">最近连接</h2>
                  <div className="welcome-recent-row">
                    {recent.map(s => {
                      const tt = typeTheme(s.kind);
                      return (
                        <div
                          key={s.id}
                          className="welcome-recent-chip"
                          tabIndex={0}
                          onClick={() => handleConnect(s)}
                          onKeyDown={(e) => handleRowKeyDown(e, s)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setContextMenu({ x: e.clientX, y: e.clientY, session: s });
                          }}
                        >
                          <span className="welcome-recent-icon" style={{ color: bright(tt.color), background: tt.bg }}>{getIcon(s.kind)}</span>
                          <span className="welcome-recent-name">{s.name || `${s.user}@${s.host}`}</span>
                          <span className="welcome-recent-time">{timeAgo(s.last_used)}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Card grid */}
              {filtered.length === 0 ? (
                <div className="welcome-empty" style={{ marginTop: 40 }}>
                  <p className="welcome-empty-text">无匹配连接</p>
                </div>
              ) : (
                <>
                  {!showRecent && (
                    <div className="welcome-list-head">
                      <h2 className="welcome-section-title">
                        {listTitle}
                        <span className="welcome-section-count">{filtered.length}</span>
                      </h2>
                      {/* 生效的筛选条件，可一键清除 */}
                      {activeFilters.map(f => (
                        <button
                          key={f.key}
                          className="welcome-filter-chip"
                          title="清除该筛选"
                          onClick={f.clear}
                        >
                          {f.label}
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                        </button>
                      ))}
                      {/* 网格 / 列表视图切换 */}
                      <div className="welcome-view-toggle">
                        <button
                          className={viewMode === "grid" ? "active" : ""}
                          title="网格视图"
                          onClick={() => setViewMode("grid")}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
                        </button>
                        <button
                          className={viewMode === "list" ? "active" : ""}
                          title="列表视图"
                          onClick={() => setViewMode("list")}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
                        </button>
                      </div>
                    </div>
                  )}
                  <div className={`welcome-card-grid ${viewMode === "list" ? "is-list" : ""}`}>
                    {filtered.map((s, i) => {
                      const tt = typeTheme(s.kind);
                      const gc = groupColorOf(s.group || "默认分组");
                      if (viewMode === "list") {
                        return (
                          <div
                            key={s.id}
                            className="welcome-card welcome-list-row"
                            style={{ animationDelay: `${Math.min(i * 20, 200)}ms` }}
                            tabIndex={0}
                            onClick={() => handleConnect(s)}
                            onKeyDown={(e) => handleRowKeyDown(e, s)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setContextMenu({ x: e.clientX, y: e.clientY, session: s });
                            }}
                          >
                            <span className="welcome-card-icon" style={{ color: bright(tt.color), background: tt.bg }}>
                              {getIcon(s.kind)}
                            </span>
                            <div className="welcome-list-main">
                              <span className="welcome-card-name">
                                {s.name || `${s.user}@${s.host}`}
                              </span>
                              <span className="welcome-card-detail">{s.user}@{s.host}:{s.port}</span>
                            </div>
                            <span className="welcome-card-tag" style={{ background: `${tagColor(gc)}${TAG_BG_ALPHA}`, borderColor: `${tagColor(gc)}${TAG_BORDER_ALPHA}`, color: tagColor(gc) }}>{s.group || "默认分组"}</span>
                            <span className="welcome-card-tag welcome-card-tag-type" style={{ background: `${tagColor(tt.color)}${TAG_BG_ALPHA}`, borderColor: `${tagColor(tt.color)}${TAG_BORDER_ALPHA}`, color: tagColor(tt.color) }}>{typeLabel(s.kind)}</span>
                            {s.last_used ? (
                              <span className="welcome-card-time">{timeAgo(s.last_used)}</span>
                            ) : (
                              <span className="welcome-card-time" />
                            )}
                            <div className="welcome-card-actions" onClick={e => e.stopPropagation()}>
                              <button
                                className={`welcome-card-btn ${s.favorite ? "is-fav" : ""}`}
                                title={s.favorite ? "取消收藏" : "收藏"}
                                onClick={() => handleToggleFavorite(s)}
                              >
                                <Icon name="star" size={13} />
                              </button>
                              <button className="welcome-card-btn" title="编辑" onClick={() => handleEditSession(s)}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                              </button>
                              <button className="welcome-card-btn welcome-card-btn-danger" title="删除" onClick={() => handleDeleteSession(s.id)}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                              </button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div
                          key={s.id}
                          className="welcome-card"
                          style={{ animationDelay: `${Math.min(i * 30, 300)}ms` }}
                          tabIndex={0}
                          onClick={() => handleConnect(s)}
                          onKeyDown={(e) => handleRowKeyDown(e, s)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setContextMenu({ x: e.clientX, y: e.clientY, session: s });
                          }}
                        >
                          <div className="welcome-card-top">
                            <span className="welcome-card-icon" style={{ color: bright(tt.color), background: tt.bg }}>
                              {getIcon(s.kind)}
                            </span>
                            <div className="welcome-card-actions" onClick={e => e.stopPropagation()}>
                              <button
                                className={`welcome-card-btn ${s.favorite ? "is-fav" : ""}`}
                                title={s.favorite ? "取消收藏" : "收藏"}
                                onClick={() => handleToggleFavorite(s)}
                              >
                                <Icon name="star" size={13} />
                              </button>
                              <button className="welcome-card-btn" title="编辑" onClick={() => handleEditSession(s)}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                              </button>
                              <button className="welcome-card-btn welcome-card-btn-danger" title="删除" onClick={() => handleDeleteSession(s.id)}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                              </button>
                            </div>
                          </div>
                          <div className="welcome-card-name">
                            {s.name || `${s.user}@${s.host}`}
                          </div>
                          <div className="welcome-card-detail">{s.user}@{s.host}:{s.port}</div>
                          <div className="welcome-card-bottom">
                            <div className="welcome-card-tags">
                              <span className="welcome-card-tag" style={{ background: `${tagColor(gc)}${TAG_BG_ALPHA}`, borderColor: `${tagColor(gc)}${TAG_BORDER_ALPHA}`, color: tagColor(gc) }}>{s.group || "默认分组"}</span>
                              <span className="welcome-card-tag welcome-card-tag-type" style={{ background: `${tagColor(tt.color)}${TAG_BG_ALPHA}`, borderColor: `${tagColor(tt.color)}${TAG_BORDER_ALPHA}`, color: tagColor(tt.color) }}>{typeLabel(s.kind)}</span>
                            </div>
                            {s.last_used && (
                              <span className="welcome-card-time">{timeAgo(s.last_used)}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {dialogOpen && (
        <SessionDialog
          session={editingSession}
          onClose={() => setDialogOpen(false)}
          onConnect={handleConnect}
        />
      )}

      {showGroupManager && (
        <GroupManager
          groups={allGroupNames}
          onClose={() => setShowGroupManager(false)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="删除连接"
          message="确定要删除这个连接吗？此操作不可撤销。"
          confirmLabel="删除"
          onConfirm={confirmDeleteAction}
          onCancel={() => setConfirmDelete(null)}
        />
      )}

      {/* Right-click context menu */}
      {contextMenu && (
        <div
          className="session-context-menu welcome-ctx-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="ctx-item" onClick={() => { handleConnect(contextMenu.session); setContextMenu(null); }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            连接
          </div>
          <div className="ctx-item" onClick={() => { handleEditSession(contextMenu.session); setContextMenu(null); }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            编辑
          </div>
          <div className="ctx-item" onClick={() => { handleDuplicateSession(contextMenu.session); setContextMenu(null); }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            复制
          </div>
          <div className="ctx-item" onClick={() => { handleToggleFavorite(contextMenu.session); setContextMenu(null); }}>
            <span className="welcome-ctx-star"><Icon name="star" size={14} /></span>
            {contextMenu.session.favorite ? "取消收藏" : "收藏"}
          </div>
          <div className="ctx-divider" />
          <div className="ctx-item ctx-danger" onClick={() => { handleDeleteSession(contextMenu.session.id); setContextMenu(null); }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            删除
          </div>
          {allGroupNames.filter(g => g !== (contextMenu.session.group || "默认分组")).length > 0 && (
            <>
              <div className="ctx-divider" />
              <div className="ctx-item ctx-disabled-label">移动到分组</div>
              {allGroupNames
                .filter(g => g !== (contextMenu.session.group || "默认分组"))
                .map(g => (
                  <div key={g} className="ctx-item" onClick={() => { handleMoveToGroup(contextMenu.session, g === "默认分组" ? "" : g); setContextMenu(null); }}>
                    <span className="welcome-ctx-dot" style={{ background: bright(groupColorOf(g)) }} />
                    {g}
                  </div>
                ))}
            </>
          )}
        </div>
      )}

      {showImportExport && (
        <ImportExportDialog
          initialTab={showImportExport}
          onClose={() => setShowImportExport(null)}
        />
      )}
    </div>
  );
}
