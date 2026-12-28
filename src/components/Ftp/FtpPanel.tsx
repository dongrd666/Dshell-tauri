import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { Icon } from "../Common/icons";
import { useAppStore } from "../../store/appStore";
import type { Session } from "../../types";
import ConfirmDialog from "../Common/ConfirmDialog";
import InputDialog from "../Common/InputDialog";

interface FtpEntry {
  name: string;
  is_dir: boolean;
  size: number;
  modified: string;
  permissions: string;
}

interface FtpPanelProps {
  tabId: string;
  session: Session;
}

export default function FtpPanel({ tabId, session }: FtpPanelProps) {
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [entries, setEntries] = useState<FtpEntry[]>([]);
  const [currentPath, setCurrentPath] = useState("/");
  const [pathHistory, setPathHistory] = useState<string[]>(["/"]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [selectedEntry, setSelectedEntry] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<{ id: string; name: string; percent: number; state: number; isUpload: boolean }[]>([]);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: FtpEntry | null } | null>(null);
  // 删除二次确认状态：Tauri 中 window.confirm 不会弹窗，改用自定义 ConfirmDialog
  const [deleteConfirm, setDeleteConfirm] = useState<FtpEntry | null>(null);
  // 重命名弹窗状态
  const [renameEntry, setRenameEntry] = useState<FtpEntry | null>(null);
  // 耗时操作（删除/上传/下载/重命名/建目录）进行中提示文案
  const [opProcessing, setOpProcessing] = useState("");
  const pathInputRef = useRef<HTMLInputElement>(null);
  const { downloadDir, downloadAlwaysAsk } = useAppStore();

  // Connect on mount
  useEffect(() => {
    let cancelled = false;
    const doConnect = async () => {
      setConnecting(true);
      setError("");
      try {
        // Add a 15s timeout — if the backend hangs, show an error instead of spinning forever
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("连接超时（15秒），请检查FTP服务是否正常运行")), 15000)
        );
        await Promise.race([
          invoke("ftp_connect", { tabId, session }),
          timeoutPromise,
        ]);
        if (!cancelled) {
          setConnected(true);
          await loadDir("/");
        }
      } catch (e: any) {
        if (!cancelled) {
          setError(String(e?.message || e));
        }
      } finally {
        if (!cancelled) setConnecting(false);
      }
    };
    doConnect();
    return () => {
      cancelled = true;
      invoke("ftp_close", { tabId }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen for transfer progress events
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    listen("session-event", (event: any) => {
      const payload = event.payload;
      if (payload.type === "transfer_progress" && payload.tabId === tabId) {
        setTransfers(prev => {
          const existing = prev.find(t => t.id === payload.id);
          if (existing) {
            return prev.map(t => t.id === payload.id ? {
              ...t,
              percent: payload.percent,
              state: payload.state,
            } : t);
          }
          return [...prev, {
            id: payload.id,
            name: payload.name,
            percent: payload.percent,
            state: payload.state,
            isUpload: payload.is_upload,
          }];
        });
        // Remove completed/error transfers after 3s
        if (payload.state === 1 || payload.state === 2) {
          setTimeout(() => {
            setTransfers(prev => prev.filter(t => t.id !== payload.id));
          }, 3000);
        }
      }
    }).then(fn => { unlisten = fn; });
    return () => { if (unlisten) unlisten(); };
  }, [tabId]);

  const loadDir = useCallback(async (path: string) => {
    setLoading(true);
    setError("");
    try {
      const result = await invoke<FtpEntry[]>("ftp_list", { tabId, path });
      setEntries(result);
      setCurrentPath(path);
      setSelectedEntry(null);
    } catch (e: any) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [tabId]);

  const navigateTo = useCallback((path: string) => {
    const newHistory = pathHistory.slice(0, historyIndex + 1);
    newHistory.push(path);
    setPathHistory(newHistory);
    setHistoryIndex(newHistory.length - 1);
    loadDir(path);
  }, [pathHistory, historyIndex, loadDir]);

  const goBack = () => {
    if (historyIndex > 0) {
      const idx = historyIndex - 1;
      setHistoryIndex(idx);
      loadDir(pathHistory[idx]);
    }
  };

  const goForward = () => {
    if (historyIndex < pathHistory.length - 1) {
      const idx = historyIndex + 1;
      setHistoryIndex(idx);
      loadDir(pathHistory[idx]);
    }
  };

  const goUp = () => {
    if (currentPath === "/" || currentPath === "") return;
    const parts = currentPath.replace(/\/$/, "").split("/");
    parts.pop();
    const parent = parts.join("/") || "/";
    navigateTo(parent === "" ? "/" : parent);
  };

  const handlePathSubmit = () => {
    const path = pathInputRef.current?.value.trim() || "/";
    navigateTo(path);
  };

  const handleEntryClick = (entry: FtpEntry) => {
    if (entry.is_dir) {
      const newPath = currentPath === "/" ? `/${entry.name}` : `${currentPath}/${entry.name}`;
      navigateTo(newPath);
    } else {
      setSelectedEntry(entry.name);
    }
  };

  const handleEntryDoubleClick = async (entry: FtpEntry) => {
    if (entry.is_dir) return;
    // Download and open
    try {
      const remotePath = currentPath === "/" ? `/${entry.name}` : `${currentPath}/${entry.name}`;
      const localPath = await invoke<string>("ftp_download_temp", { tabId, remotePath });
      await shellOpen(localPath);
    } catch (e: any) {
      setError(String(e));
    }
  };

  const handleUpload = async () => {
    const selected = await dialogOpen({
      multiple: false,
    });
    if (!selected || typeof selected !== "string") return;
    const localPath = selected;
    const fileName = localPath.split(/[\\/]/).pop() || "upload";
    const remotePath = currentPath === "/" ? `/${fileName}` : `${currentPath}/${fileName}`;
    setOpProcessing(`正在上传「${fileName}」...`);
    try {
      await invoke("ftp_upload", { tabId, localPath, remotePath });
      await loadDir(currentPath);
    } catch (e: any) {
      setError(String(e));
    } finally {
      setOpProcessing("");
    }
  };

  const handleDownload = async (entry: FtpEntry) => {
    const remotePath = currentPath === "/" ? `/${entry.name}` : `${currentPath}/${entry.name}`;
    let localPath: string;
    if (downloadAlwaysAsk || !downloadDir) {
      const selected = await dialogOpen({
        directory: true,
        multiple: false,
      });
      if (!selected || typeof selected !== "string") return;
      localPath = `${selected}/${entry.name}`;
    } else {
      localPath = `${downloadDir}/${entry.name}`;
    }
    setOpProcessing(`正在下载「${entry.name}」...`);
    try {
      await invoke("ftp_download", { tabId, remotePath, localPath });
    } catch (e: any) {
      setError(String(e));
    } finally {
      setOpProcessing("");
    }
  };

  const handleMkdir = async () => {
    const name = prompt("目录名称:");
    if (!name) return;
    const path = currentPath === "/" ? `/${name}` : `${currentPath}/${name}`;
    try {
      await invoke("ftp_mkdir", { tabId, path });
      await loadDir(currentPath);
    } catch (e: any) {
      setError(String(e));
    }
  };

  const handleDelete = (entry: FtpEntry) => {
    // 删除前弹窗确认，防止误删（window.confirm 在 Tauri 中无效）
    setDeleteConfirm(entry);
  };

  const confirmDeleteAction = async () => {
    if (!deleteConfirm) return;
    const entry = deleteConfirm;
    setDeleteConfirm(null);
    const path = currentPath === "/" ? `/${entry.name}` : `${currentPath}/${entry.name}`;
    setOpProcessing(`正在删除${entry.is_dir ? "目录" : "文件"}「${entry.name}」...`);
    try {
      await invoke("ftp_delete", { tabId, path, isDir: entry.is_dir });
      await loadDir(currentPath);
    } catch (e: any) {
      setError(String(e));
    } finally {
      setOpProcessing("");
    }
  };

  const handleRename = (entry: FtpEntry) => {
    setRenameEntry(entry);
  };

  const confirmRenameAction = async (newName: string) => {
    if (!renameEntry) return;
    const entry = renameEntry;
    setRenameEntry(null);
    if (!newName || newName === entry.name) return;
    const oldPath = currentPath === "/" ? `/${entry.name}` : `${currentPath}/${entry.name}`;
    const newPath = currentPath === "/" ? `/${newName}` : `${currentPath}/${newName}`;
    setOpProcessing(`正在重命名「${entry.name}」...`);
    try {
      await invoke("ftp_rename", { tabId, from: oldPath, to: newPath });
      await loadDir(currentPath);
    } catch (e: any) {
      setError(String(e));
    } finally {
      setOpProcessing("");
    }
  };

  const handleContextMenu = (e: React.MouseEvent, entry: FtpEntry | null) => {
    e.preventDefault();
    e.stopPropagation();
    // Compute menu height for viewport boundary check
    const ITEM_H = 36;
    const DIVIDER_H = 10;
    let itemCount = 0;
    let dividerCount = 0;
    if (entry) {
      if (!entry.is_dir) itemCount++; // 下载
      itemCount += 2; // 重命名, 删除
      dividerCount++; // divider before 删除
    } else {
      itemCount += 3; // 上传, 新建目录, 刷新
    }
    const MENU_H = itemCount * ITEM_H + dividerCount * DIVIDER_H + 8;
    const MENU_W = 160;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x = e.clientX;
    let y = e.clientY;
    if (x + MENU_W > vw) x = vw - MENU_W - 4;
    if (x < 0) x = 4;
    const spaceBelow = vh - y - 4;
    const spaceAbove = y - 4;
    if (MENU_H > spaceBelow) {
      if (MENU_H <= spaceAbove) {
        y = y - MENU_H;
      } else {
        y = spaceAbove >= spaceBelow ? Math.max(4, y - MENU_H) : Math.max(4, vh - MENU_H - 4);
      }
    }
    setContextMenu({ x, y, entry });
    if (entry) setSelectedEntry(entry.name);
  };

  useEffect(() => {
    const close = () => setContextMenu(null);
    if (contextMenu) {
      window.addEventListener("click", close);
      return () => window.removeEventListener("click", close);
    }
  }, [contextMenu]);

  const formatSize = (bytes: number, isDir: boolean) => {
    if (isDir) return "--";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  };

  const formatDate = (s: string) => {
    if (!s) return "--";
    return s;
  };

  // Loading state
  if (connecting) {
    return (
      <div className="ftp-panel ftp-panel-loading">
        <div className="ftp-loading-text">正在连接到 {session.host}:{session.port}...</div>
      </div>
    );
  }

  // Error state (not connected)
  if (!connected && error) {
    return (
      <div className="ftp-panel ftp-panel-error">
        <div className="ftp-error-icon">!</div>
        <div className="ftp-error-text">连接失败</div>
        <div className="ftp-error-detail">{error}</div>
        <button className="btn-primary" onClick={() => {
          setError("");
          setConnecting(true);
          // Re-trigger connect
          invoke("ftp_connect", { tabId, session })
            .then(() => {
              setConnected(true);
              setConnecting(false);
              loadDir("/");
            })
            .catch((e: any) => {
              setError(String(e?.message || e));
              setConnecting(false);
            });
        }}>重试</button>
      </div>
    );
  }

  return (
    <div className="ftp-panel" onContextMenu={(e) => e.preventDefault()}>
      {/* Toolbar */}
      <div className="ftp-toolbar">
        <div className="ftp-nav-buttons">
          <button className="ftp-nav-btn" onClick={goBack} disabled={historyIndex === 0} title="后退"><Icon name="chevronLeft" size={13} /></button>
          <button className="ftp-nav-btn" onClick={goForward} disabled={historyIndex >= pathHistory.length - 1} title="前进"><Icon name="chevronRight" size={13} /></button>
          <button className="ftp-nav-btn" onClick={goUp} disabled={currentPath === "/"} title="上级"><Icon name="chevronUp" size={13} /></button>
          <button className="ftp-nav-btn" onClick={() => loadDir(currentPath)} title="刷新"><Icon name="rotateCw" size={13} /></button>
        </div>
        <div className="ftp-path-bar">
          <input
            ref={pathInputRef}
            type="text"
            className="ftp-path-input"
            value={currentPath}
            onChange={() => {}}
            onKeyDown={(e) => { if (e.key === "Enter") handlePathSubmit(); }}
            readOnly
          />
        </div>
        <div className="ftp-action-buttons">
          <button className="ftp-action-btn" onClick={handleUpload} title="上传文件">上传</button>
          <button className="ftp-action-btn" onClick={handleMkdir} title="新建目录">新建目录</button>
        </div>
      </div>

      {/* Error banner */}
      {error && connected && (
        <div className="ftp-error-banner">{error}</div>
      )}

      {/* File list */}
      <div className="ftp-file-area" onClick={() => setSelectedEntry(null)} onContextMenu={(e) => handleContextMenu(e, null)}>
        {loading ? (
          <div className="ftp-loading-text">加载中...</div>
        ) : entries.length === 0 ? (
          <div className="ftp-empty-dir">空目录</div>
        ) : (
          <>
            <div className="ftp-file-header">
              <span className="ftp-col-name">名称</span>
              <span className="ftp-col-size">大小</span>
              <span className="ftp-col-date">修改时间</span>
              <span className="ftp-col-perms">权限</span>
            </div>
            <div className="ftp-file-list">
              {/* Parent dir shortcut */}
              {currentPath !== "/" && (
                <div
                  className="ftp-file-row ftp-file-dir"
                  onClick={goUp}
                >
                  <span className="ftp-col-name">..</span>
                  <span className="ftp-col-size">--</span>
                  <span className="ftp-col-date">--</span>
                  <span className="ftp-col-perms">--</span>
                </div>
              )}
              {entries.map((entry, i) => (
                <div
                  key={`${entry.name}-${i}`}
                  className={`ftp-file-row ${entry.is_dir ? "ftp-file-dir" : "ftp-file-file"} ${selectedEntry === entry.name ? "selected" : ""}`}
                  onClick={() => handleEntryClick(entry)}
                  onDoubleClick={() => handleEntryDoubleClick(entry)}
                  onContextMenu={(e) => handleContextMenu(e, entry)}
                >
                  <span className="ftp-col-name">
                    <span className="ftp-file-icon">{entry.is_dir ? "[DIR]" : "[FILE]"}</span>
                    {entry.name}
                  </span>
                  <span className="ftp-col-size">{formatSize(entry.size, entry.is_dir)}</span>
                  <span className="ftp-col-date">{formatDate(entry.modified)}</span>
                  <span className="ftp-col-perms">{entry.permissions}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {/* 耗时操作进行中遮罩（删除/上传/下载/重命名等） */}
      {opProcessing && (
        <div className="op-processing-overlay">
          <div className="op-processing-card">
            <div className="op-processing-dots">
              {[0, 1, 2].map((i) => (
                <span key={i} style={{ animationDelay: `${i * 0.15}s` }} />
              ))}
            </div>
            <span className="op-processing-text">{opProcessing}</span>
            <div className="op-processing-bar">
              <div className="op-processing-bar-slide" />
            </div>
          </div>
        </div>
      )}

      {/* Transfer queue */}
      {transfers.length > 0 && (
        <div className="ftp-transfer-queue">
          {transfers.map(t => (
            <div key={t.id} className="ftp-transfer-item">
              <span className="ftp-transfer-icon"><Icon name={t.isUpload ? "upload" : "download"} size={12} /></span>
              <span className="ftp-transfer-name">{t.name}</span>
              <div className="ftp-transfer-bar">
                <div
                  className={`ftp-transfer-bar-fill ${t.state === 2 ? "error" : ""}`}
                  style={{ width: `${t.percent}%` }}
                />
              </div>
              <span className="ftp-transfer-pct">
                {t.state === 1 ? "完成" : t.state === 2 ? "失败" : `${Math.round(t.percent)}%`}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Context menu — rendered via portal to avoid clipping by overflow:hidden */}
      {contextMenu && createPortal(
        <div
          className="session-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.entry ? (
            <>
              {!contextMenu.entry.is_dir && (
                <div className="ctx-item" onClick={() => { handleDownload(contextMenu.entry!); setContextMenu(null); }}>
                  下载
                </div>
              )}
              <div className="ctx-item" onClick={() => { handleRename(contextMenu.entry!); setContextMenu(null); }}>
                重命名
              </div>
              <div className="ctx-divider" />
              <div className="ctx-item ctx-danger" onClick={() => { handleDelete(contextMenu.entry!); setContextMenu(null); }}>
                删除
              </div>
            </>
          ) : (
            <>
              <div className="ctx-item" onClick={() => { handleUpload(); setContextMenu(null); }}>
                上传文件
              </div>
              <div className="ctx-item" onClick={() => { handleMkdir(); setContextMenu(null); }}>
                新建目录
              </div>
              <div className="ctx-item" onClick={() => { loadDir(currentPath); setContextMenu(null); }}>
                刷新
              </div>
            </>
          )}
        </div>,
        document.body
      )}

      {/* 删除文件/目录二次确认弹窗 */}
      {deleteConfirm && (
        <ConfirmDialog
          title="确认删除"
          message={`确定要删除${deleteConfirm.is_dir ? "目录" : "文件"} "${deleteConfirm.name}" 吗？`}
          detail={deleteConfirm.is_dir ? "目录内的所有内容将被一并删除。" : undefined}
          confirmLabel="删除"
          onConfirm={confirmDeleteAction}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}

      {/* 重命名弹窗 */}
      {renameEntry && (() => {
        const name = renameEntry.name;
        // 对文件（非目录）：如果有后缀，默认只选中文件名部分（不含后缀）
        let selStart: number | undefined;
        let selEnd: number | undefined;
        if (!renameEntry.is_dir) {
          const lastDot = name.lastIndexOf(".");
          if (lastDot > 0) {
            // 只有一个点且在开头（如 .bashrc）不算后缀
            selStart = 0;
            selEnd = lastDot;
          }
        }
        return (
          <InputDialog
            title="重命名"
            message={`输入新的名称：`}
            defaultValue={name}
            submitLabel="重命名"
            selectionStart={selStart}
            selectionEnd={selEnd}
            onSubmit={confirmRenameAction}
            onCancel={() => setRenameEntry(null)}
          />
        );
      })()}
    </div>
  );
}
