import { useAppStore } from "../../store/appStore";
import type { TransferInfo } from "../../types";
import { Icon } from "../Common/icons";
import EmptyState from "../Common/EmptyState";

interface TransferDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

function formatTransferDetail(t: TransferInfo): string {
  if (t.state === 1) return "已完成";
  if (t.state === 2) return "失败";
  return t.detail || `${Math.round(t.percent * 100)}%`;
}

function isResumed(t: TransferInfo): boolean {
  return t.detail.startsWith("断点续传");
}

function getProgressLabel(t: TransferInfo): string {
  if (t.state === 1) return "已完成";
  if (t.state === 2) return "失败";
  if (isResumed(t)) {
    // Strip the "断点续传" prefix for the progress label
    return t.detail.replace(/^断点续传\s*/, "");
  }
  return t.detail || `${Math.round(t.percent * 100)}%`;
}

function getTransferStatusColor(t: TransferInfo): string {
  if (t.state === 2) return "var(--accent-danger)";
  if (t.state === 1) return "var(--accent-success)";
  return "var(--accent-primary)";
}

// 进度条填充专用：进行中用 accent 纯色，完成/失败保留语义色
function getTransferFillColor(t: TransferInfo): string {
  if (t.state === 2) return "var(--accent-danger)";
  if (t.state === 1) return "var(--pastel-green)";
  return "var(--accent-primary)";
}

export default function TransferDialog({ isOpen, onClose }: TransferDialogProps) {
  const store = useAppStore();
  const transfers = store.transfers;
  const removeTransfer = useAppStore((s) => s.removeTransfer);

  if (!isOpen) return null;

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        className="dialog-content transfer-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h2>传输记录</h2>
          <button className="btn-icon" onClick={onClose} title="关闭">
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="transfer-list-container">
          {transfers.length === 0 ? (
            <EmptyState compact icon="download" title="暂无传输记录" hint="上/下载文件后会显示在这里" />
          ) : (
            <div className="transfer-list">
              {[...transfers].reverse().map((t) => (
                  <div key={t.id} className="transfer-item">
                    {/* 第一行：方向箭头 + 文件名 + 状态 + 取消按钮 */}
                    <div className="transfer-item-header">
                      <span className="transfer-direction">
                        {t.is_upload ? (
                          <span className="direction-upload"><Icon name="arrowUp" size={11} /></span>
                        ) : (
                          <span className="direction-download"><Icon name="arrowDown" size={11} /></span>
                        )}
                      </span>
                      <span className="transfer-name">
                        {t.name}
                        {isResumed(t) && t.state === 0 && (
                          <span className="transfer-resume-badge" title="断点续传">续</span>
                        )}
                      </span>
                      <span
                        className="transfer-status"
                        style={{ color: getTransferStatusColor(t) }}
                      >
                        {getProgressLabel(t)}
                      </span>
                      {t.state === 0 && (
                        <button
                          className="transfer-cancel-btn"
                          title="取消传输"
                          onClick={() => {
                            useAppStore.getState().cancelTransferById(t.tabId, t.id);
                          }}
                        >
                          <Icon name="x" size={12} />
                        </button>
                      )}
                      {t.state !== 0 && (
                        <button
                          className="transfer-cancel-btn"
                          title="删除记录"
                          onClick={() => removeTransfer(t.id)}
                        >
                          <Icon name="remove" size={12} />
                        </button>
                      )}
                    </div>

                  {/* 第二行：时间 */}
                  <div className="transfer-time">
                    {t.timestamp}
                  </div>

                  {/* 进度条 */}
                  <div className="transfer-progress-bar">
                    <div
                      className="transfer-progress-fill"
                      style={{
                        width: `${Math.min(t.percent * 100, 100)}%`,
                        background: getTransferFillColor(t),
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="dialog-footer">
          <button
            className="btn-secondary"
            onClick={() => store.clearTransfers()}
            disabled={transfers.length === 0}
          >
            清空记录
          </button>
          <button className="btn-primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
