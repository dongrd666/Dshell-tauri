import ReactDOM from "react-dom/client";
import App from "./App";
import "@xterm/xterm/css/xterm.css";
import "./motion.css"; // 全局动效系统（弹框/菜单/按钮反馈/进度条平滑等）

// NOTE: StrictMode intentionally disabled.
// It double-invokes useEffect in dev, which causes connect_session to be
// called twice — the second call closes the first SSH connection (via
// SessionManager::insert), producing a spurious "连接关闭" event followed
// by the second connection's "已连接".
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
