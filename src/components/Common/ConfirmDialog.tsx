import { Icon } from "./icons";

interface ConfirmDialogProps {
  title?: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmDialog({
  title = "请确认",
  message,
  detail,
  confirmLabel = "确认",
  cancelLabel = "取消",
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <div className="dialog-overlay" onClick={onCancel}>
      <div
        className="dialog-content dialog-confirm"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-header">
          <span className="confirm-icon"><Icon name="alert" size={20} /></span>
          <h2>{title}</h2>
        </div>
        <div className="confirm-body">
          <p className="confirm-message">{message}</p>
          {detail && <p className="confirm-detail" style={{ whiteSpace: "pre-line" }}>{detail}</p>}
        </div>
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className="btn-danger-solid" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
