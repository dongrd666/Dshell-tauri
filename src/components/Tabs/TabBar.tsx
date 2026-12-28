import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { useAppStore } from "../../store/appStore";
import { useShallow } from "zustand/react/shallow";
import type { Tab } from "../../types";
import ConfirmDialog from "../Common/ConfirmDialog";
import { Icon, type IconName } from "../Common/icons";

function getTabType(tab: Tab): string {
  if (tab.kind === "terminal") return tab.session?.kind ?? "terminal";
  if (tab.kind === "sftp") return "sftp";
  return tab.kind;
}

// 标签类型 → 共享图标名（与 Common/icons.tsx 统一）
function getTypeIconName(type: string) {
  switch (type) {
    case "serial": return "exec";
    case "telnet": return "monitor";
    case "sftp": return "folderUpload";
    case "docker": return "docker";
    case "database": case "pg": return "database";
    case "redis": return "gem";
    case "ssh": default: return "arrowRight";
  }
}

interface TabBarProps {
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  pane?: "left" | "right" | "single";
  showSplitToggle?: boolean;
  hideSidebar?: boolean;
}

export default function TabBar({ sidebarCollapsed = false, onToggleSidebar, pane = "single", showSplitToggle = false, hideSidebar = false }: TabBarProps) {
  const { tabs, activeTabId, rightPaneActiveTabId, tabPane, splitActive, setActiveTab, setPaneActiveTab, closeTab, reorderTab, renameTab, toggleTabPinned, setTabColor, tabUnread, tabDone, toggleSplit, copySessionToOtherPane, moveTabToPane, pendingCloseConfirm, clearPendingCloseConfirm, aiThinking, aiExecuting } = useAppStore(useShallow((s) => ({
    tabs: s.tabs, activeTabId: s.activeTabId, rightPaneActiveTabId: s.rightPaneActiveTabId, tabPane: s.tabPane, splitActive: s.splitActive, setActiveTab: s.setActiveTab, setPaneActiveTab: s.setPaneActiveTab, closeTab: s.closeTab, reorderTab: s.reorderTab, renameTab: s.renameTab, toggleTabPinned: s.toggleTabPinned, setTabColor: s.setTabColor, tabUnread: s.tabUnread, tabDone: s.tabDone, toggleSplit: s.toggleSplit, copySessionToOtherPane: s.copySessionToOtherPane, moveTabToPane: s.moveTabToPane, pendingCloseConfirm: s.pendingCloseConfirm, clearPendingCloseConfirm: s.clearPendingCloseConfirm, aiThinking: s.aiThinking, aiExecuting: s.aiExecuting,
  })));
  // 标签可选强调色（用于区分生产/测试等环境）
  const TAB_COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#a855f7", "#64748b"];
  // Filter tabs for this pane
  const paneTabs = pane === "single"
    ? tabs
    : tabs.filter(t => {
        const p = tabPane[t.id] ?? "left";
        return p === pane;
      });
  const paneActiveId = pane === "right" ? rightPaneActiveTabId : activeTabId;
  const setPaneActive = (id: string) => {
    if (pane === "single") setActiveTab(id);
    else setPaneActiveTab(pane, id);
  };
  // Tab kinds that are panels dependent on a source SSH/SFTP session
  const DEPENDENT_KINDS = ["database", "pg", "redis", "docker"];
  // Dependent panels whose sourceTabId === tabId (only meaningful for SSH/SFTP tabs)
  const getDependents = (tabId: string): Tab[] => {
    const t = tabs.find((tb) => tb.id === tabId);
    if (!t || (t.kind !== "terminal" && t.kind !== "sftp")) return [];
    return tabs.filter((tb) => tb.sourceTabId === tabId && DEPENDENT_KINDS.includes(tb.kind));
  };
  // The store's closeTab() shows the confirmation when a tab hosts dependents,
  // so a single close just delegates to it.
  const closeTabConfirmed = (tabId: string) => closeTab(tabId);
  // Batch close with a single aggregated confirmation if any tab hosts dependents.
  // Each tab is then closed with { silent: true } to avoid repeated prompts.
  // Tauri WebView 中 window.confirm 不会弹窗，改用自定义 ConfirmDialog。
  const [batchCloseConfirm, setBatchCloseConfirm] = useState<{ detail: string; tabIds: string[] } | null>(null);
  const closeTabsConfirmed = (tabIds: string[]) => {
    const involved: { title: string; count: number }[] = [];
    for (const id of tabIds) {
      const deps = getDependents(id);
      if (deps.length > 0) {
        const t = tabs.find((tb) => tb.id === id);
        if (t) involved.push({ title: t.title, count: deps.length });
      }
    }
    if (involved.length > 0) {
      const detail = involved.map((i) => `${i.title} → 关联 ${i.count} 个面板`).join("\n");
      setBatchCloseConfirm({ detail, tabIds });
      return;
    }
    tabIds.forEach((id) => closeTab(id, { silent: true }));
  };
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  // Clear tooltip on tab navigation or tab count change (prevents stale timer from firing)
  useEffect(() => {
    clearTimeout(tooltipTimer.current);
    setTooltip(null);
    hoveredIndexRef.current = null;
  }, [activeTabId, tabs.length, rightPaneActiveTabId]);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  // 标签条是否溢出（超出可视宽度）→ 显示「全部标签」下拉按钮
  const [stripOverflow, setStripOverflow] = useState(false);
  const [overflowMenuPos, setOverflowMenuPos] = useState<{ top: number; right: number } | null>(null);
  const dragState = useRef<{
    sourceIndex: number;
    tabId: string;
    hasMoved: boolean;
    startX: number;
    sourcePane: string;
  } | null>(null);
  const dragOverIndexRef = useRef<number | null>(null);

  // FLIP 位移动画：拖拽重排/关闭标签导致顺序变化时，已有标签从旧位置滑到新位置。
  // 用 Web Animations API（el.animate）避免与 hover 等 CSS transform 冲突。
  const tabLeftRef = useRef<Map<string, number>>(new Map());
  const paneOrderKey = paneTabs.map((t) => t.id).join("|");
  useLayoutEffect(() => {
    const els = barRef.current ? Array.from(barRef.current.querySelectorAll<HTMLElement>(".tab-item")) : [];
    const prevLefts = tabLeftRef.current;
    const nextLefts = new Map<string, number>();
    els.forEach((el, i) => {
      const tab = paneTabs[i];
      if (!tab) return;
      const left = el.offsetLeft;
      nextLefts.set(tab.id, left);
      const prevLeft = prevLefts.get(tab.id);
      const delta = prevLeft !== undefined ? prevLeft - left : 0;
      if (Math.abs(delta) > 1) {
        el.animate(
          [{ transform: `translateX(${delta}px)` }, { transform: "translateX(0)" }],
          { duration: 180, easing: "ease-out" },
        );
      }
    });
    tabLeftRef.current = nextLefts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneOrderKey]);

  // 标签条溢出检测：标签多到放不下时，在右侧显示「全部标签」下拉入口
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const update = () => setStripOverflow(strip.scrollWidth > strip.clientWidth + 1);
    update();
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(strip);
    // 标签增删、改名都会影响宽度
    const mutationObserver = new MutationObserver(update);
    mutationObserver.observe(strip, { childList: true, subtree: true, characterData: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, []);

  // 竖直滚轮 → 横向滚动标签条（标签多时无需拖滚动条）
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (e: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      strip.scrollLeft += delta;
      e.preventDefault();
    };
    strip.addEventListener("wheel", onWheel, { passive: false });
    return () => strip.removeEventListener("wheel", onWheel);
  }, []);

  // 切换标签时把激活的标签滚进可视区域
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const el = Array.from(strip.querySelectorAll<HTMLElement>(".tab-item")).find((item) => item.dataset.tabId === paneActiveId);
    if (!el) return;
    const stripRect = strip.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (elRect.left < stripRect.left) {
      strip.scrollLeft -= stripRect.left - elRect.left + 8;
    } else if (elRect.right > stripRect.right) {
      strip.scrollLeft += elRect.right - stripRect.right + 8;
    }
  }, [paneActiveId, paneOrderKey]);

  // Tooltip state
  const [tooltip, setTooltip] = useState<{ index: number; x: number; y: number } | null>(null);
  const tooltipTimer = useRef<ReturnType<typeof setTimeout>>();
  const hoveredIndexRef = useRef<number | null>(null);

  const handleNewTab = () => {
    const welcomeTab = tabs.find((t) => t.kind === "welcome" && (pane === "single" || (tabPane[t.id] ?? "left") === pane));
    if (welcomeTab) {
      setPaneActive(welcomeTab.id);
    } else {
      const newId = crypto.randomUUID();
      useAppStore.setState((state) => ({
        tabs: [...state.tabs, { id: newId, title: "主页", kind: "welcome" as const, connected: false }],
        activeTabId: pane === "right" ? state.activeTabId : newId,
        rightPaneActiveTabId: pane === "right" ? newId : state.rightPaneActiveTabId,
        tabPane: pane === "single" ? state.tabPane : { ...state.tabPane, [newId]: pane },
      }));
    }
  };

  const cleanupDrag = () => {
    setDraggedTabId(null);
    setDragOverIndex(null);
    dragOverIndexRef.current = null;
    dragState.current = null;
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  };

  const onMouseMove = (e: MouseEvent) => {
    const ds = dragState.current;
    if (!ds) return;

    if (!ds.hasMoved && Math.abs(e.clientX - ds.startX) < 4) return;
    ds.hasMoved = true;

    // Check if mouse is over the other pane's tab bar (cross-pane drag)
    const otherPane = ds.sourcePane === "left" ? "right" : "left";
    if (ds.sourcePane !== "single") {
      const otherBar = document.querySelector(`.tab-bar[data-pane="${otherPane}"]`);
      if (otherBar) {
        const otherRect = otherBar.getBoundingClientRect();
        if (e.clientX >= otherRect.left && e.clientX <= otherRect.right && e.clientY >= otherRect.top && e.clientY <= otherRect.bottom) {
          // Mouse is over the other pane's tab bar - show drop indicator
          dragOverIndexRef.current = -1; // -1 means cross-pane drop
          setDragOverIndex(-1);
          return;
        }
      }
    }

    const tabEls = barRef.current?.querySelectorAll<HTMLElement>(".tab-item");
    if (!tabEls || tabEls.length === 0) return;

    // Determine which tab the mouse is hovering over, or if it's past the last tab.
    let targetIndex = -1;
    for (let i = 0; i < tabEls.length; i++) {
      const rect = tabEls[i].getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right) {
        targetIndex = i;
        break;
      }
      // Check if mouse is in the gap between this tab and the next one
      if (i < tabEls.length - 1) {
        const nextRect = tabEls[i + 1].getBoundingClientRect();
        if (e.clientX > rect.right && e.clientX < nextRect.left) {
          // In the gap — treat as drop after this tab
          targetIndex = i + 1;
          break;
        }
      }
    }
    // If mouse is past the last tab (e.g., over the new-tab button area),
    // treat as dropping at the end.
    if (targetIndex === -1) {
      const lastRect = tabEls[tabEls.length - 1].getBoundingClientRect();
      if (e.clientX > lastRect.right) {
        targetIndex = tabEls.length - 1;
      }
    }

    if (targetIndex >= 0) {
 // For gap-based drops, we want to place AFTER the target index,
 // so if dragging forward, the effective target is targetIndex (insert before).
 // If dragging backward, the effective target is targetIndex (insert before).
 // The key fix: allow targetIndex === sourceIndex when in a gap (no-op is fine).
 if (dragOverIndexRef.current !== targetIndex) {
 dragOverIndexRef.current = targetIndex;
 setDragOverIndex(targetIndex);
 }
 } else {
 if (dragOverIndexRef.current !== null) {
 dragOverIndexRef.current = null;
 setDragOverIndex(null);
 }
 }
  };

  const onMouseUp = () => {
    const ds = dragState.current;
    if (!ds) return;

    const sourceIndex = ds.sourceIndex;
    const wasDrag = ds.hasMoved;
    const targetIndex = dragOverIndexRef.current;
    const tabId = ds.tabId;
    const sourcePane = ds.sourcePane;

    cleanupDrag();

    if (!wasDrag) {
      setPaneActive(tabId);
      return;
    }

    // Cross-pane drop: targetIndex === -1 means over the other pane's tab bar
    if (targetIndex === -1 && sourcePane !== "single") {
      const otherPane = sourcePane === "left" ? "right" : "left";
      moveTabToPane(tabId, otherPane);
      return;
    }

    if (targetIndex !== null && targetIndex >= 0) {
      // Convert local pane indices to global tab indices for reorderTab.
      // The source tab is identified by its ID (not index) to handle any
      // intermediate state changes during drag.
      const sourceTab = paneTabs[sourceIndex];
      const targetTab = paneTabs[targetIndex];
      if (sourceTab && targetTab) {
        const fromGlobal = tabs.findIndex(t => t.id === sourceTab.id);
        const toGlobal = tabs.findIndex(t => t.id === targetTab.id);
        if (fromGlobal >= 0 && toGlobal >= 0 && fromGlobal !== toGlobal) {
          reorderTab(fromGlobal, toGlobal);
        }
      }
    }
  };

  const handleMouseDown = (e: React.MouseEvent, index: number) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".tab-close")) return;
    const tab = paneTabs[index];
    if (!tab || tab.kind === "welcome") return;
    // 固定标签不可拖动（点击仍由 onClick 处理，可正常激活）
    if (tab.pinned) return;

    // Always use custom mouse-based drag (works for both same-pane reorder and cross-pane move)
    e.preventDefault();
    dragState.current = {
      sourceIndex: index,
      tabId: tab.id,
      hasMoved: false,
      startX: e.clientX,
      sourcePane: pane,
    };
    setDraggedTabId(tab.id);

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "grabbing";
  };

  const showTooltipForTab = (index: number) => {
    const tab = paneTabs[index];
    if (!tab || tab.kind === "welcome") return;
    const items = barRef.current?.querySelectorAll<HTMLElement>(".tab-item");
    const el = items?.[index];
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setTooltip({ index, x: rect.left, y: rect.bottom + 4 });
  };

  const handleBarMouseMove = (e: React.MouseEvent) => {
    if (draggedTabId) return;
    const items = barRef.current?.querySelectorAll<HTMLElement>(".tab-item");
    if (!items) return;
    let foundIndex: number | null = null;
    for (let i = 0; i < items.length; i++) {
      const rect = items[i].getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
        foundIndex = i;
        break;
      }
    }
    if (foundIndex !== null) {
      const tab = paneTabs[foundIndex];
      if (!tab || tab.kind === "welcome") {
        if (hoveredIndexRef.current !== null) {
          hoveredIndexRef.current = null;
          clearTimeout(tooltipTimer.current);
          setTooltip(null);
        }
        return;
      }
      if (hoveredIndexRef.current !== foundIndex) {
        hoveredIndexRef.current = foundIndex;
        clearTimeout(tooltipTimer.current);
        const idx = foundIndex;
        tooltipTimer.current = setTimeout(() => {
          if (hoveredIndexRef.current === idx) {
            showTooltipForTab(idx);
          }
        }, 400);
      }
    } else {
      if (hoveredIndexRef.current !== null) {
        hoveredIndexRef.current = null;
        clearTimeout(tooltipTimer.current);
        setTooltip(null);
      }
    }
  };

  const handleBarMouseLeave = () => {
    hoveredIndexRef.current = null;
    clearTimeout(tooltipTimer.current);
    setTooltip(null);
  };

  const renderTooltipContent = (tab: typeof tabs[0] | undefined) => {
    if (!tab || tab.kind === "welcome") return null;
    const lines: string[] = [];
    if (tab.session) {
      const s = tab.session;
      const userHost = s.user ? `${s.user}@${s.host}` : s.host;
      const port = s.port ? `:${s.port}` : "";
      lines.push(`${s.kind === "ssh" ? "SSH" : s.kind === "serial" ? "串口" : s.kind === "telnet" ? "Telnet" : s.kind === "sftp" ? "SFTP" : "本地"}  ${userHost}${port}`);
    }
    if (tab.status) lines.push(tab.status);
    {tab.cwd && lines.push(`CWD: ${tab.cwd}`)}
    if (tab.kind === "docker") lines.push("Docker 管理");
    if (tab.kind === "database") lines.push("MySQL 管理");
    if (tab.kind === "redis") lines.push("Redis 管理");
    if (tab.pendingCommand) lines.push(`待执行: ${tab.pendingCommand}`);
    if (lines.length === 0) return null;
    return (
      <div className="tab-tooltip-content">
        <div className="tab-tooltip-title">{tab.title}</div>
        {lines.map((l, i) => <div key={i} className="tab-tooltip-line">{l}</div>)}
      </div>
    );
  };

  return (
    <div
      className="tab-bar"
      ref={barRef}
      data-pane={pane}
      onMouseMove={handleBarMouseMove}
      onMouseLeave={handleBarMouseLeave}
    >
      {!hideSidebar && onToggleSidebar && (pane === "left" || pane === "single") && (
        <button
          className="sidebar-toggle-tab"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
        >
          <Icon name={sidebarCollapsed ? "chevronRight" : "chevronLeft"} size={11} />
        </button>
      )}
      <div className="tab-strip" ref={stripRef}>
      {paneTabs.map((tab, index) => (
        <div
          key={tab.id}
          data-tab-id={tab.id}
          className={`tab-item tab-type-${getTabType(tab)} ${tab.id === paneActiveId ? "active" : ""} ${
  tab.pinned ? "pinned" : ""
  } ${
  draggedTabId === tab.id ? "dragging" : ""
  } ${dragOverIndex === index && draggedTabId !== tab.id ? "drag-over" : ""} ${
  // Show drop indicator on the tab before the drag-over position too
  dragOverIndex === index + 1 && draggedTabId !== tab.id && index === paneTabs.length - 1 ? "drag-over-after" : ""
  }`}
          style={{ cursor: draggedTabId === tab.id ? "grabbing" : "pointer" }}
          onMouseDown={(e) => {
            if (e.button === 1) { e.preventDefault(); return; }
            handleMouseDown(e, index);
          }}
          onAuxClick={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              e.stopPropagation();
              // 固定标签禁止中键关闭，避免误关
              if (!tab.pinned) closeTabConfirmed(tab.id);
            }
          }}
          onClick={() => draggedTabId === null && setPaneActive(tab.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const MENU_W = 168;
            const MENU_H = 430;
            let x = e.clientX;
            let y = e.clientY;
            if (x + MENU_W > window.innerWidth) x = window.innerWidth - MENU_W - 4;
            if (y + MENU_H > window.innerHeight) y = window.innerHeight - MENU_H - 4;
            setTabContextMenu({ x, y, tabId: tab.id });
          }}
        >
          {tab.color && <span className="tab-color-bar" style={{ background: tab.color }} />}
          <span
            className={`tab-status-dot ${
                tab.kind === "welcome"
                  ? "dot-muted"
                  : tab.isContainer
                    ? "dot-container"
                    : tab.kind === "docker" || tab.kind === "database" || tab.kind === "redis"
                      ? "dot-connected"
                      : tab.connected
                        ? "dot-connected"
                        : "dot-connecting"
            }`}
          />
          {tab.pinned && (
            <span className="tab-pin-icon" title="已固定">
              <Icon name="pin" size={11} />
            </span>
          )}
          {tab.kind !== "welcome" && (
            <span className="tab-type-icon"><Icon name={getTypeIconName(getTabType(tab)) as IconName} size={14} /></span>
          )}
          {tab.isContainer && <span className="tab-container-badge">C</span>}
          <span className="tab-title">
            {renamingTabId === tab.id ? (
              <input
                className="tab-rename-input"
                autoFocus
                defaultValue={tab.title}
                onBlur={(e) => { if (e.target.value.trim()) renameTab(tab.id, e.target.value.trim()); setRenamingTabId(null); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); if ((e.target as HTMLInputElement).value.trim()) renameTab(tab.id, (e.target as HTMLInputElement).value.trim()); setRenamingTabId(null); }
                  if (e.key === "Escape") { setRenamingTabId(null); }
                }}
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                style={{ width: `${Math.max(tab.title.length * 7 + 16, 40)}px` }}
              />
            ) : tab.title}
          </span>
          {/* 后台标签提醒：AI 正在该 shell 运行优先，其次命令完成对勾，最后未读点 */}
          {aiThinking[tab.id] || aiExecuting[tab.id] ? (
            <span className="tab-ai-dot" title="AI 正在该终端运行" />
          ) : tabDone[tab.id] ? (
            <span className="tab-done-mark" title="命令已完成">
              <Icon name="check" size={11} />
            </span>
          ) : tabUnread[tab.id] ? (
            <span className="tab-unread-dot" title="有新输出" />
          ) : null}
          {!tab.pinned && (tab.kind !== "welcome" || tabs.filter(t => t.id !== tab.id).length > 0) && (
            <button
              className="tab-close"
              aria-label={`关闭标签 ${tab.title}`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                closeTabConfirmed(tab.id);
              }}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
      ))}
      </div>
      <button className="tab-new-btn" onClick={handleNewTab} title="新建标签">
        <Icon name="plus" size={13} />
      </button>
      {stripOverflow && (
        <button
          ref={overflowBtnRef}
          className={`tab-overflow-btn${overflowMenuPos ? " open" : ""}`}
          title="全部标签"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (overflowMenuPos) {
              setOverflowMenuPos(null);
              return;
            }
            const rect = overflowBtnRef.current?.getBoundingClientRect();
            if (!rect) return;
            setOverflowMenuPos({ top: rect.bottom + 4, right: Math.max(6, window.innerWidth - rect.right) });
          }}
        >
          <Icon name="chevronDown" size={12} />
        </button>
      )}
      {overflowMenuPos && (
        <>
          <div
            className="cmd-popup-backdrop"
            onClick={() => setOverflowMenuPos(null)}
            onContextMenu={(e) => { e.preventDefault(); setOverflowMenuPos(null); }}
          />
          <div
            className="sftp-context-menu term-context-menu tab-overflow-menu"
            style={{ top: overflowMenuPos.top, right: overflowMenuPos.right }}
            onClick={(e) => e.stopPropagation()}
          >
            {paneTabs.map((t) => (
              <div
                key={t.id}
                className={`ctx-item tab-overflow-item${t.id === paneActiveId ? " active" : ""}`}
                title={t.title}
                onClick={() => {
                  setPaneActive(t.id);
                  setOverflowMenuPos(null);
                }}
              >
                <span className="tab-overflow-swatch" style={t.color ? { background: t.color } : undefined} />
                <span className="tab-overflow-name">{t.title}</span>
                {t.pinned && <span className="tab-overflow-pin"><Icon name="pin" size={10} /></span>}
                {tabDone[t.id] ? (
                  <span className="tab-overflow-flag done"><Icon name="check" size={11} /></span>
                ) : tabUnread[t.id] ? (
                  <span className="tab-overflow-flag" />
                ) : null}
              </div>
            ))}
          </div>
        </>
      )}

      {/* Tab tooltip */}
      {tooltip && paneTabs[tooltip.index] && renderTooltipContent(paneTabs[tooltip.index]) && (
        <div
          className="tab-tooltip"
          style={{ left: tooltip.x, top: tooltip.y }}
        >
          {renderTooltipContent(paneTabs[tooltip.index])}
        </div>
      )}

      {/* Tab context menu */}
      {tabContextMenu && (
        <>
          <div className="cmd-popup-backdrop" onClick={() => setTabContextMenu(null)} onContextMenu={(e) => { e.preventDefault(); setTabContextMenu(null); }} />
          <div
            className="sftp-context-menu term-context-menu"
            style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ctx-item" onClick={() => { setPaneActive(tabContextMenu.tabId); setTabContextMenu(null); }}>切换到此标签</div>
            <div className="ctx-item" onClick={() => {
              const t = tabs.find(t => t.id === tabContextMenu.tabId);
              if (t) {
                useAppStore.getState().copyToClipboard(t.title);
              }
              setTabContextMenu(null);
            }}>复制标题</div>
            {(() => {
              const t = tabs.find(t => t.id === tabContextMenu.tabId);
              if (!t || t.kind === "welcome") return null;
              return (
                <div className="ctx-item" onClick={() => {
                  toggleTabPinned(t.id);
                  setTabContextMenu(null);
                }}>{t.pinned ? "取消固定" : "固定标签"}</div>
              );
            })()}
            <div className="ctx-item ctx-color-row">
              <span className="ctx-color-label">颜色</span>
              {TAB_COLORS.map((c) => (
                <button
                  key={c}
                  className="ctx-color-swatch"
                  style={{ background: c }}
                  title={c}
                  onClick={() => { setTabColor(tabContextMenu.tabId, c); setTabContextMenu(null); }}
                />
              ))}
              <button
                className="ctx-color-swatch ctx-color-clear"
                title="清除颜色"
                onClick={() => { setTabColor(tabContextMenu.tabId, ""); setTabContextMenu(null); }}
              ><Icon name="x" size={11} /></button>
            </div>
            <div className="ctx-divider" />
            {(() => {
              const t = tabs.find(t => t.id === tabContextMenu.tabId);
              // Terminal tabs plus panel tabs hosted on a terminal session
              // (MySQL / PostgreSQL / Redis / Docker) — both actions apply to them:
              // copy resolves back to the source terminal session; move is pure
              // pane bookkeeping (panels run commands via sourceTabId).
              const MOVABLE_KINDS = ["terminal", "database", "pg", "redis", "docker"];
              if (t && MOVABLE_KINDS.includes(t.kind)) {
                return (<>
                  <div className="ctx-item" onClick={() => {
                    copySessionToOtherPane(t.id);
                    setTabContextMenu(null);
                  }}>复制连接到另一个分屏</div>
                  <div className="ctx-item" onClick={() => {
                    // Single-pane mode targets the right pane (auto-enables split);
                    // otherwise move to the opposite pane.
                    const targetPane: "left" | "right" = pane === "right" ? "left" : "right";
                    moveTabToPane(t.id, targetPane);
                    setTabContextMenu(null);
                  }}>移动到另一个分屏</div>
                </>);
              }
              return null;
            })()}
            <div className="ctx-item" onClick={() => {
              const t = tabs.find(t => t.id === tabContextMenu.tabId);
              // 终端和 SFTP 标签均可克隆（保持原类型重新连接）
              if (t && (t.kind === "terminal" || t.kind === "sftp") && t.session) {
                useAppStore.getState().cloneSessionTab(t);
              }
              setTabContextMenu(null);
            }}>复制连接</div>
            <div className="ctx-item" onClick={() => {
              setRenamingTabId(tabContextMenu.tabId);
              setTabContextMenu(null);
            }}>重命名</div>
            <div className="ctx-item" onClick={() => {
              handleNewTab();
              setTabContextMenu(null);
            }}>新建连接</div>
            <div className="ctx-divider" />
            {(() => {
              const t = tabs.find(t => t.id === tabContextMenu.tabId);
              // 固定标签禁止关闭：菜单项置灰
              return (
                <div className={`ctx-item${t?.pinned ? " ctx-disabled" : ""}`} onClick={() => {
                  if (!t || t.pinned) { setTabContextMenu(null); return; }
                  const others = paneTabs.filter(tb => tb.id !== t.id);
                  if (others.length === 0) return;
                  const idx = paneTabs.findIndex(tb => tb.id === t.id);
                  const nextTab = paneTabs[idx + 1] || paneTabs[idx - 1];
                  if (nextTab) setPaneActive(nextTab.id);
                  closeTabConfirmed(t.id);
                  setTabContextMenu(null);
                }}>关闭</div>
              );
            })()}
            <div className="ctx-item" onClick={() => {
              // 固定标签不参与"关闭其他/关闭所有"
              closeTabsConfirmed(paneTabs.filter(t => t.id !== tabContextMenu.tabId && !t.pinned).map(t => t.id));
              setTabContextMenu(null);
            }}>关闭其他</div>
            <div className="ctx-item" onClick={() => {
              closeTabsConfirmed(paneTabs.filter(t => !t.pinned).map(t => t.id));
              setTabContextMenu(null);
            }}>关闭所有</div>
          </div>
        </>
      )}

      {/* Close confirmation for tabs with dependent panels */}
      {pendingCloseConfirm && (
        <ConfirmDialog
          title="确认关闭连接"
          message={`关闭「${pendingCloseConfirm.title}」将同时关闭以下关联面板：`}
          detail={pendingCloseConfirm.deps}
          confirmLabel="确认关闭"
          cancelLabel="取消"
          onConfirm={() => {
            const tabId = pendingCloseConfirm.tabId;
            clearPendingCloseConfirm();
            closeTab(tabId, { silent: true });
          }}
          onCancel={() => clearPendingCloseConfirm()}
        />
      )}
    </div>
  );
}
