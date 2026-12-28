/**
 * ANSI 转义序列解析器
 *
 * 将包含 ANSI 颜色/样式转义码的文本（如 `\x1b[36m...`）解析为带样式的
 * React 节点序列，从而在页面上正确渲染颜色和格式，消除"乱码"。
 *
 * 支持的 SGR（Select Graphic Rendition）参数：
 *   0  重置所有属性
 *   1  粗体
 *   2  暗淡
 *   3  斜体
 *   4  下划线
 *   7  反色
 *   9  删除线
 *   22 取消粗体/暗淡
 *   23 取消斜体
 *   24 取消下划线
 *   27 取消反色
 *   29 取消删除线
 *   30-37   前景色（标准）
 *   38;5;n  256色前景色
 *   38;2;r;g;b  24位真色前景色
 *   39 默认前景色
 *   40-47   背景色（标准）
 *   48;5;n  256色背景色
 *   48;2;r;g;b  24位真色背景色
 *   49 默认背景色
 *   90-97  亮色前景色
 *   100-107 亮色背景色
 */

import React from "react";

// ---- 颜色表 ----

const STANDARD_COLORS: Record<number, string> = {
  0: "#000000",
  1: "#cd3131",
  2: "#0dbc79",
  3: "#e5e510",
  4: "#2472c8",
  5: "#bc3fbc",
  6: "#11a8cd",
  7: "#e5e5e5",
};

const BRIGHT_COLORS: Record<number, string> = {
  0: "#666666",
  1: "#f14a4a",
  2: "#23d18b",
  3: "#f5f510",
  4: "#3b8eea",
  5: "#d670d6",
  6: "#29b8db",
  7: "#ffffff",
};

// ---- 样式状态 ----

interface AnsiStyle {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strikethrough: boolean;
  fgColor: string | null;
  bgColor: string | null;
}

function defaultStyle(): AnsiStyle {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    strikethrough: false,
    fgColor: null,
    bgColor: null,
  };
}

/**
 * 应用 SGR 参数到样式状态，返回更新后的新状态。
 */
function applySgr(style: AnsiStyle, params: number[]): AnsiStyle {
  const s: AnsiStyle = { ...style, fgColor: style.fgColor, bgColor: style.bgColor };
  let i = 0;
  while (i < params.length) {
    const code = params[i];
    switch (code) {
      case 0:
        return defaultStyle();
      case 1: s.bold = true; break;
      case 2: s.dim = true; break;
      case 3: s.italic = true; break;
      case 4: s.underline = true; break;
      case 7: s.inverse = true; break;
      case 9: s.strikethrough = true; break;
      case 22: s.bold = false; s.dim = false; break;
      case 23: s.italic = false; break;
      case 24: s.underline = false; break;
      case 27: s.inverse = false; break;
      case 29: s.strikethrough = false; break;
      case 38: {
        // 前景色
        if (i + 1 < params.length) {
          if (params[i + 1] === 5 && i + 2 < params.length) {
            s.fgColor = color256(params[i + 2]);
            i += 2;
          } else if (params[i + 1] === 2 && i + 4 < params.length) {
            s.fgColor = `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`;
            i += 4;
          }
        }
        break;
      }
      case 39: s.fgColor = null; break;
      case 48: {
        // 背景色
        if (i + 1 < params.length) {
          if (params[i + 1] === 5 && i + 2 < params.length) {
            s.bgColor = color256(params[i + 2]);
            i += 2;
          } else if (params[i + 1] === 2 && i + 4 < params.length) {
            s.bgColor = `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`;
            i += 4;
          }
        }
        break;
      }
      case 49: s.bgColor = null; break;
      default:
        if (code >= 30 && code <= 37) {
          s.fgColor = STANDARD_COLORS[code - 30];
        } else if (code >= 40 && code <= 47) {
          s.bgColor = STANDARD_COLORS[code - 40];
        } else if (code >= 90 && code <= 97) {
          s.fgColor = BRIGHT_COLORS[code - 90];
        } else if (code >= 100 && code <= 107) {
          s.bgColor = BRIGHT_COLORS[code - 100];
        }
        break;
    }
    i++;
  }
  return s;
}

/**
 * 256 色调色板转 CSS 颜色。
 * 0-15: 标准色和亮色
 * 16-231: 6×6×6 RGB 立方体
 * 232-255: 灰度渐变
 */
