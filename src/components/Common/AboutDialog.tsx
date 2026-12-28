import { Icon } from "./icons";

interface AboutDialogProps {
  onClose: () => void;
}

export default function AboutDialog({ onClose }: AboutDialogProps) {
  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        className="dialog-content dialog-about"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h2>关于 Dshell</h2>
          <button className="btn-icon" onClick={onClose} title="关闭">
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="dialog-body about-body">
          <div className="about-logo"><Icon name="hexagon" size={44} strokeWidth={1.5} /></div>
          <h3 className="about-title">Dshell</h3>
          <p className="about-version">版本 2.0.0 (Tauri)</p>
          <p className="about-desc">
            一款现代化的 SSH / 终端客户端，支持 SSH、串口、Telnet 连接，
            内置 SFTP 文件管理、AI 运维助手、端口转发等功能。
          </p>
          <div className="about-tech">
            <span className="about-tech-item">Tauri v2</span>
            <span className="about-tech-item">React</span>
            <span className="about-tech-item">russh</span>
            <span className="about-tech-item">xterm.js</span>
          </div>
          <p className="about-copyright">© 2024-2026 Dshell Project</p>
        </div>
        <div className="dialog-footer">
          <button className="btn-primary" onClick={onClose}>
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
