import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useAppStore, aiContextWindow, ASK_MODE_INSTRUCTION, estimateTextTokens } from "../../store/appStore";
import type { AgentEvent } from "../../types";
import ConfirmDialog from "../Common/ConfirmDialog";
import { Icon } from "../Common/icons";

interface AiPanelProps {
  tabId: string;
  onClose: () => void;
  width: number;
}

// 斜杠命令候选表（菜单展示 / 自动补全共用）
const SLASH_COMMANDS: { cmd: string; desc: string }[] = [
  { cmd: "/clear", desc: "清空当前对话，开始新会话" },
  { cmd: "/compact", desc: "手动压缩早期消息为摘要，节省上下文" },
  { cmd: "/export", desc: "导出当前对话为 Markdown 文件" },
  { cmd: "/mode agent", desc: "切换到 Agent 模式（可执行终端命令）" },
  { cmd: "/mode ask", desc: "切换到 Ask 模式（只回答，不执行）" },
  { cmd: "/help", desc: "显示全部可用命令" },
];

export function AiPanel({ tabId, onClose, width }: AiPanelProps) {
  const [input, setInput] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  // 历史批量删除模式：null=普通点击恢复；Set=选择中，点击切换勾选
  const [histSelected, setHistSelected] = useState<Set<string> | null>(null);
  const deleteAiHistoryBulk = useAppStore((s) => s.deleteAiHistoryBulk);
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false); // 上下文用量弹层
  // Agent 命令权限二级 flyout
  const [showPermFlyout, setShowPermFlyout] = useState(false);
  const mode = useAppStore((s) => s.aiMode[tabId] ?? "chat");
  // 把 AI 代码块内容填入本 tab 的命令栏（TerminalView 监听填入并聚焦，不自动发送）
  // 稳定引用：让 memo(MessageBubble) 的历史气泡跳过重渲染
  const insertCodeToCommandBar = useCallback((command: string) => {
    window.dispatchEvent(new CustomEvent("ai-insert-command", { detail: { tabId, command } }));
  }, [tabId]);
  const confirmMode = useAppStore((s) => s.aiConfirmMode[tabId] ?? "confirm");
  const setConfirmMode = useAppStore((s) => s.setAiConfirmMode);
  const messages = useAppStore((s) => s.aiMessages[tabId] ?? []);
  const thinking = useAppStore((s) => s.aiThinking[tabId] ?? false);
  const waiting = useAppStore((s) => s.aiWaiting[tabId] ?? false);
  const streaming = useAppStore((s) => s.aiStreaming[tabId] ?? false);
  const pendingConfirm = useAppStore((s) => s.aiPendingConfirm[tabId]);
  const sendAiMessage = useAppStore((s) => s.sendAiMessage);
  const confirmTool = useAppStore((s) => s.confirmTool);
  const cancelAiStream = useAppStore((s) => s.cancelAiStream);
  const setAiMode = useAppStore((s) => s.setAiMode);
  const clearAiMessages = useAppStore((s) => s.clearAiMessages);
  const resendAiMessage = useAppStore((s) => s.resendAiMessage);
  // 重新生成入口传给最后一条 AI 气泡的 hover 工具条；稳定引用避免破坏 memo
  const regenerateAiMessageFn = useAppStore((s) => s.regenerateAiMessage);
  const handleRegenerate = useCallback(() => { void regenerateAiMessageFn(tabId); }, [tabId, regenerateAiMessageFn]);
  const compactInfo = useAppStore((s) => s.aiCompact[tabId]);
  // 编辑重发：正在编辑的用户消息（idx 为 aiMessages 原始下标）
  const [editing, setEditing] = useState<{ idx: number; text: string; images?: string[] } | null>(null);
  const deleteCurrentConversation = useAppStore((s) => s.deleteCurrentConversation);
  const aiConfig = useAppStore((s) => s.aiConfig);
  const setActiveProfile = useAppStore((s) => s.setActiveProfile);
  const aiHistory = useAppStore((s) => s.aiHistory);
  const tabs = useAppStore((s) => s.tabs);
  const loadAiHistory = useAppStore((s) => s.loadAiHistory);
  const restoreAiConversation = useAppStore((s) => s.restoreAiConversation);
  const deleteAiHistory = useAppStore((s) => s.deleteAiHistory);
  const thinkingContent = useAppStore((s) => s.aiThinkingContent[tabId] ?? "");
  // 流尾部是"只含脚本"的气泡（等待 AI 回答）时，实时思考并入该气泡，隐藏独立思考面板，避免执行中裂成两块
  const trailingScripts = (() => {
    const last = [...messages].reverse().find((m) => m.role !== "system" && (m.role !== "tool" || m.content.startsWith("$ ")));
    return !!last && last.role === "tool";
  })();
  const messagesBoxRef = useRef<HTMLDivElement>(null);
  // 用户是否停留在底部附近：仅此时流式输出才自动跟随，上翻不再被打断
  const atBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [toolStates, setToolStates] = useState<Record<string, "pending" | "executed" | "rejected">>({});
  // 删除确认弹窗状态：type=current 删除当前对话，type=history 删除指定历史记录
  const [deleteConfirm, setDeleteConfirm] = useState<{ type: "current" | "history" | "historyBulk"; id?: string; title?: string; ids?: string[] } | null>(null);
  // Track which tool_call_ids were auto-executed (confirm_level=none)
  const autoExecIds = useAppStore((s) => new Set(s.aiAutoExecIds[tabId] ?? []));
  // 待发送图片（base64 data URL）与提示
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const [imageHint, setImageHint] = useState("");
  // 斜杠命令 / 排队 / 输入历史回溯
  const historyRef = useRef<string[]>([]);
  const histIdxRef = useRef(-1);
  // 斜杠命令候选菜单
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const slashQuery = input.startsWith("/") && !input.includes(" ") && !slashDismissed ? input.toLowerCase() : null;
  const slashMatches = slashQuery === null ? [] : SLASH_COMMANDS.filter((c) => c.cmd.startsWith(slashQuery));
  useEffect(() => { setSlashIdx(0); }, [slashQuery]);
  const queue = useAppStore((s) => s.aiQueue[tabId] ?? []);
  // 上下文占用估算：与 sendAiMessage 自动压缩同口径（字符数/4），分项展示用
  // shortcut: 未折算图片 token 与后端工具定义，触发压缩仍以 store 内计算为准，展示仅参考
  const ctxParts = useMemo(() => {
    const est = estimateTextTokens;
    const sys = est((aiConfig?.system_prompt ?? "") + (mode === "chat" ? ASK_MODE_INSTRUCTION : ""));
    let chat = 0;
    let tool = 0;
    for (const m of messages) {
      if (m.role === "system") continue; // 隐藏 system 与行内通知都不发给 API
      if (m.role === "tool") tool += est(`[Tool Result]: ${m.content}`);
      else chat += est(m.content);
    }
    return { sys, chat, tool, total: sys + chat + tool };
  }, [messages, aiConfig, mode]);
  const ctxWindow = aiContextWindow(aiConfig);
  // 上轮实际 prompt token（provider usage 回传；不回传的模型自动隐藏该行）
  const lastUsage = [...messages].reverse().find((m) => m.role === "assistant" && (m.stats?.input ?? 0) > 0)?.stats;
  // 空会话（还没有真实往来消息）不显示圆环
  const hasChat = messages.some((m) => m.role === "user" || m.role === "assistant");
  const queueAiMessage = useAppStore((s) => s.queueAiMessage);
  const clearAiQueue = useAppStore((s) => s.clearAiQueue);
  const compactAiContext = useAppStore((s) => s.compactAiContext);
  const pushAiNotice = useAppStore((s) => s.pushAiNotice);
  const updateAiNotice = useAppStore((s) => s.updateAiNotice);

  const MAX_IMAGES = 4;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

  useEffect(() => {
    if (!imageHint) return;
    const t = setTimeout(() => setImageHint(""), 3000);
    return () => clearTimeout(t);
  }, [imageHint]);

  /** 校验数量/大小后把图片文件读成 data URL 加入待发列表。 */
  const addImageFiles = (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return;
    let slots = MAX_IMAGES - pendingImages.length;
    if (slots <= 0) { setImageHint(`最多附加 ${MAX_IMAGES} 张图片`); return; }
    let hint = "";
    for (const f of imgs) {
      if (slots <= 0) { hint = `最多附加 ${MAX_IMAGES} 张图片`; break; }
      if (f.size > MAX_IMAGE_BYTES) { hint = "已跳过超过 4MB 的图片"; continue; }
      slots--;
      const reader = new FileReader();
      reader.onload = () => setPendingImages((prev) => (prev.length >= MAX_IMAGES ? prev : [...prev, String(reader.result)]));
      reader.onerror = () => setImageHint("图片读取失败");
      reader.readAsDataURL(f);
    }
    if (hint) setImageHint(hint);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      addImageFiles(files);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    addImageFiles(Array.from(e.dataTransfer.files));
  };

  useEffect(() => {
    const el = messagesBoxRef.current;
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
    // thinkingContent 流式增量不在 messages 里，必须作为依赖，否则思考阶段不跟随滚动
  }, [messages, thinking, thinkingContent]);

  // 思考过程内层滚动容器（maxHeight 200px）同样需要自动跟随；用户上滚阅读时不抢滚动
  const thinkingBoxRef = useRef<HTMLDivElement>(null);
  const thinkingAtBottomRef = useRef(true);
  useEffect(() => {
    const el = thinkingBoxRef.current;
    if (el && thinkingAtBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [thinkingContent]);

  const handleMessagesScroll = () => {
    const el = messagesBoxRef.current;
    if (el) atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    loadAiHistory();
  }, [loadAiHistory]);

  // 导出当前对话为 Markdown（noticePrefix 为斜杠命令回显，失败反馈走行内通知）
  const exportMarkdown = async (noticePrefix = "") => {
    const title = messages.find((m) => m.role === "user")?.content.slice(0, 30) || "新对话";
    const lines: string[] = [`# ${title}`, "", `导出时间：${new Date().toLocaleString()}`, ""];
    for (const m of messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") {
        if (m.content.startsWith("$ ")) lines.push(`> 执行: \`${m.content.slice(2)}\``, "");
        continue;
      }
      if (!m.content) continue;
      if (m.role === "user") lines.push("## 用户", "", m.content, "");
      else lines.push("## 助手", "", m.content, "");
    }
    try {
      const path = await dialogSave({
        defaultPath: `${title.replace(/[\\/:*?"<>|\r\n]/g, "_")}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (path) await writeTextFile(path, lines.join("\n"));
    } catch (e) {
      console.error("导出对话失败:", e);
      pushAiNotice(tabId, `${noticePrefix}导出失败，请检查文件写入权限`);
    }
  };

  // 斜杠命令：命中返回 true
  const runSlash = (text: string): boolean => {
    const [cmd, arg] = text.slice(1).split(/\s+/);
    // 通知条首行回显敲过的命令（Claude Code 式）
    const echo = `❯ ${text.trim()}\n`;
    switch (cmd) {
      case "clear": clearAiMessages(tabId); return true;
      case "export": void exportMarkdown(echo); return true;
      case "compact": {
        const idx = pushAiNotice(tabId, `${echo}正在压缩早期消息…`);
        void compactAiContext(tabId).then((msg) => updateAiNotice(tabId, idx, `${echo}${msg}`));
        return true;
      }
      case "mode":
        if (arg === "agent" || arg === "ask") {
          setAiMode(tabId, arg === "agent" ? "agent" : "chat");
          pushAiNotice(tabId, `${echo}${arg === "agent" ? "已切换到 Agent 模式" : "已切换到 Ask 模式"}`);
        } else {
          pushAiNotice(tabId, `${echo}用法：/mode agent 或 /mode ask`);
        }
        return true;
      case "help":
        pushAiNotice(tabId, `${echo}命令：/clear 清空 · /compact 压缩上下文 · /export 导出 · /mode agent|ask · /help`);
        return true;
      default:
        if (cmd) pushAiNotice(tabId, `${echo}未知命令 /${cmd}，输入 / 查看列表`);
        return !!cmd;
    }
  };

  const handleSend = () => {
    const text = input.trim();
    if (!text && pendingImages.length === 0) return;
    if (text.startsWith("/") && runSlash(text)) {
      setInput("");
      histIdxRef.current = -1;
      return;
    }
    // 回复中：带文字的消息进入队列，本轮 done 后自动发送（纯图片不排队）
    if (thinking || streaming) {
      if (!text) return;
      queueAiMessage(tabId, text, pendingImages.length ? pendingImages : undefined);
      setInput("");
      setPendingImages([]);
      histIdxRef.current = -1;
      return;
    }
    const imgs = pendingImages;
    setInput("");
    setPendingImages([]);
    histIdxRef.current = -1;
    if (text) {
      const h = historyRef.current;
      if (h[h.length - 1] !== text) h.push(text);
      if (h.length > 100) h.shift();
    }
    atBottomRef.current = true; // 自己发消息后强制跟随到新回复
    sendAiMessage(tabId, text, imgs);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // 斜杠菜单展开时：↑/↓ 选择、Tab/Enter 应用、Esc 收起（优先级高于历史回溯）
    if (slashMatches.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSlashIdx((i) => (i + 1) % slashMatches.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length); return; }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        applySlash(slashMatches[Math.min(slashIdx, slashMatches.length - 1)].cmd);
        return;
      }
      if (e.key === "Escape") { setSlashDismissed(true); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }
    // ↑/↓ 回溯历史输入：光标位于首/末“行”内即触发（不影响多行中间编辑）
    const el = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "ArrowUp" && !e.shiftKey && historyRef.current.length > 0
      && el.value.slice(0, el.selectionStart).indexOf("\n") === -1) {
      e.preventDefault();
      histIdxRef.current = histIdxRef.current < 0
        ? historyRef.current.length - 1
        : Math.max(0, histIdxRef.current - 1);
      setInput(historyRef.current[histIdxRef.current]);
      return;
    }
    if (e.key === "ArrowDown" && !e.shiftKey && histIdxRef.current >= 0
      && el.value.slice(el.selectionEnd).indexOf("\n") === -1) {
      e.preventDefault();
      histIdxRef.current += 1;
      if (histIdxRef.current >= historyRef.current.length) {
        histIdxRef.current = -1;
        setInput("");
      } else {
        setInput(historyRef.current[histIdxRef.current]);
      }
    }
  };

  // 应用斜杠候选：带参数的命令（/mode x）先填入输入框，无参命令直接执行
  const applySlash = (cmd: string) => {
    if (cmd.includes(" ")) {
      setInput(`${cmd} `);
      inputRef.current?.focus();
      return;
    }
    setInput("");
    runSlash(cmd);
  };

  const handleConfirm = useCallback((toolCallId: string, confirmed: boolean) => {
    setToolStates(prev => ({ ...prev, [toolCallId]: confirmed ? "executed" : "rejected" }));
    confirmTool(tabId, toolCallId, confirmed);
  }, [tabId, confirmTool]);

  // 稳定引用：脚本气泡的确认/拒绝回调，避免每次渲染新建函数击穿 memo
  const scriptHandlers = useMemo(() => (mode === "agent" ? {
    onConfirm: (id: string) => handleConfirm(id, true),
    onReject: (id: string) => handleConfirm(id, false),
  } : {}), [mode, handleConfirm]);

  const handleModeChange = (newMode: "chat" | "agent") => {
    setAiMode(tabId, newMode);
    setShowModeMenu(false);
  };

  const handleCancel = () => {
    cancelAiStream(tabId);
  };

  // Get conversation title from first user message
  // 优先用当前会话的历史标题（AI 生成后会原地更新，头部随之刷新）；无历史条目时回退首句截断
  const historyTitle = useAppStore((s) => {
    const hid = s.currentHistoryId[tabId];
    return hid ? s.aiHistory.find((h) => h.id === hid)?.title : undefined;
  });
  const conversationTitle = historyTitle || messages.find(m => m.role === "user")?.content.slice(0, 20) || "新对话";

  // Filter history to only show conversations from the current connection
  const currentTab = tabs.find(t => t.id === tabId);
  const currentSessionId = currentTab?.session?.id ?? tabId;
  const filteredHistory = aiHistory.filter(h => h.sessionId === currentSessionId);

  const isBusy = thinking || streaming;

  return (
    <div style={{
      display: "flex",
      flexDirection: "column",
      width: "100%",
      height: "100%",
      backgroundColor: "var(--bg-secondary)",
      position: "relative",
    }}>
      {/* Header - matches ai_panel.slint design */}
      <div style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        height: "var(--tab-bar-height, 38px)",
        padding: "0 12px",
        backgroundColor: "var(--bg-secondary)",
        borderBottom: "1px solid var(--border-color)",
        flexShrink: 0,
      }}>
        <span style={{
          fontSize: "13px",
          fontWeight: 600,
          color: "var(--text-primary)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          maxWidth: Math.max(40, width - 250), // 6 个头部按钮 ≈ 250px，防窄面板溢出重叠
        }}>
          {conversationTitle}
        </span>
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          flexShrink: 0,
        }}>
          {/* New conversation button */}
          <button
            onClick={() => clearAiMessages(tabId)}
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              background: "transparent",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            title="新建对话"
          >
            +
          </button>
          {/* History button */}
          <button
            onClick={() => setShowHistory(!showHistory)}
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              background: showHistory ? "var(--bg-active)" : "transparent",
              border: showHistory ? "1px solid var(--accent-primary)" : "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "14px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            title="历史对话"
          >
            <Icon name="clock" size={14} />
          </button>
          {/* Export button */}
          <button
            onClick={() => void exportMarkdown()}
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              background: "transparent",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            title="导出对话 Markdown"
          >
            <Icon name="download" size={14} />
          </button>
          {/* Delete button */}
          <button
            onClick={() => setDeleteConfirm({ type: "current" })}
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              background: "transparent",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "14px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            title="删除对话"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
          </button>
          {/* Close button */}
          <button
            onClick={onClose}
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              background: "transparent",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            title="关闭面板"
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>

      {/* History dropdown */}
      {showHistory && (
        <div
          className="ai-history-dropdown"
          onMouseLeave={() => { setShowHistory(false); setHistSelected(null); }}
          style={{
          position: "absolute",
          top: "50px",
          right: "40px",
          width: "300px",
          maxHeight: "400px",
          backgroundColor: "var(--bg-tertiary)",
          border: "1px solid var(--border-color)",
          borderRadius: "8px",
          zIndex: 100,
          boxShadow: "0 4px 16px rgba(0, 0, 0, 0.25)",
          overflowY: "auto",
          animation: "aiHistoryFadeIn 0.15s ease-out",
        }}>
          <style>{`
            @keyframes aiHistoryFadeIn {
              from { opacity: 0; transform: translateY(-6px); }
              to { opacity: 1; transform: translateY(0); }
            }
            @keyframes aiHistoryFadeOut {
              from { opacity: 1; transform: translateY(0); }
              to { opacity: 0; transform: translateY(-6px); }
            }
          `}</style>
          {/* 批量操作工具条 */}
          {filteredHistory.length > 0 && (
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "6px 10px",
              borderBottom: "1px solid var(--border-color)",
              position: "sticky",
              top: 0,
              background: "var(--bg-tertiary)",
            }}>
              <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                {histSelected ? `已选 ${histSelected.size} / ${filteredHistory.length}` : `${filteredHistory.length} 条历史`}
              </span>
              {histSelected === null ? (
                <button
                  onClick={() => setHistSelected(new Set())}
                  style={{ background: "transparent", border: "none", color: "var(--accent-primary)", cursor: "pointer", fontSize: "11px", padding: "2px 6px" }}
                >
                  批量删除
                </button>
              ) : (
                <div style={{ display: "flex", gap: "4px" }}>
                  <button
                    onClick={() => setHistSelected(new Set(filteredHistory.map((h) => h.id)))}
                    style={{ background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", fontSize: "11px", padding: "2px 6px" }}
                  >
                    全选
                  </button>
                  <button
                    onClick={() => { if (histSelected.size) setDeleteConfirm({ type: "historyBulk", title: String(histSelected.size), ids: [...histSelected] }); }}
                    disabled={histSelected.size === 0}
                    style={{ background: "transparent", border: "none", color: histSelected.size ? "var(--accent-danger)" : "var(--text-muted)", cursor: histSelected.size ? "pointer" : "default", fontSize: "11px", padding: "2px 6px" }}
                  >
                    删除
                  </button>
                  <button
                    onClick={() => setHistSelected(null)}
                    style={{ background: "transparent", border: "none", color: "var(--text-secondary)", cursor: "pointer", fontSize: "11px", padding: "2px 6px" }}
                  >
                    取消
                  </button>
                </div>
              )}
            </div>
          )}
          {filteredHistory.length === 0 ? (
            <div style={{
              padding: "16px",
              color: "var(--text-muted)",
              fontSize: "13px",
              textAlign: "center",
            }}>
              暂无历史对话
            </div>
          ) : (
            filteredHistory.map((h) => (
              <div
                key={h.id}
                onClick={() => {
                  if (histSelected) {
                    const next = new Set(histSelected);
                    if (next.has(h.id)) next.delete(h.id); else next.add(h.id);
                    setHistSelected(next);
                    return;
                  }
                  restoreAiConversation(tabId, h.id);
                  setShowHistory(false);
                }}
                style={{
                  padding: "8px 12px",
                  cursor: "pointer",
                  borderBottom: "1px solid var(--border-color)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "8px",
                  transition: "background 0.12s",
                }}
                onMouseEnter={(e) => { if (!histSelected) { e.currentTarget.style.background = "var(--accent-primary)"; e.currentTarget.style.color = "#fff"; } }}
                onMouseLeave={(e) => { if (!histSelected) { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = ""; } }}
              >
                {histSelected && (
                  <span style={{
                    width: "15px",
                    height: "15px",
                    flexShrink: 0,
                    borderRadius: "3px",
                    border: "1.5px solid " + (histSelected.has(h.id) ? "var(--accent-primary)" : "var(--border-color)"),
                    background: histSelected.has(h.id) ? "var(--accent-primary)" : "transparent",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#fff",
                  }}>
                    {histSelected.has(h.id) && <Icon name="check" size={10} strokeWidth={3} />}
                  </span>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{
                    fontSize: "12px",
                    color: "inherit",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}>
                    {h.title}
                  </div>
                  <div style={{
                    fontSize: "10px",
                    color: "var(--text-muted)",
                    marginTop: "2px",
                  }}>
                    {h.mode === "agent" ? "Agent" : "Ask"} · {new Date(h.timestamp).toLocaleDateString()} {new Date(h.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </div>
                </div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    // 历史记录删除前先弹窗确认，防止误删
                    setDeleteConfirm({ type: "history", id: h.id, title: h.title });
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    fontSize: "12px",
                    padding: "2px 4px",
                    flexShrink: 0,
                    display: histSelected ? "none" : undefined,
                  }}
                  title="删除"
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {/* Messages */}
      <div className="ai-panel-messages" ref={messagesBoxRef} onScroll={handleMessagesScroll} style={{
        flex: 1,
        overflowY: "auto",
        padding: "12px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        minHeight: 0,
      }}>
        {/* 未配置任何模型：引导去设置 AI 页 */}
        {aiConfig && aiConfig.profiles.length === 0 && (
          <div className="ai-no-model-tip">
            <span>尚未配置 AI 模型，无法使用 AI 助手</span>
            <button
              type="button"
              className="btn-primary"
              onClick={() => window.dispatchEvent(new Event("open-ai-settings"))}
            >
              去配置
            </button>
          </div>
        )}
        {messages.length === 0 && !isBusy && (
          <div style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: "100%",
            gap: "12px",
          }}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/></svg>
            <span style={{
              color: "var(--text-muted)",
              fontSize: "13px",
            }}>
              聊聊你的需求，我来帮助你
            </span>
          </div>
        )}
        {/* Group consecutive messages, embedding tool scripts inside the preceding assistant bubble */}
        {(() => {
          const visibleMsgs = messages.filter(m => {
            if (m.role === "system") return !!m.notice;
            if (m.role === "tool") return m.content.startsWith("$ ");
            return true;
          });
          // 可见消息 → aiMessages 原始下标（压缩灰条与编辑重发都按原始下标定位）
          const origIdx = new Map<object, number>();
          messages.forEach((m, idx) => origIdx.set(m, idx));
          // 重新生成入口只挂到最后一条 AI 回答气泡上（hover 工具条图标）
          const canRegen = !thinking && !waiting && messages.some((m) => m.role === "user");
          const lastAssistantMsg = canRegen ? [...messages].reverse().find((m) => m.role === "assistant") : undefined;
          const elements: React.ReactNode[] = [];
          let i = 0;
          let dividerShown = false;
          while (i < visibleMsgs.length) {
            const msg = visibleMsgs[i];
            // 上下文压缩可见化：在压缩边界消息前插入灰色提示条
            const oi = origIdx.get(msg) ?? -1;
            if (compactInfo && !dividerShown && oi >= compactInfo.upto) {
              elements.push(
                <details key="ai_compact_divider" className="ai-compact-details">
                  <summary>已压缩早前对话为摘要 · 查看摘要</summary>
                  <div className="ai-compact-summary">{compactInfo.summary}</div>
                </details>
              );
              dividerShown = true;
            }
            // 斜杠命令行内反馈（system + notice）：居中灰色提示条
            if (msg.role === "system") {
              elements.push(<div key={`ai_notice_${oi}`} className="ai-notice">{msg.content}</div>);
              i++;
              continue;
            }
            // Check if the current message is an assistant message followed by tool scripts
            if (msg.role === "assistant") {
              // Collect any following tool script messages
              const scripts: { command: string; toolCallId: string; status: "pending" | "executed" | "rejected" | "auto"; isDangerous: boolean }[] = [];
              let j = i + 1;
              while (j < visibleMsgs.length && visibleMsgs[j].role === "tool" && visibleMsgs[j].content.startsWith("$ ")) {
                const m = visibleMsgs[j];
                const toolCallId = m.tool_call_id ?? "";
                const isActive = pendingConfirm?.type === "tool_confirm" && (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).tool_call_id === toolCallId;
                const isDangerous = (isActive && (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).is_dangerous) || (m.is_dangerous === true);
                if (isDangerous) console.log("[AI DEBUG] Dangerous script detected:", m.content, "is_dangerous on msg:", m.is_dangerous, "isActive:", isActive, "pendingConfirm is_dangerous:", isActive ? (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).is_dangerous : "N/A");
                const status: "pending" | "executed" | "rejected" | "auto" = toolStates[toolCallId] ?? (autoExecIds.has(toolCallId) ? "auto" as const : isActive ? "pending" as const : "executed" as const);
                scripts.push({ command: m.content.slice(2), toolCallId, status, isDangerous });
                j++;
              }
              if (scripts.length > 0) {
                // Render assistant message with embedded scripts
                elements.push(
                  <MessageBubble
                    key={`msg_${i}_assistant_with_scripts`}
                    role="assistant"
                    content={msg.content}
                    thinkingContent={msg.thinkingContent}
                    scripts={scripts}
                    onConfirm={scriptHandlers.onConfirm}
                    onReject={scriptHandlers.onReject}
                    onInsertCode={insertCodeToCommandBar}
                    onRegenerate={msg === lastAssistantMsg ? handleRegenerate : undefined}
                    stats={msg.stats}
                  />
                );
                i = j;
              } else {
                elements.push(
                  <MessageBubble key={`msg_${i}_${msg.role}`} role={msg.role} content={msg.content} images={msg.images} thinkingContent={msg.thinkingContent} onInsertCode={insertCodeToCommandBar} onRegenerate={msg === lastAssistantMsg ? handleRegenerate : undefined} stats={msg.stats} />
                );
                i++;
              }
            } else if (msg.role === "tool" && msg.content.startsWith("$ ")) {
              // Standalone tool scripts (no preceding assistant message) — group them
              const scripts: { command: string; toolCallId: string; status: "pending" | "executed" | "rejected" | "auto"; isDangerous: boolean }[] = [];
              while (i < visibleMsgs.length && visibleMsgs[i].role === "tool" && visibleMsgs[i].content.startsWith("$ ")) {
                const m = visibleMsgs[i];
                const toolCallId = m.tool_call_id ?? "";
                const isActive = pendingConfirm?.type === "tool_confirm" && (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).tool_call_id === toolCallId;
                const isDangerous = (isActive && (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).is_dangerous) || (m.is_dangerous === true);
                if (isDangerous) console.log("[AI DEBUG] Dangerous script detected:", m.content, "is_dangerous on msg:", m.is_dangerous, "isActive:", isActive, "pendingConfirm is_dangerous:", isActive ? (pendingConfirm as Extract<AgentEvent, { type: "tool_confirm" }>).is_dangerous : "N/A");
                const status: "pending" | "executed" | "rejected" | "auto" = toolStates[toolCallId] ?? (autoExecIds.has(toolCallId) ? "auto" as const : isActive ? "pending" as const : "executed" as const);
                scripts.push({ command: m.content.slice(2), toolCallId, status, isDangerous });
                i++;
              }
              // 统一用 MessageBubble 渲染：无后续回答时只含脚本，回答一到即并入同一气泡（脚本置顶）
              const next = visibleMsgs[i];
              const merged = next && next.role === "assistant" ? next : null;
              elements.push(
                <MessageBubble
                  key={`scripts_${scripts[0].toolCallId}`}
                  role="assistant"
                  content={merged?.content ?? ""}
                  images={merged?.images}
                  thinkingContent={merged?.thinkingContent ?? (thinkingContent || undefined)}
                  thinkingLive={!merged && !!thinkingContent}
                  scripts={scripts}
                  scriptsFirst
                  onConfirm={scriptHandlers.onConfirm}
                  onReject={scriptHandlers.onReject}
                  onInsertCode={insertCodeToCommandBar}
                  onRegenerate={merged === lastAssistantMsg ? handleRegenerate : undefined}
                  stats={merged?.stats}
                />
              );
              if (merged) i++;
            } else {
              // 用户消息：hover 显示编辑入口；编辑态替换为可重发的输入框
              if (editing && editing.idx === oi) {
                elements.push(
                  <div key={`edit_${oi}`} className="ai-edit-box">
                    <textarea
                      className="ai-edit-textarea"
                      value={editing.text}
                      rows={3}
                      autoFocus
                      onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setEditing(null);
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          const ed = editing;
                          setEditing(null);
                          void resendAiMessage(tabId, ed.idx, ed.text, ed.images);
                        }
                      }}
                    />
                    <div className="ai-edit-actions">
                      <span className="ai-edit-hint">Ctrl+Enter 重发</span>
                      <button className="ai-edit-btn" onClick={() => setEditing(null)}>取消</button>
                      <button
                        className="ai-edit-btn primary"
                        disabled={!editing.text.trim()}
                        onClick={() => {
                          const ed = editing;
                          setEditing(null);
                          void resendAiMessage(tabId, ed.idx, ed.text, ed.images);
                        }}
                      >重发</button>
                    </div>
                  </div>
                );
              } else {
                elements.push(
                  <MessageBubble role={msg.role} content={msg.content} images={msg.images} thinkingContent={msg.thinkingContent} onInsertCode={insertCodeToCommandBar} onEdit={!thinking && !waiting ? () => setEditing({ idx: oi, text: msg.content, images: msg.images }) : undefined} />
                );
              }
              i++;
            }
          }
          return elements;
        })()}
        {/* Phase 1: Waiting for AI response — show spinner */}
        {waiting && !thinkingContent && (
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            color: "var(--text-muted)",
            fontSize: "13px",
            padding: "4px 12px",
          }}>
            <SpinIndicator />
            <span>思考中...</span>
          </div>
        )}
        {/* Phase 2: Thinking process output — show expanded (no spinner)；尾部脚本气泡会内嵌思考，此处隐藏 */}
        {thinkingContent && !trailingScripts && (
          <div style={{
            padding: "4px 12px",
          }}>
            <details open style={{
              width: "100%",
            }}>
              <summary style={{
                cursor: "pointer",
                fontSize: "12px",
                color: "var(--text-muted)",
                userSelect: "none",
              }}>
                思考过程
              </summary>
              <div
                ref={thinkingBoxRef}
                onScroll={() => {
                  const el = thinkingBoxRef.current;
                  if (el) thinkingAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                }}
                style={{
                marginTop: "6px",
                padding: "8px 10px",
                backgroundColor: "var(--bg-primary)",
                borderRadius: "6px",
                fontSize: "12px",
                color: "var(--text-secondary)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                lineHeight: "1.5",
                maxHeight: "200px",
                overflowY: "auto",
              }}>
                {thinkingContent}
              </div>
            </details>
          </div>
        )}
      </div>

      {/* Input area */}
      <div style={{
        padding: "4px 6px",
        backgroundColor: "var(--bg-primary)",
        flexShrink: 0,
        borderTop: "1px solid var(--border-color)",
      }}>
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
          style={{
          borderRadius: "8px",
          border: "1.5px solid var(--border-color)",
          background: "var(--bg-tertiary)",
          padding: "4px 8px",
          position: "relative",
        }}>
          {pendingImages.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", padding: "4px 0" }}>
              {pendingImages.map((url, i) => (
                <div key={i} style={{ position: "relative", width: 56, height: 56 }}>
                  <img src={url} alt="" style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border-color)" }} />
                  <button
                    onClick={() => setPendingImages((p) => p.filter((_, j) => j !== i))}
                    title="移除图片"
                    style={{ position: "absolute", top: -6, right: -6, width: 16, height: 16, borderRadius: "50%", background: "var(--accent-danger)", border: "none", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0 }}
                  ><Icon name="x" size={9} strokeWidth={3} /></button>
                </div>
              ))}
            </div>
          )}
          {imageHint && <div style={{ fontSize: 11, color: "var(--accent-danger)", padding: "2px 0" }}>{imageHint}</div>}
          {queue.length > 0 && (
            <div className="ai-queue-bar">
              <span className="ai-queue-title">已排队 {queue.length} 条</span>
              <div className="ai-queue-list">
                {queue.map((q, i) => (
                  <span key={i} className="ai-queue-chip" title={q.text}>
                    {q.text.length > 18 ? `${q.text.slice(0, 18)}…` : q.text}
                  </span>
                ))}
              </div>
              <button className="ai-queue-clear" onClick={() => clearAiQueue(tabId)} title="清空队列">清空</button>
            </div>
          )}
          {/* 斜杠命令候选菜单：命令 + 右侧说明 */}
          {slashMatches.length > 0 && (
            <div className="ai-slash-menu">
              {slashMatches.map((c, i) => (
                <div
                  key={c.cmd}
                  className={`ai-slash-item${i === slashIdx ? " active" : ""}`}
                  onMouseDown={(e) => { e.preventDefault(); applySlash(c.cmd); }}
                  onMouseEnter={() => setSlashIdx(i)}
                >
                  <span className="ai-slash-cmd">{c.cmd}</span>
                  <span className="ai-slash-desc">{c.desc}</span>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => { setInput(e.target.value); setSlashDismissed(false); }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={isBusy ? "AI 回复中，输入后回车可排队…" : "描述你的需求...（可粘贴/拖拽图片，↑ 回溯历史，/ 命令）"}
            rows={3}
            style={{
              width: "100%",
              background: "transparent",
              border: "none",
              color: "var(--text-primary)",
              fontSize: "12px",
              resize: "none",
              outline: "none",
              fontFamily: "inherit",
              lineHeight: "1.5",
              padding: "0",
              paddingBottom: "24px",
            }}
          />

          {/* Bottom toolbar: Mode selector + Send button */}
          <div style={{
            position: "absolute",
            bottom: "6px",
            left: "8px",
            right: "8px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}>
            {/* 左侧组：模式切换 + 模型切换 */}
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            {/* Mode selector */}
            <div style={{ position: "relative" }}>
              <button
                onClick={() => !isBusy && setShowModeMenu(!showModeMenu)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "4px 8px",
                  borderRadius: "6px",
                  background: "var(--bg-tertiary)",
                  border: "1.5px solid var(--border-color)",
                  color: "var(--text-primary)",
                  fontSize: "11px",
                  cursor: isBusy ? "default" : "pointer",
                }}
              >
                <span>{mode === "agent" ? (confirmMode === "auto" ? "Agent·自动" : "Agent") : "Ask"}</span>
                <span style={{ fontSize: "10px", display: "flex" }}><Icon name="chevronDown" size={10} /></span>
              </button>

              {/* Mode dropdown */}
              {showModeMenu && !isBusy && (
                <>
                  <div
                    style={{
                      position: "fixed",
                      top: 0,
                      left: 0,
                      right: 0,
                      bottom: 0,
                      zIndex: 99,
                    }}
                    onClick={() => setShowModeMenu(false)}
                  />
                  <div style={{
                    position: "absolute",
                    bottom: "100%",
                    left: "0",
                    marginBottom: "4px",
                    width: "120px",
                    borderRadius: "8px",
                    background: "var(--bg-tertiary)",
                    border: "1px solid var(--border-color)",
                    zIndex: 100,
                    overflow: "visible",
                  }}>
                    <button
                      onClick={() => handleModeChange("chat")}
                      style={{
                        width: "100%",
                        padding: "6px 8px",
                        textAlign: "left",
                        background: mode === "chat" ? "var(--bg-hover)" : "transparent",
                        border: "none",
                        color: "var(--text-primary)",
                        fontSize: "11px",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: "4px",
                      }}
                    >
                      {mode === "chat" && <Icon name="check" size={11} />}
                      <span style={{ marginLeft: mode === "chat" ? 0 : "16px" }}>Ask</span>
                    </button>
                    {/* Agent 行：悬停弹出右侧"命令权限"二级面板（relative 使弹层锚定本行而非外层） */}
                    <div
                      style={{ position: "relative" }}
                      onMouseEnter={() => setShowPermFlyout(true)}
                      onMouseLeave={() => setShowPermFlyout(false)}
                    >
                      <button
                        onClick={() => setAiMode(tabId, "agent")}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          textAlign: "left",
                          background: mode === "agent" ? "var(--bg-hover)" : "transparent",
                          border: "none",
                          color: "var(--text-primary)",
                          fontSize: "11px",
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          gap: "4px",
                        }}
                      >
                        {mode === "agent" && <Icon name="check" size={11} />}
                        <span style={{ marginLeft: mode === "agent" ? 0 : "16px" }}>Agent</span>
                        <span style={{ marginLeft: "auto", fontSize: "10px", color: "var(--text-muted)" }}>
                          {confirmMode === "auto" ? "自动" : "需确认"} ›
                        </span>
                      </button>
                      {/* 透明桥外层 paddingLeft 属于本行 hover 区域，消除行与弹层之间的死区导致闪关 */}
                      {showPermFlyout && (
                        <div style={{ position: "absolute", left: "100%", bottom: 0, paddingLeft: "4px", zIndex: 101 }}>
                          <div style={{
                            width: "130px",
                            borderRadius: "8px",
                            background: "var(--bg-tertiary)",
                            border: "1px solid var(--border-color)",
                            boxShadow: "0 4px 16px rgba(0,0,0,0.25)",
                            padding: "4px",
                          }}>
                          <div style={{ fontSize: "11px", color: "var(--text-muted)", padding: "6px 8px", borderBottom: "1px solid var(--border-color)", marginBottom: "4px" }}>命令权限</div>
                          {(["confirm", "auto"] as const).map((v) => (
                            <button
                              key={v}
                              onClick={() => {
                                setAiMode(tabId, "agent");
                                setConfirmMode(tabId, v);
                                setShowModeMenu(false);
                                setShowPermFlyout(false);
                              }}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                textAlign: "left",
                                background: confirmMode === v ? "var(--bg-hover)" : "transparent",
                                border: "none",
                                borderRadius: "6px",
                                color: "var(--text-primary)",
                                fontSize: "11px",
                                cursor: "pointer",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                              }}
                            >
                              <span>{v === "confirm" ? "命令需确认" : "自动执行"}</span>
                              {confirmMode === v && <span style={{ color: "var(--accent-success)", display: "flex" }}><Icon name="check" size={12} /></span>}
                            </button>
                          ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* 模型切换：常驻显示，样式对齐模式按钮 */}
            {aiConfig && aiConfig.profiles.length > 0 && (
              <select
                value={aiConfig.active_profile_id}
                onChange={(e) => setActiveProfile(e.target.value)}
                style={{
                  maxWidth: "140px",
                  padding: "4px 6px",
                  borderRadius: "6px",
                  background: "var(--bg-tertiary)",
                  border: "1.5px solid var(--border-color)",
                  color: "var(--text-primary)",
                  fontSize: "11px",
                  cursor: "pointer",
                }}
                title="切换模型"
              >
                {aiConfig.profiles.map((p) => (
                  <option key={p.id} value={p.id}>{p.label || p.model || p.provider}</option>
                ))}
              </select>
            )}

            {/* 上下文用量圆环（WorkBuddy 式）：空会话不显示；弹层锚定工具条右缘，避免窄面板被裁剪 */}
            {hasChat && (
            <div
              style={{ display: "flex", alignItems: "center", position: "relative" }}
              onMouseEnter={() => setCtxOpen(true)}
              onMouseLeave={() => setCtxOpen(false)}
            >
              <button
                type="button"
                className={`ai-ctx-ring${ctxParts.total >= ctxWindow * 0.8 ? " warn" : ""}`}
                onClick={() => {
                  if (thinking || waiting) { pushAiNotice(tabId, "对话进行中，本轮结束后即可压缩"); return; }
                  const idx = pushAiNotice(tabId, "正在压缩早期消息…");
                  void compactAiContext(tabId)
                    .then((m) => updateAiNotice(tabId, idx, m))
                    .catch(() => updateAiNotice(tabId, idx, "压缩失败，请稍后重试"));
                }}
                aria-label="上下文用量，点击压缩"
              >
                <svg width="18" height="18" viewBox="0 0 18 18">
                  <circle cx="9" cy="9" r="7" fill="none" stroke="var(--border-color)" strokeWidth="2.5" />
                  <circle
                    cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
                    strokeDasharray={`${(Math.min(ctxParts.total / ctxWindow, 1) * 43.98).toFixed(2)} 43.98`}
                    transform="rotate(-90 9 9)"
                  />
                </svg>
              </button>
              {ctxOpen && (
                <>
                  <div className="ai-ctx-pop" role="dialog" aria-label="上下文用量">
                    <div className="ai-ctx-pop-head">
                      <span>上下文用量</span>
                      <b>{Math.round((ctxParts.total / ctxWindow) * 100)}%</b>
                    </div>
                    <div className="ai-ctx-pop-total">
                      {(ctxParts.total / 1000).toFixed(1)}K / {(ctxWindow / 1000).toFixed(0)}K tokens
                    </div>
                    <div className="ai-ctx-pop-row"><span>系统提示词</span><span>{(ctxParts.sys / 1000).toFixed(1)}K</span></div>
                    <div className="ai-ctx-pop-row"><span>对话消息</span><span>{(ctxParts.chat / 1000).toFixed(1)}K</span></div>
                    <div className="ai-ctx-pop-row"><span>工具输出</span><span>{(ctxParts.tool / 1000).toFixed(1)}K</span></div>
                    {lastUsage && (
                      <div className="ai-ctx-pop-row"><span>上轮实际 prompt</span><span>{(lastUsage.input / 1000).toFixed(1)}K</span></div>
                    )}
                    <button
                      type="button"
                      className="ai-ctx-compact-btn"
                      disabled={thinking || waiting}
                      onClick={() => {
                        setCtxOpen(false);
                        const idx = pushAiNotice(tabId, "正在压缩早期消息…");
                        void compactAiContext(tabId)
                          .then((m) => updateAiNotice(tabId, idx, m))
                          .catch(() => updateAiNotice(tabId, idx, "压缩失败，请稍后重试"));
                      }}
                    >
                      立即压缩早期消息
                    </button>
                  </div>
                </>
              )}
            </div>
            )}
            </div>

            {/* Send/Stop button */}
            {streaming ? (
              <button
                onClick={handleCancel}
                style={{
                  width: "30px",
                  height: "30px",
                  borderRadius: "50%",
                  background: "var(--accent-danger)",
                  border: "none",
                  color: "#fff",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
                title="停止生成"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
              </button>
            ) : (
              <button
                onClick={handleSend}
                disabled={(!input.trim() && pendingImages.length === 0) || thinking}
                style={{
                  width: "30px",
                  height: "30px",
                  borderRadius: "50%",
                  background: "var(--accent-primary)",
                  border: "none",
                  color: "#fff",
                  cursor: (input.trim() || pendingImages.length > 0) && !thinking ? "pointer" : "default",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: (input.trim() || pendingImages.length > 0) && !thinking ? 1 : 0.35,
                  transition: "all 0.15s ease",
                }}
                title="发送"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 删除确认弹窗：当前对话 / 历史记录 */}
      {deleteConfirm && (
        <ConfirmDialog
          title="删除对话"
          message={
            deleteConfirm.type === "current"
              ? "确定要删除当前对话吗？此操作不可恢复。"
              : deleteConfirm.type === "historyBulk"
                ? `确定要删除选中的 ${deleteConfirm.title} 条历史对话吗？此操作不可恢复。`
                : `确定要删除历史对话 "${deleteConfirm.title}" 吗？此操作不可恢复。`
          }
          confirmLabel="删除"
          onConfirm={() => {
            if (deleteConfirm.type === "current") {
              deleteCurrentConversation(tabId);
            } else if (deleteConfirm.type === "historyBulk" && deleteConfirm.ids) {
              deleteAiHistoryBulk(deleteConfirm.ids);
              setHistSelected(null);
            } else if (deleteConfirm.id) {
              deleteAiHistory(deleteConfirm.id);
            }
            setDeleteConfirm(null);
          }}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}
    </div>
  );
}

function SpinIndicator() {
  return (
    <div style={{
      width: "12px",
      height: "12px",
      border: "1.5px solid var(--border-color)",
      borderTopColor: "var(--accent-primary)",
      borderRadius: "50%",
      animation: "spin 1s linear infinite",
    }} />
  );
}

// memo：流式输出时仅内容变化的气泡重渲染，历史气泡（含 ReactMarkdown 解析结果）整体跳过
const MessageBubble = memo(function MessageBubble({ role, content, images, thinkingContent, thinkingLive, scripts, scriptsFirst, onConfirm, onReject, onInsertCode, onRegenerate, onEdit, stats }: { role: string; content: string; images?: string[]; thinkingContent?: string; /** 流式进行中的实时思考：默认展开 */ thinkingLive?: boolean; scripts?: { command: string; toolCallId: string; status: "pending" | "executed" | "rejected" | "auto"; isDangerous: boolean }[]; /** 独立脚本并入本气泡时置顶（先执行后结论的阅读顺序） */ scriptsFirst?: boolean; onConfirm?: (id: string) => void; onReject?: (id: string) => void; onInsertCode?: (command: string) => void; /** 最后一条回答的重新生成入口（hover 工具条图标） */ onRegenerate?: () => void; /** 用户消息的编辑重发入口（hover 工具条图标） */ onEdit?: () => void; /** 本轮耗时/token 统计徽标 */ stats?: { ms: number; input: number; output: number }; }) {
  const isUser = role === "user";
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Copy failed:", e);
    }
  };

  const scriptsNode = scripts && scripts.length > 0 ? (
    <div style={{ marginTop: scriptsFirst ? 0 : "8px", marginBottom: scriptsFirst ? "8px" : 0 }}>
      <EmbeddedScripts scripts={scripts} onConfirm={onConfirm} onReject={onReject} />
    </div>
  ) : null;

  return (
    <div style={{
      alignSelf: isUser ? "flex-end" : "flex-start",
      maxWidth: isUser ? "85%" : "92%",
      position: "relative",
      ...(isUser ? { width: "fit-content" } : {}),
    }}
    onMouseEnter={(e) => { e.currentTarget.querySelectorAll<HTMLElement>('.msg-copy-btn').forEach((btn) => { btn.style.opacity = '1'; }); }}
    onMouseLeave={(e) => { e.currentTarget.querySelectorAll<HTMLElement>('.msg-copy-btn').forEach((btn) => { btn.style.opacity = '0'; }); }}
    >
      {/* 用户消息操作：hover 浮现在气泡左侧空白区（竖排图标，不遮字、不被裁、与 assistant 图标风格统一） */}
      {onEdit && (
        <div
          className="msg-copy-btn"
          style={{
            position: "absolute",
            top: "50%",
            transform: "translateY(-50%)",
            right: "calc(100% + 6px)",
            display: "flex",
            flexDirection: "column",
            gap: 2,
            opacity: 0,
            transition: "opacity 0.15s",
            zIndex: 3,
          }}
        >
          <button className="msg-side-btn" title="编辑并重发" onClick={onEdit}>
            <Icon name="edit" size={12} />
          </button>
          <button className="msg-side-btn" title="复制" onClick={() => void handleCopy()}>
            {copied ? <Icon name="check" size={12} /> : <Icon name="copy" size={12} />}
          </button>
        </div>
      )}
      <div style={{
        // 用户与助手气泡统一常规边框（纯主题变量，无渐变）
        background: "var(--bg-tertiary)",
        border: "1px solid var(--border-color)",
        borderRadius: "10px",
        padding: "10px 14px",
        fontSize: "13px",
        color: "var(--text-primary)",
        wordBreak: "break-word",
        lineHeight: "1.5",
      }}>
        {/* 用户消息附带的图片缩略图 */}
        {images && images.length > 0 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
            {images.map((src, i) => (
              <img key={i} src={src} alt="" style={{ maxWidth: 180, maxHeight: 130, borderRadius: 6, border: "1px solid var(--border-color)" }} />
            ))}
          </div>
        )}
        {/* 独立脚本并入时置顶（先执行后结论） */}
        {scriptsFirst && scriptsNode}
        {/* Collapsed thinking process for assistant messages（实时思考流式时展开） */}
        {!isUser && thinkingContent && (
          <details open={thinkingLive} style={{
            marginBottom: "6px",
          }}>
            <summary style={{
              cursor: "pointer",
              fontSize: "12px",
              color: "var(--text-muted)",
              userSelect: "none",
              padding: "2px 0",
            }}>
              思考过程
            </summary>
            <div style={{
              marginTop: "6px",
              padding: "8px 10px",
              backgroundColor: "var(--bg-primary)",
              borderRadius: "6px",
              fontSize: "12px",
              color: "var(--text-secondary)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              lineHeight: "1.5",
              maxHeight: "300px",
              overflowY: "auto",
            }}>
              {thinkingContent}
            </div>
          </details>
        )}
        {isUser ? (
          content
        ) : (
          // position:relative 让 重新生成/复制 按钮锚定正文首行，避免与置顶/置底脚本卡自带按钮重叠
          <div className="ai-markdown" style={{ position: "relative" }}>
            {/* 浮动占位：让正文首行文字绕开右上角的重新生成/复制按钮，避免遮挡 */}
            <span aria-hidden style={{ float: "right", width: onRegenerate ? 52 : 28, height: 26 }} />
            {onRegenerate && (
              <button
                className="msg-copy-btn"
                onClick={onRegenerate}
                style={{
                  position: "absolute",
                  top: "4px",
                  right: "28px",
                  width: "20px",
                  height: "20px",
                  borderRadius: "4px",
                  background: "var(--bg-tertiary)",
                  border: "none",
                  color: "var(--text-muted)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: 0,
                  transition: "opacity 0.15s",
                  zIndex: 2,
                  padding: 0,
                }}
                title="重新生成"
              >
                <Icon name="rotateCw" size={12} />
              </button>
            )}
            <button
              className="msg-copy-btn"
              onClick={handleCopy}
              style={{
                position: "absolute",
                top: "4px",
                right: "4px",
                width: "20px",
                height: "20px",
                borderRadius: "4px",
                // 气泡已取消右侧预留位，按钮悬浮时盖在文字上，用气泡底色遮住下方文字
                background: "var(--bg-tertiary)",
                border: "none",
                color: copied ? "var(--accent-success)" : "var(--text-muted)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                opacity: 0,
                transition: "opacity 0.15s",
                zIndex: 2,
                padding: 0,
              }}
              title="复制"
            >
              {copied
                ? <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              }
            </button>
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                pre: (props) => <CodeBlockWithCopy {...props} onInsert={onInsertCode} />,
                // 宽表格包一层横向滚动容器，避免在窄面板里挤爆断字
                table: ({ node: _node, ...tblProps }) => (
                  <div className="ai-table-wrap"><table {...tblProps} /></div>
                ),
              }}
            >{content}</ReactMarkdown>
          </div>
        )}
        {/* Embedded scripts inside the assistant message bubble（默认在文字后） */}
        {!scriptsFirst && scriptsNode}
        {/* 本轮耗时 / token 徽标（provider 未回传 usage 时只显示耗时） */}
        {stats && (stats.ms > 0 || stats.output > 0) && (
          <div className="ai-msg-stats">
            {stats.ms > 0 && <span>{stats.ms < 10000 ? (stats.ms / 1000).toFixed(1) : Math.round(stats.ms / 1000)}s</span>}
            {stats.output > 0 && (
              <span>
                {stats.input > 0 && <>↑{fmtTokens(stats.input)} </>}↓{fmtTokens(stats.output)}
                {/* 吐速=输出÷本轮总耗时（含工具执行，与展示的耗时同口径） */}
                {stats.ms > 0 && <> · {Math.max(1, Math.round(stats.output / (stats.ms / 1000)))} tok/s</>}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/** token 数缩写：1234 → 1.2k */
function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${n}`;
}

function ScriptBubble({
  command,
  toolCallId,
  status,
  isDangerous,
  onConfirm,
  onReject,
}: {
  command: string;
  toolCallId: string;
  status: "pending" | "executed" | "rejected" | "auto";
  isDangerous: boolean;
  onConfirm?: (id: string) => void;
  onReject?: (id: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const isPending = status === "pending";
  const isExecuted = status === "executed";
  const isRejected = status === "rejected";
  const isAuto = status === "auto";
  const disabled = !isPending;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Copy failed:", e);
    }
  };

  const iconBtn = (onClick: () => void, disabled: boolean, title: string, color: string, children: React.ReactNode) => (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        width: "20px",
        height: "20px",
        borderRadius: "4px",
        background: "transparent",
        border: "none",
        color: disabled ? "var(--text-muted)" : color,
        cursor: disabled ? "default" : "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : 1,
        transition: "all 0.15s",
        padding: 0,
      }}
    >
      {children}
    </button>
  );

  const statusColor = isExecuted ? "var(--accent-success)" : isAuto ? "var(--accent-primary)" : isRejected ? "var(--accent-danger)" : "var(--accent-warning)";
  const statusText = isExecuted ? "已执行" : isAuto ? "自动执行" : isRejected ? "已拒绝" : "等待执行";

  return (
    <div style={{
      alignSelf: "flex-start",
      maxWidth: "100%",
      width: "100%",
    }}>
      <div style={{
        backgroundColor: isDangerous ? "var(--bg-tertiary)" : "var(--bg-tertiary)",
        borderRadius: "8px",
        border: isDangerous ? "1px solid var(--accent-danger)" : "1px solid var(--border-color)",
        overflow: "hidden",
      }}>
        {/* Top: danger badge + action icons */}
        <div style={{
          display: "flex",
          alignItems: "center",
          padding: "3px 6px",
          borderBottom: "1px solid var(--border-color)",
          backgroundColor: "var(--bg-secondary)",
        }}>
          {isDangerous && <span style={{ display: "flex", alignItems: "center", gap: "3px", fontSize: "10px", fontWeight: 700, color: "var(--accent-danger)" }}><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>危险</span>}
          <div style={{ display: "flex", gap: "2px", marginLeft: "auto" }}>
          {!isAuto && onConfirm && iconBtn(() => onConfirm(toolCallId), disabled, "执行", "var(--accent-success)",
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          )}
          {!isAuto && onReject && iconBtn(() => onReject(toolCallId), disabled, "拒绝", "var(--accent-danger)",
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          )}
          {iconBtn(() => handleCopy(), false, "复制", "var(--text-secondary)",
            copied
              ? <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent-success)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          )}
        </div>
        </div>
        {/* Middle: script content */}
        <div style={{
          padding: "8px 10px",
          fontFamily: "'Cascadia Mono', 'Consolas', monospace",
          fontSize: "12px",
          color: "var(--text-primary)",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: "200px",
          overflowY: "auto",
        }}>
          {command}
        </div>
        {/* Bottom: status */}
        <div style={{
          padding: "4px 10px",
          fontSize: "11px",
          color: statusColor,
          borderTop: "1px solid var(--border-color)",
          backgroundColor: "var(--bg-secondary)",
          display: "flex",
          alignItems: "center",
          gap: "4px",
        }}>
          <span style={{
            width: "6px",
            height: "6px",
            borderRadius: "50%",
            backgroundColor: statusColor,
            display: "inline-block",
          }} />
          {statusText}
        </div>
      </div>
    </div>
  );
}

