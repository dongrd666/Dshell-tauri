import { useAppStore } from "../../store/appStore";

interface MacDialogButtonsProps {
  onClose: () => void;
}

/**
 * Renders mac-style traffic lights (red=close) when titleBarStyle is "mac",
 * otherwise returns null.
 * Drop this at the start of any dialog header.
 */
export default function MacDialogButtons({ onClose }: MacDialogButtonsProps) {
  const titleBarStyle = useAppStore((s) => s.titleBarStyle);

  if (titleBarStyle === "mac") {
    return (
      <div className="dialog-traffic-lights">
        <button
          className="traffic-light traffic-close"
          title="关闭"
          onClick={onClose}
        >
          <svg width="8" height="8" viewBox="0 0 8 8"><path d="M1.5 1.5 L6.5 6.5 M6.5 1.5 L1.5 6.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
        </button>
        <button className="traffic-light traffic-minimize" title="最小化" onClick={onClose} style={{ cursor: "default" }}>
          <svg width="8" height="8" viewBox="0 0 8 8"><path d="M1.5 4 L6.5 4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
        </button>
        <button className="traffic-light traffic-maximize" title="最大化" onClick={onClose} style={{ cursor: "default" }}>
          <svg width="8" height="8" viewBox="0 0 8 8"><rect x="1.5" y="1.5" width="5" height="5" rx="0.5" stroke="currentColor" strokeWidth="1.2" fill="none"/></svg>
        </button>
      </div>
    );
  }

  return null;
}
