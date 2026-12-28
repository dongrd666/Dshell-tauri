import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore, AI_CONTEXT_BUDGET } from "../../store/appStore";
import type { AiConfig, AiProfile, AiProviderKind, DangerousCommandRule } from "../../types";
import { THEME_LIST, buildTermFontStack, getSchemeAnsiPreview, getTermSchemesForTheme, getThemeTokens, type ThemeId, type TermColorScheme } from "../../theme/tokens";
import ThemePreview from "../../theme/ThemePreview";
import MacDialogButtons from "./MacDialogButtons";
import { Icon } from "./icons";

type SettingsPage = "appearance" | "terminal" | "panels" | "transfer" | "features" | "ai" | "mcp";

interface SettingsDialogProps {
  onClose: () => void;
  /** 打开时定位的页签（如从 AI 空状态"去配置"进入时为 "ai"） */
  initialPage?: SettingsPage;
}

const THEME_OPTIONS = THEME_LIST.map(t => ({ id: t.id, name: t.name, bg: t.bg, fg: t.fg }));

// 终端字体候选：只保留常见且等宽效果好的编程字体。
// 刻意排除 Menlo/Monaco（仅 macOS 自带，Windows 上会回退成难看的默认字体）
// 和 Courier New（点阵感重，终端里观感差）。
const FONT_FAMILIES = [
  "Cascadia Mono",
  "Cascadia Code",
  "Consolas",
  "JetBrains Mono",
  "Fira Code",
  "Source Code Pro",
  "IBM Plex Mono",
];

/**
 * 检测系统是否安装某字体（Chromium document.fonts.check）。
 * 检测失败时按“已安装”处理，避免误报。
 */
function isFontInstalled(family: string): boolean {
  try {
    return document.fonts.check(`12px "${family}"`);
  } catch {
    return true;
  }
}

const providerNames: Record<AiProviderKind, string> = {
  claude: "Claude (Anthropic)",
  openai: "OpenAI",
  gemini: "Gemini (Google)",
  deepseek: "DeepSeek",
  qwen: "通义千问",
  ollama: "Ollama (本地模型)",
  custom: "自定义",
};

const defaultEndpoints: Record<AiProviderKind, string> = {
  claude: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  ollama: "http://localhost:11434/v1",
  custom: "",
};

const defaultModels: Record<AiProviderKind, string> = {
  claude: "claude-sonnet-4-20250514",
  openai: "gpt-4o-mini",
  gemini: "gemini-2.0-flash",
  deepseek: "deepseek-v4-flash",
  qwen: "qwen-turbo",
  ollama: "qwen2.5:7b",
  custom: "",
};

// Default dangerous-command rules — must mirror Rust's default_dangerous_commands().
const DEFAULT_DANGER_RULES: DangerousCommandRule[] = [
  // --- Locked (cannot be unchecked) ---
  { pattern: "rm ", label: "删除文件/目录 (rm)", locked: true, enabled: true },
  { pattern: "rm\t", label: "删除文件/目录 (rm)", locked: true, enabled: true },
  { pattern: "mkfs", label: "格式化文件系统 (mkfs)", locked: true, enabled: true },
  { pattern: "dd if=", label: "磁盘镜像写入 (dd)", locked: true, enabled: true },
  { pattern: "> /dev/sd", label: "直接写入磁盘设备", locked: true, enabled: true },
  { pattern: ":(){:|:&};:", label: "Fork 炸弹", locked: true, enabled: true },
  { pattern: "shutdown", label: "关机 (shutdown)", locked: true, enabled: true },
  { pattern: "reboot", label: "重启 (reboot)", locked: true, enabled: true },
  { pattern: "halt", label: "停机 (halt)", locked: true, enabled: true },
  { pattern: "fdisk", label: "磁盘分区 (fdisk)", locked: true, enabled: true },
  { pattern: "parted", label: "磁盘分区 (parted)", locked: true, enabled: true },
  { pattern: "wipe", label: "擦除磁盘数据 (wipe)", locked: true, enabled: true },
  { pattern: "shred", label: "安全擦除文件 (shred)", locked: true, enabled: true },
  // --- Unlocked (user can toggle) ---
  { pattern: "rmdir", label: "删除空目录 (rmdir)", locked: false, enabled: true },
  { pattern: "init 0", label: "关机 (init 0)", locked: false, enabled: true },
  { pattern: "init 6", label: "重启 (init 6)", locked: false, enabled: true },
  { pattern: "chmod -r 777 /", label: "递归修改根目录权限", locked: false, enabled: true },
  { pattern: "chown -r", label: "递归修改文件属主", locked: false, enabled: true },
  { pattern: "kill -9", label: "强制杀死进程 (kill -9)", locked: false, enabled: true },
  { pattern: "pkill", label: "批量杀进程 (pkill)", locked: false, enabled: true },
  { pattern: "killall", label: "杀死所有同名进程 (killall)", locked: false, enabled: true },
  { pattern: "iptables -f", label: "清空防火墙规则 (iptables -F)", locked: false, enabled: true },
  { pattern: "> /dev/null", label: "重定向到 /dev/null", locked: false, enabled: false },
];

// Ensure dangerous_commands is initialized with defaults when loading from store
function ensureDangerDefaults(cfg: AiConfig): AiConfig {
  if (cfg.dangerous_commands && cfg.dangerous_commands.length > 0) return cfg;
  return { ...cfg, dangerous_commands: DEFAULT_DANGER_RULES };
}

// 旧单模型配置本地兜底迁移（正常情况后端加载时已迁移，这里防旧数据/热更新时序）
function ensureProfiles(cfg: AiConfig): AiConfig {
  if (Array.isArray(cfg.profiles)) {
    // 新版结构：允许空列表（用户删光模型）；active id 失效时回退第一条
    const active = cfg.profiles.some((p) => p.id === cfg.active_profile_id)
      ? cfg.active_profile_id
      : cfg.profiles[0]?.id ?? "";
    return { ...cfg, active_profile_id: active };
  }
  const isLocal = cfg.provider === "ollama";
  const legacy: AiProfile = {
    id: "legacy",
    label: isLocal ? cfg.local_model || "ollama" : cfg.model || cfg.provider,
    provider: cfg.provider,
    endpoint: isLocal ? cfg.local_endpoint : cfg.endpoint,
    model: isLocal ? cfg.local_model : cfg.model,
    api_key: cfg.api_key,
  };
  return { ...cfg, profiles: [legacy], active_profile_id: legacy.id };
}

