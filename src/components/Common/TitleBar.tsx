import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import { useShallow } from "zustand/react/shallow";
import type { TransferInfo } from "../../types";
import { THEME_LIST } from "../../theme/tokens";
import ConfirmDialog from "./ConfirmDialog";
import ImportExportDialog from "../SessionManager/ImportExportDialog";
import { Icon } from "./icons";

function formatTransferDetail(t: TransferInfo): string {
  if (t.state === 1) return "已完成";
  if (t.state === 2) return t.detail || "失败";
  return t.detail || `${Math.round(t.percent * 100)}%`;
}

function getTransferStatusColor(t: TransferInfo): string {
  if (t.state === 2) return "var(--accent-danger)";
  if (t.state === 1) return "var(--accent-success)";
  return "var(--accent-primary)";
}

interface TitleBarProps {
  onOpenSettings?: () => void;
  onOpenAbout?: () => void;
}

export default function TitleBar({
  onOpenSettings,
  onOpenAbout,
}: TitleBarProps) {
  const win = getCurrentWindow();
  // 应用版本号（tauri.conf.json），浏览器调试环境取不到时不显示
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);
  const {
    theme,
    setTheme,
    quickCommands,
    loadQuickCommands,
    tabs,
    activeTabId,
    setActiveTab,
    toggleAiPanel,
    aiPanelOpen,
    splitActive,
    toggleSplit,
    rightPaneActiveTabId,
    focusedPane,
    language,
    setLanguage,
    saveSession,
  } = useAppStore(useShallow((s) => ({
    theme: s.theme,
    setTheme: s.setTheme,
    quickCommands: s.quickCommands,
    loadQuickCommands: s.loadQuickCommands,
    tabs: s.tabs,
    activeTabId: s.activeTabId,
    setActiveTab: s.setActiveTab,
    toggleAiPanel: s.toggleAiPanel,
    aiPanelOpen: s.aiPanelOpen,
    splitActive: s.splitActive,
    toggleSplit: s.toggleSplit,
    rightPaneActiveTabId: s.rightPaneActiveTabId,
    focusedPane: s.focusedPane,
    language: s.language,
    setLanguage: s.setLanguage,
    saveSession: s.saveSession,
  })));

  const [showSettings, setShowSettings] = useState(false);
  // 导入/导出对话框：null 关闭，"export"/"import" 打开对应页签
  const [importExportTab, setImportExportTab] = useState<"export" | "import" | null>(null);
  const [showQuickCmds, setShowQuickCmds] = useState(false);
  const [showThemeMenu, setShowThemeMenu] = useState(false);
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const themeBtnRef = useRef<HTMLButtonElement>(null);
  const [themePopupPos, setThemePopupPos] = useState<{ top: number; left: number } | null>(null);

  // --- Transfer records ---
  const transfers = useAppStore((s) => s.transfers);
  const transferHistory = useAppStore((s) => s.transferHistory);
  const clearTransfers = useAppStore((s) => s.clearTransfers);
  const clearTransferHistory = useAppStore((s) => s.clearTransferHistory);
  const removeTransfer = useAppStore((s) => s.removeTransfer);
  const removeTransferRecord = useAppStore((s) => s.removeTransferRecord);
  const cancelTransfer = useAppStore((s) => s.cancelTransfer);
  const cancelTransferById = useAppStore((s) => s.cancelTransferById);
  const showTransfersPopup = useAppStore((s) => s.transferPopupOpen);
  const setShowTransfersPopup = useAppStore((s) => s.setTransferPopupOpen);
  const prevTransferIdsRef = useRef<Set<string>>(new Set());
  const transferPopupSourceRef = useRef<"auto" | "manual">("manual");
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transferBtnRef = useRef<HTMLButtonElement>(null);
  const [transferPopupPos, setTransferPopupPos] = useState<{ top: number; right: number } | null>(null);
  // Filter transfers by active tab's host (SSH + SFTP to same host share records)
  const activeTransferTab = tabs.find(t => t.id === activeTabId);
  const currentHost = activeTransferTab?.session?.host;
  // Live transfers filtered by host (look up tabId -> tab -> host)
  const hostTransfers = currentHost
    ? transfers.filter(t => {
        const tt = tabs.find(tab => tab.id === t.tabId);
        return tt?.session?.host === currentHost;
      })
    : transfers;
  // Persisted history filtered by host (records have direct host field)
  const hostHistory = currentHost
    ? transferHistory.filter(r => r.host === currentHost)
    : [];
  // Combine live + history (normalize field names), deduplicate by id.
  // Use live transfer ids to avoid double-showing a record that is both
  // in the live store and in the persisted history.
  const liveIds = new Set(hostTransfers.map(r => r.id));
  const combinedTransfers: (typeof hostTransfers[number] & { host?: string })[] = [
    ...hostTransfers,
    ...hostHistory
      .filter(r => !liveIds.has(r.id))
      .map(r => ({ ...r, tabId: r.tab_id })), // normalize tab_id -> tabId
  ].sort((a, b) => {
    // Sort by timestamp descending (newest first)
    const ta = a.timestamp || "";
    const tb = b.timestamp || "";
    if (ta === tb) return 0;
    return ta < tb ? 1 : -1;
  });
  const activeCount = hostTransfers.filter((t) => t.state === 0).length;

  const handleRemoveTransfer = (t: { id: string; state: number; tabId?: string; tab_id?: string }) => {
    // Live transfer (state 0) or completed live transfer: remove from live store
    const liveIds = new Set(transfers.map((tr) => tr.id));
    if (liveIds.has(t.id)) {
      removeTransfer(t.id);
    }
    // If it's in persisted history, remove from there too
    const historyIds = new Set(transferHistory.map((r) => r.id));
    if (historyIds.has(t.id)) {
      removeTransferRecord(t.id);
    }
  };

  const handleClearAll = () => {
    clearTransfers();
    clearTransferHistory();
  };

  // Auto-open popup when a new transfer starts (including small files that complete instantly)
  useEffect(() => {
    const currentIds = new Set(transfers.map((t) => t.id));
    const hasNew = transfers.some(
      (t) => !prevTransferIdsRef.current.has(t.id)
    );
    if (hasNew) {
      transferPopupSourceRef.current = "auto";
      setShowTransfersPopup(true);
      setShowSettings(false);
      setShowQuickCmds(false);
      // Clear any pending auto-close timer since a new transfer started
      if (autoCloseTimerRef.current) {
        clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = null;
      }
    }
    prevTransferIdsRef.current = currentIds;
  }, [transfers]);

  // Calculate transfer popup position when it opens
  useEffect(() => {
    if (showTransfersPopup && transferBtnRef.current) {
      const rect = transferBtnRef.current.getBoundingClientRect();
      const POPUP_WIDTH = 380;
      // Position below the button, right-aligned to the button's right edge
      const right = window.innerWidth - rect.right;
      const top = rect.bottom + 4;
      // Ensure popup doesn't go off-screen on the left
      if (right + POPUP_WIDTH > window.innerWidth) {
        setTransferPopupPos({ top, right: Math.max(0, window.innerWidth - POPUP_WIDTH - 8) });
      } else {
        setTransferPopupPos({ top, right });
      }
    } else {
      setTransferPopupPos(null);
    }
  }, [showTransfersPopup]);

  // Calculate theme popup position when it opens
  useEffect(() => {
    if (showThemeMenu && themeBtnRef.current) {
      const rect = themeBtnRef.current.getBoundingClientRect();
      const POPUP_WIDTH = 120;
      const left = rect.left + rect.width / 2 - POPUP_WIDTH / 2;
      const top = rect.bottom + 4;
      setThemePopupPos({ top, left: Math.max(8, Math.min(left, window.innerWidth - POPUP_WIDTH - 8)) });
    } else {
      setThemePopupPos(null);
    }
  }, [showThemeMenu]);

  // Auto-close popup 3s after all transfers complete (only for auto-opened popup)
  useEffect(() => {
    if (!showTransfersPopup) return;
    if (transferPopupSourceRef.current !== "auto") return;
    const hasActive = transfers.some((t) => t.state === 0);
    if (!hasActive && transfers.length > 0) {
      // All transfers complete — auto-close after 3s
      if (autoCloseTimerRef.current) clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = setTimeout(() => {
        setShowTransfersPopup(false);
        transferPopupSourceRef.current = "manual";
        autoCloseTimerRef.current = null;
      }, 3000);
    }
    return () => {
      if (autoCloseTimerRef.current) {
        clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = null;
      }
    };
  }, [transfers, showTransfersPopup]);

  // Load quick commands on first render
  useState(() => {
    loadQuickCommands();
  });

  const handleMinimize = () => win.minimize();
  const handleClose = () => setShowCloseConfirm(true);
  const handleMaximize = () => win.toggleMaximize();

  const closingRef = useRef(false);

  const doClose = async () => {
    closingRef.current = true;
    setShowCloseConfirm(false);
    await invoke("close_all_sessions");
    await invoke("exit_app");
  };

  // Handle Alt+F4 / system close via onCloseRequested
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      unlisten = await win.onCloseRequested(async (event) => {
        if (closingRef.current) return;
        event.preventDefault();
        setShowCloseConfirm(true);
      });
    })();
    return () => { unlisten?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New tab: switch to welcome tab or create a new one
  const handleNewTab = () => {
    const welcomeTab = tabs.find((t) => t.kind === "welcome");
    if (welcomeTab) {
      setActiveTab(welcomeTab.id);
    } else {
      const newId = crypto.randomUUID();
      useAppStore.setState((state) => ({
        tabs: [...state.tabs, { id: newId, title: "主页", kind: "welcome" as const, connected: false }],
        activeTabId: newId,
      }));
    }
  };

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const rightTab = tabs.find((t) => t.id === rightPaneActiveTabId);
  const contextTab = splitActive ? (focusedPane === "right" ? rightTab : activeTab) : activeTab;
  const isTerminal = contextTab?.kind === "terminal";
  const aiOpen = isTerminal && contextTab && aiPanelOpen[contextTab.id];

  const handleExport = () => {
    setShowSettings(false);
    setImportExportTab("export");
  };

  const handleImport = () => {
    setShowSettings(false);
    setImportExportTab("import");
  };

  const handleLanguageToggle = () => {
    setShowSettings(false);
    const newLang = language === "zh" ? "en" : "zh";
    setLanguage(newLang);
  };

  const titleBarStyle = useAppStore((s) => s.titleBarStyle);
  // SFTP 面板位置（底部/右侧）切换：与设置页"面板"共用同一 store action，
  // 写入即持久化到配置，下次启动自动恢复
  const sftpLayout = useAppStore((s) => s.sftpLayout);
  const setSftpLayout = useAppStore((s) => s.setSftpLayout);
  // SFTP 面板显示/隐藏（当前上下文标签页）：底部模式收起后零残留，靠此按钮恢复，与命令栏开关同款交互
  const sftpExpandedMap = useAppStore((s) => s.sftpExpanded);
  const setSftpExpanded = useAppStore((s) => s.setSftpExpanded);
  const sftpVisible = contextTab ? (sftpExpandedMap[contextTab.id] ?? sftpLayout === "right") : false;
  // 命令栏显示/隐藏：收起后不占布局，改由标题栏按钮切换（全局状态）
  const commandBarCollapsed = useAppStore((s) => s.commandBarCollapsed);
  const setCommandBarCollapsed = useAppStore((s) => s.setCommandBarCollapsed);

  const actionsSection = (
    <div
      className="title-bar-actions"
      // 阻止 mousedown 默认的焦点转移：点击 AI/主题/传输/设置等按钮后
      // 终端保持焦点，无需再点击终端才能继续输入
      onMouseDown={(e) => e.preventDefault()}
    >
        {/* AI assistant toggle — leftmost button */}
        {isTerminal && (
          <button
            className="title-bar-btn"
            title="AI 助手"
            onClick={() => contextTab && toggleAiPanel(contextTab.id)}
            style={aiOpen ? { color: "var(--accent-primary)" } : undefined}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
          </button>
        )}

        {/* SFTP 面板位置切换：图标显示当前布局（底部横栏 / 右侧竖栏），点击切换并持久化 */}
        {isTerminal && (
          <button
            className="title-bar-btn"
            title={sftpLayout === "bottom" ? "FTP 面板位置：底部（点击切换到右侧）" : "FTP 面板位置：右侧（点击切换到底部）"}
            onClick={() => setSftpLayout(sftpLayout === "bottom" ? "right" : "bottom")}
          >
            <Icon name={sftpLayout === "bottom" ? "panelBottom" : "panelRight"} size={16} />
          </button>
        )}

        {/* SFTP 面板显示/隐藏：展开态高亮；收起后入口仅在此（含底部模式工具栏 ▼ 收起后） */}
        {isTerminal && contextTab && (
          <button
            className="title-bar-btn"
            title={sftpVisible ? "隐藏 SFTP 面板" : "显示 SFTP 面板"}
            onClick={() => setSftpExpanded(contextTab.id, !sftpVisible)}
            style={sftpVisible ? { color: "var(--accent-primary)" } : undefined}
          >
            <Icon name="folder" size={16} />
          </button>
        )}

        {/* 命令栏显示/隐藏：收起后不占布局，改由标题栏按钮切换 */}
        {isTerminal && (
          <button
            className="title-bar-btn"
            title={commandBarCollapsed ? "显示命令栏" : "隐藏命令栏"}
            onClick={() => setCommandBarCollapsed(!commandBarCollapsed)}
            style={commandBarCollapsed ? undefined : { color: "var(--accent-primary)" }}
          >
            <Icon name="commandBar" size={16} />
          </button>
        )}

        {/* Split layout toggle */}
        <button
          className="title-bar-btn"
          title={splitActive ? "关闭分屏" : "开启分屏"}
          onClick={() => toggleSplit()}
          style={splitActive ? { color: "var(--accent-primary)" } : undefined}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>
        </button>

        {/* Theme selector - dropdown */}
        <div className="title-bar-action-group">
          <div className="title-bar-dd-wrap">
            <button
              ref={themeBtnRef}
              className="title-bar-btn"
              title="切换主题"
              onClick={() => {
                setShowThemeMenu(!showThemeMenu);
                setShowSettings(false);
                setShowTransfersPopup(false);
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="13.5" cy="6.5" r="1.5"/><circle cx="17.5" cy="10.5" r="1.5"/><circle cx="8.5" cy="7.5" r="1.5"/><circle cx="6.5" cy="12.5" r="1.5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125 0-.927.747-1.688 1.688-1.688h1.999c3.108 0 5.54-2.523 5.54-5.625C21.99 6.482 17.524 2 12 2z"/></svg>
            </button>
            {showThemeMenu && themePopupPos && createPortal(
              <>
                <div className="transfer-popup-backdrop" onClick={() => setShowThemeMenu(false)} onContextMenu={(e) => { e.preventDefault(); setShowThemeMenu(false); }} />
                <div
                  className="title-bar-dropdown"
                  style={{ position: 'fixed', top: themePopupPos.top, left: themePopupPos.left, transform: 'none', zIndex: 10000 }}
                  // 保持终端焦点：点击弹窗内选项不转移焦点
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {THEME_LIST.map((t) => (
                    <div
                      key={t.id}
                      className={`dropdown-item ${theme === t.id ? 'active' : ''}`}
                      onClick={() => {
                        setTheme(t.id);
                        setShowThemeMenu(false);
                      }}
                    >
                      <span>{t.name}</span>
                    </div>
                  ))}
                </div>
              </>,
              document.body
            )}
          </div>
        </div>

                {/* Transfer records */}
        <div className="title-bar-action-group">
          <button
            ref={transferBtnRef}
            className={`title-bar-btn ${showTransfersPopup ? "title-bar-btn-active" : ""}`}
            title="传输记录"
            onClick={() => {
              transferPopupSourceRef.current = "manual";
              setShowTransfersPopup(!showTransfersPopup);
              setShowSettings(false);
              setShowQuickCmds(false);
              setShowThemeMenu(false);
            }}
            style={activeCount > 0 && !showTransfersPopup ? { color: "var(--accent-primary)" } : undefined}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12"/><path d="M7 8l5-5 5 5"/><path d="M12 21V9"/><path d="M17 16l5 5-5-5"/><path d="M7 16l-5 5 5-5"/></svg>
            {activeCount > 0 && <span className="transfer-badge">{activeCount}</span>}
          </button>
          {showTransfersPopup && transferPopupPos && createPortal(
            <>
              <div className="transfer-popup-backdrop" onClick={() => setShowTransfersPopup(false)} />
              <div
                className="title-bar-dropdown title-bar-dropdown-right transfer-popup"
                style={{ position: 'fixed', top: transferPopupPos.top, right: transferPopupPos.right, left: 'auto', transform: 'none', zIndex: 10000 }}
                // 保持终端焦点：点击弹窗内按钮/选项不转移焦点
                onMouseDown={(e) => e.preventDefault()}
              >
                <div className="transfer-popup-header">
                  <span className="transfer-popup-title">传输记录</span>
                  <button
                    className="transfer-popup-clear"
                    onClick={handleClearAll}
                    disabled={combinedTransfers.length === 0}
                  >
                    清空
                  </button>
                </div>
                <div className="transfer-popup-list">
                  {combinedTransfers.length === 0 ? (
                    <div className="dropdown-empty">
                      {currentHost ? `暂无 ${currentHost} 的传输记录` : '暂无传输记录'}
                    </div>
                  ) : (
                    combinedTransfers.map((t) => {
                      // For completed downloads, detail contains the local file path
                      const isDownloadedFile = !t.is_upload && t.state === 1 && t.detail && (t.detail.includes("/") || t.detail.includes("\\"));
                      return (
                      <div
                        key={t.id}
                        className="transfer-popup-item"
                        style={{
                          cursor: isDownloadedFile ? "pointer" : "default",
                        }}
                        onClick={async () => {
                          if (isDownloadedFile && t.detail) {
                            try { await invoke("open_path_in_explorer", { path: t.detail }); } catch { /* */ }
                          }
                        }}
                        title={isDownloadedFile ? `点击打开: ${t.detail}` : undefined}
                      >
                        <div className="transfer-popup-item-header">
                          <span className="transfer-popup-name">
                            <span style={{ color: t.is_upload ? "var(--accent-warning, #ff9f0a)" : "var(--accent-primary, #0a84ff)", display: "inline-flex", verticalAlign: "-2px", marginRight: 2 }}>
                              <Icon name={t.is_upload ? "upload" : "download"} size={11} />
                            </span>
                            {t.name}
                          </span>
                          <span
                            className="transfer-popup-status"
                            style={{ color: getTransferStatusColor(t) }}
                          >
                            {formatTransferDetail(t)}
                          </span>
                          {t.state === 0 && (
                            <button
                              className="transfer-popup-cancel"
                              title="取消传输"
                              onClick={(e) => { e.stopPropagation(); cancelTransferById(t.tabId, t.id); }}
                            >
                              <Icon name="x" size={12} />
                            </button>
                          )}
                          {t.state !== 0 && (
                            <button
                              className="transfer-popup-delete"
                              title="删除记录"
                              onClick={(e) => { e.stopPropagation(); handleRemoveTransfer(t); }}
                            >
                              <Icon name="remove" size={12} />
                            </button>
                          )}
                        </div>
                        <div className="transfer-popup-time">
                          {t.timestamp}
                          {isDownloadedFile && (
                            <span style={{ marginLeft: 8, fontSize: 10, color: "var(--accent-primary)", cursor: "pointer" }}>打开文件夹</span>
                          )}
                        </div>
                        <div className="transfer-popup-progress">
                          <div
                            className="transfer-popup-progress-fill"
                            style={{
                              width: `${Math.min(t.percent * 100, 100)}%`,
                              background: getTransferStatusColor(t),
                            }}
                          />
                        </div>
                      </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>,
            document.body
          )}
        </div>

        {/* Settings - direct dialog */}
        <div className="title-bar-action-group">
          <button
            className="title-bar-btn"
            title="设置"
            onClick={() => {
              setShowSettings(false);
              onOpenSettings?.();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 012.83 0l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
          </button>
          {showSettings && (
            <div className="title-bar-dropdown title-bar-dropdown-right settings-menu">
              <div className="settings-menu-item" onClick={handleExport}>
                <span className="menu-icon"><Icon name="upload" size={13} /></span>
                <span>导出连接</span>
              </div>
<div className="settings-menu-item" onClick={handleImport}>
<span className="menu-icon"><Icon name="download" size={13} /></span>
<span>导入连接</span>
</div>
<div className="settings-menu-divider" />
              <div className="settings-menu-item" onClick={handleLanguageToggle}>
                <span className="menu-icon"><Icon name="globe" size={13} /></span>
                <span>{language === "zh" ? "Switch to English" : "切换到中文"}</span>
              </div>
              <div
                className="settings-menu-item"
                onClick={() => {
                  setShowSettings(false);
                  onOpenAbout?.();
                }}
              >
                <span className="menu-icon"><Icon name="info" size={13} /></span>
                <span>关于</span>
              </div>
            </div>
          )}
        </div>
      </div>
    );

  const windowControls = (
    <div className="window-controls">
      <button className="win-btn win-btn-minimize" title="最小化" onClick={handleMinimize}>
        <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 6h8" stroke="currentColor" strokeWidth="1" strokeLinecap="round"/></svg>
      </button>
      <button className="win-btn win-btn-maximize" title="最大化" onClick={handleMaximize}>
        <svg width="12" height="12" viewBox="0 0 12 12"><rect x="2" y="2" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1" fill="none"/></svg>
      </button>
      <button className="win-btn win-btn-close" title="关闭" onClick={handleClose}>
        <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1" strokeLinecap="round"/></svg>
      </button>
    </div>
  );

  const appInfo = (
    <div className="title-bar-app-info" data-tauri-drag-region>
      <svg className="title-bar-app-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
      <span>Dshell</span>
      {appVersion && <span className="title-bar-version">v{appVersion}</span>}
    </div>
  );

  return (
    <div className={`title-bar${titleBarStyle === "win" ? " title-bar-win" : ""}`} data-tauri-drag-region>
      {titleBarStyle === "mac" ? (
        <>
          <div className="traffic-lights">
            <button className="traffic-light traffic-close" title="关闭" onClick={handleClose}>
              <svg width="8" height="8" viewBox="0 0 8 8"><path d="M1.5 1.5 L6.5 6.5 M6.5 1.5 L1.5 6.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
            </button>
            <button className="traffic-light traffic-minimize" title="最小化" onClick={handleMinimize}>
              <svg width="8" height="8" viewBox="0 0 8 8"><path d="M1.5 4 L6.5 4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
            </button>
            <button className="traffic-light traffic-maximize" title="最大化" onClick={handleMaximize}>
              <svg width="8" height="8" viewBox="0 0 8 8"><rect x="1.5" y="1.5" width="5" height="5" rx="0.5" stroke="currentColor" strokeWidth="1.2" fill="none"/></svg>
            </button>
          </div>
          <div className="title-bar-center" data-tauri-drag-region>Dshell{appVersion && <span className="title-bar-version">v{appVersion}</span>}</div>
          {actionsSection}
        </>
      ) : (
        <>
          {appInfo}
          <div className="title-bar-center" />
          {actionsSection}
          {windowControls}
        </>
      )}

      {showCloseConfirm && (
        <ConfirmDialog
          title="关闭确认"
          message="确认退出 Dshell？"
          confirmLabel="确认"
          cancelLabel="取消"
          onConfirm={doClose}
          onCancel={() => setShowCloseConfirm(false)}
        />
      )}

      {/* 连接导入/导出对话框 */}
      {importExportTab && (
        <ImportExportDialog
          initialTab={importExportTab}
          onClose={() => setImportExportTab(null)}
        />
      )}
    </div>
  );
}
