import { useEffect, useRef } from "react";
import { EditorState, Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { indentOnInput, bracketMatching, StreamLanguage } from "@codemirror/language";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { sql } from "@codemirror/lang-sql";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { makeEditorTheme, editorHighlight } from "./cmTheme";

/** 根据文件扩展名推断 CodeMirror 语言（null 表示纯文本） */
export function detectLanguage(path: string): Extension | null {
  const ext = (path.split(".").pop() || "").toLowerCase();
  switch (ext) {
    case "json":
    case "jsonc":
      return json();
    case "yml":
    case "yaml":
      return yaml();
    case "py":
      return python();
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
    case "ts":
    case "tsx":
      return javascript({ typescript: ext.startsWith("ts") });
    case "rs":
      return rust();
    case "go":
      return go();
    case "sql":
      return sql();
    case "sh":
    case "bash":
    case "zsh":
      return StreamLanguage.define(shell);
    case "toml":
    case "conf":
    case "ini":
      return StreamLanguage.define(toml);
    case "nginx":
      return StreamLanguage.define(nginx);
    default:
      return null;
  }
}

/**
 * 按文件扩展名推断 Tab 显示宽度：yaml/json 社区惯例是 2 空格缩进，
 * 用 4 会让按 Tab 产生的缩进超出预期；其余语言保持 4。
 */
export function detectTabSize(path: string): number {
  const ext = (path.split(".").pop() || "").toLowerCase();
  return ext === "yml" || ext === "yaml" || ext === "json" || ext === "jsonc" ? 2 : 4;
}

interface TextFileEditorProps {
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  // 编辑模式 Ctrl+S 保存回调
  onSave?: () => void;
  // 语言扩展（由扩展名推断，打开时确定，不随内容变化）
  language: Extension | null;
  // Tab 宽度（默认 4，yaml/json 建议用 detectTabSize 取 2）
  tabSize?: number;
  // 编辑器视图引用（供外部调用 openSearchPanel 等 API）
  viewRef?: { current: EditorView | null };
}

// 外观（配色/光标/选区/语法 token）来自共用 cmTheme，这里只声明文件查看器专属规则
const editorTheme = makeEditorTheme({
  "&": { backgroundColor: "var(--bg-primary)" },
  ".cm-content": {
    // 左侧不留内边距：内容完全贴紧行号栏，编辑 yml 等缩进敏感文件时无视觉歧义
    padding: "8px 12px 8px 0",
  },
  ".cm-scroller": { overflow: "auto", lineHeight: "1.55" },
  // 行内容盒左内边距归零：CodeMirror 默认 0 2px 0 6px，6px 会造成正文前的视觉间隙
  ".cm-line": { paddingLeft: "0" },
  ".cm-gutters": { backgroundColor: "var(--bg-secondary)" },
  // 行号元素：去掉默认 min-width 20px 与全部内边距，行号右侧不留间距，数字直接贴竖线
  ".cm-lineNumbers .cm-gutterElement": { padding: "0", minWidth: "0" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent-primary) 10%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent-primary) 16%, transparent)" },
  // 当前行行号高亮为强调色
  ".cm-activeLineGutter .cm-lineNumbers .cm-gutterElement": { color: "var(--accent-primary)" },
  // 文件查看器还会高亮的额外 token（同样走 --c-* 变量以适配浅色主题）
  ".cm-atom": { color: "var(--c-peach)" },
  ".cm-property": { color: "var(--c-red)" },
  ".cm-tag": { color: "var(--c-red)" },
  ".cm-attribute": { color: "var(--c-peach)" },
  // 搜索面板样式适配主题
  ".cm-panel.cm-search": {
    background: "var(--bg-secondary)",
    borderBottom: "1px solid var(--border-color)",
    padding: "6px 8px",
    fontSize: "12px",
  },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": {
    background: "var(--bg-primary)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-color)",
    borderRadius: "4px",
    padding: "2px 6px",
    fontSize: "12px",
    marginRight: "4px",
  },
  // 复选框与文字上下居中对齐
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    color: "var(--text-secondary)",
    fontSize: "11px",
    marginRight: "8px",
    verticalAlign: "middle",
    whiteSpace: "nowrap",
  },
  ".cm-panel.cm-search input[type=checkbox]": { margin: "0" },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--accent-warning) 30%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--accent-warning) 60%, transparent)",
  },
  ".cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--accent-warning) 55%, transparent)",
  },
  ".cm-tooltip": {
    border: "1px solid var(--border-color)",
    borderRadius: "6px",
    background: "var(--bg-primary)",
  },
});

