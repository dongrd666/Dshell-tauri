import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import ConfirmDialog from "./ConfirmDialog";

interface PendingMcpConfirm {
  id: string;
  target: string;
  command: string;
}

/**
 * MCP 危险命令的界面确认降级弹窗：
 * 客户端（如 Trae）不支持 elicitation 时，MCP 服务端 emit 本事件，
 * 由用户在这里批准/拒绝；点遮罩或 Esc 视为拒绝（fail-closed），
 * 后端 120s 无回执自动拒绝。
 */
export default function McpConfirmDialog() {
  const [queue, setQueue] = useState<PendingMcpConfirm[]>([]);

  useEffect(() => {
    const un = listen<PendingMcpConfirm>("mcp-danger-confirm", (e) => {
      setQueue((q) => [...q, e.payload]);
    });
    // 后端 120s 超时后通知：关掉残留弹窗，保持前后端状态一致
    const unExpired = listen<{ id: string }>("mcp-danger-confirm-expired", (e) => {
      setQueue((q) => q.filter((x) => x.id !== e.payload.id));
    });
    return () => {
      void un.then((fn) => fn());
      void unExpired.then((fn) => fn());
    };
  }, []);

  const cur = queue[0];
  const respond = (approved: boolean) => {
    if (!cur) return;
    void invoke("respond_mcp_confirm", { id: cur.id, approved }).catch((e) =>
      console.error("MCP 确认回执失败:", e)
    );
    setQueue((q) => q.slice(1));
  };

  if (!cur) return null;
  return (
    <ConfirmDialog
      title="MCP 危险命令确认"
      message={`外部 AI Agent 请求在 ${cur.target} 上执行以下命令：`}
      detail={`${cur.command}\n\n2 分钟内未处理将自动拒绝。`}
      confirmLabel="允许执行"
      cancelLabel="拒绝"
      onConfirm={() => respond(true)}
      onCancel={() => respond(false)}
    />
  );
}