function color256(n: number): string {
  if (n < 0 || n > 255) return "#000000";
  if (n < 8) return STANDARD_COLORS[n];
  if (n < 16) return BRIGHT_COLORS[n - 8];
  if (n >= 16 && n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const toVal = (v: number) => (v === 0 ? 0 : v * 40 + 55);
    return `rgb(${toVal(r)}, ${toVal(g)}, ${toVal(b)})`;
  }
  // 232-255: 灰度
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/** 将样式状态转换为 CSS 属性 */
function styleToCss(s: AnsiStyle): React.CSSProperties {
  const css: React.CSSProperties = {};
  if (s.bold) css.fontWeight = "bold";
  if (s.dim) css.opacity = 0.5;
  if (s.italic) css.fontStyle = "italic";
  if (s.underline) css.textDecoration = "underline";
  if (s.strikethrough) css.textDecoration = (css.textDecoration ? css.textDecoration + " line-through" : "line-through");
  // 反色：交换前景和背景色
  const fg = s.inverse ? (s.bgColor ?? "inherit") : s.fgColor;
  const bg = s.inverse ? (s.fgColor ?? "transparent") : s.bgColor;
  if (fg) css.color = fg;
  if (bg) css.background = bg;
  return css;
}

// ---- 解析器 ----

interface TextSegment {
  text: string;
  style: AnsiStyle;
}

/**
 * 解析包含 ANSI 转义序列的字符串，返回纯文本分段。
 * 每个 TextSegment 包含原始文本和该段适用的样式。
 */
export function parseAnsi(input: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let style = defaultStyle();
  let pending = "";

  // 匹配所有 CSI 序列：ESC [ ... letter
  // 同时匹配 OSC 序列：ESC ] ... BEL 或 ESC ] ... ESC \
  const regex = /\x1b\[([0-9;]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*[A-Za-z]/g;
  let lastEnd = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(input)) !== null) {
    // 前面的纯文本
    if (match.index > lastEnd) {
      pending += input.slice(lastEnd, match.index);
    }
    const fullMatch = match[0];

    if (fullMatch.endsWith("m") && fullMatch.startsWith("\x1b[")) {
      // SGR 序列
      const paramStr = match[1] || "0";
      const params = paramStr
        .split(";")
        .map((p) => (p === "" ? 0 : parseInt(p, 10)))
        .filter((n) => !isNaN(n));

      if (params.length === 0) params.push(0);

      // 先保存 pending 文本（使用当前样式）
      if (pending) {
        segments.push({ text: pending, style });
        pending = "";
      }
      // 应用新样式
      style = applySgr(style, params);
    }
    // 其他 CSI/OSC 序列（光标移动、标题设置等）：忽略，不产生文本

    lastEnd = match.index + fullMatch.length;
  }

  // 剩余文本
  if (lastEnd < input.length) {
    pending += input.slice(lastEnd);
  }
  if (pending) {
    segments.push({ text: pending, style });
  }

  return segments;
}

/**
 * 将 ANSI 转义序列的字符串解析为纯文本（去除所有转义码）。
 */
export function stripAnsi(input: string): string {
  const regex = /\x1b\[[0-9;]*m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*[A-Za-z]/g;
  return input.replace(regex, "");
}

/**
 * 将包含 ANSI 转义码的字符串渲染为带颜色的 React 节点。
 *
 * 用法：
 *   const node = renderAnsi("\x1b[36m2026-08-26\x1b[0m hello");
 */
export function renderAnsi(input: string, keyPrefix = "ansi"): React.ReactNode {
  const segments = parseAnsi(input);
  if (segments.length === 0) return input;

  return segments.map((seg, i) => {
    const css = styleToCss(seg.style);
    // 如果没有特殊样式，直接返回文本，减少 DOM 节点
    const hasStyle =
      seg.style.bold ||
      seg.style.dim ||
      seg.style.italic ||
      seg.style.underline ||
      seg.style.inverse ||
      seg.style.strikethrough ||
      seg.style.fgColor !== null ||
      seg.style.bgColor !== null;

    if (!hasStyle) return seg.text;

    return (
      <span key={`${keyPrefix}-${i}`} style={css}>
        {seg.text}
      </span>
    );
  });
}

/**
 * 供搜索高亮使用的 ANSI 解析。
 *
 * 返回分段数组，每段包含纯文本、CSS 样式、以及是否带有样式信息。
 * 调用方可以在每段纯文本上独立做搜索词高亮，然后套上对应的 ANSI 样式。
 */
export interface AnsiHighlightSegment {
  text: string;
  css: React.CSSProperties;
  hasStyle: boolean;
}

export function parseAnsiForHighlight(input: string): AnsiHighlightSegment[] {
  const segments = parseAnsi(input);
  if (segments.length === 0) {
    return [{ text: input, css: {}, hasStyle: false }];
  }
  return segments.map((seg) => {
    const hasStyle =
      seg.style.bold ||
      seg.style.dim ||
      seg.style.italic ||
      seg.style.underline ||
      seg.style.inverse ||
      seg.style.strikethrough ||
      seg.style.fgColor !== null ||
      seg.style.bgColor !== null;
    return {
      text: seg.text,
      css: hasStyle ? styleToCss(seg.style) : {},
      hasStyle,
    };
  });
}