export function TextFileEditor({ value, onChange, readOnly, onSave, language, tabSize, viewRef }: TextFileEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const cmRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  // 打开新文件时重建编辑器（doc/language 只在此刻确定）
  useEffect(() => {
    if (!containerRef.current) return;

    // Mod-S 保存键位（KeyBinding 数组，便于与其它 keymap 合并展开）
    const saveKeymap = onSave && !readOnly
      ? [{ key: "Mod-s", run: () => { onSaveRef.current?.(); return true; } }]
      : [];

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) onChangeRef.current(update.state.doc.toString());
    });

    const extensions: Extension[] = [
      editorTheme,
      editorHighlight,
      lineNumbers(),
      history(),
      indentOnInput(),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ createPanel: undefined }),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...saveKeymap]),
      EditorView.lineWrapping,
      EditorState.tabSize.of(tabSize ?? 4),
      updateListener,
      language ?? [],
      // readOnly 模式下仍允许选中文本和复制，仅禁止编辑
      readOnly ? EditorState.readOnly.of(true) : [],
    ];

    const state = EditorState.create({ doc: value, extensions });
    const view = new EditorView({ state, parent: containerRef.current });
    cmRef.current = view;
    if (viewRef) viewRef.current = view;

    return () => {
      view.destroy();
      cmRef.current = null;
      if (viewRef) viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef.current === null]); // 仅首次挂载时创建；value/language 变化由外部重建（父组件以 key 控制）

  // 外部 value 变化（如切换编码重新读取）时同步到编辑器
  useEffect(() => {
    const view = cmRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== value) {
      view.dispatch({ changes: { from: 0, to: currentDoc.length, insert: value } });
    }
  }, [value]);

  // 内置搜索/替换面板中文化：CodeMirror 面板文案为英文，
  // 用 MutationObserver 在面板出现/更新时按映射表替换为中文（幂等）
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    // 按钮/复选标签的整词映射
    const EXACT: Record<string, string> = {
      next: "下一个",
      previous: "上一个",
      all: "全部",
      replace: "替换",
      "replace all": "全部替换",
      "match case": "区分大小写",
      regexp: "正则",
      "by word": "全字匹配",
    };
    const localize = () => {
      const panel = root.querySelector(".cm-panel.cm-search");
      if (!panel) return;
      // 按钮：next / previous / all / replace / replace all
      panel.querySelectorAll("button").forEach((b) => {
        const t = (b.textContent || "").trim();
        if (EXACT[t]) b.textContent = EXACT[t];
        if (b.getAttribute("aria-label") === "Close") b.setAttribute("title", "关闭");
      });
      // 复选框标签：只改末尾文本节点，避免覆盖 input 元素
      panel.querySelectorAll("label").forEach((l) => {
        const t = (l.textContent || "").trim();
        if (EXACT[t] && l.lastChild && l.lastChild.nodeType === Node.TEXT_NODE) {
          l.lastChild.textContent = ` ${EXACT[t]}`;
        }
      });
      // 输入框占位符：Find / Replace
      panel.querySelectorAll("input").forEach((i) => {
        const el = i as HTMLInputElement;
        if (el.type === "checkbox") return;
        if (el.placeholder === "Find") el.placeholder = "查找";
        else if (el.placeholder === "Replace") el.placeholder = "替换";
      });
      // 状态消息（如 "Replaced 3 occurrences" → "已替换 3 处"）
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
      const texts: Text[] = [];
      let n = walker.nextNode();
      while (n) { texts.push(n as Text); n = walker.nextNode(); }
      for (const t of texts) {
        const s = t.textContent || "";
        const m = s.match(/Replaced (\d+) occurrences?/);
        if (m) t.textContent = s.replace(/Replaced (\d+) occurrences?/, `已替换 ${m[1]} 处`);
        else if (s.trim() === "Replace all:") t.textContent = "全部替换为：";
      }
    };
    const observer = new MutationObserver(localize);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);

  return <div ref={containerRef} className="text-editor-cm" style={{ height: "100%", overflow: "hidden" }} />;
}
