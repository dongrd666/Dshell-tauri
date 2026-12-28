//! Design tokens — shared between all themes.
import jinxBg from "../assets/themes/jinx.jpg";

/**
 * UI 字体栈：界面 chrome（标题栏/菜单/表单/标签）使用系统 UI 字体，
 * 与终端/代码的等宽字体（ThemeTokens.fontFamily）分离。
 */
export const UI_FONT_STACK =
  "'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif";

/** 16 ANSI terminal colors (normal + bright). */
export type TermAnsiColors = [
  string, string, string, string, string, string, string, string,
  string, string, string, string, string, string, string, string,
];

export interface ThemeTokens {
  // Backgrounds
  backgroundImage?: string;
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgHover: string;
  bgActive: string;

  // Text
  textPrimary: string;
  textSecondary: string;
  textMuted: string;

  // Borders
  borderColor: string;
  borderColorLight: string;

  // Accent
  accentPrimary: string;
  accentSuccess: string;
  accentWarning: string;
  accentDanger: string;

  // Terminal
  termBg: string;
  termFg: string;
  termCursor: string;
  termSelection: string;
  termAnsi: TermAnsiColors;

  // Sizing
  sidebarWidth: number;
  tabBarHeight: number;
  borderRadius: number;

  // Font
  fontFamily: string;
  fontSize: number;
}

export type ThemeId = "dark" | "light" | "graphite" | "midnight" | "sunset" | "mint" | "aurora" | "mintImage" | "auto";

