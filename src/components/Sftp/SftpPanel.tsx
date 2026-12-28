import { Fragment, useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback } from "react";
import type { ReactNode, UIEvent } from "react";
import { createPortal } from "react-dom";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import { invoke } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { useAppStore } from "../../store/appStore";
import type { SftpEntry, SftpSearchResult } from "../../types";
import ConfirmDialog from "../Common/ConfirmDialog";
import UploadPickerDialog from "../Common/UploadPickerDialog";
import { Icon } from "../Common/icons";

// --- 文件图标彩色化：扩展名 → 颜色 + 图标类别 ---
type ExtKind = "code" | "archive" | "image" | "doc" | "conf" | "log" | "bin";
const EXT_META: Record<string, { color: string; kind: ExtKind }> = {
  // 代码
  rs: { color: "#f97316", kind: "code" }, ts: { color: "#3178c6", kind: "code" }, tsx: { color: "#3178c6", kind: "code" },
  js: { color: "#f7df1e", kind: "code" }, jsx: { color: "#f7df1e", kind: "code" }, py: { color: "#3572a5", kind: "code" },
  go: { color: "#00add8", kind: "code" }, java: { color: "#b07219", kind: "code" }, c: { color: "#8b949e", kind: "code" },
  h: { color: "#8b949e", kind: "code" }, cpp: { color: "#f34b7d", kind: "code" }, sh: { color: "#89e051", kind: "code" },
  bash: { color: "#89e051", kind: "code" }, vue: { color: "#41b883", kind: "code" }, php: { color: "#4f5d95", kind: "code" },
  rb: { color: "#cc342d", kind: "code" }, lua: { color: "#000080", kind: "code" }, sql: { color: "#e38c00", kind: "code" },
  // 压缩包
  zip: { color: "#b048ff", kind: "archive" }, tar: { color: "#b048ff", kind: "archive" }, gz: { color: "#b048ff", kind: "archive" },
  bz2: { color: "#b048ff", kind: "archive" }, xz: { color: "#b048ff", kind: "archive" }, ["7z"]: { color: "#b048ff", kind: "archive" },
  rar: { color: "#b048ff", kind: "archive" }, tgz: { color: "#b048ff", kind: "archive" }, zst: { color: "#b048ff", kind: "archive" },
  // 图片
  png: { color: "#22c55e", kind: "image" }, jpg: { color: "#22c55e", kind: "image" }, jpeg: { color: "#22c55e", kind: "image" },
  gif: { color: "#22c55e", kind: "image" }, svg: { color: "#22c55e", kind: "image" }, webp: { color: "#22c55e", kind: "image" },
  bmp: { color: "#22c55e", kind: "image" }, ico: { color: "#22c55e", kind: "image" },
  // 文档
  md: { color: "#6b7cff", kind: "doc" }, txt: { color: "#6b7cff", kind: "doc" }, pdf: { color: "#ef4444", kind: "doc" },
  doc: { color: "#2b579a", kind: "doc" }, docx: { color: "#2b579a", kind: "doc" }, xls: { color: "#217346", kind: "doc" },
  xlsx: { color: "#217346", kind: "doc" }, csv: { color: "#217346", kind: "doc" },
  // 配置
  conf: { color: "#d4a017", kind: "conf" }, cfg: { color: "#d4a017", kind: "conf" }, ini: { color: "#d4a017", kind: "conf" },
  yaml: { color: "#d4a017", kind: "conf" }, yml: { color: "#d4a017", kind: "conf" }, toml: { color: "#d4a017", kind: "conf" },
  env: { color: "#d4a017", kind: "conf" }, json: { color: "#cbcb41", kind: "conf" }, lock: { color: "#d4a017", kind: "conf" },
  // 日志 / 二进制
  log: { color: "#8b949e", kind: "log" }, bin: { color: "#ec4899", kind: "bin" }, so: { color: "#ec4899", kind: "bin" },
  dll: { color: "#ec4899", kind: "bin" }, exe: { color: "#ec4899", kind: "bin" }, deb: { color: "#ec4899", kind: "bin" },
  rpm: { color: "#ec4899", kind: "bin" }, AppImage: { color: "#ec4899", kind: "bin" },
};

// 解析格式化大小（"67.0 KB"）为字节数，用于排序
function parseSize(s: string): number {
  const m = s.trim().match(/^([\d.]+)\s*(B|KB|MB|GB|TB)$/i);
  if (!m) return -1;
  const unit = m[2].toUpperCase();
  const mult = unit === "B" ? 1 : unit === "KB" ? 1024 : unit === "MB" ? 1024 ** 2 : unit === "GB" ? 1024 ** 3 : 1024 ** 4;
  return parseFloat(m[1]) * mult;
}

// 文件条目 → 图标（按扩展名/类型）+ 颜色
function entryVisual(entry: { is_dir: boolean; name: string }): { svg: JSX.Element; color: string } {
  const S = (d: JSX.Element) => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
  );
  if (entry.is_dir) {
    return {
      color: "#4a9eff",
      svg: S(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />),
    };
  }
  const ext = entry.name.includes(".") ? entry.name.split(".").pop()!.toLowerCase() : "";
  const meta = EXT_META[ext];
  const color = meta?.color ?? "var(--text-muted)";
  if (meta?.kind === "archive") {
    return {
      color,
      svg: S(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M10 4v4h4V4" /><path d="M10 12h.01M12 14h.01M10 16h.01M12 18h.01" /></>),
    };
  }
  if (meta?.kind === "image") {
    return {
      color,
      svg: S(<><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></>),
    };
  }
  if (meta?.kind === "log" || meta?.kind === "conf") {
    return {
      color,
      svg: S(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="13" y2="17" /></>),
    };
  }
  return {
    color,
    svg: S(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></>),
  };
}


/** 上传路径历史记录项：记录用户选择过的文件/文件夹完整路径 */
interface UploadHistoryItem {
  path: string;
  label: string;
  isFolder: boolean;
  lastUsed: number;
  useCount: number;
}

interface SftpPanelProps {
  tabId: string;
  height?: number;
  onClose?: () => void;
  /** 所属会话标识（host:port），用于目录书签按主机隔离存储 */
  sessionKey?: string;
}