// (renderMarkdown replaced by react-markdown)

// --- EmbeddedScripts: each script in its own box, embedded in message bubble ---
function EmbeddedScripts({
  scripts,
  onConfirm,
  onReject,
}: {
  scripts: { command: string; toolCallId: string; status: "pending" | "executed" | "rejected" | "auto"; isDangerous: boolean }[];
  onConfirm?: (id: string) => void;
  onReject?: (id: string) => void;
}) {
  const iconBtn = (onClick: () => void, disabled: boolean, title: string, color: string, children: React.ReactNode) => (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        width: "16px",
        height: "16px",
        borderRadius: "3px",
        background: "transparent",
        border: "none",
        color: disabled ? "var(--text-muted)" : color,
        cursor: disabled ? "default" : "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.3 : 1,
        transition: "all 0.15s",
        padding: 0,
        flexShrink: 0,
      }}
    >
      {children}
    </button>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "6px", width: "100%" }}>
      {scripts.map((s, idx) => {
        const isPending = s.status === "pending";
        const isAuto = s.status === "auto";
        const statusColor = s.status === "executed" ? "var(--accent-success)" : s.status === "auto" ? "var(--accent-primary)" : s.status === "pending" ? "var(--accent-warning)" : "var(--accent-danger)";
        const statusText = s.status === "executed" ? "已执行" : s.status === "auto" ? "自动执行" : s.status === "pending" ? "等待执行" : "已拒绝";

        return (
          <div key={s.toolCallId} style={{
            backgroundColor: s.isDangerous ? "var(--bg-primary)" : "var(--bg-primary)",
            borderRadius: "6px",
            border: s.isDangerous ? "1px solid var(--accent-danger)" : "1px solid var(--border-color)",
            overflow: "hidden",
            width: "100%",
          }}>
            {/* Top bar: script label + action icons */}
            <div style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "2px 6px",
              borderBottom: "1px solid var(--border-color)",
              backgroundColor: "var(--bg-secondary)",
            }}>
              <span style={{ fontSize: "9px", color: s.isDangerous ? "var(--accent-danger)" : "var(--text-muted)", fontWeight: 600, display: "flex", alignItems: "center", gap: "3px" }}>
                {s.isDangerous ? <><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>危险</> : `脚本 ${idx + 1}`}
              </span>
              <div style={{ display: "flex", gap: "2px" }}>
                {!isAuto && onConfirm && iconBtn(
                  () => onConfirm(s.toolCallId), !isPending, "执行", "var(--accent-success)",
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                )}
                {!isAuto && onReject && iconBtn(
                  () => onReject(s.toolCallId), !isPending, "拒绝", "var(--accent-danger)",
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                )}
                {iconBtn(
                  async () => { try { await navigator.clipboard.writeText(s.command); } catch (e) { console.error("Copy failed:", e); } },
                  false, "复制", "var(--text-secondary)",
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                )}
              </div>
            </div>
            {/* Script content */}
            <div style={{
              padding: "4px 8px",
              fontFamily: "'Cascadia Mono', 'Consolas', monospace",
              fontSize: "11px",
              color: "var(--text-primary)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}>
              {s.command}
            </div>
            {/* Bottom-left: status */}
            <div style={{
              padding: "2px 6px",
              fontSize: "9px",
              color: statusColor,
              borderTop: "1px solid var(--border-color)",
              backgroundColor: "var(--bg-secondary)",
              display: "flex",
              alignItems: "center",
              gap: "3px",
              justifyContent: "flex-start",
            }}>
              <span style={{
                width: "5px", height: "5px", borderRadius: "50%",
                backgroundColor: statusColor, display: "inline-block",
              }} />
              {statusText}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 递归提取 React 节点纯文本（代码块复制/插入用） */
function extractNodeText(node: React.ReactNode): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (typeof node === "object" && "props" in node) {
    return extractNodeText((node as React.ReactElement).props.children);
  }
  return String(node ?? "");
}

function CodeBlockWithCopy({ children, onInsert, ...props }: React.HTMLAttributes<HTMLPreElement> & { onInsert?: (command: string) => void }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(extractNodeText(children));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Copy failed:", e);
    }
  };

  // 从 react-markdown 的 children 里提取 ```lang 语言标识，用于头部标签
  const firstChild = (Array.isArray(children) ? children[0] : children) as React.ReactElement | null;
  const lang = /language-([\w-]+)/.exec(String(firstChild?.props?.className ?? ""))?.[1];

  return (
    <div className="ai-code-block">
      {/* 顶部工具栏：左语言标签，右插入命令栏 + 复制按钮 */}
      <div className="ai-code-head">
        <span className="ai-code-lang">{lang ?? "text"}</span>
        <div style={{ display: "flex", gap: "2px" }}>
          {onInsert && (
            <button className="ai-code-copy" onClick={() => onInsert(extractNodeText(children).trim())} title="填入命令栏（可编辑后回车执行）" style={{ color: "var(--accent-success)" }}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
            </button>
          )}
          <button className="ai-code-copy" onClick={handleCopy} title="复制代码" style={{ color: copied ? "var(--accent-success)" : "var(--text-secondary)" }}>
            {copied
              ? <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            }
          </button>
        </div>
      </div>
      <pre {...props} style={{ ...props.style, margin: 0, background: "transparent", borderRadius: 0 }}>{children}</pre>
    </div>
  );
}
