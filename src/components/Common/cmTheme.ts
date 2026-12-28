import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

/**
 * CodeMirror 主题共用样式。
 *
 * TextFileEditor（文件查看/编辑）与 SqlEditor（SQL 编辑器）此前各自维护一份
 * 几乎相同的主题，改一处忘另一处就会出现两者视觉不一致的问题，故抽取此模块。
 *
 * 只共用「外观」：基础背景/前景、字体、行号栏基调、光标、选区、语法 token 配色。
 * 刻意不共用「布局」：内边距、行号零间隙、行高等属于各场景自己的需求
 * （文件查看器要求正文贴紧行号栏，SQL 编辑器保持默认），由调用方通过 overrides 传入。
 */

/** 语法 token 配色：全部走 --c-* 语义变量（:root 深色默认 + 浅色主题覆盖），两个编辑器共用 */
export const syntaxTokens: Record<string, Record<string, string>> = {
  ".cm-keyword": { color: "var(--c-mauve)" },
  ".cm-string": { color: "var(--c-green)" },
  ".cm-number": { color: "var(--c-peach)" },
  ".cm-comment": { color: "var(--text-muted)", fontStyle: "italic" },
  ".cm-variable": { color: "var(--text-primary)" },
  ".cm-variableName": { color: "var(--c-blue)" },
  ".cm-typeName": { color: "var(--c-yellow)" },
  ".cm-bracket": { color: "var(--text-secondary)" },
  ".cm-operator": { color: "var(--c-sky)" },
};

/**
 * 语法高亮样式（真正让 CodeMirror 渲染 token 的扩展）。
 *
 * 注意：只在 EditorView.theme 里写 .cm-keyword 等选择器并不会产生高亮——
 * CodeMirror 必须安装 syntaxHighlighting() 才会给 token 渲染 span。
 * 此前两个编辑器都缺这个扩展，token 配色实际从未生效，这里统一补上。
 * 颜色全部走 --c-* 语义变量，深浅主题自动切换。
 */
export const syntaxHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: "var(--c-mauve)" },
  { tag: [t.string, t.special(t.string)], color: "var(--c-green)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--c-peach)" },
  { tag: t.comment, color: "var(--text-muted)", fontStyle: "italic" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "var(--text-primary)" },
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "var(--c-red)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--c-yellow)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--c-blue)" },
  { tag: t.tagName, color: "var(--c-red)" },
  { tag: [t.attributeName, t.labelName, t.macroName], color: "var(--c-peach)" },
  { tag: t.operator, color: "var(--c-sky)" },
  { tag: [t.bracket, t.punctuation, t.separator, t.derefOperator], color: "var(--text-secondary)" },
  { tag: [t.meta, t.documentMeta], color: "var(--c-sky)" },
  { tag: t.heading, color: "var(--c-blue)", fontWeight: "bold" },
  { tag: t.link, color: "var(--c-sky)", textDecoration: "underline" },
  { tag: t.invalid, color: "var(--accent-danger)" },
]);

/** 预组装的高亮扩展，编辑器 extensions 里直接放这个即可 */
export const editorHighlight: Extension = syntaxHighlighting(syntaxHighlight);

/**
 * 生成共用基础主题，并让调用方的 overrides 覆盖同名规则。
 * @param overrides 场景专属样式（布局、面板、补全提示等）
 * @param dark 是否按暗色主题注册（影响 CodeMirror 的主题叠加顺序）
 */
export function makeEditorTheme(
  overrides: Record<string, Record<string, string>>,
  dark = true
): Extension {
  const baseSpec: Record<string, Record<string, string>> = {
    "&": {
      fontSize: "12px",
      height: "100%",
      color: "var(--text-primary)",
    },
    ".cm-content": {
      fontFamily: '"Cascadia Code", "Fira Code", Consolas, monospace',
      caretColor: "var(--accent-primary)",
    },
    ".cm-gutters": {
      backgroundColor: "transparent",
      color: "var(--text-muted)",
      border: "none",
      borderRight: "1px solid var(--border-color)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "color-mix(in srgb, var(--accent-primary) 20%, transparent)",
    },
    ".cm-cursor": { borderLeftColor: "var(--accent-primary)" },
    ...syntaxTokens,
  };

  // 按选择器逐条合并：同一选择器下调用方只覆盖自己声明的属性，
  // 不会把基础主题里同选择器的其它声明整块丢掉
  const merged: Record<string, Record<string, string>> = {};
  for (const spec of [baseSpec, overrides]) {
    for (const [selector, decl] of Object.entries(spec)) {
      merged[selector] = { ...(merged[selector] ?? {}), ...decl };
    }
  }

  return EditorView.theme(merged, { dark });
}
