import { useEffect, useState, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./store/appStore";
import { useShallow } from "zustand/react/shallow";
import { getThemeTokens, getThemeMode, UI_FONT_STACK } from "./theme/tokens";
import TabBar from "./components/Tabs/TabBar";
import TitleBar from "./components/Common/TitleBar";
import ResourceMonitor from "./components/Sidebar/ResourceMonitor";
import WelcomePage from "./components/SessionManager/WelcomePage";
import TerminalView from "./components/Terminal/TerminalView";
import { Allotment } from "allotment";
import "allotment/dist/style.css";
import { DockerPanel } from "./components/Docker/DockerPanel";
import { DatabasePanel } from "./components/Database/DatabasePanel";
import { PgPanel } from "./components/Database/PgPanel";
import { RedisPanel } from "./components/Redis/RedisPanel";
import SftpView from "./components/Sftp/SftpView";

import ErrorBoundary from "./components/Common/ErrorBoundary";
import { AiPanel } from "./components/AiAssistant/AiPanel";
import SettingsDialog from "./components/Common/SettingsDialog";
import AboutDialog from "./components/Common/AboutDialog";
import FileViewerDialog from "./components/Common/FileViewerDialog";
import CommandPalette from "./components/Common/CommandPalette";
import ShortcutCheatSheet from "./components/Common/ShortcutCheatSheet";
import GlobalTooltip from "./components/Common/GlobalTooltip";
import McpConfirmDialog from "./components/Common/McpConfirmDialog";
import { Icon } from "./components/Common/icons";
import { useDialogA11y, useIconButtonLabels } from "./hooks/useDialogA11y";
import "./App.css";

export default function App() {
  const {
    tabs,
    activeTabId,
    rightPaneActiveTabId,
    splitActive,
    tabPane,
    focusedPane,
    setFocusedPane,
    theme,
    initSessionEventListener,
    initAiEventListener,
    loadAiConfig,
    loadConfig,
    fontFamily,
    fontSize,
    collapseSidebarDefault,
    showBottomBar: showBottomBarSetting,
    aiPanelOpen,
    toggleAiPanel,
    transfers,
    transferPopupOpen,
    setTransferPopupOpen,
    loadTransferHistory,
    requestTerminalFocus,
    systemDark,
    initSystemTheme,
  } = useAppStore(useShallow((s) => ({
    tabs: s.tabs,
    activeTabId: s.activeTabId,
    rightPaneActiveTabId: s.rightPaneActiveTabId,
    splitActive: s.splitActive,
    tabPane: s.tabPane,
    focusedPane: s.focusedPane,
    setFocusedPane: s.setFocusedPane,
    theme: s.theme,
    initSessionEventListener: s.initSessionEventListener,
    initAiEventListener: s.initAiEventListener,
    loadAiConfig: s.loadAiConfig,
    loadConfig: s.loadConfig,
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    collapseSidebarDefault: s.collapseSidebarDefault,
    showBottomBar: s.showBottomBar,
    aiPanelOpen: s.aiPanelOpen,
    toggleAiPanel: s.toggleAiPanel,
    transfers: s.transfers,
    transferPopupOpen: s.transferPopupOpen,
    setTransferPopupOpen: s.setTransferPopupOpen,
    loadTransferHistory: s.loadTransferHistory,
    requestTerminalFocus: s.requestTerminalFocus,
    systemDark: s.systemDark,
    initSystemTheme: s.initSystemTheme,
  })));
  const sftpEntries = useAppStore((s) => s.sftpEntries);
  const sftpSelectedCounts = useAppStore((s) => s.sftpSelectedCounts);
  const sftpPath = useAppStore((s) => s.sftpPath);
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const rightTab = tabs.find((t) => t.id === rightPaneActiveTabId);
  // The tab that AI panel reads context from: based on which pane was last focused
  const aiContextTab = splitActive ? (focusedPane === "right" ? rightTab : activeTab) : activeTab;
  const aiContextTabId = aiContextTab?.id ?? activeTabId;
  // Hide sidebar when a Docker management tab or a container terminal tab is active
  const hideSidebar = splitActive || activeTab?.kind === "docker" || activeTab?.kind === "database" || activeTab?.kind === "redis" || activeTab?.kind === "pg" || activeTab?.kind === "sftp" || activeTab?.isContainer === true;

  // Force-collapse sidebar when switching to FTP/Docker/DB tabs (belt-and-suspenders)
  useEffect(() => {
    if (hideSidebar) {
      setSidebarCollapsed(true);
    }
  }, [hideSidebar]);

  // 全局弹窗无障碍：自动为所有 .dialog-overlay 注入焦点圈定与 ARIA 语义
  useDialogA11y();
  // 纯图标按钮：把 title 同步为 aria-label，供屏幕阅读器命名
  useIconButtonLabels();
  const tokens = getThemeTokens(theme);
  const [showSettings, setShowSettings] = useState(false);
  // 设置弹框打开页：AI 聊天"去配置"事件会切到 ai 页
  const [settingsPage, setSettingsPage] = useState<"appearance" | "ai">("appearance");
  const [showAbout, setShowAbout] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(collapseSidebarDefault);
  const setCollapseSidebarDefault = useAppStore((s) => s.setCollapseSidebarDefault);

  // AI 聊天空状态的"去配置"按钮通过该事件直达设置 AI 页
  useEffect(() => {
    const openAiSettings = () => {
      setSettingsPage("ai");
      setShowSettings(true);
    };
    window.addEventListener("open-ai-settings", openAiSettings);
    return () => window.removeEventListener("open-ai-settings", openAiSettings);
  }, []);

  useEffect(() => {
    setSidebarCollapsed(collapseSidebarDefault);
  }, [collapseSidebarDefault]);
  const [sidebarWidth, setSidebarWidth] = useState(220);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [aiPanelWidth, setAiPanelWidth] = useState(380);
  const [isResizing, setIsResizing] = useState(false);

  // Initialize session event listener on mount
  useEffect(() => {
    const unlistenPromise = initSessionEventListener();
    return () => {
      unlistenPromise.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全局快捷键：标签切换与关闭（捕获阶段，终端聚焦时也生效）
  // Ctrl+Shift+T            撤销关闭标签
  // Ctrl+Tab/Ctrl+Shift+Tab 切换下一个/上一个标签
  // Ctrl+1~9                直达第 N 个标签
  // Ctrl+Shift+W            关闭当前标签（不用 Ctrl+W，避免拦截 shell 的向前删词）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const s = useAppStore.getState();
      // Ctrl+Shift+T：撤销关闭标签
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        e.stopPropagation();
        s.reopenClosedTab();
        return;
      }

      // Ctrl+Shift+W：关闭当前活动标签（分屏时关闭焦点面板的活动标签）
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "w") {
        const activeTab = s.tabs.find((t) => t.id === (s.splitActive && s.focusedPane === "right" ? s.rightPaneActiveTabId : s.activeTabId));
        // 仅在有活动标签且不是主页时关闭
        if (activeTab && activeTab.kind !== "welcome") {
          e.preventDefault();
          e.stopPropagation();
          s.closeTab(activeTab.id);
        }
        return;
      }

      // Ctrl+Tab / Ctrl+Shift+Tab：切换标签
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        // 当前焦点面板的可切换标签列表（排除主页）
        const pane = s.splitActive ? s.focusedPane : "left";
        const paneTabs = s.splitActive
          ? s.tabs.filter((t) => (s.tabPane[t.id] ?? "left") === pane)
          : s.tabs;
        const paneActiveId = pane === "right" ? s.rightPaneActiveTabId : s.activeTabId;
        const switchable = paneTabs.filter((t) => t.kind !== "welcome");
        if (switchable.length < 2) return;
        const currentIdx = switchable.findIndex((t) => t.id === paneActiveId);
        const nextIdx = e.shiftKey
          ? (currentIdx - 1 + switchable.length) % switchable.length
          : (currentIdx + 1) % switchable.length;
        s.setPaneActiveTab(pane, switchable[nextIdx].id);
        return;
      }

      // Ctrl+R：打开当前聚焦终端的历史命令搜索（拦截，避免 WebView2 刷新页面导致"退出终端"）
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        e.stopPropagation();
        const historyTabId = s.splitActive && s.focusedPane === "right" ? s.rightPaneActiveTabId : s.activeTabId;
        if (historyTabId) {
          window.dispatchEvent(new CustomEvent("dshell-open-history", { detail: { tabId: historyTabId } }));
        }
        return;
      }

      // Ctrl+1~9：直达第 N 个标签（当前焦点面板内，排除主页）
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const pane = s.splitActive ? s.focusedPane : "left";
        const paneTabs = s.splitActive
          ? s.tabs.filter((t) => (s.tabPane[t.id] ?? "left") === pane)
          : s.tabs;
        const switchable = paneTabs.filter((t) => t.kind !== "welcome");
        const idx = parseInt(e.key, 10) - 1;
        if (idx < switchable.length) {
          e.preventDefault();
          e.stopPropagation();
          s.setPaneActiveTab(pane, switchable[idx].id);
        }
        return;
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);

  // Prevent system context menu globally (right-click on non-interactive areas)
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      // Allow context menu only on elements that explicitly need it
      const target = e.target as HTMLElement;
      // Allow on inputs, textareas, and elements with onContextMenu
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
        return;
      }
      // Check if the element or any ancestor has a custom context menu handler
      let el: HTMLElement | null = target;
      while (el) {
        if (el.dataset.customContextMenu === "true" || el.classList.contains("sftp-file-area") || el.classList.contains("sftp-tree") || el.classList.contains("terminal-container")) {
          return; // Let the component's handler deal with it
        }
        el = el.parentElement;
      }
      // Block system context menu everywhere else
      e.preventDefault();
    };
    document.addEventListener("contextmenu", handler, true);
    return () => document.removeEventListener("contextmenu", handler, true);
  }, []);

  // Load all config + init AI + load transfer history on mount
  useEffect(() => {
    initSystemTheme();
    loadConfig();
    loadAiConfig();
    loadTransferHistory();
    const unlistenPromise = initAiEventListener();
    return () => {
      unlistenPromise.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply CSS variables from theme tokens
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--bg-primary", tokens.bgPrimary);
    root.style.setProperty("--bg-secondary", tokens.bgSecondary);
    root.style.setProperty("--bg-tertiary", tokens.bgTertiary);
    root.style.setProperty("--bg-hover", tokens.bgHover);
    root.style.setProperty("--bg-active", tokens.bgActive);
    root.style.setProperty("--text-primary", tokens.textPrimary);
    root.style.setProperty("--text-secondary", tokens.textSecondary);
    root.style.setProperty("--text-muted", tokens.textMuted);
    root.style.setProperty("--border-color", tokens.borderColor);
    root.style.setProperty("--border-color-light", tokens.borderColorLight);
    root.style.setProperty("--accent-primary", tokens.accentPrimary);
    root.style.setProperty("--accent-success", tokens.accentSuccess);
    root.style.setProperty("--accent-warning", tokens.accentWarning);
    root.style.setProperty("--accent-danger", tokens.accentDanger);
    root.style.setProperty("--accent", tokens.accentPrimary);
    root.style.setProperty("--term-bg", tokens.termBg);
    root.style.setProperty("--term-fg", tokens.termFg);
    root.style.setProperty("--term-cursor", tokens.termCursor);
    root.style.setProperty("--term-selection", tokens.termSelection);
    root.style.setProperty("--sidebar-width", `${tokens.sidebarWidth}px`);
    root.style.setProperty("--tab-bar-height", `${tokens.tabBarHeight}px`);
    root.style.setProperty("--font-family", fontFamily || tokens.fontFamily);
    // --font-ui：界面 chrome 字体；--font-mono：终端/代码字体（与 --font-family 同值，统一命名用）
    root.style.setProperty("--font-ui", UI_FONT_STACK);
    root.style.setProperty("--font-mono", fontFamily || tokens.fontFamily);
    root.style.setProperty("--font-size", `${fontSize}px`);
    root.style.setProperty("--bg-image", tokens.backgroundImage || "none");
    root.style.setProperty("--section-bg", tokens.backgroundImage ? tokens.termBg : tokens.bgSecondary);
    // Mark image-theme on root so CSS can make dialogs/menus opaque while
    // keeping SFTP panel transparent to show the background image.
    root.setAttribute("data-bg-image", tokens.backgroundImage ? "true" : "false");
    // 明暗模式标记：CSS 据此切换 elevation 阴影/内高光的强度（深色需要更重阴影 + 顶部内高光）
    root.setAttribute("data-theme-mode", getThemeMode(theme));
  }, [tokens, theme, fontFamily, fontSize, systemDark]);

  const showAiPanel = aiContextTab?.kind === "terminal" && aiPanelOpen[aiContextTabId];

  // 设计原则：AI 对话与 shell tab 一一绑定。面板开关/会话都按 tab 记忆，
  // 切换 tab 不做任何"结转"——B tab 只显示 B 自己的对话，避免串会话的错觉。

  const renderTabContent = (tab: typeof activeTab) => {
    if (!tab) return <WelcomePage />;
    if (tab.kind === "welcome") return <WelcomePage tabId={tab.id} />;
    if (tab.kind === "terminal" && tab.session) {
      return <TerminalView key={tab.id} tabId={tab.id} session={tab.session} />;
    }
    if (tab.kind === "docker" && tab.sourceTabId) {
      return <DockerPanel key={tab.id} sourceTabId={tab.sourceTabId} />;
    }
    if (tab.kind === "database" && tab.sourceTabId) {
      return <DatabasePanel key={tab.id} sourceTabId={tab.sourceTabId} />;
    }
    if (tab.kind === "pg" && tab.sourceTabId) {
      return <PgPanel key={tab.id} sourceTabId={tab.sourceTabId} />;
    }
    if (tab.kind === "redis" && tab.sourceTabId) {
      return <RedisPanel key={tab.id} sourceTabId={tab.sourceTabId} />;
    }
    if (tab.kind === "sftp" && tab.session) {
      return <SftpView key={tab.id} tabId={tab.id} session={tab.session} />;
    }
    return <WelcomePage />;
  };

  // Render a pane's tab content as a hidden stack. Persistent panels
  // (docker/database/pg/redis/welcome) stay mounted so their internal state
  // (query tabs, SQL editor, trees, dialogs, search inputs) survives tab
  // switches; the active one is shown via display:contents. Terminal/SFTP
  // tabs keep the unmount/remount path — they already persist output via the
  // connectedTabs cache and the backend session.
  const renderTabStack = (pane: "left" | "right") => {
    const paneActiveId = pane === "left" ? activeTabId : rightPaneActiveTabId;
    const paneTabs = splitActive
      ? tabs.filter((t) => (tabPane[t.id] ?? "left") === pane)
      : tabs;
    const active = paneTabs.find((t) => t.id === paneActiveId);
    if (!active) return <WelcomePage />;
    return (
      <>
        {paneTabs.map((t) => {
          const isActive = t.id === paneActiveId;
          const keepMounted =
            t.kind === "docker" ||
            t.kind === "database" ||
            t.kind === "pg" ||
            t.kind === "redis" ||
            t.kind === "welcome";
          // Terminal/SFTP tabs: render only when active (preserve via cache)
          if (!keepMounted && !isActive) return null;
          return (
            <div
              key={t.id}
              className="tab-stack-panel"
              style={isActive ? { display: "contents" } : { display: "none" }}
            >
              {/* tab-fade-in：活动面板切换时 120ms 进场淡入 */}
              <ErrorBoundary>
                <div className="tab-fade-in">{renderTabContent(t)}</div>
              </ErrorBoundary>
            </div>
          );
        })}
      </>
    );
  };

  // Handle AI panel resize
  const handleResizeStart = (e: React.MouseEvent) => {
    setIsResizing(true);
    const startX = e.clientX;
    const startWidth = aiPanelWidth;

    const handleMouseMove = (e: MouseEvent) => {
      const delta = startX - e.clientX;
      const newWidth = Math.max(280, Math.min(600, startWidth + delta));
      setAiPanelWidth(newWidth);
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // Handle sidebar resize
  const handleSidebarResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    setSidebarResizing(true);
    const startX = e.clientX;
    const startWidth = sidebarWidth;

    const handleMouseMove = (e: MouseEvent) => {
      const delta = e.clientX - startX;
      const newWidth = Math.max(160, Math.min(400, startWidth + delta));
      setSidebarWidth(newWidth);
    };

    const handleMouseUp = () => {
      setSidebarResizing(false);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  // --- Transfer status bar ---
  const activeTransfers = transfers.filter((t) => t.state === 0);
  const completedTransfers = transfers.filter((t) => t.state === 1);
  const uploadingCount = activeTransfers.filter((t) => t.is_upload).length;
  const downloadingCount = activeTransfers.filter((t) => !t.is_upload).length;
  const overallPercent = activeTransfers.length > 0
    ? activeTransfers.reduce((sum, t) => sum + t.percent, 0) / activeTransfers.length
    : 0;

  const [autoHideTransferInfo, setAutoHideTransferInfo] = useState(false);
  const prevActiveCountRef = useRef(0);
  useEffect(() => {
    if (activeTransfers.length > 0) {
      setAutoHideTransferInfo(false);
    } else if (prevActiveCountRef.current > 0) {
      const timer = setTimeout(() => setAutoHideTransferInfo(true), 3000);
      prevActiveCountRef.current = activeTransfers.length;
      return () => clearTimeout(timer);
    }
    prevActiveCountRef.current = activeTransfers.length;
  }, [activeTransfers.length]);

  const showTransferInfo = !autoHideTransferInfo && (activeTransfers.length > 0 || completedTransfers.length > 0);

  // 单个分屏的底部状态栏：左侧为该分屏活动标签的路径/条目数，右侧为全局传输摘要。
  // 首页（welcome）标签不显示状态栏——welcome 标签会复用已关闭终端的 tabId（如 "welcome"），
  // sftpPath/cwd 按 tabId 存储可能残留旧会话数据，因此按 kind 屏蔽。
  // 分屏模式下每个分屏各渲染一条；非分屏为整窗一条。
  const renderPaneStatusBar = (pane: "left" | "right" | "single") => {
    const paneActiveId = pane === "right" ? rightPaneActiveTabId : activeTabId;
    const paneTab = tabs.find((t) => t.id === paneActiveId);
    if (!paneTab || paneTab.kind === "welcome") return null;
    const path = sftpPath[paneTab.id];
    const cwd = paneTab.cwd ?? '';
    // 显示规则与原全局状态栏一致：设置开启恒显示；否则仅有 SFTP 面板或传输摘要时显示
    if (!showBottomBarSetting && !path && !showTransferInfo) return null;
    return (
      <div className="bottom-status-bar">
        <div className="bottom-status-left">
          {path ? (
            <>
              <span className="bottom-status-cwd" title={path}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ marginRight: "4px", flexShrink: 0, verticalAlign: "middle" }}><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>
                {path}
              </span>
              <span className="bottom-status-sftp-counts">
                <span className="sep">·</span>
                <span>共 {sftpEntries[paneTab.id]?.length ?? 0} 项</span>
                {(sftpSelectedCounts[paneTab.id] ?? 0) > 0 && (
                  <span className="bottom-status-selected">已选 {sftpSelectedCounts[paneTab.id]} 项</span>
                )}
              </span>
            </>
          ) : cwd ? (
            <span className="bottom-status-cwd" title={cwd}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ marginRight: "4px", flexShrink: 0, verticalAlign: "middle" }}><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>
              {cwd}
            </span>
          ) : paneTab.kind === "terminal" ? (
            <span className="bottom-status-cwd" style={{ color: "var(--text-muted)" }}>~</span>
          ) : null}
        </div>
        {showTransferInfo && (
          <div
            className={`bottom-status-right${transferPopupOpen ? " active" : ""}`}
            title={transferPopupOpen ? "点击收起传输列表" : "点击查看传输列表"}
            onClick={() => setTransferPopupOpen(!transferPopupOpen)}
          >
            {uploadingCount > 0 && (
              <span className="status-transfer-count upload-count">
                <span className="transfer-arrow-up"><Icon name="upload" size={11} /></span>
                {uploadingCount}
              </span>
            )}
            {downloadingCount > 0 && (
              <span className="status-transfer-count download-count">
                <span className="transfer-arrow-down"><Icon name="download" size={11} /></span>
                {downloadingCount}
              </span>
            )}
            {activeTransfers.length > 0 && (
              <>
                <div className="bottom-status-progress">
                  <div className="bottom-status-progress-fill" style={{ width: `${Math.min(overallPercent * 100, 100)}%` }} />
                </div>
                <span className="bottom-status-percent">{Math.round(overallPercent * 100)}%</span>
              </>
            )}
            {activeTransfers.length === 0 && completedTransfers.length > 0 && (
              <span className="bottom-status-text"><Icon name="check" size={11} /> {completedTransfers.length} 个传输完成</span>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="app-container">
      <TitleBar
        onOpenSettings={() => setShowSettings(true)}
        onOpenAbout={() => setShowAbout(true)}
      />
      <div className="app-body">
        <ErrorBoundary>
        {/* Left sidebar - collapsible with zero width when collapsed or hidden */}
        {!sidebarCollapsed && !hideSidebar && (
          <>
            <ResourceMonitor width={sidebarWidth} />
            <div
              className={`sidebar-resize-handle ${sidebarResizing ? 'resizing' : ''}`}
              onMouseDown={handleSidebarResizeStart}
              title="拖动调整宽度"
            />
          </>
        )}

        {/* Main content area */}
        <div className="main-content">
          {splitActive ? (
            <Allotment>
              <Allotment.Pane minSize={200}>
                <div className="pane-container" onMouseDown={() => setFocusedPane("left")}>
                  <TabBar
                    sidebarCollapsed={sidebarCollapsed || hideSidebar}
                    onToggleSidebar={() => {
                      const next = !sidebarCollapsed;
                      setSidebarCollapsed(next);
                      setCollapseSidebarDefault(next);
                    }}
                    pane="left"
                    hideSidebar={hideSidebar}
                  />
                  <div className="tab-content">
                    {renderTabStack("left")}
                  </div>
                  {renderPaneStatusBar("left")}
                </div>
              </Allotment.Pane>
              <Allotment.Pane minSize={200}>
                <div className="pane-container" data-pane="right" onMouseDown={() => setFocusedPane("right")}>
                  <TabBar pane="right" />
                  <div className="tab-content">
                    {renderTabStack("right")}
                  </div>
                  {renderPaneStatusBar("right")}
                </div>
              </Allotment.Pane>
            </Allotment>
          ) : (
            <>
              <TabBar
                sidebarCollapsed={sidebarCollapsed || hideSidebar}
                onToggleSidebar={() => {
                  const next = !sidebarCollapsed;
                  setSidebarCollapsed(next);
                  setCollapseSidebarDefault(next);
                }}
                pane="single"
                hideSidebar={hideSidebar}
              />
              <div className="tab-content">
                {renderTabStack("left")}
              </div>
            </>
          )}
        </div>
        </ErrorBoundary>

        {/* AI Panel - right side, full height from title bar down */}
        {showAiPanel && activeTab && (
          <>
            {/* Resize handle */}
            <div
              className={`ai-resize-handle ${isResizing ? 'resizing' : ''}`}
              onMouseDown={handleResizeStart}
              title="拖动调整宽度"
            />
            <div
              className="ai-panel-container"
              style={{ width: `${aiPanelWidth}px` }}
            >
              <AiPanel
                key={aiContextTabId}
                tabId={aiContextTabId}
                onClose={() => toggleAiPanel(aiContextTabId)}
                width={aiPanelWidth}
              />
            </div>
          </>
        )}
      </div>

      {/* Bottom status bar（非分屏时整窗一条；分屏时每个分屏各自一条，见 pane-container 内部） */}
      {!splitActive && renderPaneStatusBar("single")}

      {showSettings && (
        <SettingsDialog
          initialPage={settingsPage}
          onClose={() => {
            setSettingsPage("appearance");
            setShowSettings(false);
            requestTerminalFocus();
          }}
        />
      )}
      {showAbout && <AboutDialog onClose={() => { setShowAbout(false); requestTerminalFocus(); }} />}
      <FileViewerDialog />
      <CommandPalette onOpenSettings={() => setShowSettings(true)} />
      <ShortcutCheatSheet />
      {/* 全局自定义 tooltip：劫持原生 title 提示统一美化 */}
      <GlobalTooltip />
      {/* MCP 危险命令界面确认（客户端不支持 elicitation 时的降级链路） */}
      <McpConfirmDialog />
    </div>
  );
}
