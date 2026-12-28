import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import ConfirmDialog from "../Common/ConfirmDialog";
import EmptyState from "../Common/EmptyState";
import { Icon } from "../Common/icons";

interface GroupManagerProps {
  groups: string[];
  onClose: () => void;
  onGroupCreated?: (name: string) => void;
}

export default function GroupManager({ groups, onClose, onGroupCreated }: GroupManagerProps) {
  const { sessions, saveSession } = useAppStore();
  const [newGroup, setNewGroup] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [toast, setToast] = useState("");
  // 删除分组二次确认状态：Tauri 中 window.confirm 不会弹窗，改用自定义 ConfirmDialog
  const [deleteConfirm, setDeleteConfirm] = useState<{ group: string; count: number } | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2000);
  };

  const handleCreate = async () => {
    const name = newGroup.trim();
    if (!name) return;
    if (groups.includes(name)) {
      showToast(`分组 "${name}" 已存在`);
      return;
    }
    onGroupCreated?.(name);
    showToast(`分组 "${name}" 已创建（在连接编辑中选择使用）`);
    setNewGroup("");
  };

  const handleRename = async (oldName: string) => {
    const newName = renameValue.trim();
    if (!newName || newName === oldName) {
      setRenaming(null);
      return;
    }
    if (groups.includes(newName)) {
      showToast(`分组 "${newName}" 已存在`);
      return;
    }
    for (const s of sessions) {
      if (s.group === oldName) {
        await saveSession({ ...s, group: newName });
      }
    }
    setRenaming(null);
    showToast(`已重命名为 "${newName}"`);
  };

  const handleDelete = (group: string) => {
    const count = sessions.filter(s => s.group === group).length;
    // 删除前弹窗确认（含连接数提示），防止误删
    setDeleteConfirm({ group, count });
  };

  const confirmDeleteAction = async () => {
    if (!deleteConfirm) return;
    const group = deleteConfirm.group;
    for (const s of sessions) {
      if (s.group === group) {
        await saveSession({ ...s, group: "" });
      }
    }
    setDeleteConfirm(null);
    showToast(`分组 "${group}" 已删除`);
  };

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div className="dialog-content" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-header">
          <h2>管理分组</h2>
          <button className="btn-icon" onClick={onClose} title="关闭"><Icon name="x" size={14} /></button>
        </div>
        <div className="dialog-body">
          {/* Create new group */}
          <div className="form-row">
            <label>新建分组</label>
            <div className="group-field-row">
              <input
                type="text"
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") handleCreate(); }}
                placeholder="输入分组名称"
              />
              <button className="browse-btn" type="button" onClick={handleCreate}>添加</button>
            </div>
          </div>

          {/* Group list */}
          {groups.length === 0 ? (
            <EmptyState compact icon="folder" title="暂无分组" hint="添加分组后可将连接归类管理" />
          ) : (
            <div className="gm-list">
              {groups.map(g => {
                const count = sessions.filter(s => s.group === g).length;
                return (
                  <div key={g} className="gm-item">
                    {renaming === g ? (
                      <div className="group-field-row" style={{ flex: 1 }}>
                        <input
                          type="text"
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") handleRename(g); if (e.key === "Escape") setRenaming(null); }}
                          autoFocus
                        />
                        <button className="browse-btn" onClick={() => handleRename(g)}>确定</button>
                        <button className="browse-btn" onClick={() => setRenaming(null)}>取消</button>
                      </div>
                    ) : (
                      <>
                        <div className="gm-item-name">
                          <span className="gm-item-text">{g}</span>
                          <span className="gm-item-count">{count} 个连接</span>
                        </div>
                        <div className="gm-item-actions">
                          <button className="gm-btn" title="重命名" onClick={() => { setRenaming(g); setRenameValue(g); }}><Icon name="edit" size={12} /></button>
                          <button className="gm-btn gm-btn-danger" title="删除" onClick={() => handleDelete(g)}><Icon name="x" size={12} /></button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {toast && <div className="gm-toast">{toast}</div>}
        </div>
      </div>

      {/* 删除分组二次确认弹窗 */}
      {deleteConfirm && (
        <ConfirmDialog
          title="删除分组"
          message={`确定要删除分组 "${deleteConfirm.group}" 吗？`}
          detail={deleteConfirm.count > 0 ? `该分组中有 ${deleteConfirm.count} 个连接，删除后这些连接将变为无分组状态。` : undefined}
          confirmLabel="删除"
          onConfirm={confirmDeleteAction}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}
    </div>
  );
}
