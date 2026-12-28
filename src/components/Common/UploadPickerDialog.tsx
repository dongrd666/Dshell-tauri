import { useEffect, useRef } from "react";
import { Icon } from "./icons";

export interface UploadHistoryEntry {
  path: string;
  label: string;
  isFolder: boolean;
  lastUsed: number;
  useCount: number;
}

interface UploadPickerDialogProps {
  title?: string;
  history: UploadHistoryEntry[];
  onPickSystem: (isFolder: boolean) => void;
  onPickHistory: (item: UploadHistoryEntry) => void;
  onRemoveHistory: (path: string) => void;
  onCancel: () => void;
}

/**
 * 上传选择弹框：提供「浏览系统文件」和「常用路径（按频率排序）」两个入口。
 * 用户可以在弹框中选择直接打开系统文件对话框，或从历史记录中快速选择之前上传过的文件/文件夹。
 */
export default function UploadPickerDialog({
  title = "上传文件",
  history,
  onPickSystem,
  onPickHistory,
  onRemoveHistory,
  onCancel,
}: UploadPickerDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  // 格式化最后使用时间
  const formatTime = (ts: number) => {
    const diff = Date.now() - ts;
    const min = Math.floor(diff / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    const day = Math.floor(hour / 24);
    return `${day} 天前`;
  };

  return (
    <div className="dialog-overlay" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="dialog-content upload-picker-dialog"
        onClick={(e) => e.stopPropagation()}
        tabIndex={-1}
      >
        <div className="confirm-header">
          <span className="confirm-icon"><Icon name="upload" size={20} /></span>
          <h2>{title}</h2>
        </div>
        <div className="confirm-body">
          {/* 系统文件浏览区 */}
          <div className="upload-picker-section">
            <div className="upload-picker-section-title">浏览系统文件</div>
            <div className="upload-picker-actions">
              <button
                className="upload-picker-btn"
                onClick={() => onPickSystem(false)}
              >
                <span className="upload-picker-btn-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <polyline points="14 2 14 8 20 8" />
                  </svg>
                </span>
                <span>选择文件</span>
              </button>
              <button
                className="upload-picker-btn"
                onClick={() => onPickSystem(true)}
              >
                <span className="upload-picker-btn-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  </svg>
                </span>
                <span>选择文件夹</span>
              </button>
            </div>
          </div>

          {/* 常用路径区 */}
          {history.length > 0 && (
            <div className="upload-picker-section">
              <div className="upload-picker-section-title">
                常用路径
                <span className="upload-picker-section-hint">按使用频率排序</span>
              </div>
              <div className="upload-picker-history-list">
                {history.slice(0, 5).map((item) => (
                  <div
                    key={item.path}
                    className="upload-picker-history-item"
                    title={item.path}
                    onClick={() => onPickHistory(item)}
                  >
                    <span className="upload-picker-history-icon">
                      {item.isFolder ? (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-primary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                        </svg>
                      ) : (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                          <polyline points="14 2 14 8 20 8" />
                        </svg>
                      )}
                    </span>
                    <div className="upload-picker-history-info">
                      <span className="upload-picker-history-label">{item.label}</span>
                      <span className="upload-picker-history-path">{item.path}</span>
                    </div>
                    <span className="upload-picker-history-meta">
                      <span className="upload-picker-history-count">{item.useCount} 次</span>
                      <span className="upload-picker-history-time">{formatTime(item.lastUsed)}</span>
                    </span>
                    <button
                      className="upload-picker-history-remove"
                      title="移除记录"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveHistory(item.path);
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {history.length === 0 && (
            <div className="upload-picker-empty">
              暂无常用路径，上传后将自动记录
            </div>
          )}
        </div>
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