export default function SettingsDialog({ onClose, initialPage }: SettingsDialogProps) {
  const store = useAppStore();
  const [page, setPage] = useState<SettingsPage>(initialPage ?? "appearance");

  // Local state for all settings — only pushed to store on "Apply"
  const [fontFamily, setFontFamily] = useState(store.fontFamily || "Cascadia Mono");
  const [fontSize, setFontSize] = useState(store.fontSize);
  const [lineDensity, setLineDensity] = useState(store.lineDensity);
  const [termRenderer, setTermRendererLocal] = useState<"auto" | "dom">(store.termRenderer);
  const [llAliasEnabled, setLlAliasEnabled] = useState(store.llAliasEnabled);
  const [collapseSidebarDefault, setCollapseSidebarDefault] = useState(store.collapseSidebarDefault);
  const [collapseSftpDefault, setCollapseSftpDefault] = useState(store.collapseSftpDefault);
  const [uploadPickerEnabled, setUploadPickerEnabled] = useState(store.uploadPickerEnabled);
  const [showBottomBar, setShowBottomBar] = useState(store.showBottomBar);
  const [downloadAlwaysAsk, setDownloadAlwaysAsk] = useState(store.downloadAlwaysAsk);
  const [downloadDir, setDownloadDir] = useState(store.downloadDir);
  const [theme, setTheme] = useState(store.theme);
  const [termColorScheme, setTermColorScheme] = useState(store.termColorScheme);
  const [titleBarStyle, setTitleBarStyle] = useState<"win" | "mac">(store.titleBarStyle);
  const [featDocker, setFeatDocker] = useState(store.featureDocker);
const [featMysql, setFeatMysql] = useState(store.featureMysql);
const [featRedis, setFeatRedis] = useState(store.featureRedis);
const [featPg, setFeatPg] = useState(store.featurePg);

  // AI config local state
  const [aiConfig, setAiConfig] = useState<AiConfig>(
    ensureProfiles(ensureDangerDefaults(store.aiConfig ?? {
      provider: "openai",
      endpoint: "",
      model: "",
      api_key: "",
      local_endpoint: "http://localhost:11434/v1",
      local_model: "",
      profiles: [],
      active_profile_id: "",
      system_prompt: "你是 Dshell 的 AI 运维助手...",
      temperature: 0.7,
      max_tokens: 4096,
      thinking_enabled: true,
      dangerous_commands: DEFAULT_DANGER_RULES,
    }))
  );
  const [aiSaving, setAiSaving] = useState(false);
  const [aiSavedHint, setAiSavedHint] = useState("");
  // 正在编辑的档案 id（可以不是激活档案）
  // 模型编辑弹框草稿（null = 弹框关闭；isNew = 新增，保存才入列表）
  const [draft, setDraft] = useState<{ profile: AiProfile; isNew: boolean } | null>(null);
  // API Key 明文开关
  const [keyPlain, setKeyPlain] = useState(false);
  // 编辑弹框"获取模型"查询结果（自定义下拉建议，保持自由输入）
  const [modelOptions, setModelOptions] = useState<{ id: string; name: string; context_window?: number | null }[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsMsg, setModelsMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [modelListOpen, setModelListOpen] = useState(false);
  const modelWrapRef = useRef<HTMLDivElement>(null);
  // --- MCP 服务（本机 Streamable HTTP，供外部 AI Agent 调用）---
  interface McpStatus { enabled: boolean; port: number; running: boolean; error: string | null; has_token: boolean }
  const [mcpStatus, setMcpStatus] = useState<McpStatus | null>(null);
  const [mcpToken, setMcpToken] = useState("");
  // 已保存到后端的 token：与输入框内容不一致时才显示"保存"按钮
  const [mcpTokenSaved, setMcpTokenSaved] = useState("");
  const [mcpPortDraft, setMcpPortDraft] = useState(7331);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpTokenPlain, setMcpTokenPlain] = useState(false);
  const [mcpCopied, setMcpCopied] = useState("");
  useEffect(() => {
    if (page !== "mcp" || mcpStatus) return;
    invoke<McpStatus>("get_mcp_status")
      .then(async (s) => {
        setMcpStatus(s);
        setMcpPortDraft(s.port);
        if (s.has_token) {
          const t = await invoke<string>("get_mcp_token");
          setMcpToken(t);
          setMcpTokenSaved(t);
        }
      })
      .catch(() => setMcpStatus({ enabled: false, port: 7331, running: false, error: null, has_token: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  const applyMcp = async (enabled: boolean, port: number) => {
    setMcpBusy(true);
    try {
      const s = await invoke<McpStatus>("set_mcp_config", { enabled, port });
      setMcpStatus(s);
      if (s.has_token) {
        const t = await invoke<string>("get_mcp_token");
        setMcpToken(t);
        setMcpTokenSaved(t);
      }
    } catch (e) {
      setMcpStatus((prev) => (prev ? { ...prev, error: String(e) } : prev));
    } finally {
      setMcpBusy(false);
    }
  };
  const copyMcp = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setMcpCopied(key);
      setTimeout(() => setMcpCopied(""), 1500);
    } catch { /* 剪贴板不可用时静默 */ }
  };
  // 接入配置片段：复制用真值；展示时若处于掩码态，token 前 4 位 + • 脱敏，避免"隐藏"形同虚设
  const mcpTokenShown = mcpTokenPlain || !mcpToken
    ? (mcpToken || "<token>")
    : `${mcpToken.slice(0, 4)}${"•".repeat(Math.max(8, mcpToken.length - 4))}`;
  const mcpSnippetReal = `{
  "mcpServers": {
    "dshell": {
      "type": "url",
      "url": "http://127.0.0.1:${mcpStatus?.port ?? mcpPortDraft}/mcp",
      "headers": { "Authorization": "Bearer ${mcpToken || "<token>"}" }
    }
  }
}`;
  const mcpSnippet = `{
  "mcpServers": {
    "dshell": {
      "type": "url",
      "url": "http://127.0.0.1:${mcpStatus?.port ?? mcpPortDraft}/mcp",
      "headers": { "Authorization": "Bearer ${mcpTokenShown}" }
    }
  }
}`;

  // --- stdio 模式（免启动宿主：主程序 --mcp-stdio 人格）接入信息 ---
  interface StdioInfo { exe_path: string; version: string }
  const [stdioInfo, setStdioInfo] = useState<StdioInfo | null>(null);
  // stdio 危险命令确认方式：ui = Dshell 窗口确认；agent = 仅 agent 对话确认（不支持则拒绝）
  // MCP 页内模式切换 tab
  const [mcpModeTab, setMcpModeTab] = useState<"stdio" | "http">("stdio");
  useEffect(() => {
    if (page !== "mcp" || stdioInfo) return;
    invoke<StdioInfo>("get_mcp_stdio_info").then(setStdioInfo).catch(() => setStdioInfo(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  // 用真实 exe 路径拼两段可复制配置：通用 mcpServers（Claude/Trae）+ OpenCode（opencode.json）
  const stdioCmdArgs = ["--mcp-stdio"];
  const stdioGenericSnippet = stdioInfo
    ? JSON.stringify({ mcpServers: { dshell: { command: stdioInfo.exe_path, args: stdioCmdArgs } } }, null, 2)
    : "";
  // 下拉打开时点击面板外任意处关闭
  useEffect(() => {
    if (!modelListOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!modelWrapRef.current?.contains(e.target as Node)) setModelListOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [modelListOpen]);
  // 按已输入内容过滤建议（id/显示名任一命中）
  const modelMatches = useMemo(() => {
    const q = (draft?.profile.model ?? "").trim().toLowerCase();
    if (!q) return modelOptions;
    return modelOptions.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
  }, [draft?.profile.model, modelOptions]);
  // 切换编辑对象时清空上一次的查询结果，避免跨配置串列表
  useEffect(() => {
    setModelOptions([]);
    setModelsMsg(null);
    setModelListOpen(false);
  }, [draft?.profile.id]);
  const fetchModels = async () => {
    if (!draft) return;
    setModelsLoading(true);
    setModelsMsg(null);
    setModelOptions([]);
    try {
      const list = await invoke<{ id: string; name: string; context_window?: number | null }[]>("ai_list_models", {
        provider: draft.profile.provider,
        endpoint: draft.profile.endpoint,
        apiKey: draft.profile.api_key,
      });
      setModelOptions(list);
      setModelListOpen(list.length > 0);
      setModelsMsg(list.length
        ? { kind: "ok", text: `已获取 ${list.length} 个模型，点击选择` }
        : { kind: "err", text: "端点未返回任何模型" });
    } catch (e) {
      setModelsMsg({ kind: "err", text: String(e) });
    } finally {
      setModelsLoading(false);
    }
  };
  const [dangerNewPattern, setDangerNewPattern] = useState("");
  const [dangerNewLabel, setDangerNewLabel] = useState("");

  // Close on Escape key（模型编辑弹框打开时先关弹框）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (draft) setDraft(null);
      else onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose, draft]);

  const updateAi = (field: keyof AiConfig, value: string | number | boolean) => {
    setAiConfig((c) => ({ ...c, [field]: value }));
    setAiSavedHint("");
  };

  // 编辑弹框草稿字段
  const updateDraft = (patch: Partial<AiProfile>) => {
    setDraft((d) => (d ? { ...d, profile: { ...d.profile, ...patch } } : d));
  };

  const openEdit = (p: AiProfile) => {
    setDraft({ profile: { ...p }, isNew: false });
    setKeyPlain(false);
  };

  const openAdd = () => {
    setDraft({
      profile: { id: crypto.randomUUID(), label: "", provider: "openai", endpoint: "", model: "", api_key: "" },
      isNew: true,
    });
    setKeyPlain(false);
  };

  // 保存草稿：新增入列表 / 编辑覆盖原条目（仍需底部保存持久化）
  const saveDraft = () => {
    if (!draft) return;
    setAiConfig((c) => ({
      ...c,
      profiles: draft.isNew
        ? [...c.profiles, draft.profile]
        : c.profiles.map((p) => (p.id === draft.profile.id ? draft.profile : p)),
    }));
    setDraft(null);
    setAiSavedHint("");
  };

  // 复制模型：同提供商/Key/端点，仅名称加"副本"
  const duplicateProfile = (id: string) => {
    setAiConfig((c) => {
      const src = c.profiles.find((p) => p.id === id);
      if (!src) return c;
      const copy = { ...src, id: crypto.randomUUID(), label: `${src.label || src.model || src.provider} 副本` };
      return { ...c, profiles: [...c.profiles, copy] };
    });
    setAiSavedHint("");
  };

  const removeProfile = (id: string) => {
    setAiConfig((c) => {
      const list = c.profiles.filter((p) => p.id !== id);
      return {
        ...c,
        profiles: list,
        active_profile_id: c.active_profile_id === id ? list[0]?.id ?? "" : c.active_profile_id,
      };
    });
    setAiSavedHint("");
  };

  const toggleDangerRule = (index: number) => {
    setAiConfig((c) => {
      const rules = [...(c.dangerous_commands || [])];
      if (index >= 0 && index < rules.length && !rules[index].locked) {
        rules[index] = { ...rules[index], enabled: !rules[index].enabled };
      }
      return { ...c, dangerous_commands: rules };
    });
    setAiSavedHint("");
  };

  const addDangerRule = () => {
    const pattern = dangerNewPattern.trim();
    const label = dangerNewLabel.trim() || pattern;
    if (!pattern) return;
    setAiConfig((c) => ({
      ...c,
      dangerous_commands: [
        ...(c.dangerous_commands || []),
        { pattern, label, locked: false, enabled: true },
      ],
    }));
    setDangerNewPattern("");
    setDangerNewLabel("");
    setAiSavedHint("");
  };

  const removeDangerRule = (index: number) => {
    setAiConfig((c) => {
      const rules = [...(c.dangerous_commands || [])];
      if (index >= 0 && index < rules.length && !rules[index].locked) {
        rules.splice(index, 1);
      }
      return { ...c, dangerous_commands: rules };
    });
    setAiSavedHint("");
  };

  const handleProviderChange = (provider: AiProviderKind) => {
    // 切换提供商不预填也不残留：端点/模型清空，默认值仅作 placeholder 提示，留空由后端兜底
    updateDraft({ provider, endpoint: "", model: "" });
    setKeyPlain(false);
  };

  // 全部模型删光时清掉兼容字段，防止后端把旧单模型配置迁移回来
  const aiConfigPayload = (): AiConfig =>
    aiConfig.profiles.length === 0
      ? { ...aiConfig, endpoint: "", model: "", api_key: "", local_model: "", active_profile_id: "" }
      : aiConfig;

  const handleSaveAi = async () => {
    setAiSaving(true);
    await store.saveAiConfig(aiConfigPayload());
    setAiSaving(false);
    setAiSavedHint("已保存");
    setTimeout(() => setAiSavedHint(""), 2000);
  };

  // Apply ALL settings to store + persist
  const handleApply = async () => {
    store.setFontFamily(fontFamily);
    store.setFontSize(fontSize);
    store.setLineDensity(lineDensity);
    store.setTermRenderer(termRenderer);

    store.setLlAliasEnabled(llAliasEnabled);
    store.setCollapseSidebarDefault(collapseSidebarDefault);
    store.setCollapseSftpDefault(collapseSftpDefault);
    store.setUploadPickerEnabled(uploadPickerEnabled);
    store.setShowBottomBar(showBottomBar);
    store.setDownloadAlwaysAsk(downloadAlwaysAsk);
    store.setDownloadDir(downloadDir);
    store.setTheme(theme as ThemeId);
    store.setTermColorScheme(termColorScheme as TermColorScheme);
    store.setTitleBarStyle(titleBarStyle);
    store.setFeature("feature_docker", featDocker);
store.setFeature("feature_mysql", featMysql);
store.setFeature("feature_redis", featRedis);
store.setFeature("feature_pg", featPg);
    await store.saveAiConfig(aiConfigPayload());
    setAiSavedHint("已应用");
    setTimeout(() => setAiSavedHint(""), 2000);
  };

  const handleApplyAndClose = async () => {
    await handleApply();
    onClose();
  };

  const isOllama = draft?.profile.provider === "ollama";

  // 字体下拉选项：候选字体 + 已保存但不在候选中的旧值；带“未安装”标记
  const fontOptions = useMemo(() => {
    const list =
      fontFamily && !FONT_FAMILIES.includes(fontFamily)
        ? [fontFamily, ...FONT_FAMILIES]
        : FONT_FAMILIES;
    return list.map((f) => ({ name: f, installed: isFontInstalled(f) }));
  }, [fontFamily]);

  // 左侧导航图标：Lucide SVG，替代文本符号
  const navItems: { id: SettingsPage; icon: React.ReactNode; label: string }[] = [
    {
      id: "appearance", label: "外观",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/></svg>,
    },
    {
      id: "terminal", label: "终端",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>,
    },
    {
      id: "panels", label: "面板",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>,
    },
    {
      id: "transfer", label: "传输",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>,
    },
    {
      id: "features", label: "功能",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="M20 12h2"/><path d="m19.07 4.93-1.41 1.41"/><path d="M15.947 12.65a4 4 0 0 0-5.925-4.128"/><path d="M13 22S7 22 7 12c0-2.5 1-5 5-5s5 2.5 5 5c0 10-4 10-4 10"/><path d="M9 14h6"/></svg>,
    },
    {
      id: "ai", label: "AI",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>,
    },
    {
      id: "mcp", label: "MCP 服务",
      icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>,
    },
  ];

  return (
    <div className="dialog-overlay">
      <div
        className="dialog-content dialog-settings"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <MacDialogButtons onClose={onClose} />
          <h2 className="sr-only">设置</h2>
          {store.titleBarStyle !== "mac" && (
            <button className="btn-icon" onClick={onClose}>
              <Icon name="x" size={13} />
            </button>
          )}
        </div>

        <div className="settings-body">
          {/* Left navigation */}
          <div className="settings-nav">
            {navItems.map((item) => (
              <div
                key={item.id}
                className={`settings-nav-item ${page === item.id ? "active" : ""}`}
                onClick={() => setPage(item.id)}
              >
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
              </div>
            ))}
          </div>

          {/* Right content */}
          <div className="settings-content">
            {/* ===== Appearance page ===== */}
            {page === "appearance" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="settings-group-title">主题</div>
                  <div className="theme-grid">
                    {THEME_OPTIONS.map((t) => (
                      <div
                        key={t.id}
                        className={`theme-card ${theme === t.id ? "selected" : ""}`}
                        onClick={() => {
                          setTheme(t.id as ThemeId);
                          setTermColorScheme("default");
                          store.previewTheme(t.id as ThemeId);
                        }}
                      >
                        <div className="theme-card-preview">
                          <ThemePreview themeId={t.id} />
                        </div>
                        <span className="theme-card-name">{t.name}</span>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">终端配色</div>
                  <p className="settings-hint">
                    终端配色只改变字体颜色和 ANSI 色彩，不影响终端背景色。仅显示与当前主题色调匹配的配色方案。
                  </p>
                  <div className="theme-grid term-scheme-grid">
                    {getTermSchemesForTheme(theme).map((s) => {
                      // 预览色板：default 用当前主题的 ANSI，其余取方案自身 ANSI 前 8 色
                      const ansi = s.id === "default"
                        ? getThemeTokens(theme).termAnsi.slice(0, 8)
                        : getSchemeAnsiPreview(s.id as TermColorScheme);
                      return (
                        <div
                          key={s.id}
                          className={`theme-card ${termColorScheme === s.id ? "selected" : ""}`}
                          onClick={() => setTermColorScheme(s.id as TermColorScheme)}
                        >
                          <div className="theme-card-preview term-scheme-preview">
                            <span className="term-scheme-ansi-row">
                              {ansi!.map((c, i) => <i key={i} style={{ background: c }} />)}
                            </span>
                          </div>
                          <span className="theme-card-name">{s.name}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">窗口</div>
                  <div className="settings-grid-2">
                    <div className="settings-field">
                      <label>标题栏</label>
                      <div className="seg-group seg-sm">
                        <button
                          className={`seg-btn ${titleBarStyle === "win" ? "active" : ""}`}
                          onClick={() => setTitleBarStyle("win")}
                        >
                          Windows
                        </button>
                        <button
                          className={`seg-btn ${titleBarStyle === "mac" ? "active" : ""}`}
                          onClick={() => setTitleBarStyle("mac")}
                        >
                          macOS
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* ===== Terminal page ===== */}
            {page === "terminal" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="settings-group-title">字体</div>
                  <div className="settings-grid-2">
                    <div className="settings-field">
                      <label>字体</label>
                      <select
                        value={fontFamily}
                        onChange={(e) => setFontFamily(e.target.value)}
                        className="settings-select"
                      >
                        {fontOptions.map((f) => (
                          <option
                            key={f.name}
                            value={f.name}
                            style={{ fontFamily: buildTermFontStack(f.name) }}
                          >
                            {f.name}
                            {f.installed ? "" : "（未安装）"}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="settings-field">
                      <label>字号</label>
                      <div className="font-size-control">
                        <input
                          type="range"
                          min="8"
                          max="32"
                          value={fontSize}
                          onChange={(e) =>
                            setFontSize(parseInt(e.target.value))
                          }
                          className="font-size-slider"
                        />
                        <span className="font-size-value">{fontSize}px</span>
                      </div>
                    </div>

                    <div className="settings-field">
                      <label>行距</label>
                      <div className="seg-group seg-sm">
                        {(["xtight", "compact", "normal", "loose"] as const).map((d) => (
                          <button
                            key={d}
                            className={`seg-btn ${lineDensity === d ? "active" : ""}`}
                            onClick={() => setLineDensity(d)}
                          >
                            {d === "xtight" ? "极紧(TUI)" : d === "compact" ? "紧凑" : d === "normal" ? "正常" : "宽松"}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="settings-field">
                      <label>渲染引擎</label>
                      <div className="seg-group seg-sm">
                        <button
                          className={`seg-btn ${termRenderer === "dom" ? "active" : ""}`}
                          onClick={() => setTermRendererLocal("dom")}
                        >
                          清晰（系统渲染）
                        </button>
                        <button
                          className={`seg-btn ${termRenderer === "auto" ? "active" : ""}`}
                          onClick={() => setTermRendererLocal("auto")}
                        >
                          自动（GPU）
                        </button>
                      </div>
                    </div>
                  </div>

                  <p className="settings-hint">
                    默认使用「清晰（系统渲染）」：文字走系统原生渲染，锐利不发虚。仅当超大输出滚动卡顿时，
                    再切到「自动（GPU）」换取更高性能。点击「应用」后对所有已打开的终端立即生效。
                  </p>

                  <div className="settings-preview">
                    <div className="preview-label">预览</div>
                    <div
                      className="preview-terminal"
                      style={{
                        fontFamily: buildTermFontStack(fontFamily),
                        fontSize: `${fontSize}px`,
                        lineHeight:
                          lineDensity === "xtight"
                            ? "1"
                            : lineDensity === "compact"
                            ? "1.1"
                            : lineDensity === "loose"
                            ? "1.6"
                            : "1.35",
                      }}
                    >
                      <div>Dshell ~$ ls -la</div>
                      <div>total 24K  drwxr-xr-x 2 root root</div>
                      <div>Dshell ~$ echo preview 0123</div>
                    </div>
                  </div>
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">危险命令规则（粘贴检测）</div>
                  <p className="settings-hint">
                    在终端中粘贴命令时，匹配以下规则的命令将弹出警告需要确认。内置规则不可删除，点击自定义规则行可启用/停用。
                  </p>

                  {/* 内置锁定规则：不可切换、不可删除 */}
                  <div className="danger-group-label">内置锁定规则</div>
                  <div className="danger-list">
                    {(aiConfig.dangerous_commands || []).filter(r => r.locked).map((rule) => (
                      <div key={`locked-${rule.pattern}`} className="danger-row locked" title={`${rule.label} — 模式: ${rule.pattern}`}>
                        <svg className="danger-row-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                        <span className="danger-row-pattern">{rule.pattern}</span>
                        <span className="danger-row-label">{rule.label}</span>
                      </div>
                    ))}
                  </div>

                  {/* 自定义规则：点击行切换启用，可删除 */}
                  {(aiConfig.dangerous_commands || []).some(r => !r.locked) && (
                    <>
                      <div className="danger-group-label">自定义规则</div>
                      <div className="danger-list">
                        {(aiConfig.dangerous_commands || []).map((rule, index) => (
                          rule.locked ? null : (
                            <div
                              key={`${rule.pattern}-${index}`}
                              className={`danger-row ${!rule.enabled ? "disabled" : ""}`}
                              title={`${rule.label} — 模式: ${rule.pattern}，点击行${rule.enabled ? "停用" : "启用"}`}
                              onClick={() => toggleDangerRule(index)}
                            >
                              <span className="danger-row-dot" />
                              <span className="danger-row-pattern">{rule.pattern}</span>
                              <span className="danger-row-label">{rule.label}</span>
                              <button
                                className="danger-row-remove"
                                onClick={(e) => { e.stopPropagation(); removeDangerRule(index); }}
                                title="删除"
                              >
                                &times;
                              </button>
                            </div>
                          )
                        ))}
                      </div>
                    </>
                  )}

                  <div className="danger-add-form">
                    <input
                      type="text"
                      className="settings-input danger-add-input"
                      placeholder="匹配模式 (如: docker rm)"
                      value={dangerNewPattern}
                      onChange={(e) => setDangerNewPattern(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") addDangerRule(); }}
                    />
                    <input
                      type="text"
                      className="settings-input danger-add-input"
                      placeholder="名称 (可选)"
                      value={dangerNewLabel}
                      onChange={(e) => setDangerNewLabel(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") addDangerRule(); }}
                      style={{ width: 120, flexShrink: 0 }}
                    />
                    <button
                      className="btn-add-danger"
                      onClick={addDangerRule}
                      disabled={!dangerNewPattern.trim()}
                    >
                      添加
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* ===== Panels page ===== */}
            {page === "panels" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="settings-group-title">折叠</div>
                  <div className="settings-grid-2">
                    <div className="panel-toggle-card">
                      <input
                        type="checkbox"
                        id="collapse-sidebar"
                        className="toggle-switch"
                        checked={collapseSidebarDefault}
                        onChange={(e) =>
                          setCollapseSidebarDefault(e.target.checked)
                        }
                      />
                      <div className="settings-check-content">
                        <label htmlFor="collapse-sidebar">默认收起资源监视器</label>
                      </div>
                    </div>
                    <div className="panel-toggle-card">
                      <input
                        type="checkbox"
                        id="collapse-sftp"
                        className="toggle-switch"
                        checked={collapseSftpDefault}
                        onChange={(e) =>
                          setCollapseSftpDefault(e.target.checked)
                        }
                      />
                      <div className="settings-check-content">
                        <label htmlFor="collapse-sftp">默认收起 SFTP 面板</label>
                      </div>
                    </div>
                  </div>
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">状态栏</div>
                  <div className="panel-toggle-card">
                    <input
                      type="checkbox"
                      id="show-bottom-bar"
                      className="toggle-switch"
                      checked={showBottomBar}
                      onChange={(e) =>
                        setShowBottomBar(e.target.checked)
                      }
                    />
                    <div className="settings-check-content">
                      <label htmlFor="show-bottom-bar">显示底部状态栏</label>
                      <div className="settings-check-desc">底部状态栏显示当前目录和文件传输进度</div>
                    </div>
                  </div>
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">SFTP</div>
                  <div className="settings-grid-2">
                    <div className="panel-toggle-card">
                      <input
                        type="checkbox"
                        id="ll-alias"
                        className="toggle-switch"
                        checked={llAliasEnabled}
                        onChange={(e) => setLlAliasEnabled(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="ll-alias">ll 输出优化（自动注入 alias）</label>
                        <div className="settings-check-desc">连接后自动执行 alias ll='ls -lh --time-style=long-iso'，让文件大小和时间更易读</div>
                      </div>
                    </div>
                    <div className="panel-toggle-card">
                      <input
                        type="checkbox"
                        id="upload-picker-enabled"
                        className="toggle-switch"
                        checked={uploadPickerEnabled}
                        onChange={(e) => setUploadPickerEnabled(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="upload-picker-enabled">上传时显示选择弹框</label>
                        <div className="settings-check-desc">点击上传按钮后弹出选择框，可浏览系统文件或从常用路径中快速选择（按使用频率排序）</div>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* ===== Transfer page ===== */}
            {page === "transfer" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="settings-group-title">下载</div>
                  <div className="panel-toggle-card">
                    <input
                      type="checkbox"
                      id="download-ask"
                      className="toggle-switch"
                      checked={downloadAlwaysAsk}
                      onChange={(e) =>
                        setDownloadAlwaysAsk(e.target.checked)
                      }
                    />
                    <div className="settings-check-content">
                      <label htmlFor="download-ask">总是询问保存位置</label>
                      <div className="settings-check-desc">取消勾选时，文件将保存到下方指定的下载目录；若未设置目录，则自动保存到系统默认下载文件夹</div>
                    </div>
                  </div>

                  <div className="download-path-display">
                    {downloadDir || (downloadAlwaysAsk ? "(每次询问)" : "(系统默认下载目录)")}
                  </div>

                  <div className="download-path-actions">
                    <button
                      className="btn-secondary"
                      onClick={async () => {
                        const dir = await store.pickDownloadDir();
                        if (dir) setDownloadDir(dir);
                      }}
                    >
                      选择保存路径
                    </button>
                    {downloadDir && (
                      <button
                        className="btn-secondary"
                        onClick={() => store.openDownloadDir()}
                      >
                        打开文件夹
                      </button>
                    )}
                  </div>
                </section>
              </div>
            )}

            {/* ===== Features page ===== */}
            {page === "features" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="settings-group-title">功能开关</div>
                  <div className="settings-grid-2">
                    <div className="feature-toggle-card">
                      <input
                        type="checkbox"
                        id="feat-docker"
                        className="toggle-switch"
                        checked={featDocker}
                        onChange={(e) => setFeatDocker(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="feat-docker" className="feature-label">Docker 管理</label>
                        <div className="feature-desc">在侧边栏和终端右键菜单中显示 Docker 管理入口</div>
                      </div>
                    </div>
                    <div className="feature-toggle-card">
                      <input
                        type="checkbox"
                        id="feat-mysql"
                        className="toggle-switch"
                        checked={featMysql}
                        onChange={(e) => setFeatMysql(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="feat-mysql" className="feature-label">MySQL 管理</label>
                        <div className="feature-desc">在侧边栏和终端右键菜单中显示 MySQL 查询入口</div>
                      </div>
                    </div>
                    <div className="feature-toggle-card">
                      <input
                        type="checkbox"
                        id="feat-pg"
                        className="toggle-switch"
                        checked={featPg}
                        onChange={(e) => setFeatPg(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="feat-pg" className="feature-label">PostgreSQL 管理</label>
                        <div className="feature-desc">在侧边栏和终端右键菜单中显示 PostgreSQL 查询入口</div>
                      </div>
                    </div>
                    <div className="feature-toggle-card">
                      <input
                        type="checkbox"
                        id="feat-redis"
                        className="toggle-switch"
                        checked={featRedis}
                        onChange={(e) => setFeatRedis(e.target.checked)}
                      />
                      <div className="settings-check-content">
                        <label htmlFor="feat-redis" className="feature-label">Redis 管理</label>
                        <div className="feature-desc">在侧边栏和终端右键菜单中显示 Redis 管理入口</div>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* ===== AI page ===== */}
            {page === "ai" && (
              <div className="settings-page settings-page-ai">
                <section className="settings-group">
                  {/* 模型列表：标题 + 添加按钮，行右侧编辑/复制/删除图标 */}
                  <div className="ai-model-header">
                    <div className="settings-group-title">已配置模型</div>
                    <button type="button" className="btn-secondary" onClick={openAdd}>
                      + 添加模型
                    </button>
                  </div>
                  <div className="ai-model-list">
                    {aiConfig.profiles.map((p) => (
                      <div key={p.id} className="ai-model-row">
                        <svg className="ai-model-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z"/></svg>
                        <span className="ai-model-name">{p.label || p.model || p.provider}</span>
                        <span className="ai-model-tag">{providerNames[p.provider]}</span>
                        <div className="ai-model-actions">
                          <button
                            type="button"
                            className="ai-model-action"
                            title="编辑"
                            onClick={() => openEdit(p)}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                          </button>
                          <button
                            type="button"
                            className="ai-model-action"
                            title="复制"
                            onClick={() => duplicateProfile(p.id)}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                          </button>
                          <button
                            type="button"
                            className="ai-model-action"
                            title="删除"
                            onClick={() => removeProfile(p.id)}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {draft && (
                    <div className="dialog-overlay">
                      <div className="dialog-content ai-model-dialog">
                        <div className="dialog-header">
                          <h2>{draft.isNew ? "添加模型" : "编辑模型"}</h2>
                          <button className="btn-icon" onClick={() => setDraft(null)}><Icon name="x" size={12} /></button>
                        </div>
                        <div className="ai-model-dialog-body">
                          <div className="settings-grid-2">
                            <div className="settings-field">
                              <label>显示名称</label>
                              <input
                                type="text"
                                value={draft.profile.label}
                                onChange={(e) => updateDraft({ label: e.target.value })}
                                placeholder="如：Claude 对话 / 本地 Ollama"
                                className="settings-input"
                              />
                            </div>
                            <div className="settings-field">
                              <label>提供商</label>
                              <select
                                value={draft.profile.provider}
                                onChange={(e) =>
                                  handleProviderChange(e.target.value as AiProviderKind)
                                }
                                className="settings-select"
                              >
                                <option value="claude">{providerNames.claude}</option>
                                <option value="openai">{providerNames.openai}</option>
                                <option value="gemini">{providerNames.gemini}</option>
                                <option value="deepseek">{providerNames.deepseek}</option>
                                <option value="qwen">{providerNames.qwen}</option>
                                <option value="ollama">{providerNames.ollama}</option>
                                <option value="custom">{providerNames.custom}</option>
                              </select>
                            </div>
                          </div>

                          <div className="settings-grid-2">
                            <div className="settings-field">
                              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                                模型名称
                                {(draft.profile.endpoint.trim() !== "" && (isOllama || draft.profile.api_key.trim() !== "")) && (
                                  <button
                                    type="button"
                                    className="btn-secondary"
                                    style={{ padding: "1px 8px", fontSize: "11px" }}
                                    onClick={fetchModels}
                                    disabled={modelsLoading}
                                  >
                                    {modelsLoading ? "查询中…" : "获取模型"}
                                  </button>
                                )}
                              </label>
                              <div className="ai-model-wrap" ref={modelWrapRef}>
                                <input
                                  type="text"
                                  value={draft.profile.model}
                                  onChange={(e) => updateDraft({ model: e.target.value })}
                                  onFocus={() => setModelListOpen(true)}
                                  placeholder={
                                    isOllama ? "qwen2.5:7b" : defaultModels[draft.profile.provider]
                                  }
                                  className="settings-input"
                                />
                                {modelListOpen && modelMatches.length > 0 && (
                                  <div className="ai-model-dd">
                                    {modelMatches.map((m) => (
                                      <button
                                        type="button"
                                        key={m.id}
                                        className="ai-model-dd-item"
                                        onMouseDown={() => {
                                          // 端点探测到窗口大小时一并自动回填，省得用户猜数字
                                          updateDraft(m.context_window ? { model: m.id, context_window: m.context_window } : { model: m.id });
                                          setModelListOpen(false);
                                        }}
                                      >
                                        <span className="ai-model-dd-id">{m.id}</span>
                                        {m.name !== m.id && <span className="ai-model-dd-name">{m.name}</span>}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              {modelsMsg && (
                                <span style={{ fontSize: "11px", color: modelsMsg.kind === "ok" ? "var(--accent-success)" : "var(--accent-danger)" }}>
                                  {modelsMsg.text}
                                </span>
                              )}
                            </div>
                            <div className="settings-field">
                              <label>API 端点</label>
                              <input
                                type="text"
                                value={draft.profile.endpoint}
                                onChange={(e) => updateDraft({ endpoint: e.target.value })}
                                placeholder={
                                  isOllama ? defaultEndpoints.ollama : defaultEndpoints[draft.profile.provider]
                                }
                                className="settings-input"
                              />
                            </div>
                          </div>

                          {!isOllama && (
                            <div className="settings-field">
                              <label>API Key</label>
                              <div className="input-trailing-wrap">
                                <input
                                  type={keyPlain ? "text" : "password"}
                                  value={draft.profile.api_key}
                                  onChange={(e) => updateDraft({ api_key: e.target.value })}
                                  placeholder="sk-..."
                                  className="settings-input"
                                  style={{ paddingRight: "36px" }}
                                />
                                <button
                                  type="button"
                                  className="input-trailing-btn"
                                  onClick={() => setKeyPlain(!keyPlain)}
                                  title={keyPlain ? "隐藏" : "显示"}
                                >
                                  {keyPlain ? (
                                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                                  ) : (
                                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                                  )}
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="settings-field">
                            <label>上下文窗口 (tokens)</label>
                            <input
                              type="number"
                              min={1000}
                              step={1000}
                              value={draft.profile.context_window || ""}
                              onChange={(e) => updateDraft({ context_window: Number(e.target.value) || 0 })}
                              placeholder={`留空使用默认 ${AI_CONTEXT_BUDGET}`}
                              className="settings-input"
                            />
                          </div>
                        </div>
                        <div className="dialog-footer">
                          <button type="button" className="btn-secondary" onClick={() => setDraft(null)}>
                            取消
                          </button>
                          <button type="button" className="btn-primary" onClick={saveDraft}>
                            保存
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </section>

                <section className="settings-group">
                  <div className="settings-group-title">推理参数</div>
                  <p className="settings-hint">
                    开启后对支持的模型下发思考参数（o 系列/gpt-5、DeepSeek、Qwen3、Claude
                    3.7+ 等），并在回答中展示思考过程；不支持的模型仅按模型自身默认行为展示。
                  </p>
                  <div className="panel-toggle-card">
                    <input
                      type="checkbox"
                      id="ai-thinking"
                      className="toggle-switch"
                      checked={aiConfig.thinking_enabled}
                      onChange={(e) =>
                        updateAi("thinking_enabled", e.target.checked)
                      }
                    />
                    <div className="settings-check-content">
                      <label htmlFor="ai-thinking">启用并显示思考过程</label>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {page === "mcp" && (
              <div className="settings-page">
                <section className="settings-group">
                  <div className="seg-group" style={{ marginBottom: 12 }}>
                    <button type="button" className={`seg-btn ${mcpModeTab === "stdio" ? "active" : ""}`} onClick={() => setMcpModeTab("stdio")}>stdio（免启动，推荐）</button>
                    <button type="button" className={`seg-btn ${mcpModeTab === "http" ? "active" : ""}`} onClick={() => setMcpModeTab("http")}>HTTP（常驻）</button>
                  </div>
                  {mcpModeTab === "stdio" && (
                    <>
                      <p className="settings-hint">AI 客户端按需拉起、用完自动退出，共享已保存的连接与凭据。粘贴到客户端的 MCP 配置即可：</p>
                       <p className="settings-hint" style={{ marginTop: 2 }}>危险命令确认自动择优：客户端支持时在对话中弹表单，不支持时自动浮现 Dshell 窗口确认；拒绝或超时则不执行。</p>
                      {stdioInfo ? (
                        <div style={{ position: "relative", marginTop: 10 }}>
                          <pre style={{ margin: 0, padding: 10, borderRadius: 6, background: "var(--bg-tertiary)", border: "1px solid var(--border-color)", fontSize: 11, lineHeight: 1.5, overflowX: "auto" }}>
                            {stdioGenericSnippet}
                          </pre>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ position: "absolute", top: 6, right: 6, padding: "3px 7px", display: "flex", alignItems: "center" }}
                            title="复制接入配置"
                            onClick={() => copyMcp("stdio_gen", stdioGenericSnippet)}
                          >
                            <Icon name={mcpCopied === "stdio_gen" ? "check" : "copy"} size={12} />
                          </button>
                        </div>
                      ) : (
                        <p className="settings-hint">正在读取程序路径…</p>
                      )}
                    </>
                  )}
                  {mcpModeTab === "http" && (
                    <>
                      <p className="settings-hint">
                        监听本机 127.0.0.1，Agent 可操作 Dshell 界面里的实时会话（需保持 Dshell 打开）。
                      </p>
                  <div className="panel-toggle-card">
                    <input
                      type="checkbox"
                      id="mcp-enabled"
                      className="toggle-switch"
                      checked={mcpStatus?.enabled ?? false}
                      disabled={mcpBusy}
                      onChange={(e) => applyMcp(e.target.checked, mcpPortDraft)}
                    />
                    <div className="settings-check-content">
                      <label htmlFor="mcp-enabled">启用 MCP 服务（仅监听 127.0.0.1）</label>
                    </div>
                  </div>
                  {mcpStatus?.enabled && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>端口</span>
                        <input
                          type="number"
                          min={1024}
                          max={65535}
                          value={mcpPortDraft}
                          disabled={mcpBusy}
                          onChange={(e) => setMcpPortDraft(Number(e.target.value) || 7331)}
                          className="settings-input"
                          style={{ width: 100 }}
                        />
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: "2px 10px", fontSize: 12 }}
                          disabled={mcpBusy || mcpPortDraft === mcpStatus.port}
                          onClick={() => applyMcp(true, mcpPortDraft)}
                        >
                          应用
                        </button>
                        <span style={{ fontSize: 12, color: mcpStatus.running ? "var(--accent-success)" : "var(--accent-danger)" }}>
                          {mcpStatus.running
                            ? `运行中 http://127.0.0.1:${mcpStatus.port}/mcp`
                            : mcpStatus.error ?? "未运行"}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Token</span>
                        <input
                          type={mcpTokenPlain ? "text" : "password"}
                          value={mcpToken}
                          className="settings-input"
                          style={{ flex: 1 }}
                          placeholder="输入或粘贴 token（16-128 位字母/数字/-/_）"
                          onFocus={(e) => {
                            // 掩码框里没法改：聚焦编辑时自动切明文并全选
                            setMcpTokenPlain(true);
                            e.currentTarget.select();
                          }}
                          onChange={(e) => setMcpToken(e.target.value)}
                        />
                        {mcpToken.trim() !== mcpTokenSaved && (
                          <button
                            type="button"
                            className="btn-primary"
                            style={{ padding: "3px 10px", fontSize: 12 }}
                            disabled={mcpBusy || !/^[A-Za-z0-9_-]{16,128}$/.test(mcpToken.trim())}
                            title="保存手动设置的 token（旧 token 立即失效，客户端需同步更新）"
                            onClick={async () => {
                              setMcpBusy(true);
                              try {
                                const t = await invoke<string>("set_mcp_token", { token: mcpToken.trim() });
                                setMcpToken(t);
                                setMcpTokenSaved(t);
                                setMcpStatus(await invoke<McpStatus>("get_mcp_status"));
                              } catch (e) {
                                setMcpStatus((prev) => (prev ? { ...prev, error: String(e) } : prev));
                              } finally {
                                setMcpBusy(false);
                              }
                            }}
                          >
                            保存
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: "3px 7px", display: "flex", alignItems: "center" }}
                          title={mcpTokenPlain ? "隐藏" : "显示"}
                          onClick={() => setMcpTokenPlain((v) => !v)}
                        >
                          <Icon name={mcpTokenPlain ? "eyeOff" : "eye"} size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: "3px 7px", display: "flex", alignItems: "center" }}
                          title="复制 token"
                          onClick={() => copyMcp("token", mcpToken)}
                        >
                          <Icon name={mcpCopied === "token" ? "check" : "copy"} size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: "3px 7px", display: "flex", alignItems: "center" }}
                          title="重新生成 token（旧 token 立即失效）"
                          disabled={mcpBusy}
                          onClick={async () => {
                            setMcpBusy(true);
                            try {
                              const t = await invoke<string>("regenerate_mcp_token");
                              setMcpToken(t);
                              setMcpTokenSaved(t);
                              setMcpTokenPlain(true);
                              setMcpStatus(await invoke<McpStatus>("get_mcp_status"));
                            } finally {
                              setMcpBusy(false);
                            }
                          }}
                        >
                          <Icon name="refresh" size={13} />
                        </button>
                      </div>
                      <div style={{ position: "relative" }}>
                        <pre style={{ margin: 0, padding: 10, borderRadius: 6, background: "var(--bg-tertiary)", border: "1px solid var(--border-color)", fontSize: 11, lineHeight: 1.5, overflowX: "auto" }}>
                          {mcpSnippet}
                        </pre>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ position: "absolute", top: 6, right: 6, padding: "3px 7px", display: "flex", alignItems: "center" }}
                          title="复制接入配置"
                          onClick={() => copyMcp("snippet", mcpSnippetReal)}
                        >
                          <Icon name={mcpCopied === "snippet" ? "check" : "copy"} size={12} />
                        </button>
                      </div>
                    </div>
                  )}
                    </>
                  )}
                </section>
              </div>
            )}

          </div>
        </div>

        <div className="dialog-footer">
          {/* 左侧：关闭 + 保存状态提示 */}
          <div className="footer-left">
            <button className="btn-secondary" onClick={onClose}>
              关闭
            </button>
            {aiSavedHint && <span className="ai-saved-hint">{aiSavedHint}</span>}
          </div>
          <button
            className="btn-secondary"
            onClick={handleApply}
          >
            应用
          </button>
          <button
            className="btn-primary"
            onClick={handleApplyAndClose}
          >
            应用并关闭
          </button>
        </div>
      </div>
    </div>
  );
}
