import { Icon, type IconName } from "./icons";

interface EmptyStateProps {
  /** icons.tsx 中的图标名，默认 info */
  icon?: IconName;
  /** 主文案 */
  title: string;
  /** 次要提示（可选） */
  hint?: string;
  /** 紧凑模式：用于树节点/表格单元格等小面积场景 */
  compact?: boolean;
  /** 额外操作区（按钮等，可选） */
  children?: React.ReactNode;
}

/**
 * 统一空状态组件：图标 + 主文案 + 可选提示/操作。
 * 取代散落在各面板的纯文本"暂无/为空"提示，保持品牌一致的视觉。
 */
export default function EmptyState({ icon = "info", title, hint, compact = false, children }: EmptyStateProps) {
  return (
    <div className={`empty-state ${compact ? "empty-state-compact" : ""}`}>
      <span className="empty-state-icon">
        <Icon name={icon} size={compact ? 16 : 26} />
      </span>
      <div className="empty-state-title">{title}</div>
      {hint && <div className="empty-state-hint">{hint}</div>}
      {children && <div className="empty-state-action">{children}</div>}
    </div>
  );
}
