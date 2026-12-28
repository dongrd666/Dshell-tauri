import { useEffect, useState } from "react";
import { Icon } from "./icons";

// 快捷键分组数据
interface ShortcutItem {
  keys: string[];
  desc: string;
}
interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "通用",
    items: [
      { keys: ["Ctrl", "Shift", "P"], desc: "命令面板" },
      { keys: ["Ctrl", "/"], desc: "打开快捷键速查表" },
    ],
  },
  {
    title: "标签页",
    items: [
      { keys: ["Ctrl", "Shift", "T"], desc: "撤销关闭标签" },
      { keys: ["Ctrl", "Shift", "W"], desc: "关闭当前标签" },
      { keys: ["Ctrl", "Tab"], desc: "下一个标签" },
      { keys: ["Ctrl", "Shift", "Tab"], desc: "上一个标签" },
      { keys: ["Ctrl", "1~9"], desc: "直达第 N 个标签" },
    ],
  },
  {
    title: "终端",
    items: [
      { keys: ["Ctrl", "C"], desc: "复制选中文本" },
      { keys: ["Ctrl", "V"], desc: "粘贴到终端" },
      { keys: ["Shift", "Insert"], desc: "粘贴到终端" },
      { keys: ["Ctrl", "F"], desc: "终端内容搜索" },
      { keys: ["Ctrl", "R"], desc: "历史命令模糊搜索" },
    ],
  },
  {
    title: "欢迎页",
    items: [
      { keys: ["Ctrl", "K"], desc: "聚焦连接搜索框" },
    ],
  },
  {
    title: "文件管理",
    items: [
      { keys: ["F2"], desc: "重命名选中项" },
      { keys: ["Delete"], desc: "删除选中项" },
      { keys: ["Enter"], desc: "打开文件 / 进入目录" },
    ],
  },
  {
    title: "数据库",
    items: [
      { keys: ["Ctrl", "Enter"], desc: "执行 SQL 语句" },
    ],
  },
];

/**
 * 快捷键速查表弹框
 * 全局监听 Ctrl+/ 打开，Esc 或点击遮罩关闭
 */
export default function ShortcutCheatSheet() {
  const [open, setOpen] = useState(false);

  // 全局 Ctrl+/ 快捷键监听（capture 阶段，避免被终端拦截）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === "/") {
        e.preventDefault();
        e.stopPropagation();
        setOpen((v) => !v);
      } else if (e.key === "Escape" && open) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, [open]);

  if (!open) return null;

  return (
    <div className="dialog-overlay" onClick={() => setOpen(false)}>
      <div className="dialog-content shortcut-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="shortcut-sheet-header">
          <span className="shortcut-sheet-icon"><Icon name="keyboard" size={18} /></span>
          <h2>键盘快捷键</h2>
          <button className="shortcut-sheet-close" title="关闭" onClick={() => setOpen(false)}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="shortcut-sheet-body">
          {SHORTCUT_GROUPS.map((g) => (
            <div key={g.title} className="shortcut-group">
              <div className="shortcut-group-title">{g.title}</div>
              {g.items.map((it) => (
                <div key={it.desc + it.keys.join()} className="shortcut-row">
                  <span className="shortcut-desc">{it.desc}</span>
                  <span className="shortcut-keys">
                    {it.keys.map((k, i) => (
                      <span key={k + i} className="shortcut-kbd">{k}</span>
                    ))}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