export default function SftpPanel({ tabId, height = 280, onClose, sessionKey }: SftpPanelProps) {
  const {
    sftpEntries,
    sftpPath,
    sftpTreeNodes,
    sftpStatus,
    sftpLoading,
    sftpAvailable,
    sftpCollapsed,
    collapseSftpDefault,
    toggleSftpCollapsed,
    navigateSftp,
    refreshSftp,
    toggleSftpTreeNode,
    sftpDownload,
    sftpUpload,
    sftpDelete,
    sftpMkDir,
    sftpNewFile,
    sftpRename,
    sftpChmod,
    sftpCopyPath,
    sftpReadClipboard,
    sftpReadText,
    sftpPreviewImage,
    sftpOpenTemp,
    sftpUploadFromPath,
    sftpCheckExtractTools,
    sftpExtractViaSsh,
    sftpCompressViaSsh,
    sftpSearchFiles,
    setSftpTempFileCb,
    sftpUploadConflict,
    resolveSftpUploadConflict,
    sftpReveal,
    sftpLayout,
    sftpViewMode,
    setSftpViewMode,
    uploadPickerEnabled,
    sftpFollowCd,
    setSftpFollowCd,
    tabs,
  } = useAppStore();

  // 当前 tab：用于判断终端连接状态与独立 SFTP 会话（无 shell）的按钮显隐
  const currentTab = tabs.find((t) => t.id === tabId);

  // 右侧布局模式下简化列表：仅展示 文件名 / 大小 / 修改时间
  const isRightLayout = sftpLayout === "right";

  const entries = sftpEntries[tabId] ?? [];
  const path = sftpPath[tabId] ?? "/";
  const treeNodes = sftpTreeNodes[tabId] ?? [];
  const status = sftpStatus[tabId] ?? "SFTP 未连接";
  const loading = sftpLoading[tabId] ?? false;
  const available = sftpAvailable[tabId] ?? false;
  const collapsed = sftpCollapsed[tabId] ?? collapseSftpDefault;

  const [pathInput, setPathInput] = useState(path);
  const [searchText, setSearchText] = useState("");
  const [searchResults, setSearchResults] = useState<SftpSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [showSearchResults, setShowSearchResults] = useState(false);
  const [searchDepth, setSearchDepth] = useState(5);
  const searchAbortRef = useRef(false);
  // --- 远程搜索高级过滤：大小下限 / 修改天数 / 内容关键字 ---
  const [searchMinSize, setSearchMinSize] = useState("");
  const [searchDays, setSearchDays] = useState("");
  const [searchGrep, setSearchGrep] = useState("");
  const [showSearchOpts, setShowSearchOpts] = useState(false);
  const [searchOptsPos, setSearchOptsPos] = useState({ top: 0, left: 0 });
  const searchOptsBtnRef = useRef<HTMLButtonElement>(null);
  const hasSearchOpts = !!(searchMinSize.trim() || (Number(searchDays) > 0) || searchGrep.trim());

  // --- SFTP 目录书签：按主机隔离存储，工具栏下拉一键跳转 ---
  const bookmarkKey = `sftp_bookmarks::${sessionKey ?? tabId}`;
  const [sftpBookmarks, setSftpBookmarks] = useState<string[]>([]);
  const [showBookmarkMenu, setShowBookmarkMenu] = useState(false);
  const [bookmarkPos, setBookmarkPos] = useState({ top: 0, left: 0 });
  const bookmarkBtnRef = useRef<HTMLButtonElement>(null);
  const currentBookmarked = sftpBookmarks.includes(path);

  // 会话切换时加载书签
  useEffect(() => {
    try {
      const raw = localStorage.getItem(bookmarkKey);
      setSftpBookmarks(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      setSftpBookmarks([]);
    }
  }, [bookmarkKey]);

  // 写回 localStorage
  const persistBookmarks = (list: string[]) => {
    setSftpBookmarks(list);
    try { localStorage.setItem(bookmarkKey, JSON.stringify(list)); } catch { /* ignore quota */ }
  };

  // 收藏 / 取消收藏当前目录
  const toggleBookmark = () => {
    if (currentBookmarked) {
      persistBookmarks(sftpBookmarks.filter((p) => p !== path));
    } else {
      persistBookmarks([path, ...sftpBookmarks]);
    }
  };

  // 点击外部关闭书签弹层
  useEffect(() => {
    if (!showBookmarkMenu) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (bookmarkBtnRef.current?.contains(t)) return;
      if (t.closest(".sftp-bookmark-menu")) return;
      setShowBookmarkMenu(false);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [showBookmarkMenu]);

  // --- 常用本地上传路径记忆：按主机隔离存储，上传时直接选择历史路径 ---
  const uploadHistoryKey = `sftp_upload_history::${sessionKey ?? tabId}`;
  const [uploadHistory, setUploadHistory] = useState<UploadHistoryItem[]>([]);

  // 会话切换时加载上传历史
  useEffect(() => {
    try {
      const raw = localStorage.getItem(uploadHistoryKey);
      setUploadHistory(raw ? (JSON.parse(raw) as UploadHistoryItem[]) : []);
    } catch {
      setUploadHistory([]);
    }
  }, [uploadHistoryKey]);

  // 记录上传路径到历史（记录完整路径，去重、排序、限制 5 条）
  const recordUploadHistory = (localPath: string, isFolder: boolean) => {
    const parts = localPath.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length === 0) return;
    const label = parts[parts.length - 1];
    setUploadHistory((prev) => {
      const existing = prev.find((h) => h.path === localPath);
      let updated: UploadHistoryItem[];
      if (existing) {
        updated = prev.map((h) =>
          h.path === localPath
            ? { ...h, lastUsed: Date.now(), useCount: h.useCount + 1, isFolder }
            : h
        );
      } else {
        updated = [
          ...prev,
          { path: localPath, label, isFolder, lastUsed: Date.now(), useCount: 1 },
        ];
      }
      // 按 useCount 降序 + lastUsed 降序排序，取前 5 条
      updated.sort((a, b) => b.useCount - a.useCount || b.lastUsed - a.lastUsed);
      if (updated.length > 5) updated = updated.slice(0, 5);
      try { localStorage.setItem(uploadHistoryKey, JSON.stringify(updated)); } catch { /* ignore quota */ }
      return updated;
    });
  };

  // 删除单条上传历史
  const removeUploadHistory = (localPath: string) => {
    setUploadHistory((prev) => {
      const updated = prev.filter((h) => h.path !== localPath);
      try { localStorage.setItem(uploadHistoryKey, JSON.stringify(updated)); } catch { /* ignore */ }
      return updated;
    });
  };

  // 从历史记录点击：打开该文件/文件夹的父目录，让用户在系统对话框中选择
  const handleQuickUpload = async (item: UploadHistoryItem) => {
    setShowUploadMenu(false);
    setShowUploadPicker(false);
    if (!requireAvailable()) return;
    try {
      // 提取父目录路径
      const parts = item.path.replace(/\\/g, "/").split("/").filter(Boolean);
      let parentDir: string;
      if (parts.length <= 1) {
        // 根目录或盘符根目录
        parentDir = /^[a-zA-Z]:/.test(item.path) ? parts[0] + "\\" : "/";
      } else {
        const parentParts = parts.slice(0, -1);
        parentDir = /^[a-zA-Z]:/.test(item.path) ? parentParts.join("\\") : "/" + parentParts.join("/");
      }
      // 打开系统文件选择对话框，初始目录设为父目录
      const localPath = await invoke<string | null>("sftp_pick_upload", {
        isFolder: false,
        initialDir: parentDir,
      });
      if (!localPath) return;
      const filename = localPath.replace(/\\/g, "/").split("/").pop() || "";
      await uploadWithConflictCheck(localPath, filename, false);
    } catch (e) {
      console.error("Quick upload failed:", e);
    }
  };
  const [selectedRows, setSelectedRows] = useState<number[]>([]);

  // 同步选中数量到 store，供底部状态栏显示
  useEffect(() => {
    useAppStore.setState((s) => ({
      sftpSelectedCounts: { ...s.sftpSelectedCounts, [tabId]: selectedRows.length },
    }));
    return () => {
      useAppStore.setState((s) => {
        const rest = { ...s.sftpSelectedCounts };
        delete rest[tabId];
        return { sftpSelectedCounts: rest };
      });
    };
  }, [selectedRows, tabId]);
  const [treeWidth, setTreeWidth] = useState(160);
  const [showUploadMenu, setShowUploadMenu] = useState(false);
  const [uploadMenuPos, setUploadMenuPos] = useState({ top: 0, left: 0 });
  const [showUploadPicker, setShowUploadPicker] = useState(false);
  const uploadBtnRef = useRef<HTMLButtonElement>(null);
  const uploadDropdownRef = useRef<HTMLDivElement>(null);

  // --- 排序状态：名称/大小/修改时间 + 升降序 ---
  const [sortKey, setSortKey] = useState<"name" | "size" | "mtime">("name");
  const [sortAsc, setSortAsc] = useState(true);

  // --- 工具栏"更多"菜单：收纳低频操作（排序 / 复制路径 / 粘贴并跳转） ---
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [moreMenuPos, setMoreMenuPos] = useState({ top: 0, left: 0 });
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  // 点击外部关闭"更多"菜单
  useEffect(() => {
    if (!showMoreMenu) return;
    const handler = (e: MouseEvent) => {
      if (!moreBtnRef.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest(".sftp-more-menu")) {
        setShowMoreMenu(false);
      }
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [showMoreMenu]);

  // 点击外部关闭搜索过滤弹层（弹层本身与触发按钮内部点击除外）
  useEffect(() => {
    if (!showSearchOpts) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (searchOptsBtnRef.current?.contains(t)) return;
      if (t.closest(".sftp-search-opts")) return;
      setShowSearchOpts(false);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [showSearchOpts]);

  // --- 路径面包屑：路径拆段，可点击逐级跳转 ---
  const [editingPath, setEditingPath] = useState(false);
// 路径输入框自动补全：根据已输入路径的父目录实时列出子目录
const [autocompleteItems, setAutocompleteItems] = useState<{ name: string; fullPath: string }[]>([]);
const [autocompleteIndex, setAutocompleteIndex] = useState(-1);
const autocompleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
const autocompleteReqIdRef = useRef(0);
  const autocompleteListRef = useRef<HTMLDivElement>(null);
  const autocompleteActiveRef = useRef<HTMLDivElement>(null);

  // 上下键切换选中项时，自动滚动下拉列表使选中项可见
  useEffect(() => {
    if (autocompleteIndex < 0) return;
    const el = autocompleteActiveRef.current;
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [autocompleteIndex]);

  const pathCrumbs = useMemo(() => {
    const parts = path.split("/").filter(Boolean);
    const crumbs: { name: string; path: string }[] = [{ name: "/", path: "/" }];
    let acc = "";
    for (const p of parts) {
      acc += "/" + p;
      crumbs.push({ name: p, path: acc });
    }
    return crumbs;
  }, [path]);

  // 面包屑自适应折叠：宽度不足时把中间层级收进 ⋯（始终保留根 / 与当前目录），点击 ⋯ 下拉跳转
  const crumbScrollRef = useRef<HTMLSpanElement>(null);
  const crumbMeasureRef = useRef<HTMLSpanElement>(null);
  const crumbMenuRef = useRef<HTMLDivElement>(null);
  const [crumbHidden, setCrumbHidden] = useState(0);
  const [crumbMenuOpen, setCrumbMenuOpen] = useState(false);
  const [crumbCopied, setCrumbCopied] = useState(false);
  useEffect(() => { setCrumbMenuOpen(false); setCrumbCopied(false); }, [path]);
  const recalcCrumbs = useCallback(() => {
    const meas = crumbMeasureRef.current;
    const row = crumbScrollRef.current;
    if (!meas || !row) return;
    const widths = Array.from(meas.children).map((k) => (k as HTMLElement).getBoundingClientRect().width);
    if (widths.length < 3) { setCrumbHidden(0); return; }
    const avail = row.clientWidth;
    const CHIP = 30; // ⋯ 按钮宽度预算
    if (widths.reduce((a, b) => a + b, 0) <= avail) { setCrumbHidden(0); return; }
    // 从右往左连续保留（贴近资源管理器：折叠的是靠前层级），放不下即断
    const last = widths.length - 1;
    let used = widths[0] + widths[last] + CHIP;
    let shown = 0;
    for (let i = last - 1; i >= 1; i--) {
      if (used + widths[i] <= avail) { used += widths[i]; shown++; } else break;
    }
    setCrumbHidden(last - 1 - shown);
  }, []);
  useLayoutEffect(() => { recalcCrumbs(); }, [path, recalcCrumbs]);
  useEffect(() => {
    const row = crumbScrollRef.current;
    if (!row) return;
    const ro = new ResizeObserver(() => recalcCrumbs());
    ro.observe(row);
    return () => ro.disconnect();
  }, [recalcCrumbs]);
  useEffect(() => {
    if (!crumbMenuOpen) return;
    const h = (e: MouseEvent) => {
      if (!crumbMenuRef.current?.contains(e.target as Node)) setCrumbMenuOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [crumbMenuOpen]);

  // Close upload menu on click outside
  useEffect(() => {
    if (!showUploadMenu) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!uploadBtnRef.current?.contains(target) &&
          !uploadDropdownRef.current?.contains(target)) {
        setShowUploadMenu(false);
      }
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [showUploadMenu]);

  // Tree resize handler
  const handleTreeResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = treeWidth;
    const onMouseMove = (ev: MouseEvent) => {
      const newWidth = Math.max(80, Math.min(400, startWidth + ev.clientX - startX));
      setTreeWidth(newWidth);
    };
    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  };

  // Context menu: use fixed positioning with viewport coordinates
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target: SftpEntry | null;
    targetIndex: number;
  }>({ x: 0, y: 0, target: null, targetIndex: -1 });
  const [showContextMenu, setShowContextMenu] = useState(false);

  // Chmod dialog state
  const [chmodTarget, setChmodTarget] = useState<SftpEntry | null>(null);
  const [chmodValue, setChmodValue] = useState("755");

  // Delete confirmation dialog state
  const [deleteConfirm, setDeleteConfirm] = useState<{
    message: string;
    onConfirm: () => void;
  } | null>(null);

  // 冲突确认对话框状态（上传、重命名共用）
  const [uploadConflict, setUploadConflict] = useState<{
    filename: string;
    localPath: string;
    remotePath: string;
    message: string;
    onConfirm: () => void;
    onCancel: () => void;
  } | null>(null);

  // 提示对话框状态（替代 alert）
  const [alertInfo, setAlertInfo] = useState<{
    message: string;
    detail?: string;
  } | null>(null);

// 压缩对话框状态（替代 window.prompt）
const [compressDialog, setCompressDialog] = useState<{
items: SftpEntry[];
defaultName: string;
} | null>(null);
const [compressName, setCompressName] = useState("");

// 解压对话框状态（让用户选择解压位置）
const [extractDialog, setExtractDialog] = useState<{
entry: SftpEntry;
destDir: string;
} | null>(null);
const [extractDestDir, setExtractDestDir] = useState("");

// 压缩/解压进行中状态
const [archiveProcessing, setArchiveProcessing] = useState<string>("");



  // External edit watcher state
  const extEditRef = useRef<{
    localPath: string;
    remotePath: string;
    lastMtime: number;
  } | null>(null);

  const startEditWatcher = async (localPath: string, remotePath: string) => {
    try {
      const mtime = await invoke<number>("file_mtime", { path: localPath });
      extEditRef.current = { localPath, remotePath, lastMtime: mtime };
    } catch {
      extEditRef.current = { localPath, remotePath, lastMtime: Date.now() };
    }
  };

  // Pending rename after new file/folder creation (triggers via useEffect with fresh entries)
  const [pendingRename, setPendingRename] = useState<{
    path: string;
    name: string;
  } | null>(null);

  // Inline rename state
  const [renamingIndex, setRenamingIndex] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  // 重命名时选区范围：[start, end)，用于只选中文件名部分（不含后缀）
  const renameSelectionRef = useRef<{ start: number; end: number } | null>(null);

  const fileAreaRef = useRef<HTMLDivElement>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPathInput(path);
  }, [path]);

  // Auto-navigate on mount
  useEffect(() => {
    if (available && entries.length === 0 && !loading) {
      navigateSftp(tabId, path);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available]);

  // Close context menu on click anywhere
  useEffect(() => {
    const handler = () => setShowContextMenu(false);
    if (showContextMenu) {
      window.addEventListener("click", handler);
      return () => window.removeEventListener("click", handler);
    }
  }, [showContextMenu]);

  // 未连接时的统一提示：断线重连期间命令只会入队不会执行，
  // 不加拦截会让用户感觉"点了菜单没反应"（即 perceived 卡住）
  const requireAvailable = () => {
    if (available) return true;
    setAlertInfo({
      message: "SFTP 未连接",
      detail: "连接已断开或正在重连，请等待顶部提示条消失（重连成功）后再操作。",
    });
    return false;
  };

  const handleNavigate = (target: string) => {
    if (target === "..") {
      const parts = path.split("/").filter(Boolean);
      parts.pop();
      navigateSftp(tabId, "/" + parts.join("/"));
    } else {
      navigateSftp(tabId, target);
    }
    setSelectedRows([]);
  };

  const handlePathSubmit = () => {
    navigateSftp(tabId, pathInput);
  };

  // --- 路径输入框自动补全 ---
  // 解析输入路径的父目录和当前输入片段，调用后端获取子目录列表进行补全
  const fetchAutocomplete = useCallback((input: string) => {
    // 取消上一个防抖定时器
    if (autocompleteTimerRef.current) {
      clearTimeout(autocompleteTimerRef.current);
    }
    // 清空建议
    setAutocompleteItems([]);
    setAutocompleteIndex(-1);

    if (!available || !input.trim()) return;

    autocompleteTimerRef.current = setTimeout(async () => {
      // 解析父目录：取到最后一个 / 之前的部分
      const lastSlash = input.lastIndexOf("/");
      const dirToList = lastSlash >= 0 ? input.substring(0, lastSlash) || "/" : "/";
      const typedPart = lastSlash >= 0 ? input.substring(lastSlash + 1) : input;

      const reqId = ++autocompleteReqIdRef.current;
      try {
        const dirs = await invoke<[string, string][]>("sftp_autocomplete_dir", {
          tabId,
          path: dirToList,
        });
        // 防止过期请求覆盖新结果
        if (reqId !== autocompleteReqIdRef.current) return;
        // 过滤匹配已输入片段的子目录（不区分大小写前缀匹配）
        const filtered = dirs
          .filter(([name]) => name.toLowerCase().startsWith(typedPart.toLowerCase()))
          .map(([name, fullPath]) => ({ name, fullPath }));
        setAutocompleteItems(filtered);
        setAutocompleteIndex(filtered.length > 0 ? 0 : -1);
      } catch {
        if (reqId !== autocompleteReqIdRef.current) return;
        setAutocompleteItems([]);
        setAutocompleteIndex(-1);
      }
    }, 200);
  }, [tabId, available]);

  // 选中某个建议项：补全路径并保持输入模式
  const selectAutocomplete = useCallback((item: { name: string; fullPath: string }) => {
    setPathInput(item.fullPath);
    setAutocompleteItems([]);
    setAutocompleteIndex(-1);
  }, []);

  // 关闭自动补全建议
  const closeAutocomplete = useCallback(() => {
    setAutocompleteItems([]);
    setAutocompleteIndex(-1);
  }, []);

  // FTP → 终端：向 shell 发送 cd 命令切到 SFTP 当前目录（手动触发，不影响 sftpFollowCd 自动跟随；
  // 发送后 OSC7 上报路径与当前 SFTP 路径相同，store 中"路径变化才跟随"的判断保证不会反向重复刷新）
  // 路径仅含安全字符时直接裸写（cd /var/www/html），含空格/引号等特殊字符才用单引号包裹转义
  const SAFE_PATH_RE = /^[A-Za-z0-9_\-./@%+=:,~]+$/;
  const handleShellGoto = () => {
    const arg = SAFE_PATH_RE.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
    const cmd = `cd ${arg}\n`;
    const bytes = new TextEncoder().encode(cmd);
    const b64 = btoa(String.fromCharCode(...bytes));
    invoke("send_input", { tabId, data: b64 }).catch((e) => {
      console.error("send_input failed:", e);
    });
  };

  const handleRowClick = (e: React.MouseEvent, index: number) => {
    if (e.ctrlKey) {
      setSelectedRows((prev) =>
        prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index]
      );
    } else if (e.shiftKey && selectedRows.length > 0) {
      const last = selectedRows[selectedRows.length - 1];
      const range = Array.from(
        { length: Math.abs(index - last) + 1 },
        (_, i) => Math.min(last, index) + i
      );
      setSelectedRows(range);
    } else {
      setSelectedRows([index]);
    }
  };

  const handleRowDoubleClick = (entry: SftpEntry) => {
    if (entry.is_dir) {
      handleNavigate(entry.full_path);
    } else {
      // Double-click a file: open in internal viewer instead of downloading
      handleView(entry);
    }
  };

  const handleContextMenu = (e: React.MouseEvent, entry: SftpEntry | null) => {
    e.preventDefault();
    const MENU_W = 180;
    const ITEM_H = 36;
    const DIVIDER_H = 10;
    // Count visible items to compute dynamic height.
    // Note: 下载, 重命名, 权限, 复制路径, 删除 are ALWAYS rendered (just
    // disabled via ctx-disabled when no target), so they must always be counted.
    const hasTarget = !!entry;
    const isFile = hasTarget && !entry!.is_dir;
    const isArchive = isFile && isArchiveFile(entry!.name);
    let itemCount = 0;
    let dividerCount = 0;
    itemCount++; // 下载 — always visible (disabled when no target)
    itemCount += 3; // 上传文件, 上传文件夹, 粘贴上传
    if (hasTarget && isFile && !isMultiSelect) {
      dividerCount++; // divider before 查看
      itemCount += 4; // 查看, 编辑, 外部程序查看, 外部程序编辑
      if (isArchive) itemCount++; // 解压到...
    }
    if (hasTarget && !isMultiSelect) itemCount++; // 压缩
    if (isMultiSelect) itemCount++; // 压缩 (N项)
    dividerCount++; // divider before 重命名 — always shown
    itemCount += 4; // 重命名, 权限, 复制路径, 删除 — always visible (disabled when no target)
    dividerCount++; // divider before 新建文件夹 — always shown
    itemCount += 3; // 新建文件夹, 新建文件, 刷新
    if (currentTab?.kind !== "sftp") itemCount++; // 终端跳到当前目录（独立 SFTP 会话无 shell 不渲染）
    const MENU_H = itemCount * ITEM_H + dividerCount * DIVIDER_H + 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x = e.clientX;
    let y = e.clientY;
    if (x + MENU_W > vw) x = vw - MENU_W - 4;
    const spaceBelow = vh - y - 4;
    const spaceAbove = y - 4;
    if (MENU_H > spaceBelow) {
      if (MENU_H <= spaceAbove) {
        y = y - MENU_H;
      } else {
        y = spaceAbove >= spaceBelow ? Math.max(4, y - MENU_H) : Math.max(4, vh - MENU_H - 4);
      }
    }
    if (x < 0) x = 4;
    setContextMenu({ x, y, target: entry, targetIndex: entry ? entries.findIndex(e => e.full_path === entry.full_path) : -1 });
    setShowContextMenu(true);
  };

  const handleDelete = (entry: SftpEntry) => {
    setDeleteConfirm({
      message: `确定删除 "${entry.name}"?`,
      onConfirm: async () => {
        // 立即关闭确认弹框，避免删除期间弹框卡住
        setDeleteConfirm(null);
        // 断线时命令只会入队不会执行，明确提示而不是静默无反应
        if (!requireAvailable()) return;
        // 删除大目录/大文件可能耗时较长，显示进行中遮罩
        setArchiveProcessing(`正在删除「${entry.name}」...`);
        try {
          await sftpDelete(tabId, entry.full_path);
        } catch (e) {
          console.error("删除失败:", e);
          setAlertInfo({
            message: `无法删除「${entry.name}」`,
            detail: String(e),
          });
        } finally {
          setArchiveProcessing("");
        }
      },
    });
  };

  const handleBatchDelete = () => {
    const selected = selectedRows
      .map((i) => entries[i])
      .filter(Boolean);
    if (selected.length === 0) return;
    setDeleteConfirm({
      message: `确定删除选中的 ${selected.length} 个文件/文件夹?`,
      onConfirm: async () => {
        // 立即关闭确认弹框
        setDeleteConfirm(null);
        if (!requireAvailable()) return;
        setArchiveProcessing(`正在删除 ${selected.length} 个项目...`);
        const errors: string[] = [];
        const failedNames: string[] = [];
        try {
          for (const entry of selected) {
            try {
              await sftpDelete(tabId, entry.full_path);
            } catch (e) {
              errors.push(`${entry.name}: ${e}`);
              failedNames.push(entry.name);
            }
          }
          setSelectedRows([]);
          if (errors.length > 0) {
            setAlertInfo({
              message: failedNames.length === 1
                ? `无法删除「${failedNames[0]}」`
                : `${failedNames.length} 个项目删除失败`,
              detail: errors.join("\n"),
            });
          }
        } finally {
          setArchiveProcessing("");
        }
      },
    });
  };

  // Keyboard: Delete key triggers deletion with confirmation; F2 triggers rename
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Delete") {
      if (selectedRows.length > 1) {
        handleBatchDelete();
      } else if (selectedRows.length === 1) {
        const entry = entries[selectedRows[0]];
        if (entry) handleDelete(entry);
      }
    } else if (e.key === "F2") {
      e.preventDefault();
      if (selectedRows.length === 1) {
        const entry = entries[selectedRows[0]];
        if (entry) {
          handleRename(entry, selectedRows[0]);
        }
      }
    }
  };

  // Auto-focus file list when SFTP becomes available
  useEffect(() => {
    if (available) {
      fileListRef.current?.focus();
    }
  }, [available]);

  // When entries update after create, find new entry and start rename
  useEffect(() => {
    if (!pendingRename) return;
    const idx = entries.findIndex((e) => e.full_path === pendingRename.path);
    if (idx >= 0) {
      setSelectedRows([idx]);
      setRenamingIndex(idx);
      setRenameValue(pendingRename.name);
      setPendingRename(null);
    }
  }, [entries, pendingRename]);

  const handleBatchDownload = () => {
    if (!requireAvailable()) return;
    const selected = selectedRows
      .map((i) => entries[i])
      .filter(Boolean);
    if (selected.length === 0 && contextMenu.target) {
      sftpDownload(tabId, contextMenu.target.full_path);
      return;
    }
    selected.forEach((entry) => sftpDownload(tabId, entry.full_path));
  };

  // --- Upload with conflict check — shared by all upload methods ---
  // 只有同类型同名才视为冲突，跨类型同名直接阻止（文件和文件夹不能同名）
  const uploadWithConflictCheck = async (localPath: string, filename: string, isFolder?: boolean) => {
    const remotePath = `${path.replace(/\/$/, "")}/${filename}`;
    // 直接从 store 获取最新的文件列表，避免竞态条件
    const currentEntries = useAppStore.getState().sftpEntries[tabId] ?? [];
    const existing = currentEntries.find(e => e.name === filename);

    if (existing) {
      const sameType = isFolder !== undefined && existing.is_dir === isFolder;

      if (!sameType) {
        // 跨类型同名：不允许操作，给用户明确提示
        const existingTypeStr = existing.is_dir ? "文件夹" : "文件";
        const uploadTypeStr = isFolder ? "文件夹" : "文件";
        setAlertInfo({
          message: `无法上传：${existingTypeStr} "${filename}" 已存在。`,
          detail: `${uploadTypeStr}与${existingTypeStr}不能同名。`,
        });
        return;
      }

      // 同类型同名：检查是否为续传候选
      const candidateKey = `${tabId}:${filename}`;
      const resumeCandidates = useAppStore.getState().resumeCandidates;
      if (resumeCandidates[candidateKey]) {
        // 续传：跳过提示，清除候选标记，后端自动续传
        useAppStore.setState((s) => {
          const rest = { ...s.resumeCandidates };
          delete rest[candidateKey];
          return { resumeCandidates: rest };
        });
        await sftpUploadFromPath(tabId, localPath, remotePath);
        recordUploadHistory(localPath, !!isFolder);
        await refreshSftp(tabId);
        return;
      }

      // 非续传：弹出确认对话框
      const existingTypeStr = existing.is_dir ? "文件夹" : "文件";
      const message = `${existingTypeStr} "${filename}" 已存在于此目录。是否覆盖？`;
      return new Promise<void>((resolve) => {
        setUploadConflict({
          filename,
          localPath,
          remotePath,
          message,
          onConfirm: async () => {
            await sftpDelete(tabId, existing.full_path);
            await sftpUploadFromPath(tabId, localPath, remotePath);
            recordUploadHistory(localPath, !!isFolder);
            await refreshSftp(tabId);
            setUploadConflict(null);
            resolve();
          },
          onCancel: () => {
            setUploadConflict(null);
            resolve();
          },
        });
      });
    }
    await sftpUploadFromPath(tabId, localPath, remotePath);
    recordUploadHistory(localPath, !!isFolder);
    await refreshSftp(tabId);
  };

  // --- Upload button handler — picks file then checks conflict ---
  const handleUpload = async (isFolder: boolean) => {
    if (!requireAvailable()) return;
    // 如果启用了上传选择弹框，则弹出选择对话框
    if (uploadPickerEnabled) {
      setShowUploadMenu(false);
      setShowUploadPicker(true);
      return;
    }
    try {
      const localPath = await invoke<string | null>("sftp_pick_upload", { isFolder, initialDir: null });
      if (!localPath) return;
      const filename = localPath.replace(/\\/g, "/").split("/").pop() || "";
      await uploadWithConflictCheck(localPath, filename, isFolder);
    } catch (e) {
      console.error("Upload failed:", e);
    }
  };

  // 弹框中选择"浏览系统文件"后的处理：直接调用系统文件选择
  const handlePickerSystemPick = async (isFolder: boolean) => {
    setShowUploadPicker(false);
    if (!requireAvailable()) return;
    try {
      const localPath = await invoke<string | null>("sftp_pick_upload", { isFolder, initialDir: null });
      if (!localPath) return;
      const filename = localPath.replace(/\\/g, "/").split("/").pop() || "";
      await uploadWithConflictCheck(localPath, filename, isFolder);
    } catch (e) {
      console.error("Upload failed:", e);
    }
  };

  // --- Built-in text viewer/editor ---
  // --- Paste upload: read clipboard for file paths and upload ---
  const handlePasteUpload = async () => {
    if (!requireAvailable()) return;
    try {
      const clipText = await sftpReadClipboard();
      if (clipText) {
        const filePaths = clipText.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
        for (const fp of filePaths) {
          const filename = fp.replace(/^.*[/\\]/, '');
          const isDir = await invoke<boolean>("sftp_path_is_dir", { localPath: fp });
          await uploadWithConflictCheck(fp, filename, isDir);
        }
      }
    } catch (e) {
      console.error("Paste upload failed:", e);
    }
  };

  // --- Archive detection ---
  const archiveExts = [".zip", ".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tar.xz", ".txz", ".tar"];
  const isArchiveFile = (name: string) => {
    const lower = name.toLowerCase();
    return archiveExts.some((ext) => lower.endsWith(ext));
  };

  // --- Archive extract handler: show dialog for custom destination ---
  const handleExtractArchive = (entry: SftpEntry) => {
    setShowContextMenu(false);
    const defaultDest = path.replace(/\/+$/, "") + "/" + entry.name.replace(/\.(tar(\.(gz|bz2|xz))?|tgz|tbz|txz|zip)$/i, "");
    setExtractDestDir(defaultDest);
    setExtractDialog({ entry, destDir: defaultDest });
  };

  const doExtract = async (destDir: string) => {
    if (!extractDialog) return;
    const { entry } = extractDialog;
    setExtractDialog(null);

    // Check if destination already exists
    const destName = entry.name.replace(/\.(tar(\.(gz|bz2|xz))?|tgz|tbz|txz|zip)$/i, "");
    const destPath = destDir.replace(/\/$/, "") || "/";
    const existingEntry = entries.find(e => e.name === destName && e.is_dir);
    if (existingEntry) {
      setUploadConflict({
        filename: destName,
        localPath: "",
        remotePath: destDir,
        message: `解压目标目录「${destName}」已存在，是否覆盖？`,
        onConfirm: () => { setUploadConflict(null); performExtract(entry, destDir); },
        onCancel: () => { setUploadConflict(null); },
      });
      return;
    }
    performExtract(entry, destDir);
  };

  const performExtract = async (entry: SftpEntry, destDir: string) => {
    if (!requireAvailable()) return;
    setArchiveProcessing(`正在解压「${entry.name}」...`);
    try {
      const tools = await sftpCheckExtractTools(tabId);
      const lower = entry.name.toLowerCase();
      let extracted = false;

      if (tools.includes("unzip") && lower.endsWith(".zip")) {
        await sftpExtractViaSsh(tabId, entry.full_path, destDir, "unzip");
        extracted = true;
      } else if (tools.includes("tar") && archiveExts.some(e => lower.endsWith(e) && e !== ".zip")) {
        await sftpExtractViaSsh(tabId, entry.full_path, destDir, "tar");
        extracted = true;
      } else if (tools.includes("python3") || tools.includes("python")) {
        const pyTool = tools.includes("python3") ? "python3" : "python";
        await sftpExtractViaSsh(tabId, entry.full_path, destDir, pyTool);
        extracted = true;
      }

      if (!extracted) {
        setAlertInfo({
          message: "服务端未安装解压工具",
          detail: "请在服务器上安装 unzip / tar / python3 等解压工具后重试。",
        });
      } else {
        refreshSftp(tabId);
      }
    } catch (e) {
      console.error("Extract failed:", e);
      setAlertInfo({ message: "解压失败", detail: String(e) });
    } finally {
      setArchiveProcessing("");
    }
  };

  // --- Compress selected handler ---
  const handleCompressSelected = (items?: SftpEntry[]) => {
    setShowContextMenu(false);
    const selected = items ?? selectedRows
      .map((i) => entries[i])
      .filter(Boolean);
    if (selected.length === 0) return;

    const defaultName = selected.length === 1
      ? selected[0].name + ".zip"
      : "archive.zip";
    setCompressName(defaultName);
    setCompressDialog({ items: selected, defaultName });
  };

const doCompress = async (archiveName: string) => {
if (!compressDialog) return;
const { items } = compressDialog;
setCompressDialog(null);

// Check if archive already exists
const existingArchive = entries.find(e => e.name === archiveName);
if (existingArchive) {
setUploadConflict({
filename: archiveName,
localPath: "",
remotePath: path + "/" + archiveName,
message: `文件「${archiveName}」已存在，是否覆盖？`,
onConfirm: () => { setUploadConflict(null); performCompress(items, archiveName); },
onCancel: () => { setUploadConflict(null); },
});
return;
}
performCompress(items, archiveName);
};

const performCompress = async (items: SftpEntry[], archiveName: string) => {
if (!requireAvailable()) return;
setArchiveProcessing(`正在压缩「${archiveName}」...`);
try {
const tools = await sftpCheckExtractTools(tabId);
const lower = archiveName.toLowerCase();
const needZip = lower.endsWith(".zip");
const needTar = lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar");
if (needZip && !tools.includes("zip") && !tools.includes("python3") && !tools.includes("python")) {
setAlertInfo({ message: "压缩失败", detail: "服务端未安装 zip 命令" });
return;
}
if (needTar && !tools.includes("tar")) {
setAlertInfo({ message: "压缩失败", detail: "服务端未安装 tar 命令" });
return;
}
const sourcePaths = items.map((e) => e.full_path);
await sftpCompressViaSsh(tabId, sourcePaths, archiveName);
refreshSftp(tabId);
} catch (e) {
console.error("Compress failed:", e);
setAlertInfo({ message: "压缩失败", detail: String(e) });
} finally {
setArchiveProcessing("");
}
};

  // --- Drag and drop upload via Tauri native events ---
  const [isDragOver, setIsDragOver] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // Tauri drag events are window-global with physical-pixel positions; only
  // handle drops that land inside this panel so drops on the terminal (which
  // uploads to the terminal's cwd) are not uploaded here as well.
  const isOverPanel = (pos?: { x: number; y: number }) => {
    const el = panelRef.current;
    if (!el || !pos) return false;
    const rect = el.getBoundingClientRect();
    const x = pos.x / window.devicePixelRatio;
    const y = pos.y / window.devicePixelRatio;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  };

  useEffect(() => {
    let unlistenCancelled = false;
    let unlistenDrop: UnlistenFn | undefined;
    let unlistenOver: UnlistenFn | undefined;
    let unlistenLeave: UnlistenFn | undefined;

    const setup = async () => {
      const { listen } = await import("@tauri-apps/api/event");
      unlistenDrop = await listen<{ paths: string[]; position: { x: number; y: number } }>("tauri://drag-drop", async (e) => {
        setIsDragOver(false);
        if (!e.payload?.paths) return;
        if (!isOverPanel(e.payload.position)) return;
        for (const fp of e.payload.paths) {
          const filename = fp.replace(/^.*[/\\]/, '');
          const isDir = await invoke<boolean>("sftp_path_is_dir", { localPath: fp });
          await uploadWithConflictCheck(fp, filename, isDir);
        }
      });
      unlistenOver = await listen<{ position: { x: number; y: number } }>("tauri://drag-over", (e) => {
        setIsDragOver(isOverPanel(e.payload?.position));
      });
      unlistenLeave = await listen("tauri://drag-leave", () => setIsDragOver(false));
    };
    setup().then(() => {
      // setup 是 async（含动态 import）：若组件在监听注册完成前已卸载，cleanup 已空跑过，这里补删
      if (unlistenCancelled) { unlistenDrop?.(); unlistenOver?.(); unlistenLeave?.(); }
    });

    return () => {
      unlistenCancelled = true;
      unlistenDrop?.();
      unlistenOver?.();
      unlistenLeave?.();
    };
  }, [tabId, path, sftpUploadFromPath]);

  // Sync pending external edit changes before viewing/reading the file
  const syncExtEditForPath = async (remotePath: string) => {
    const ref = extEditRef.current;
    if (!ref || ref.remotePath !== remotePath) return;
    try {
      const mtime = await invoke<number>("file_mtime", { path: ref.localPath });
      if (mtime > ref.lastMtime) {
        ref.lastMtime = mtime;
        await sftpUploadFromPath(tabId, ref.localPath, ref.remotePath, true);
      }
    } catch {}
  };

  // 文件分类：决定"查看"行为——图片走预览、已知二进制拒绝、其余按文本打开
  const classifyFile = (name: string): "image" | "binary" | "text" => {
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "avif"]);
    const BINARY_EXTS = new Set([
      // 可执行/库/对象
      "exe", "dll", "so", "dylib", "bin", "o", "a", "lib", "obj", "class", "jar", "war", "pyc", "pyo", "wasm",
      // 压缩包
      "zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "iso", "deb", "rpm",
      // 音视频
      "mp3", "wav", "flac", "ogg", "m4a", "mp4", "mkv", "avi", "mov", "flv", "webm", "wmv",
      // 文档/字体/数据库/镜像等
      "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "ttf", "otf", "woff", "woff2", "eot",
      "db", "sqlite", "sqlite3", "pcap", "pcapng", "img", "qcow2", "vmdk",
    ]);
    if (IMAGE_EXTS.has(ext)) return "image";
    if (BINARY_EXTS.has(ext)) return "binary";
    // 无扩展名或未识别扩展名按文本处理（README、Dockerfile、 Makefile 等常见）
    return "text";
  };

  const handleView = async (entry: SftpEntry) => {
    if (!requireAvailable()) return;
    const kind = classifyFile(entry.name);
    // 图片走专用预览（base64 内嵌显示）
    if (kind === "image") {
      sftpPreviewImage(tabId, entry.full_path);
      return;
    }
    // 已知二进制文件禁止以文本方式打开（会显示乱码）
    if (kind === "binary") {
      setAlertInfo({
        message: "不支持预览该文件",
        detail: `「${entry.name}」是二进制文件，请下载后使用本地程序查看。`,
      });
      return;
    }
    await syncExtEditForPath(entry.full_path);
    sftpReadText(tabId, entry.full_path, false);
  };
  const handleEdit = (entry: SftpEntry) => {
    if (!requireAvailable()) return;
    // 仅文本文件支持内置编辑；图片/二进制给出提示
    if (classifyFile(entry.name) !== "text") {
      setAlertInfo({
        message: "不支持编辑该文件",
        detail: `「${entry.name}」不是文本文件，无法使用内置编辑器修改。`,
      });
      return;
    }
    sftpReadText(tabId, entry.full_path, true);
  };



  // --- External open/edit via system "open with" dialog ---
  const handleOpenExternal = async (entry: SftpEntry) => {
    if (!requireAvailable()) return;
    await syncExtEditForPath(entry.full_path);
    sftpOpenTemp(tabId, entry.full_path, false);
    pendingExtAction.current = { entry, edit: false };
  };
  const handleEditExternal = (entry: SftpEntry) => {
    if (!requireAvailable()) return;
    sftpOpenTemp(tabId, entry.full_path, true);
    pendingExtAction.current = { entry, edit: true };
  };

  const pendingExtAction = useRef<{ entry: SftpEntry; edit: boolean } | null>(null);

  // Register callbacks for SFTP events
  useEffect(() => {
    setSftpTempFileCb(async (localPath, remotePath, edit) => {
      const action = pendingExtAction.current;

      if (action) {
        try {
          await invoke("open_with_system_dialog", { filePath: localPath });
        } catch (e) {
          // Fallback: try shellOpen if the system dialog fails
          try {
            await shellOpen(localPath);
          } catch (e2) {
            alert(`无法打开: ${e}`);
          }
        }
        if (action.edit) {
          startEditWatcher(localPath, remotePath);
        }
        pendingExtAction.current = null;
        return;
      }

      try {
        await shellOpen(localPath);
      } catch (e) {
        console.error("shellOpen failed:", e);
      }
      if (edit) {
        startEditWatcher(localPath, remotePath);
      }
    });
    return () => {
      setSftpTempFileCb(null);
    };
  }, [setSftpTempFileCb]);

  // Clean up external edit temp file on unmount
  useEffect(() => {
    return () => {
      const ref = extEditRef.current;
      if (ref) {
        invoke("sftp_remove_temp", { path: ref.localPath }).catch(() => {});
      }
    };
  }, []);

  // Poll for external file changes and re-upload when modified
  useEffect(() => {
    const interval = setInterval(async () => {
      const ref = extEditRef.current;
      if (!ref) return;
      try {
        const mtime = await invoke<number>("file_mtime", { path: ref.localPath });
        if (mtime > ref.lastMtime) {
          ref.lastMtime = mtime;
          await sftpUploadFromPath(tabId, ref.localPath, ref.remotePath, true);
          // Refresh the current directory so the user sees updated file sizes
          refreshSftp(tabId);
        }
      } catch {}
    }, 2000);
    return () => clearInterval(interval);
  }, [tabId, sftpUploadFromPath, refreshSftp]);

  const handleRename = (entry: SftpEntry, index: number) => {
    setRenamingIndex(index);
    setRenameValue(entry.name);
    // 对文件（非目录）：如果有后缀，默认只选中文件名部分（不含后缀）
    if (!entry.is_dir) {
      const lastDot = entry.name.lastIndexOf(".");
      if (lastDot > 0) {
        renameSelectionRef.current = { start: 0, end: lastDot };
      } else {
        renameSelectionRef.current = null; // 全选
      }
    } else {
      renameSelectionRef.current = null; // 目录全选
    }
  };

  // 当重命名输入框出现时，设置选区（只选中文件名部分或全选）
  useEffect(() => {
    if (renamingIndex === null) return;
    const input = renameInputRef.current;
    if (!input) return;
    requestAnimationFrame(() => {
      input.focus();
      const sel = renameSelectionRef.current;
      if (sel) {
        input.setSelectionRange(sel.start, sel.end);
      } else {
        input.select();
      }
    });
  }, [renamingIndex]);

  const handleRenameSubmit = (entry: SftpEntry) => {
    const newName = renameValue.trim();
    if (newName && newName !== entry.name) {
      // 断线时命令只会入队不会执行，明确提示而不是静默无反应
      if (!requireAvailable()) {
        setRenamingIndex(null);
        return;
      }
      const parentPath = entry.full_path.substring(0, entry.full_path.lastIndexOf("/"));
      const newPath = `${parentPath}/${newName}`;
      // 直接从 store 获取最新的文件列表，避免竞态条件
      const currentEntries = useAppStore.getState().sftpEntries[tabId] ?? [];
      // 检查同名冲突（排除自身）
      const existing = currentEntries.find(e => e.name === newName && e.full_path !== entry.full_path);

      if (existing) {
        // 跨类型同名：不允许操作
        if (existing.is_dir !== entry.is_dir) {
          const existingTypeStr = existing.is_dir ? "文件夹" : "文件";
          const sourceTypeStr = entry.is_dir ? "文件夹" : "文件";
          setAlertInfo({
            message: `无法重命名：${existingTypeStr} "${newName}" 已存在。`,
            detail: `${sourceTypeStr}与${existingTypeStr}不能同名。`,
          });
          setRenamingIndex(null);
          return;
        }

        // 同类型同名：弹出确认对话框
        const existingTypeStr = existing.is_dir ? "文件夹" : "文件";
        const message = `${existingTypeStr} "${newName}" 已存在于此目录。是否覆盖？`;
        setUploadConflict({
          filename: newName,
          localPath: "",
          remotePath: newPath,
          message,
          onConfirm: async () => {
            await sftpDelete(tabId, existing.full_path);
            sftpRename(tabId, entry.full_path, newPath);
            setUploadConflict(null);
            setRenamingIndex(null);
          },
          onCancel: () => {
            setUploadConflict(null);
          },
        });
        return;
      }
      sftpRename(tabId, entry.full_path, newPath);
    }
    setRenamingIndex(null);
  };

  const handleChmod = (entry: SftpEntry) => {
    setChmodTarget(entry);
    setChmodValue((entry.mode & 0o7777).toString(8).padStart(3, "0"));
  };

  const handleChmodSubmit = () => {
    if (!chmodTarget) return;
    if (!requireAvailable()) return;
    const mode = parseInt(chmodValue, 8);
    if (isNaN(mode)) {
      alert("无效的权限值，请使用八进制如 755");
      return;
    }
    sftpChmod(tabId, chmodTarget.full_path, mode);
    setChmodTarget(null);
  };

  // Chmod checkbox helpers
  const chmodDigits = chmodValue.padStart(4, "0").slice(-4);
  const updateChmodBit = (groupIndex: number, bit: number, checked: boolean) => {
    const digits = chmodDigits.split("").map((d) => parseInt(d, 8));
    const gi = groupIndex === 0 ? 1 : groupIndex === 1 ? 2 : 3; // owner/group/other
    if (checked) {
      digits[gi] |= bit;
    } else {
      digits[gi] &= ~bit;
    }
    setChmodValue(digits.slice(1).join(""));
  };

  const isChmodBitSet = (groupIndex: number, bit: number) => {
    const digits = chmodDigits.split("").map((d) => parseInt(d, 8));
    const gi = groupIndex === 0 ? 1 : groupIndex === 1 ? 2 : 3;
    return (digits[gi] & bit) !== 0;
  };

  // --- 远程文件搜索 ---
  const doSearch = useCallback(() => {
    const q = searchText.trim();
    if (!q) { setShowSearchResults(false); setSearchResults([]); return; }
    searchAbortRef.current = false;
    setSearching(true);
    setShowSearchResults(true);
    // 组装高级过滤条件（大小/天数/内容），空值不传
    const opts = {
      minSize: searchMinSize.trim() || undefined,
      withinDays: Number(searchDays) > 0 ? Number(searchDays) : undefined,
      grep: searchGrep.trim() || undefined,
    };
    sftpSearchFiles(tabId, path, q, searchDepth, opts).then((results) => {
      if (searchAbortRef.current) return;
      setSearchResults(results);
      setSearching(false);
    }).catch(() => {
      if (searchAbortRef.current) return;
      setSearchResults([]);
      setSearching(false);
    });
  }, [searchText, path, tabId, searchDepth, searchMinSize, searchDays, searchGrep, sftpSearchFiles]);

  const exitSearch = useCallback(() => {
    searchAbortRef.current = true;
    setShowSearchResults(false);
    setSearchText("");
    setSearchResults([]);
    setSearching(false);
  }, []);

  // 高亮匹配文字
  const highlightMatch = (text: string, query: string): ReactNode => {
    if (!query) return text;
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const parts: ReactNode[] = [];
    let last = 0;
    let idx = lower.indexOf(q, 0);
    let key = 0;
    while (idx !== -1) {
      if (idx > last) parts.push(<span key={key++}>{text.slice(last, idx)}</span>);
      parts.push(<mark key={key++} className="sftp-search-hl">{text.slice(idx, idx + query.length)}</mark>);
      last = idx + query.length;
      idx = lower.indexOf(q, last);
    }
    if (last < text.length) parts.push(<span key={key++}>{text.slice(last)}</span>);
    return <>{parts}</>;
  };

  const matchesFilter = (name: string, query: string) => {
    if (!query) return true;
    return name.toLowerCase().includes(query.toLowerCase());
  };

  // 过滤 + 排序后的可见条目：目录始终在前，其余按所选键/方向排序
  const visibleEntries = useMemo(() => {
    const list = entries
      .map((entry, originalIndex) => ({ entry, originalIndex }))
      .filter(({ entry }) => matchesFilter(entry.name, searchText));
    const dir = sortAsc ? 1 : -1;
    list.sort((a, b) => {
      if (a.entry.is_dir !== b.entry.is_dir) return a.entry.is_dir ? -1 : 1;
      let cmp = 0;
      // 自然序：数字段按数值比较（2 < 10），与后端目录树排序口径一致
      if (sortKey === "name") cmp = a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true, sensitivity: "base" });
      else if (sortKey === "size") cmp = parseSize(a.entry.size) - parseSize(b.entry.size);
      else cmp = a.entry.modified.localeCompare(b.entry.modified);
      return cmp * dir;
    });
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, searchText, sortKey, sortAsc]);

  // ===== 虚拟滚动窗口：大目录只渲染可视区±4行，防上千 DOM 卡死 WebView =====
  const ROW_H = 26; // 详情列表行高，与 CSS .sftp-file-row 固定高度一致
  const CARD_ROW_H = 72; // 卡片视图行高，与 CSS .sftp-grid-row 一致
  const [listScroll, setListScroll] = useState(0);
  const [listBox, setListBox] = useState({ w: 0, h: 0 });
  const listRoRef = useRef<ResizeObserver | null>(null);
  const scrollRafRef = useRef(0);
  // 容器 ref 回调：fileListRef 供聚焦/滚动复用，同时用 ResizeObserver 测量可视区尺寸
  const attachListEl = useCallback((el: HTMLDivElement | null) => {
    fileListRef.current = el;
    listRoRef.current?.disconnect();
    setListScroll(0);
    if (!el) return;
    const measure = () => setListBox({ w: el.clientWidth, h: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    listRoRef.current = ro;
    measure();
  }, []);
  // 滚动事件按 rAF 节流：一次滚动帧只重算一次窗口
  const onListScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      setListScroll(el.scrollTop);
    });
  };
  const windowRange = (count: number, rowH: number) => {
    const start = Math.max(0, Math.floor(listScroll / rowH) - 4);
    const end = Math.min(count, Math.ceil((listScroll + listBox.h) / rowH) + 4);
    return { start, end };
  };
  // 上级目录行/卡片：根目录不显示，两种视图都占第 0 行
  const parentVisible = !loading && path !== "/";
  const listRowCount = (parentVisible ? 1 : 0) + visibleEntries.length;
  // 卡片视图：按列数分组成"卡片行"参与窗口化（容器 padding 6×2 + gap 4，卡片最小宽 72）
  const gridCols = Math.max(1, Math.floor((listBox.w - 12 + 4) / 76));
  const gridCards = useMemo(() => {
    const arr: { entry: SftpEntry | null; originalIndex: number }[] = [];
    if (parentVisible) arr.push({ entry: null, originalIndex: -1 });
    for (const it of visibleEntries) arr.push(it);
    return arr;
  }, [parentVisible, visibleEntries]);
  const gridRowCount = Math.ceil(gridCards.length / gridCols);

  const isMultiSelect = selectedRows.length > 1;

  // 终端点击路径 → 在此定位：待父目录列表返回后，选中目标条目（目录则进入）。
  // tick 保证同一次点击只处理一次，避免 entries 变化时重复触发。
  const handledRevealTickRef = useRef(0);
  useEffect(() => {
    const reveal = sftpReveal[tabId];
    if (!reveal || reveal.tick === handledRevealTickRef.current) return;
    // 等待目标目录列表加载完成后再定位；同一次点击只消费一次，
    // 避免信号残留到后续其它目录造成同名误匹配。
    if (loading) return;
    handledRevealTickRef.current = reveal.tick;
    const idx = entries.findIndex((e) => e.name === reveal.name);
    if (idx === -1) return;
    const entry = entries[idx];
    if (entry.is_dir) {
      handleNavigate(entry.full_path);
      return;
    }
    setSelectedRows([idx]);
    requestAnimationFrame(() => {
      // 虚拟滚动下目标行可能不在 DOM：按行号计算滚动位置定位
      const el = fileListRef.current;
      const vi = visibleEntries.findIndex((x) => x.originalIndex === idx);
      if (!el || vi < 0) return;
      const row = (parentVisible ? 1 : 0) + vi;
      const rowH = sftpViewMode === "grid" ? CARD_ROW_H : ROW_H;
      const top = sftpViewMode === "grid" ? Math.floor(row / gridCols) * CARD_ROW_H : row * ROW_H;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + rowH > el.scrollTop + el.clientHeight) el.scrollTop = top + rowH - el.clientHeight;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, loading, sftpReveal, tabId]);

  // 断线提示：连接成功过之后掉线，或状态明确显示断开/失败时展示提示条
  const wasAvailableRef = useRef(false);
  if (available) wasAvailableRef.current = true;
  const showDisconnected =
    !available && (wasAvailableRef.current || status.includes("断开") || status.includes("失败"));

  return (
    <div ref={panelRef} className="sftp-panel" style={height > 0 ? { height: `${height}px` } : undefined}>
      {/* 断线提示条：后端检测到连接断开后自动重连，期间用户可点击刷新加速恢复 */}
      {showDisconnected && (
        <div className="sftp-disconnected-bar">
          <span className="sftp-disconnected-dot" />
          <span className="sftp-disconnected-text">SFTP 连接已断开，正在自动重连...</span>
          <button className="sftp-disconnected-retry" onClick={() => refreshSftp(tabId)}>
            立即刷新
          </button>
        </div>
      )}
      {/* Toolbar */}
      <div className="sftp-toolbar">
        {/* 路径面包屑：逐级可点击跳转，点击编辑图标进入输入模式 */}
        {editingPath ? (
          <div className="sftp-path-input-wrap">
            <input
              type="text"
              className="sftp-path-input"
              value={pathInput}
              autoFocus
              onChange={(e) => {
                setPathInput(e.target.value);
                fetchAutocomplete(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (autocompleteItems.length > 0 && autocompleteIndex >= 0) {
                    // 有选中的建议项时，用建议项补全而不是跳转
                    selectAutocomplete(autocompleteItems[autocompleteIndex]);
                  } else {
                    handlePathSubmit();
                    setEditingPath(false);
                  }
                }
                if (e.key === "Escape") {
                  setEditingPath(false);
                  closeAutocomplete();
                }
                if (e.key === "Tab" && autocompleteItems.length > 0) {
                  e.preventDefault();
                  // Tab 补全第一个匹配项（或当前选中项）
                  const idx = autocompleteIndex >= 0 ? autocompleteIndex : 0;
                  selectAutocomplete(autocompleteItems[idx]);
                }
                if (e.key === "ArrowDown" && autocompleteItems.length > 0) {
                  e.preventDefault();
                  setAutocompleteIndex((prev) => (prev + 1) % autocompleteItems.length);
                }
                if (e.key === "ArrowUp" && autocompleteItems.length > 0) {
                  e.preventDefault();
                  setAutocompleteIndex((prev) => (prev <= 0 ? autocompleteItems.length - 1 : prev - 1));
                }
              }}
              onBlur={() => {
                // 延迟关闭以允许点击建议项
                setTimeout(() => {
                  setEditingPath(false);
                  closeAutocomplete();
                }, 200);
              }}
              placeholder="/"
            />
            {autocompleteItems.length > 0 && (
              <div className="sftp-path-autocomplete" ref={autocompleteListRef}>
                {autocompleteItems.map((item, i) => (
                  <div
                    key={item.fullPath}
                    ref={i === autocompleteIndex ? autocompleteActiveRef : undefined}
                    className={`sftp-path-autocomplete-item${i === autocompleteIndex ? " active" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      selectAutocomplete(item);
                    }}
                    onMouseEnter={() => setAutocompleteIndex(i)}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-muted)" }}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
                    <span>{item.name}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div
            className="sftp-breadcrumbs"
            title={`${path}（双击可编辑路径）`}
            onDoubleClick={(e) => {
              e.stopPropagation();
              setPathInput(path);
              setEditingPath(true);
            }}
          >
            {/* 上级目录：路径导航语义，置于面包屑行首 */}
            <span className="sftp-crumb-up" title="上级目录" onClick={() => handleNavigate("..")}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5" /><path d="M12 19l-7-7 7-7" /></svg>
            </span>
            <span className="sftp-crumb-scroll" ref={crumbScrollRef}>
              {pathCrumbs.map((c, i) =>
                i !== 0 && i <= crumbHidden ? null : (
                  <Fragment key={c.path}>
                    <span className="sftp-crumb-wrap">
                      {/* 根节点本身已显示为"/"，其后的第一段不再渲染分隔符，避免出现"//" */}
                      {i > 1 && <span className="sftp-crumb-sep">/</span>}
                      <span
                        className={`sftp-crumb ${i === pathCrumbs.length - 1 ? "current" : ""}`}
                        onClick={() => navigateSftp(tabId, c.path)}
                      >
                        {c.name}
                      </span>
                    </span>
                    {/* 折叠入口：存在隐藏中间层时显示 ⋯，下拉可跳转任意被折叠层级或复制完整路径 */}
                    {i === 0 && crumbHidden > 0 && (
                      <span className="sftp-crumb-ell-wrap" onClick={(e) => e.stopPropagation()}>
                        <span
                          className="sftp-crumb-ellipsis"
                          title={`展开 ${crumbHidden} 个中间层级`}
                          onClick={() => setCrumbMenuOpen((v) => !v)}
                        >
                          ⋯
                        </span>
                        {crumbMenuOpen && (
                          <div className="sftp-crumb-menu" ref={crumbMenuRef}>
                            {pathCrumbs.slice(1, 1 + crumbHidden).map((h) => (
                              <div
                                key={h.path}
                                className="sftp-crumb-menu-item"
                                title={h.path}
                                onClick={() => {
                                  navigateSftp(tabId, h.path);
                                  setCrumbMenuOpen(false);
                                }}
                              >
                                {h.name}
                              </div>
                            ))}
                            <div
                              className="sftp-crumb-menu-item sftp-crumb-menu-copy"
                              onClick={() => {
                                navigator.clipboard.writeText(path).then(() => setCrumbCopied(true)).catch(() => {});
                                setTimeout(() => setCrumbCopied(false), 1200);
                              }}
                            >
                              {crumbCopied ? <><Icon name="check" size={11} /> 已复制</> : "复制完整路径"}
                            </div>
                          </div>
                        )}
                      </span>
                    )}
                  </Fragment>
                )
              )}
            </span>
            {/* 隐藏测量行：渲染全量面包屑供折叠宽度计算（与可见行同款样式，保证 current 加粗等一致） */}
            <span className="sftp-crumb-measure" ref={crumbMeasureRef} aria-hidden="true">
              {pathCrumbs.map((c, i) => (
                <span key={c.path} className="sftp-crumb-wrap">
                  {i > 1 && <span className="sftp-crumb-sep">/</span>}
                  <span className={`sftp-crumb ${i === pathCrumbs.length - 1 ? "current" : ""}`}>{c.name}</span>
                </span>
              ))}
            </span>
            <span
              className="sftp-crumb-edit"
              title="编辑路径"
              onClick={(e) => {
                e.stopPropagation();
                setPathInput(path);
                setEditingPath(true);
              }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </span>
            {/* 收藏星标：紧跟编辑按钮，收藏/取消收藏当前目录（与欢迎页收藏同色系） */}
            <span
              className={`sftp-crumb-star${currentBookmarked ? " active" : ""}`}
              title={currentBookmarked ? "取消收藏当前目录" : "收藏当前目录"}
              onClick={(e) => {
                e.stopPropagation();
                toggleBookmark();
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill={currentBookmarked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
            </span>
          </div>
        )}

        <div className="sftp-search-wrap">
          <input
            type="text"
            className="sftp-search-input"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              if (!e.target.value.trim()) setShowSearchResults(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchText.trim()) {
                e.preventDefault();
                doSearch();
              }
              if (e.key === "Escape") exitSearch();
            }}
            placeholder={showSearchResults ? `在 ${path} 下搜索...` : "过滤 / 回车搜索"}
            title="输入关键字过滤当前目录；按 Enter 搜索远程子目录（可用右侧漏斗配置大小/时间/内容过滤）"
          />
          {showSearchResults && searching && (
            <span className="sftp-search-spin" title="搜索中..." />
          )}
          {showSearchResults && !searching && (
            <span className="sftp-search-count" title="结果数量">{searchResults.length}</span>
          )}
          {/* 深度切换已收纳进过滤弹层 */}
          {/* 高级过滤：大小 / 修改时间 / 内容关键字 / 搜索深度 */}
          <button
            ref={searchOptsBtnRef}
            className={`sftp-depth-btn${hasSearchOpts ? " sftp-opts-active" : ""}`}
            title="搜索过滤条件"
            onClick={() => {
              const rect = searchOptsBtnRef.current?.getBoundingClientRect();
              if (rect) setSearchOptsPos({ top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 270) });
              setShowSearchOpts((v) => !v);
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" /></svg>
          </button>
          {/* 目录书签：下拉收藏当前目录 + 快捷跳转 */}
          <button
            ref={bookmarkBtnRef}
            className={`sftp-depth-btn${currentBookmarked ? " sftp-opts-active" : ""}`}
            title="目录书签"
            onClick={() => {
              const rect = bookmarkBtnRef.current?.getBoundingClientRect();
              if (rect) setBookmarkPos({ top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 300) });
              setShowBookmarkMenu((v) => !v);
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill={currentBookmarked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" /></svg>
          </button>
        </div>
        {/* 书签弹层：已收藏目录列表快捷跳转（收藏动作在面包屑星标） */}
        {showBookmarkMenu && createPortal(
          <div
            className="sftp-bookmark-menu"
            style={{ top: bookmarkPos.top, left: bookmarkPos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sftp-bookmark-list">
              {sftpBookmarks.length === 0 && (
                <div className="sftp-bookmark-empty">暂无书签，点击路径栏右侧星标收藏当前目录</div>
              )}
              {sftpBookmarks.map((p) => (
                <div
                  key={p}
                  className={`sftp-bookmark-item${p === path ? " sftp-bookmark-current" : ""}`}
                  title={p}
                  onClick={() => { navigateSftp(tabId, p); setShowBookmarkMenu(false); }}
                >
                  <svg className="sftp-bookmark-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
                  <span className="sftp-bookmark-path">{p}</span>
                  <button
                    className="sftp-bookmark-remove"
                    title="删除书签"
                    onClick={(e) => { e.stopPropagation(); persistBookmarks(sftpBookmarks.filter((b) => b !== p)); }}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                  </button>
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}
        {/* 过滤条件弹层：基于按钮坐标定位，点击外部关闭 */}
        {showSearchOpts && createPortal(
          <div
            className="sftp-search-opts"
            style={{ top: searchOptsPos.top, left: searchOptsPos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sftp-sort-menu-title">搜索过滤</div>
            <label className="sftp-opts-row">
              <span className="sftp-opts-label">大小 ≥</span>
              <input
                type="text"
                value={searchMinSize}
                onChange={(e) => setSearchMinSize(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { setShowSearchOpts(false); doSearch(); } }}
                placeholder="10M / 500k / 1G"
              />
            </label>
            <label className="sftp-opts-row">
              <span className="sftp-opts-label">最近天数</span>
              <input
                type="text"
                value={searchDays}
                onChange={(e) => setSearchDays(e.target.value.replace(/\D/g, ""))}
                onKeyDown={(e) => { if (e.key === "Enter") { setShowSearchOpts(false); doSearch(); } }}
                placeholder="如 7（天内修改）"
              />
            </label>
            <label className="sftp-opts-row">
              <span className="sftp-opts-label">内容含</span>
              <input
                type="text"
                value={searchGrep}
                onChange={(e) => setSearchGrep(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { setShowSearchOpts(false); doSearch(); } }}
                placeholder="文件内容关键字"
              />
            </label>
            {/* 搜索深度：勾选式（从原工具栏深度按钮收编） */}
            <div className="sftp-opts-row">
              <span className="sftp-opts-label">搜索深度</span>
              <div className="sftp-depth-options">
                {[3, 5, 8, 99].map((d) => (
                  <button
                    key={d}
                    className={`sftp-depth-opt${searchDepth === d ? " sftp-depth-opt-active" : ""}`}
                    onClick={() => setSearchDepth(d)}
                  >
                    {d >= 99 ? "∞" : `${d}层`}
                  </button>
                ))}
              </div>
            </div>
            <div className="sftp-opts-actions">
              <button
                className="sftp-opts-clear"
                onClick={() => { setSearchMinSize(""); setSearchDays(""); setSearchGrep(""); }}
              >清空</button>
              <button
                className="sftp-opts-apply"
                onClick={() => { setShowSearchOpts(false); doSearch(); }}
              >应用并搜索</button>
            </div>
          </div>,
          document.body
        )}

        {/* 更多菜单：收纳低频操作（排序 / 复制路径 / 粘贴并跳转） */}
        <button
          ref={moreBtnRef}
          className={`sftp-icon-btn${showMoreMenu ? " sftp-more-active" : ""}`}
          title="更多操作"
          onClick={() => {
            const rect = moreBtnRef.current?.getBoundingClientRect();
            if (rect) setMoreMenuPos({ top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 190) });
            setShowMoreMenu((v) => !v);
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
        </button>
        {showMoreMenu && createPortal(
          <div
            className="sftp-more-menu"
            style={{ top: moreMenuPos.top, left: moreMenuPos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sftp-sort-menu-title">视图模式</div>
            <div
              className={`ctx-item ${sftpViewMode === "list" ? "ctx-active" : ""}`}
              onClick={() => { setSftpViewMode("list"); setShowMoreMenu(false); }}
            >
              详情列表{sftpViewMode === "list" && <span className="sftp-sort-check"><Icon name="check" size={11} /></span>}
            </div>
            <div
              className={`ctx-item ${sftpViewMode === "grid" ? "ctx-active" : ""}`}
              onClick={() => { setSftpViewMode("grid"); setShowMoreMenu(false); }}
            >
              卡片视图{sftpViewMode === "grid" && <span className="sftp-sort-check"><Icon name="check" size={11} /></span>}
            </div>
            <div className="sftp-sort-menu-sep" />
            <div className="sftp-sort-menu-title">排序方式</div>
            {([
              { k: "name" as const, label: "按名称" },
              { k: "size" as const, label: "按大小" },
              { k: "mtime" as const, label: "按修改时间" },
            ]).map((o) => (
              <div
                key={o.k}
                className={`ctx-item ${sortKey === o.k ? "ctx-active" : ""}`}
                onClick={() => { setSortKey(o.k); setShowMoreMenu(false); }}
              >
                {o.label}{sortKey === o.k && <span className="sftp-sort-check"><Icon name="check" size={11} /></span>}
              </div>
            ))}
            <div className="ctx-item" onClick={() => { setSortAsc(!sortAsc); setShowMoreMenu(false); }}>
              {sortAsc ? "切换为降序" : "切换为升序"}
            </div>
            <div className="sftp-sort-menu-sep" />
            <div className="ctx-item" onClick={() => { sftpCopyPath(path); setShowMoreMenu(false); }}>复制当前路径</div>
            <div
              className="ctx-item"
              onClick={async () => {
                setShowMoreMenu(false);
                const clip = await sftpReadClipboard();
                if (clip && clip.trim()) handleNavigate(clip.trim());
              }}
            >粘贴并跳转</div>
          </div>,
          document.body
        )}

        <div className="sftp-upload-wrap">
          <button
            ref={uploadBtnRef}
            className="sftp-upload-btn"
            title="上传"
            onClick={() => {
              if (uploadBtnRef.current) {
                const r = uploadBtnRef.current.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                let left = cx;
                if (left < 2) left = 2;
                if (left > window.innerWidth - 2) left = window.innerWidth - 2;
                setUploadMenuPos({ top: r.bottom + 2, left });
              }
              setShowUploadMenu(prev => !prev);
            }}
          >
            上传 <Icon name="chevronDown" size={11} />
          </button>
          {showUploadMenu && createPortal(
            <div
              ref={uploadDropdownRef}
              className="sftp-upload-dropdown"
              style={{ position: 'fixed', top: uploadMenuPos.top, left: uploadMenuPos.left, transform: 'translateX(-50%)', zIndex: 99999 }}
            >
              <div
                className="sftp-upload-dd-item"
                onClick={() => { handleUpload(false); setShowUploadMenu(false); }}
              >
                上传文件
              </div>
              <div
                className="sftp-upload-dd-item"
                onClick={() => { handleUpload(true); setShowUploadMenu(false); }}
              >
                上传文件夹
              </div>
            </div>,
            document.body
          )}
        </div>

        {/* 跟随终端 cd 开关（工具栏上浮版，与设置弹窗同一 store 状态）+ 手动双向跳转：
            链扣=自动跟随开/关；terminalGoto=手动让终端 cd 到面板目录（独立 SFTP 会话无 shell 整组不显示） */}
        {currentTab?.kind !== "sftp" && (
          <>
            <button
              className={`sftp-icon-btn${sftpFollowCd ? " active" : ""}`}
              title={
                currentTab?.connected
                  ? sftpFollowCd
                    ? "跟随终端 cd 已开启 — 终端切换目录时面板自动同步，点击关闭"
                    : "跟随终端 cd 已关闭 — 点击开启自动同步"
                  : "终端未连接"
              }
              disabled={!currentTab?.connected}
              onClick={() => setSftpFollowCd(!sftpFollowCd)}
            >
              <Icon name="link" size={14} />
            </button>
            <button
              className="sftp-icon-btn"
              title={currentTab?.connected ? "终端跳到当前目录 — 在终端中 cd 到此目录" : "终端未连接"}
              disabled={!currentTab?.connected}
              onClick={handleShellGoto}
            >
              <Icon name="terminalGoto" size={14} />
            </button>
          </>
        )}

        <button
          className="sftp-icon-btn"
          title="刷新"
          onClick={() => refreshSftp(tabId)}
        >
          <Icon name="rotateCw" size={13} />
        </button>

        {/* 收起面板：仅底部布局传入 onClose 时显示（右侧布局的开关在其竖向拖拽条上）。
            用 ▼ 字符与收起态拖拽条的 ▲ 呼应，比 chevron 图标语义更直白 */}
        {onClose && (
          <button className="sftp-icon-btn" title="隐藏面板" onClick={onClose}>
            <Icon name="chevronDown" size={13} />
          </button>
        )}
      </div>

      {/* Main area: tree + file list */}
      <div className="sftp-main">
{/* Directory tree */}
<div className="sftp-tree" style={{ width: treeWidth }} onContextMenu={(e) => { e.preventDefault(); }}>
<div className="sftp-tree-header">目录树</div>
<div className="sftp-tree-list">
            {treeNodes.map((node, i) => (
              <div
                key={i}
                className={`sftp-tree-node ${node.path === path ? "active" : ""}`}
                style={{ paddingLeft: `${node.depth * 12 + 4}px` }}
                onClick={() => {
                  toggleSftpTreeNode(tabId, node.path);
                  if (node.path !== path) {
                    handleNavigate(node.path);
                  }
                }}
              >
                <span className="sftp-tree-arrow">
                  {node.has_children ? <Icon name={node.expanded ? "chevronDown" : "chevronRight"} size={11} /> : " "}
                </span>
                <span className="sftp-tree-name">
                  {node.depth === 0 ? "/" : node.name}
                </span>
              </div>
            ))}
</div>
</div>

{/* Tree resize handle */}
<div
className="sftp-tree-resizer"
onMouseDown={handleTreeResizeStart}
/>
<div
className="sftp-file-area"
ref={fileAreaRef}
onContextMenu={(e) => handleContextMenu(e, null)}
>
          {/* 拖拽上传遮罩：文件悬浮于面板时高亮文件区并提示目标目录 */}
          {isDragOver && !showSearchResults && (
            <div className="sftp-drop-overlay">
              <div className="sftp-drop-overlay-inner">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></svg>
                <span>释放以上传到 {path}</span>
              </div>
            </div>
          )}
          {/* === 搜索结果模式：替换文件列表 === */}
          {showSearchResults ? (
            <div className="sftp-search-panel">
              {/* 搜索结果列表 */}
              <div className="sftp-search-list">
                {searching && (
                  <div className="sftp-skeleton">
                    {Array.from({ length: 6 }).map((_, i) => (
                      <div key={i} className="sftp-skeleton-row" style={{ width: `${86 - i * 7}%`, animationDelay: `${i * 0.08}s` }} />
                    ))}
                  </div>
                )}
                {!searching && searchResults.length === 0 && (
                  <div className="sftp-search-empty">
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.3 }}><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                    <span>未找到匹配文件</span>
                  </div>
                )}
                {!searching && searchResults.map((item, idx) => {
                  const ev = entryVisual({ name: item.name, is_dir: false } as SftpEntry);
                  return (
                    <div
                      key={idx}
                      className="sftp-search-row"
                      title={item.path}
                      onClick={() => {
                        navigateSftp(tabId, item.dir);
                        exitSearch();
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const fakeEntry: SftpEntry = {
                          name: item.name,
                          full_path: item.path,
                          is_dir: false,
                          size: "-",
                          modified: "-",
                          mode: 0,
                          perm_string: "-",
                          owner: "-",
                          group: "-",
                        };
                        handleContextMenu(e, fakeEntry);
                      }}
                    >
                      <span className="sftp-search-row-icon" style={{ color: ev.color }}>{ev.svg}</span>
                      <span className="sftp-search-row-name">{highlightMatch(item.name, searchText.trim())}</span>
                      <span className="sftp-search-row-path" title={item.dir}>{item.dir}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
          <>
          {sftpViewMode === "grid" ? (
            /* --- 卡片视图 --- */
            <div className="sftp-grid-container" ref={attachListEl} tabIndex={0} onKeyDown={handleKeyDown} onScroll={onListScroll}>
              {loading && (
                <div className="sftp-skeleton">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="sftp-skeleton-row" style={{ width: `${86 - i * 7}%`, animationDelay: `${i * 0.08}s` }} />
                  ))}
                </div>
              )}
              {!loading && entries.length === 0 && path === "/" && (
                <div className="sftp-empty-nice">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
                  <span>{status.includes("列目录失败") || status.includes("失败") ? "目录不存在或无法访问" : "此目录为空"}</span>
                </div>
              )}
              {!loading && (() => {
                // 卡片行窗口化：仅渲染可视区 ±4 行
                const { start, end } = windowRange(gridRowCount, CARD_ROW_H);
                const rows: JSX.Element[] = [];
                for (let r = start; r < end; r++) {
                  const slice = gridCards.slice(r * gridCols, (r + 1) * gridCols);
                  rows.push(
                    <div
                      key={`grow${slice[0]?.originalIndex ?? r}`}
                      className="sftp-grid-row"
                      style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(72px, 1fr))` }}
                    >
                      {slice.map((c) => {
                        const entry = c.entry;
                        if (entry === null) {
                          // 上级目录虚拟卡片：仅出现在首行
                          return (
                            <div key="parent" className="sftp-grid-item sftp-grid-parent" title="双击返回上级目录" onDoubleClick={() => handleNavigate("..")}>
                              <div className="sftp-grid-icon" style={{ color: "var(--accent-primary)" }}>
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /><path d="M12 11v6" /><path d="M9 14l3-3 3 3" /></svg>
                              </div>
                              <div className="sftp-grid-name">..</div>
                            </div>
                          );
                        }
                        const { originalIndex } = c;
                        return (
                          <div
                            key={originalIndex}
                            className={`sftp-grid-item ${selectedRows.includes(originalIndex) ? "selected" : ""}`}
                            onClick={(e) => handleRowClick(e, originalIndex)}
                            onDoubleClick={() => handleRowDoubleClick(entry)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (!selectedRows.includes(originalIndex)) {
                                setSelectedRows([originalIndex]);
                              }
                              handleContextMenu(e, entry);
                            }}
                          >
                            <div className="sftp-grid-icon" style={{ color: entryVisual(entry).color }}>
                              {entryVisual(entry).svg}
                            </div>
                            <div className="sftp-grid-name" title={entry.name}>
                              {renamingIndex === originalIndex ? (
                                <input
                                  type="text"
                                  className="sftp-inline-rename"
                                  value={renameValue}
                                  ref={renameInputRef}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") handleRenameSubmit(entry);
                                    if (e.key === "Escape") setRenamingIndex(null);
                                  }}
                                  onBlur={() => handleRenameSubmit(entry)}
                                  onClick={(e) => e.stopPropagation()}
                                />
                              ) : (
                                <span>{entry.name}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                }
                return (
                  <>
                    <div style={{ height: start * CARD_ROW_H }} />
                    {rows}
                    <div style={{ height: Math.max(0, (gridRowCount - end) * CARD_ROW_H) }} />
                  </>
                );
              })()}
            </div>
          ) : (
          /* --- 详情列表视图 --- */
          <div className="sftp-hscroll">
            <div className="sftp-cols-inner">
          <div className="sftp-col-headers">
            <span className="sftp-col-name">名称</span>
            {!isRightLayout && <span className="sftp-col-perm">权限</span>}
            {!isRightLayout && <span className="sftp-col-owner">所有者</span>}
            <span className="sftp-col-size">大小</span>
            <span className="sftp-col-modified">修改时间</span>
          </div>

          <div
            className="sftp-file-list"
            ref={attachListEl}
            tabIndex={0}
            onKeyDown={handleKeyDown}
            onScroll={onListScroll}
          >
            {loading && (
              <div className="sftp-skeleton">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="sftp-skeleton-row" style={{ width: `${86 - i * 7}%`, animationDelay: `${i * 0.08}s` }} />
                ))}
              </div>
            )}
            {!loading && entries.length === 0 && path === "/" && (
              <div className="sftp-empty-nice">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
                <span>{status.includes("列目录失败") || status.includes("失败") ? "目录不存在或无法访问" : "此目录为空"}</span>
              </div>
            )}
            {!loading && (() => {
              // 行窗口化：仅渲染可视区 ±4 行，上下用占位撑出滚动条比例
              const { start, end } = windowRange(listRowCount, ROW_H);
              const rows: JSX.Element[] = [];
              for (let i = start; i < end; i++) {
                if (parentVisible && i === 0) {
                  // 上级目录虚拟条目：根目录不显示；双击返回上级（与普通行"双击进入"语义一致）
                  rows.push(
                    <div key="parent" className="sftp-file-row sftp-row-parent" title="双击返回上级目录" onDoubleClick={() => handleNavigate("..")}>
                      <span className="sftp-col-name is-dir">
                        <span className="sftp-file-icon-wrap" style={{ color: "var(--accent-primary)" }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /><path d="M12 11v6" /><path d="M9 14l3-3 3 3" /></svg>
                        </span>
                        <span>..</span>
                      </span>
                      {!isRightLayout && <span className="sftp-col-perm" />}
                      {!isRightLayout && <span className="sftp-col-owner" />}
                      <span className="sftp-col-size" />
                      <span className="sftp-col-modified sftp-parent-hint">上级目录</span>
                    </div>
                  );
                  continue;
                }
                const item = visibleEntries[i - (parentVisible ? 1 : 0)];
                if (!item) continue;
                const { entry, originalIndex } = item;
                rows.push(
                <div
                  key={originalIndex}
                  className={`sftp-file-row${i % 2 === 0 ? " stripe" : ""} ${selectedRows.includes(originalIndex) ? "selected" : ""}`}
                  onClick={(e) => handleRowClick(e, originalIndex)}
                  onDoubleClick={() => handleRowDoubleClick(entry)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!selectedRows.includes(originalIndex)) {
                      setSelectedRows([originalIndex]);
                    }
                    handleContextMenu(e, entry);
                  }}
                >
                  <span className={`sftp-col-name ${entry.is_dir ? "is-dir" : ""}`}>
<span className="sftp-file-icon-wrap" style={{ color: entryVisual(entry).color }}>
{entryVisual(entry).svg}
</span>
{renamingIndex === originalIndex ? (
  <input
    type="text"
    className="sftp-inline-rename"
    value={renameValue}
    ref={renameInputRef}
    onChange={(e) => setRenameValue(e.target.value)}
    onKeyDown={(e) => {
      if (e.key === "Enter") handleRenameSubmit(entry);
      if (e.key === "Escape") setRenamingIndex(null);
    }}
    onBlur={() => handleRenameSubmit(entry)}
    onClick={(e) => e.stopPropagation()}
  />
) : (
  <span>{entry.name}</span>
)}
                  </span>
                  {!isRightLayout && (
                  <span
                    className="sftp-col-perm sftp-perm-cell"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleChmod(entry);
                    }}
                    title="点击修改权限"
                  >
                    {entry.perm_string}
                  </span>
                  )}
                  {/* 所有者/分组，类似 ll 的 owner group 显示 */}
                  {!isRightLayout && (
                  <span
                    className="sftp-col-owner"
                    title={`${entry.owner} ${entry.group}`}
                  >
                    {entry.owner} {entry.group}
                  </span>
                  )}
                  <span className="sftp-col-size">
                    {entry.is_dir ? "" : entry.size}
                  </span>
                  <span className="sftp-col-modified">{entry.modified}</span>
                </div>
                );
              }
              return (
                <>
                  <div style={{ height: start * ROW_H }} />
                  {rows}
                  <div style={{ height: Math.max(0, (listRowCount - end) * ROW_H) }} />
                </>
              );
            })()}
          </div>
            </div>
          </div>
          )}
          </>
          )}
        </div>
      </div>

      {/* Context menu — rendered at document.body via portal to avoid clipping */}
      {showContextMenu && createPortal(
        <div
          className="sftp-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Download (batch when multi-select) */}
          <div
            className={`ctx-item ${!contextMenu.target ? "ctx-disabled" : ""}`}
            onClick={() => {
              if (contextMenu.target && requireAvailable()) {
                if (isMultiSelect) {
                  handleBatchDownload();
                } else {
                  sftpDownload(tabId, contextMenu.target.full_path);
                }
              }
              setShowContextMenu(false);
            }}
          >
            {isMultiSelect ? "批量下载" : "下载"}
          </div>

          {/* Upload to current directory */}
          <div
            className="ctx-item"
            onClick={() => {
              handleUpload(false);
              setShowContextMenu(false);
            }}
          >
            上传文件
          </div>

          {/* Upload folder to current directory */}
          <div
            className="ctx-item"
            onClick={() => {
              handleUpload(true);
              setShowContextMenu(false);
            }}
          >
            上传文件夹
          </div>

          {/* Paste upload from clipboard */}
          <div
            className="ctx-item"
            onClick={() => {
              handlePasteUpload();
              setShowContextMenu(false);
            }}
          >
            粘贴上传
          </div>

          {/* File-only operations: 查看 / 编辑 / 外部打开 / 外部编辑 / 解压 */}
          {contextMenu.target && !contextMenu.target.is_dir && !isMultiSelect && (
            <>
              <div className="ctx-divider" />
              <div
                className="ctx-item"
                onClick={() => {
                  if (contextMenu.target) handleView(contextMenu.target);
                  setShowContextMenu(false);
                }}
              >
                {/* 图片文件显示"预览图片"，其余仍为"查看"（二进制会在 handleView 中提示） */}
                {contextMenu.target && classifyFile(contextMenu.target.name) === "image" ? "预览图片" : "查看"}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  if (contextMenu.target) handleEdit(contextMenu.target);
                  setShowContextMenu(false);
                }}
              >
                编辑
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  if (contextMenu.target) handleOpenExternal(contextMenu.target);
                  setShowContextMenu(false);
                }}
              >
                外部程序查看
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  if (contextMenu.target) handleEditExternal(contextMenu.target);
                  setShowContextMenu(false);
                }}
              >
                外部程序编辑
              </div>
              {/* 解压 — only for archive files */}
              {contextMenu.target && isArchiveFile(contextMenu.target.name) && (
                <div
                  className="ctx-item"
                  onClick={() => { const t = contextMenu.target; if (t) handleExtractArchive(t); }}
                  style={{ color: "#52c41a" }}
                >
                  解压到...
                </div>
              )}
            </>
          )}

          {/* 压缩 — available for single item or multi-select */}
          {contextMenu.target && !isMultiSelect && (
            <div
              className="ctx-item"
              onClick={() => { const t = contextMenu.target; if (t) handleCompressSelected([t]); }}
            >
              压缩
            </div>
          )}
          {isMultiSelect && (
            <div
              className="ctx-item"
              onClick={() => handleCompressSelected()}
            >
              压缩 ({selectedRows.length} 项)
            </div>
          )}

          <div className="ctx-divider" />
          <div
            className={`ctx-item ${!contextMenu.target ? "ctx-disabled" : ""}`}
            onClick={() => {
              if (contextMenu.target) handleRename(contextMenu.target, contextMenu.targetIndex);
              setShowContextMenu(false);
            }}
          >
            重命名
          </div>
          <div
            className={`ctx-item ${!contextMenu.target ? "ctx-disabled" : ""}`}
            onClick={() => {
              if (contextMenu.target) handleChmod(contextMenu.target);
              setShowContextMenu(false);
            }}
          >
            权限
          </div>
          <div
            className={`ctx-item ${!contextMenu.target ? "ctx-disabled" : ""}`}
            onClick={() => {
              if (contextMenu.target) sftpCopyPath(contextMenu.target.full_path);
              setShowContextMenu(false);
            }}
          >
            复制路径
          </div>

          {/* Delete (batch when multi-select) */}
          <div
            className={`ctx-item ctx-danger ${!contextMenu.target ? "ctx-disabled" : ""}`}
            onClick={() => {
              if (contextMenu.target) {
                if (isMultiSelect) {
                  handleBatchDelete();
                } else {
                  handleDelete(contextMenu.target);
                }
              }
              setShowContextMenu(false);
            }}
          >
            {isMultiSelect ? "批量删除" : "删除"}
          </div>

          <div className="ctx-divider" />

          <div
            className="ctx-item"
            onClick={async () => {
              setShowContextMenu(false);
              const defaultName = "untitled folder";
              const newPath = await sftpMkDir(tabId, path, defaultName);
              if (newPath) {
                setPendingRename({ path: newPath, name: defaultName });
              }
            }}
          >
            新建文件夹
          </div>
          <div
            className="ctx-item"
            onClick={async () => {
              setShowContextMenu(false);
              const defaultName = "untitled";
              const newPath = await sftpNewFile(tabId, path, defaultName);
              if (newPath) {
                setPendingRename({ path: newPath, name: defaultName });
              }
            }}
          >
            新建文件
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              refreshSftp(tabId);
              setShowContextMenu(false);
            }}
          >
            刷新
          </div>
          {/* 面板级操作：让终端 cd 到当前目录（独立 SFTP 会话无 shell 不渲染；终端未连接置灰） */}
          {currentTab?.kind !== "sftp" && (
            <div
              className={`ctx-item${!currentTab?.connected ? " ctx-disabled" : ""}`}
              onClick={currentTab?.connected ? () => { setShowContextMenu(false); handleShellGoto(); } : undefined}
            >
              终端跳到当前目录
            </div>
          )}
        </div>, document.body)
      }

      {/* 冲突确认对话框（上传/重命名共用） */}
      {uploadConflict && (
        <div className="dialog-overlay" onClick={uploadConflict.onCancel}>
          <div
            className="dialog-content"
            style={{ maxWidth: 380 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-header">
              <h2>冲突确认</h2>
              <button className="btn-icon" onClick={uploadConflict.onCancel}><Icon name="x" size={12} /></button>
            </div>
            <div className="dialog-body">
              <p style={{ margin: 0, fontSize: "14px", color: "var(--text-primary)", lineHeight: "1.6" }}>
                {uploadConflict.message}
              </p>
            </div>
            <div className="dialog-footer">
              <button className="btn-secondary" onClick={uploadConflict.onCancel}>取消</button>
              <button className="btn-primary" style={{ background: "var(--accent-danger, #ef4444)" }} onClick={uploadConflict.onConfirm}>覆盖</button>
            </div>
          </div>
        </div>
      )}

      {/* Chmod dialog */}
      {chmodTarget && (
        <div className="dialog-overlay" onClick={() => setChmodTarget(null)}>
          <div
            className="dialog-content dialog-chmod"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-header">
              <h2>修改权限 — {chmodTarget.name}</h2>
              <button className="btn-icon" onClick={() => setChmodTarget(null)}>
                ×
              </button>
            </div>
            <div className="dialog-body">
              <div className="chmod-input-row">
                <label>权限值 (八进制):</label>
                <input
                  type="text"
                  value={chmodValue}
                  onChange={(e) => setChmodValue(e.target.value)}
                  placeholder="755"
                  className="chmod-octal-input"
                />
              </div>
              <div className="chmod-grid">
                <div className="chmod-col-header"></div>
                <div className="chmod-col-header">所有者</div>
                <div className="chmod-col-header">组</div>
                <div className="chmod-col-header">其他</div>

                <div className="chmod-label">读 (r)</div>
                {[0, 1, 2].map((gi) => (
                  <div key={`r${gi}`} className="chmod-cell">
                    <input
                      type="checkbox"
                      checked={isChmodBitSet(gi, 4)}
                      onChange={(e) => updateChmodBit(gi, 4, e.target.checked)}
                    />
                  </div>
                ))}
                <div className="chmod-label">写 (w)</div>
                {[0, 1, 2].map((gi) => (
                  <div key={`w${gi}`} className="chmod-cell">
                    <input
                      type="checkbox"
                      checked={isChmodBitSet(gi, 2)}
                      onChange={(e) => updateChmodBit(gi, 2, e.target.checked)}
                    />
                  </div>
                ))}
                <div className="chmod-label">执行 (x)</div>
                {[0, 1, 2].map((gi) => (
                  <div key={`x${gi}`} className="chmod-cell">
                    <input
                      type="checkbox"
                      checked={isChmodBitSet(gi, 1)}
                      onChange={(e) => updateChmodBit(gi, 1, e.target.checked)}
                    />
                  </div>
                ))}
              </div>
              <div className="chmod-preview">
                当前: <code>{chmodValue.padStart(3, "0")}</code>
              </div>
            </div>
            <div className="dialog-footer">
              <button className="btn-secondary" onClick={() => setChmodTarget(null)}>
                取消
              </button>
              <button className="btn-primary" onClick={handleChmodSubmit}>
                应用
              </button>
            </div>
          </div>
        </div>
      )}



      {/* Delete confirmation dialog */}
      {deleteConfirm && (
        <ConfirmDialog
          title="确认删除"
          message={deleteConfirm.message}
          confirmLabel="删除"
          cancelLabel="取消"
          onConfirm={deleteConfirm.onConfirm}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}

      {/* 上传覆盖冲突确认弹窗：远端已存在同名文件时询问是否覆盖 */}
      {sftpUploadConflict && sftpUploadConflict.tabId === tabId && (
        <ConfirmDialog
          title="文件已存在"
          message={`远端已存在文件 "${sftpUploadConflict.filename}"，是否覆盖？`}
          detail="点击“覆盖”删除远端文件后重新上传，点击“跳过”取消本次上传。"
          confirmLabel="覆盖"
          cancelLabel="跳过"
          onConfirm={() => resolveSftpUploadConflict("overwrite")}
          onCancel={() => resolveSftpUploadConflict("skip")}
        />
      )}

      {/* 提示对话框（替代 alert） */}
      {alertInfo && (
        <div className="dialog-overlay" onClick={() => setAlertInfo(null)}>
          <div
            className="dialog-content"
            style={{ maxWidth: 400 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-header">
              <h2>提示</h2>
              <button className="btn-icon" onClick={() => setAlertInfo(null)}><Icon name="x" size={12} /></button>
            </div>
            <div className="dialog-body">
              <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                <div style={{
                  flexShrink: 0, width: 36, height: 36, borderRadius: "50%",
                  background: "rgba(239, 68, 68, 0.12)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  color: "var(--accent-danger)",
                }}><Icon name="alert" size={18} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ margin: 0, fontSize: "14px", color: "var(--text-primary)", lineHeight: "1.6", fontWeight: 500 }}>
                    {alertInfo.message}
                  </p>
                  {alertInfo.detail && (
                    <p style={{ margin: "6px 0 0", fontSize: "13px", color: "var(--text-secondary)", lineHeight: "1.6", wordBreak: "break-word" }}>
                      {alertInfo.detail}
                    </p>
                  )}
                </div>
              </div>
            </div>
            <div className="dialog-footer">
              <button className="btn-primary" onClick={() => setAlertInfo(null)}>确定</button>
            </div>
          </div>
        </div>
      )}

      {/* 压缩对话框 */}
      {compressDialog && (
        <div className="dialog-overlay">
          <div
            className="dialog-content"
            style={{ maxWidth: 400 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-header">
              <h2>压缩</h2>
              <button className="btn-icon" onClick={() => setCompressDialog(null)}><Icon name="x" size={12} /></button>
            </div>
            <div className="dialog-body">
              <label style={{ display:"block", marginBottom:8, fontSize:13, color:"var(--text-secondary)" }}>
                输入压缩包文件名
              </label>
              <input
                className="sftp-path-input"
                style={{ width:"100%", boxSizing:"border-box" }}
                value={compressName}
                onChange={(e) => setCompressName(e.target.value)}
                autoFocus
                onKeyDown={(e) => { if (e.key === "Enter") doCompress(compressName); }}
              />
              <p style={{ margin:"6px 0 0", fontSize:12, color:"var(--text-tertiary)" }}>
                支持 .zip, .tar.gz, .tar 格式
              </p>
            </div>
            <div className="dialog-footer">
              <button className="btn-secondary" onClick={() => setCompressDialog(null)}>取消</button>
              <button
                className="btn-primary"
                onClick={() => doCompress(compressName)}
                disabled={!compressName.trim()}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 解压对话框 */}
      {extractDialog && (
        <div className="dialog-overlay" onClick={() => setExtractDialog(null)}>
          <div
            className="dialog-content"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-header">
              <h2>解压文件</h2>
              <button className="btn-icon" onClick={() => setExtractDialog(null)}><Icon name="x" size={12} /></button>
            </div>
            <div className="dialog-body">
              <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-secondary)" }}>
                压缩包: <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>{extractDialog.entry.name}</span>
              </p>
              <label style={{ display: "block", marginBottom: 8, fontSize: 13, color: "var(--text-secondary)" }}>
                解压到目录（输入或修改目标路径）
              </label>
              <input
                className="sftp-path-input"
                style={{ width: "100%", boxSizing: "border-box" }}
                value={extractDestDir}
                onChange={(e) => setExtractDestDir(e.target.value)}
                autoFocus
                onKeyDown={(e) => { if (e.key === "Enter" && extractDestDir.trim()) doExtract(extractDestDir.trim()); }}
              />
              <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--text-tertiary)" }}>
                默认解压到当前目录下同名文件夹
              </p>
            </div>
            <div className="dialog-footer">
              <button className="btn-secondary" onClick={() => setExtractDialog(null)}>取消</button>
              <button
                className="btn-primary"
                onClick={() => doExtract(extractDestDir.trim())}
                disabled={!extractDestDir.trim()}
              >
                解压
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 压缩/解压进行中遮罩 */}
      {archiveProcessing && (
        <div style={{
          position: "absolute", inset: 0, zIndex: 200,
          background: "rgba(0,0,0,0.45)",
          display: "flex", alignItems: "center", justifyContent: "center",
        }}>
          <div style={{
            display: "flex", flexDirection: "column", alignItems: "center", gap: 14,
            padding: "20px 40px", background: "var(--term-bg, var(--bg-primary))",
            borderRadius: 8, boxShadow: "0 8px 32px rgba(0,0,0,0.3)",
            minWidth: 280,
          }}>
            {/* Pulsing dots */}
            <div style={{ display: "flex", gap: 6 }}>
              {[0, 1, 2].map(i => (
                <div key={i} style={{
                  width: 8, height: 8, borderRadius: "50%", background: "var(--accent-primary)",
                  animation: `sftp-pulse 1.2s ${i * 0.15}s infinite ease-in-out`,
                }} />
              ))}
            </div>
            <span style={{ fontSize: 13, color: "var(--text-primary)", fontWeight: 500 }}>{archiveProcessing}</span>
            {/* Indeterminate progress bar */}
            <div style={{ width: "100%", height: 3, background: "var(--border-color)", borderRadius: 2, overflow: "hidden", position: "relative" }}>
              <div style={{
                position: "absolute", height: "100%", width: "40%", borderRadius: 2,
                background: "var(--accent-primary)",
                animation: "sftp-slide 1.5s infinite ease-in-out",
              }} />
            </div>
          </div>
        </div>
      )}

      {/* 上传选择弹框：提供"浏览系统文件"和"常用路径"两个入口 */}
      {showUploadPicker && (
        <UploadPickerDialog
          history={uploadHistory}
          onPickSystem={handlePickerSystemPick}
          onPickHistory={handleQuickUpload}
          onRemoveHistory={removeUploadHistory}
          onCancel={() => setShowUploadPicker(false)}
        />
      )}

    </div>
  );
}
