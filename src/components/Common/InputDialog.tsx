import { useState, useEffect, useRef } from "react";
import { Icon } from "./icons";

interface InputDialogProps {
  title?: string;
  message: string;
  detail?: string;
  defaultValue?: string;
  placeholder?: string;
  submitLabel?: string;
  cancelLabel?: string;
  /** 默认选中文本起始位置（含），不传则全选 */
  selectionStart?: number;
  /** 默认选中文本结束位置（不含），不传则全选 */
  selectionEnd?: number;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export default function InputDialog({
  title = "输入",
  message,
  detail,
  defaultValue = "",
  placeholder,
  submitLabel = "确认",
  cancelLabel = "取消",
  selectionStart,
  selectionEnd,
  onSubmit,
  onCancel,
}: InputDialogProps) {
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    // 用 requestAnimationFrame 确保 input 已完全渲染后再设置选区
    requestAnimationFrame(() => {
      input.focus();
      if (selectionStart !== undefined && selectionEnd !== undefined) {
        input.setSelectionRange(selectionStart, selectionEnd);
      } else {
        input.select();
      }
    });
  }, [selectionStart, selectionEnd]);

  return (
    <div className="dialog-overlay" onClick={onCancel}>
      <div
        className="dialog-content dialog-confirm"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-header">
          <span className="confirm-icon"><Icon name="edit" size={20} /></span>
          <h2>{title}</h2>
        </div>
        <div className="confirm-body">
          <p className="confirm-message">{message}</p>
          {detail && <p className="confirm-detail" style={{ whiteSpace: "pre-line" }}>{detail}</p>}
          <input
            ref={inputRef}
            type="text"
            className="dialog-input"
            value={value}
            placeholder={placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") onSubmit(value); }}
          />
        </div>
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className="btn-primary-solid" onClick={() => onSubmit(value)}>
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