/** 把 "auto"（跟随系统）解析为具体主题 id；非 auto 原样返回 */
export function resolveThemeId(theme: ThemeId, systemDark?: boolean): ThemeId {
  if (theme !== "auto") return theme;
  const dark = systemDark ?? (typeof window !== "undefined" && !!window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  return dark ? "dark" : "light";
}

export const THEME_LIST: { id: ThemeId; name: string; bg: string; fg: string }[] = [
  { id: "auto", name: "跟随系统", bg: "#7d7d84", fg: "#f5f5f7" },
  { id: "dark", name: "深色", bg: "#1c1c1e", fg: "#f5f5f7" },
  { id: "light", name: "浅色", bg: "#ffffff", fg: "#1d1d1f" },
  { id: "graphite", name: "石墨", bg: "#28262a", fg: "#e8e3e0" },
  { id: "midnight", name: "海洋", bg: "#0f1920", fg: "#5fb3d9" },
  { id: "sunset", name: "纸张", bg: "#faf8f5", fg: "#2c2416" },
  { id: "mint", name: "薄荷", bg: "#f0fff4", fg: "#1a3a2a" },
  { id: "aurora", name: "极光", bg: "#ffffff", fg: "#0a0a0c" },
  { id: "mintImage", name: "绿影", bg: "#f0fff4", fg: "#1a3a2a" },
];

// === macOS Dark（VS Code Dark+ 风格校色版）===
// 配色纪律（对齐 VS Code 耐看的原因）：
// 1. 正文不用近纯白（#e4e4e8），二级/三级文字拉开阶梯，阅读才有节奏
// 2. 灰带微冷底调（hue≈240），像"温过的炭"而非纯灰
// 3. 边框若隐若现（等价白色 8~9% 透明度），不画硬格子
// 4. ANSI 整套 One Dark 血统，与 UI 蓝主色同族，不再多来源混拼
// 5. 语义色克制一档（warning 荧光黄 → 沙金），选区用 VS Code 招牌蓝
export const darkTheme: ThemeTokens = {
  bgPrimary: "#17171b",
  bgSecondary: "#212127",
  bgTertiary: "#2b2b33",
  bgHover: "#383841",
  bgActive: "#47474f",

  textPrimary: "#e4e4e8",
  textSecondary: "#a9a9b3",
  textMuted: "#7b7b85",

  borderColor: "#2f2f37",
  borderColorLight: "#26262d",

  accentPrimary: "#0a84ff",
  accentSuccess: "#4ad07a",
  accentWarning: "#e5c07b",
  accentDanger: "#ff6b6b",

  termBg: "#17171b",
  termFg: "#d4d4d8",
  termCursor: "#0a84ff",
  termSelection: "#264f78",
  termAnsi: [
    "#4b5263","#e06c75","#98c379","#e5c07b",
    "#61afef","#c678dd","#56b6c2","#abb2bf",
    "#5c6370","#ff8d93","#c0e5a0","#efd88f",
    "#8dc3ff","#de9cff","#7ae0ef","#ffffff",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === macOS Light（VS Code Light+ 风格校色版）===
// 配色纪律：正文近黑但二级/三级文字拉大阶梯（VS Code #616161/#9a9a9a 思路）、
// 边框减淡去格子感、终端选区用 VS Code 招牌浅蓝、光标用品牌蓝而非纯黑
export const lightTheme: ThemeTokens = {
  bgPrimary: "#ffffff",
  bgSecondary: "#f5f5f7",
  bgTertiary: "#ebebef",
  bgHover: "#e2e2e8",
  bgActive: "#d4d4dc",

  textPrimary: "#1d1d1f",
  textSecondary: "#55555e",
  textMuted: "#78787f",

  borderColor: "#d9d9df",
  borderColorLight: "#eaeaef",

  accentPrimary: "#0071e3",
  accentSuccess: "#34c759",
  accentWarning: "#ff9500",
  accentDanger: "#ff3b30",

  termBg: "#ffffff",
  termFg: "#29292e",
  termCursor: "#0a84ff",
  termSelection: "#add6ff",
  // 浅色背景 ANSI：高饱和艳丽配色，白底上保持可读（normal 深、bright 亮）
  termAnsi: [
    "#38383c","#e03131","#0ca538","#cc8800",
    "#1a68d8","#bc05bc","#0598bc","#c9c9ce",
    "#787882","#ff5449","#2fc457","#f2a900",
    "#4b96ff","#e04ae0","#00b7d4","#6e6e76",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === Graphite (warm dark) ===
// 与 macOS Dark 同一配色纪律，保留暖炭个性：文字降白拉阶梯、
// 边框柔化、语义色收敛，ANSI 向紫色主色收敛为同一血统
export const graphiteTheme: ThemeTokens = {
  bgPrimary: "#1b191e",
  bgSecondary: "#242128",
  bgTertiary: "#2d2a31",
  bgHover: "#39353e",
  bgActive: "#4a454f",

  textPrimary: "#e0dbd8",
  textSecondary: "#b3aab2",
  textMuted: "#857d86",

  borderColor: "#35313a",
  borderColorLight: "#2b2830",

  accentPrimary: "#bf8cff",
  accentSuccess: "#86d08c",
  accentWarning: "#dfc07f",
  accentDanger: "#f2817d",

  termBg: "#1b191e",
  termFg: "#d6cfc4",
  termCursor: "#bf8cff",
  termSelection: "#46395c",
  termAnsi: [
    "#4a4453","#e5787f","#9ad07e","#dfc07f",
    "#9f8cf0","#c88fd8","#72cec2","#cdc6d2",
    "#665e70","#f09aa0","#b3e096","#ecd29a",
    "#b8a8ff","#dda8ec","#8eded2","#f2ecf5",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === 海洋 (deep teal dark) ===
// 同一配色纪律：底色微抬不死黑、文字拉阶梯、选区用青蓝主色的深调，
// ANSI 亮色系向 #5fb3d9 主色收敛
export const midnightTheme: ThemeTokens = {
  bgPrimary: "#0c151c",
  bgSecondary: "#152029",
  bgTertiary: "#1e2c37",
  bgHover: "#293c49",
  bgActive: "#354b59",

  textPrimary: "#d6e2e8",
  textSecondary: "#a4bdcb",
  textMuted: "#7b97a3",

  borderColor: "#253a47",
  borderColorLight: "#1a2933",

  accentPrimary: "#5fb3d9",
  accentSuccess: "#56c495",
  accentWarning: "#d9a95a",
  accentDanger: "#e07a68",

  termBg: "#0c151c",
  termFg: "#c3dceb",
  termCursor: "#5fb3d9",
  termSelection: "#1d4256",
  termAnsi: [
    "#28404e","#e57a66","#4fd09a","#e0b866",
    "#5fb3f0","#c992ec","#5ad4cc","#c2d8e6",
    "#3a5a6c","#ff9880","#72e8b4","#ffd486",
    "#8ccaff","#ddadff","#88ecec","#e6f3ff",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === 纸张 (warm paper light) ===
// 同一纪律：暖调个性保留，但二级/三级文字拉开阶梯、边框减淡、
// 终端选区用主色的浅暖调而非底灰
export const sunsetTheme: ThemeTokens = {
  bgPrimary: "#faf8f5",
  bgSecondary: "#f4efe9",
  bgTertiary: "#ece4d8",
  bgHover: "#e3d9cb",
  bgActive: "#d8ccb9",

  textPrimary: "#2c2416",
  textSecondary: "#5a4f3e",
  textMuted: "#857760",

  borderColor: "#e2d8c9",
  borderColorLight: "#ece4d8",

  accentPrimary: "#bd6f3c",
  accentSuccess: "#5a8a5a",
  accentWarning: "#c49a3c",
  accentDanger: "#b84a4a",

  termBg: "#faf8f5",
  termFg: "#3a3028",
  termCursor: "#bd6f3c",
  termSelection: "#eedfc4",
  // 纸张浅色背景 ANSI：暖调但饱和度提升，避免灰暗
  termAnsi: [
    "#3a322a","#cf3f33","#2e8a3c","#b8860b",
    "#2f6bc4","#ad3a8e","#1f8f89","#d8d0c2",
    "#857a6a","#e85a45","#4cb850","#d9a320",
    "#5a92e8","#cf62c0","#2ab5ac","#6e6355",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === Mint (fresh light) ===
// 绿调个性保留；文字阶梯拉大、边框减饱和，避免大面积绿底上文字发闷
export const mintTheme: ThemeTokens = {
  bgPrimary: "#f0fff4",
  bgSecondary: "#e9faea",
  bgTertiary: "#dcf2df",
  bgHover: "#cde9d2",
  bgActive: "#b6ddb8",

  textPrimary: "#1a3a2a",
  textSecondary: "#456654",
  textMuted: "#71917f",

  borderColor: "#c2e2c6",
  borderColorLight: "#dcf2df",

  accentPrimary: "#2da050",
  accentSuccess: "#20a840",
  accentWarning: "#e0a020",
  accentDanger: "#d03030",

  termBg: "#f0fff4",
  termFg: "#1a4a2a",
  termCursor: "#2da050",
  termSelection: "#bfe6c8",
  // 薄荷浅色背景 ANSI：提升饱和度与亮度，避免发闷
  termAnsi: [
    "#24402e","#cc3333","#1c8a38","#ab7d00",
    "#2160c4","#a03aa0","#0e8a8a","#98b8a2",
    "#5a7a66","#e85555","#3cb860","#c99a1a",
    "#4f8ce8","#c05ac0","#16b0b0","#4a6a56",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === 极光 (light theme with background image) ===
export const auroraTheme: ThemeTokens = {
  backgroundImage: `url(${jinxBg})`,
  bgPrimary: "rgba(255, 255, 255, 0.72)",
  bgSecondary: "rgba(245, 245, 247, 0.75)",
  bgTertiary: "rgba(232, 232, 237, 0.72)",
  bgHover: "rgba(232, 232, 237, 0.62)",
  bgActive: "rgba(209, 209, 214, 0.62)",

  textPrimary: "#0a0a0c",
  textSecondary: "#3d3d46",
  textMuted: "#5c5c64",

  borderColor: "rgba(180, 180, 185, 0.50)",
  borderColorLight: "rgba(200, 200, 205, 0.35)",

  accentPrimary: "#0071e3",
  accentSuccess: "#34c759",
  accentWarning: "#ff9500",
  accentDanger: "#ff3b30",

  termBg: "#ffffff",
  termFg: "#0a0a0c",
  termCursor: "#0a0a0c",
  termSelection: "#ccddff",
  // 极光为白底浅色主题，ANSI 与浅色主题保持同一套艳丽配色
  termAnsi: [
    "#38383c","#e03131","#0ca538","#cc8800",
    "#1a68d8","#bc05bc","#0598bc","#c9c9ce",
    "#787882","#ff5449","#2fc457","#f2a900",
    "#4b96ff","#e04ae0","#00b7d4","#6e6e76",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

// === 薄荷图片 (Mint with background image) ===
export const mintImageTheme: ThemeTokens = {
  backgroundImage: `url(${jinxBg})`,
  bgPrimary: "rgba(240, 255, 244, 0.75)",
  bgSecondary: "rgba(232, 252, 232, 0.78)",
  bgTertiary: "rgba(216, 240, 216, 0.72)",
  bgHover: "rgba(200, 232, 200, 0.62)",
  bgActive: "rgba(176, 216, 176, 0.62)",

  textPrimary: "#1a3a2a",
  textSecondary: "#456654",
  textMuted: "#6f907f",

  borderColor: "rgba(120, 180, 130, 0.40)",
  borderColorLight: "rgba(160, 210, 170, 0.28)",

  accentPrimary: "#2da050",
  accentSuccess: "#20a840",
  accentWarning: "#e0a020",
  accentDanger: "#d03030",

  termBg: "#f0fff4",
  termFg: "#1a4a2a",
  termCursor: "#2da050",
  termSelection: "#c8e8c8",
  // 绿影与薄荷共用同一套艳丽配色
  termAnsi: [
    "#24402e","#cc3333","#1c8a38","#ab7d00",
    "#2160c4","#a03aa0","#0e8a8a","#98b8a2",
    "#5a7a66","#e85555","#3cb860","#c99a1a",
    "#4f8ce8","#c05ac0","#16b0b0","#4a6a56",
  ],

  sidebarWidth: 240,
  tabBarHeight: 38,
  borderRadius: 8,

  fontFamily: "'SF Mono', 'Cascadia Mono', 'Consolas', 'Menlo', monospace",
  fontSize: 14,
};

/// 终端字体栈兜底：用户选择的字体未安装时（如 Windows 上选了 Menlo）
/// 避免 xterm 直接回退到难看的浏览器默认等宽字体（Courier New）。
const TERM_FONT_FALLBACK = "'Cascadia Mono', Consolas, 'SF Mono', Menlo, monospace";

/// 构建 xterm 用的完整 font-family 字符串。
/// 用户选择的字体放最前，后接通用等宽兜底；含空体的字体名自动加引号。
export function buildTermFontStack(family: string): string {
  if (!family) return TERM_FONT_FALLBACK;
  if (family.toLowerCase() === "monospace") return TERM_FONT_FALLBACK;
  const quoted = /\s/.test(family) && !/^["']/.test(family) ? `'${family}'` : family;
  return `${quoted}, ${TERM_FONT_FALLBACK}`;
}

/// Get theme tokens by theme id ("auto" 按系统当前深浅色解析).
export function getThemeTokens(theme: ThemeId): ThemeTokens {
  switch (resolveThemeId(theme)) {
    case "dark": return darkTheme;
    case "light": return lightTheme;
    case "graphite": return graphiteTheme;
    case "midnight": return midnightTheme;
    case "sunset": return sunsetTheme;
    case "mint": return mintTheme;
    case "aurora": return auroraTheme;
    case "mintImage": return mintImageTheme;
    default: return darkTheme;
  }
}

/// 获取配色方案的 ANSI 前 8 色（normal 色）用于设置页色板预览。
/// default 方案返回 null（调用方用当前主题的 ANSI 代替）。
export function getSchemeAnsiPreview(scheme: TermColorScheme): string[] | null {
  const preset = termPresets[scheme];
  return preset ? preset.termAnsi.slice(0, 8) : null;
}

// --- Terminal color schemes (override terminal-specific tokens) ---
//
// Design philosophy (electerm-style):
//   - Terminal background (`termBg`) is ALWAYS taken from the theme.
//     Color schemes only change foreground / cursor / selection / ANSI colors.
//   - This lets users swap "font color themes" without affecting the
//     terminal background, matching the mental model of electerm.
//   - Each scheme is defined with explicit, readable variables.

export type TermColorScheme =
  | "default"
  // — dark schemes (for dark themes) —
  | "vscodeDark"
  | "tokyoNight"
  | "catppuccin"
  | "dracula"
  | "nord"
  | "oneDark"
  | "solarizedDark"
  | "gruvboxDark"
  | "forestDark"
  | "rosePineDark"
  // — light schemes (for light themes) —
  | "vscodeLight"
  | "solarizedLight"
  | "gruvboxLight"
  | "catppuccinLatte"
  | "rosePineDawn"
  | "nordLight"
  | "oneLight"
  | "paperLight"
  | "mintLight";

/// A terminal color scheme — everything EXCEPT the background color.
/// The background is always inherited from the active theme so that
/// switching schemes doesn't change the terminal backdrop.
export interface TermColorPreset {
  termFg: string;
  termCursor: string;
  termSelection: string;
  termAnsi: TermAnsiColors;
}

/// Terminal color mode: "dark" schemes have bright text on dark bg,
/// "light" schemes have dark text on light bg.  The mode must match
/// the theme mode so foreground colors stay readable.
export type TermColorMode = "dark" | "light";

export const TERM_COLOR_SCHEMES: {
  id: TermColorScheme;
  name: string;
  fg: string;
  mode: TermColorMode;
}[] = [
  { id: "default",        name: "跟随主题",     fg: "var(--text-primary)", mode: "dark" },
  // — dark schemes —
  { id: "vscodeDark",     name: "VS Code 暗",  fg: "#cccccc",            mode: "dark" },
  { id: "tokyoNight",     name: "东京暗夜",     fg: "#c0caf5",            mode: "dark" },
  { id: "catppuccin",     name: "拿铁柔色",     fg: "#cdd6f4",            mode: "dark" },
  { id: "dracula",        name: "德古拉",       fg: "#f8f8f2",            mode: "dark" },
  { id: "nord",           name: "北欧极地",     fg: "#e5e9f0",            mode: "dark" },
  { id: "oneDark",        name: "One Dark",    fg: "#c8d0e0",            mode: "dark" },
  { id: "solarizedDark",  name: "Solarized 暗", fg: "#a0b0b0",            mode: "dark" },
  { id: "gruvboxDark",    name: "Gruvbox 暗",   fg: "#ebdbb2",            mode: "dark" },
  { id: "forestDark",     name: "森林",         fg: "#b8d0a0",            mode: "dark" },
  { id: "rosePineDark",   name: "玫瑰松",       fg: "#e0def4",            mode: "dark" },
  // — light schemes —
  { id: "vscodeLight",     name: "VS Code 亮",  fg: "#333333",            mode: "light" },
  { id: "solarizedLight",  name: "Solarized 亮", fg: "#586e75",            mode: "light" },
  { id: "gruvboxLight",    name: "Gruvbox 亮",   fg: "#3c3836",            mode: "light" },
  { id: "catppuccinLatte", name: "拿铁明亮",     fg: "#4c4f69",            mode: "light" },
  { id: "rosePineDawn",    name: "玫瑰晨光",     fg: "#575279",            mode: "light" },
  { id: "nordLight",       name: "北欧明亮",     fg: "#2e3440",            mode: "light" },
  { id: "oneLight",        name: "One Light",   fg: "#383a42",            mode: "light" },
  { id: "paperLight",      name: "纸张",         fg: "#5c4a3a",            mode: "light" },
  { id: "mintLight",       name: "薄荷",         fg: "#1a4a2a",            mode: "light" },
];

/// Determine whether a theme is dark or light ("auto" 按系统解析).
export function getThemeMode(theme: ThemeId): TermColorMode {
  switch (resolveThemeId(theme)) {
    case "dark":
    case "graphite":
    case "midnight":
      return "dark";
    case "light":
    case "sunset":
    case "mint":
    case "aurora":
    case "mintImage":
      return "light";
    default:
      return "dark";
  }
}

/// Filter color schemes by theme mode. "default" is always included.
export function getTermSchemesForTheme(theme: ThemeId): typeof TERM_COLOR_SCHEMES {
  const mode = getThemeMode(theme);
  return TERM_COLOR_SCHEMES.filter(s => s.id === "default" || s.mode === mode);
}

// ── electerm-style variable definitions per scheme ──────────────────
//
// Each scheme defines its own set of named variables, then assembles
// them into the 16-color ANSI array + foreground / cursor / selection.
// This makes it trivial to tweak individual colors.

const termPresets: Record<TermColorScheme, TermColorPreset | null> = {
  default: null,  // follow theme

  // ── VS Code Dark+ 官方终端 ANSI（#CD3131 家族，原汁原味）──
  vscodeDark: {
    termFg: "#cccccc",
    termCursor: "#d6d6d6",
    termSelection: "#264f78",
    termAnsi: [
      "#000000", "#cd3131", "#0dbc79", "#e5e519",
      "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
      "#666666", "#f14c4c", "#23d18b", "#f5f543",
      "#3b8eea", "#d670d6", "#29b8db", "#eaeaea",
    ],
  },

  // ── VS Code Light+ 官方终端 ANSI ──
  vscodeLight: {
    termFg: "#333333",
    termCursor: "#333333",
    termSelection: "#add6ff",
    termAnsi: [
      "#000000", "#cd3131", "#00bc00", "#787800",
      "#0202c2", "#bc02bc", "#3b3bc2", "#bbbbbb",
      "#5c5c5c", "#cd0000", "#00cd00", "#cdcd00",
      "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
    ],
  },

  // ── Tokyo Night ──────────────────────────────────────────────────
  // 深蓝紫调，鲜艳但不刺眼，粉红+翠绿+暖黄对比鲜明。
  tokyoNight: {
    termFg: "#c0caf5",
    termCursor: "#c0caf5",
    termSelection: "rgba(89, 95, 138, 0.4)",
    termAnsi: [
      "#323442", "#f7768e", "#73daca", "#e0af68",
      "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
      "#414868", "#ff7a93", "#9ece6a", "#ffc777",
      "#7da6ff", "#bb9af7", "#89ddff", "#c0caf5",
    ],
  },

  // ── Catppuccin Mocha ─────────────────────────────────────────────
  // 温柔的粉紫调，normal/bright 层次分明，饱和度适中不刺眼。
  catppuccin: {
    termFg: "#cdd6f4",
    termCursor: "#f5e0dc",
    termSelection: "rgba(88, 91, 112, 0.45)",
    termAnsi: [
      "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af",
      "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de",
      "#585b70", "#eba0ac", "#a6da96", "#fae3b0",
      "#b4befe", "#f5c2e7", "#99d6e2", "#d9e0ee",
    ],
  },

  // ── Dracula ──────────────────────────────────────────────────────
  // 经典暗色主题，鲜艳的粉紫绿配色，高对比度但控制亮度不刺眼。
  dracula: {
    termFg: "#f8f8f2",
    termCursor: "#bd93f9",
    termSelection: "rgba(68, 71, 90, 0.5)",
    termAnsi: [
      "#21222c", "#ff5555", "#50fa7b", "#f1fa8c",
      "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
      "#6272a4", "#ff6e67", "#69ff94", "#ffffa5",
      "#d6acff", "#ff92df", "#a4ffff", "#ffffff",
    ],
  },

  // ── Nord ─────────────────────────────────────────────────────────
  // 北极灵感，冷色调蓝绿粉，提升饱和度使其更鲜艳但不刺眼。
  nord: {
    termFg: "#e5e9f0",
    termCursor: "#d8dee9",
    termSelection: "rgba(136, 192, 208, 0.35)",
    termAnsi: [
      "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b",
      "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
      "#4c566a", "#d08770", "#a3be8c", "#ebcb8b",
      "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
    ],
  },

  // ── One Dark ────────────────────────────────────────────────────
  // Atom 经典配色，提升饱和度使颜色更鲜艳，bright 版本明显更亮。
  oneDark: {
    termFg: "#c8d0e0",
    termCursor: "#528bff",
    termSelection: "rgba(82, 139, 255, 0.3)",
    termAnsi: [
      "#5c6370", "#e06c75", "#98c379", "#e5c07b",
      "#61afef", "#c678dd", "#56b6c2", "#abb2bf",
      "#7f848e", "#f04860", "#a8d070", "#f0d070",
      "#61c0ff", "#d088e8", "#56c6d2", "#e0e8f0",
    ],
  },

  // ── Solarized Dark ───────────────────────────────────────────────
  // Ethan Schoonover 经典设计，提升 ANSI 饱和度使其更艳丽。
  solarizedDark: {
    termFg: "#a0b0b0",
    termCursor: "#839496",
    termSelection: "rgba(238, 232, 213, 0.3)",
    termAnsi: [
      "#073642", "#dc322f", "#859900", "#b58900",
      "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#e8543c", "#9ab000", "#d4a017",
      "#3a9be0", "#e050a0", "#2ab8b0", "#fdf6e3",
    ],
  },

  // ── Gruvbox ──────────────────────────────────────────────────────
  // 复古暖色调，提升 normal 版本亮度使其更鲜艳，bright 更鲜亮。
  gruvboxDark: {
    termFg: "#ebdbb2",
    termCursor: "#ebdbb2",
    termSelection: "rgba(238, 232, 213, 0.3)",
    termAnsi: [
      "#3c3836", "#d13838", "#a8a020", "#d79921",
      "#4d9ab0", "#b16286", "#689d6a", "#c8b896",
      "#928374", "#fb4934", "#b8bb26", "#fabd2f",
      "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
    ],
  },

  // ── Forest ───────────────────────────────────────────────────────
  // 森林灵感，深绿调为主，提升饱和度使颜色更鲜艳生动。
  forestDark: {
    termFg: "#b8d0a0",
    termCursor: "#a3be8c",
    termSelection: "rgba(124, 179, 66, 0.3)",
    termAnsi: [
      "#2a3a2a", "#e06c75", "#98c379", "#d19a66",
      "#61afef", "#c678dd", "#56b6c2", "#abb2bf",
      "#4a5a3a", "#ff7b7b", "#8fe880", "#f0c870",
      "#7ab2ff", "#d884ee", "#5ad0d8", "#d0e0f0",
    ],
  },

  // ── Rosé Pine ────────────────────────────────────────────────────
  // 玫瑰松，粉紫蓝调，bright 版本明显更亮，饱和度适中。
  rosePineDark: {
    termFg: "#e0def4",
    termCursor: "#c4a7e7",
    termSelection: "rgba(57, 53, 89, 0.5)",
    termAnsi: [
      "#26233a", "#eb6f92", "#31748f", "#f6c177",
      "#9ccfd8", "#c4a7e7", "#ebbcba", "#e0def4",
      "#6e6a86", "#f08fb0", "#4a98b8", "#f7d088",
      "#a8e0ec", "#d4b0f0", "#f0c8c4", "#f0ecfa",
    ],
  },

  // ════════════════════════════════════════════════════════════════
  // ══ Light schemes (dark text on light background) ══════════════
  // ════════════════════════════════════════════════════════════════

  // ── Solarized Light ──────────────────────────────────────────────
  // Solarized 亮色版，深色文字在浅色背景上，ANSI 饱和度适中。
  solarizedLight: {
    termFg: "#586e75",
    termCursor: "#586e75",
    termSelection: "rgba(238, 232, 213, 0.5)",
    termAnsi: [
      "#073642", "#dc322f", "#859900", "#b58900",
      "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#cb4b16", "#586e75", "#657b83",
      "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
    ],
  },

  // ── Gruvbox Light ────────────────────────────────────────────────
  // Gruvbox 亮色版，深棕黄调文字在奶油色背景上。
  gruvboxLight: {
    termFg: "#3c3836",
    termCursor: "#3c3836",
    termSelection: "rgba(60, 56, 54, 0.2)",
    termAnsi: [
      "#282828", "#cc241d", "#98971a", "#d79921",
      "#458588", "#b16286", "#689d6a", "#928374",
      "#3c3836", "#9d0006", "#79740e", "#b57614",
      "#076678", "#8f3f71", "#427b58", "#7c6f64",
    ],
  },

  // ── Catppuccin Latte ─────────────────────────────────────────────
  // Catppuccin 亮色版，柔和的粉紫调在浅色背景上。
  catppuccinLatte: {
    termFg: "#4c4f69",
    termCursor: "#dc8a78",
    termSelection: "rgba(76, 79, 105, 0.15)",
    termAnsi: [
      "#5c5f77", "#d20f39", "#40a02b", "#df8e1d",
      "#1e66f5", "#ea76cb", "#179299", "#acb0be",
      "#6c6f85", "#d20f39", "#40a02b", "#df8e1d",
      "#1e66f5", "#ea76cb", "#179299", "#bcc0cc",
    ],
  },

  // ── Rosé Pine Dawn ───────────────────────────────────────────────
  // 玫瑰松亮色版，粉紫蓝调在米色背景上，优雅柔和。
  rosePineDawn: {
    termFg: "#575279",
    termCursor: "#907aa9",
    termSelection: "rgba(87, 82, 121, 0.15)",
    termAnsi: [
      "#f2e9e4", "#b4637a", "#286983", "#ea9d34",
      "#569494", "#907aa9", "#d7827e", "#575279",
      "#9893a5", "#b4637a", "#286983", "#ea9d34",
      "#569494", "#907aa9", "#d7827e", "#6e6a86",
    ],
  },

  // ── Nord Light ───────────────────────────────────────────────────
  // 北欧亮色版，深蓝灰文字在雪白背景上，冷色调清新。
  nordLight: {
    termFg: "#2e3440",
    termCursor: "#2e3440",
    termSelection: "rgba(46, 52, 64, 0.15)",
    termAnsi: [
      "#2e3440", "#bf616a", "#a3be8c", "#ebcb8b",
      "#81a1c1", "#b48ead", "#88c0d0", "#d8dee9",
      "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b",
      "#81a1c1", "#b48ead", "#8fbcbb", "#e5e9f0",
    ],
  },

  // ── One Light ────────────────────────────────────────────────────
  // One Dark 亮色版，深色文字在浅灰背景上，语法高亮清晰。
  oneLight: {
    termFg: "#383a42",
    termCursor: "#526fff",
    termSelection: "rgba(56, 58, 66, 0.15)",
    termAnsi: [
      "#383a42", "#e45649", "#50a14f", "#c18401",
      "#4078f2", "#a626a4", "#0184bc", "#90a4b4",
      "#4b5263", "#e06c75", "#98c379", "#e5c07b",
      "#61afef", "#c678dd", "#56b6c2", "#c8d0e0",
    ],
  },

  // ── Paper Light ──────────────────────────────────────────────────
  // 纸张风格，暖棕色文字在米白背景上，柔和舒适。
  paperLight: {
    termFg: "#5c4a3a",
    termCursor: "#bd6f3c",
    termSelection: "rgba(92, 74, 58, 0.15)",
    termAnsi: [
      "#3a2a1a", "#c0392b", "#27ae60", "#d4a017",
      "#2980b9", "#8e44ad", "#16a085", "#d8d0c0",
      "#6b5e4e", "#e74c3c", "#2ecc71", "#f1c40f",
      "#3498db", "#9b59b6", "#1abc9c", "#e8e0d8",
    ],
  },

  // ── Mint Light ───────────────────────────────────────────────────
  // 薄荷风格，深绿文字在薄荷绿背景上，清新自然。
  mintLight: {
    termFg: "#1a4a2a",
    termCursor: "#2da050",
    termSelection: "rgba(26, 74, 42, 0.15)",
    termAnsi: [
      "#2a4a3a", "#b04040", "#2a8040", "#a08020",
      "#3a6090", "#705080", "#307070", "#b0c8b0",
      "#4a6a5a", "#c05050", "#3a9050", "#b09030",
      "#4a70a0", "#806090", "#408080", "#c8d8c8",
    ],
  },
};

/// Resolve theme tokens with optional terminal color scheme override.
///
/// The terminal background (`termBg`) is ALWAYS taken from the theme —
/// color schemes only override foreground, cursor, selection and ANSI
/// colors.  This matches the electerm model where switching "terminal
/// color scheme" changes font colors, not the background.
///
/// Additionally, ANSI "black" (index 0) is forced to match `termBg` so
/// that shell programs emitting `\x1b[40m` (black background) don't
/// produce a visible color block that differs from the terminal
/// background.
export function resolveTermTokens(theme: ThemeId, scheme: TermColorScheme): ThemeTokens {
  const base = getThemeTokens(theme);

  // For the "default" scheme (or any unknown scheme), just force
  // ANSI black to match the terminal background.
  const preset = termPresets[scheme];
  if (!preset) {
    const ansi = [...base.termAnsi] as TermAnsiColors;
    ansi[0] = base.termBg;
    return { ...base, termAnsi: ansi };
  }

  // For named schemes, override fg / cursor / selection / ANSI from
  // the preset, but keep `termBg` from the theme.
  const ansi = [...preset.termAnsi] as TermAnsiColors;
  // Force ANSI black to match the theme background so `\x1b[40m` blends in.
  ansi[0] = base.termBg;
  return {
    ...base,
    termFg: preset.termFg,
    termCursor: preset.termCursor,
    termSelection: preset.termSelection,
    termAnsi: ansi,
  };
}
