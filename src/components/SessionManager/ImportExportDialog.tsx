import { useMemo, useState } from "react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "../../store/appStore";
import type { ImportParsedFile, Session } from "../../types";
import { Icon } from "../Common/icons";

interface ImportExportDialogProps {
  /** 初始打开的页签：导出 / 导入 */
  initialTab?: "export" | "import";
  onClose: () => void;
}

/** 格式显示名映射 */
const FORMAT_LABELS: Record<string, string> = {
  dshell: "Dshell",
  "ssh-config": "OpenSSH config",
  xshell: "Xshell",
  securecrt: "SecureCRT",
};

export default function ImportExportDialog({
  initialTab = "export",
  onClose,
}: ImportExportDialogProps) {
  const {
    sessions,
    exportSessionsV2,
    parseImportPaths,
    importSessionsParsed,
  } = useAppStore();

  const [tab, setTab] = useState<"export" | "import">(initialTab);

  // --- 导出状态 ---
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(sessions.map((s) => s.id)),
  );
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState("");

  // --- 导入状态 ---
  const [parsedFiles, setParsedFiles] = useState<ImportParsedFile[] | null>(null);
  const [checkedIdx, setCheckedIdx] = useState<Set<number>>(new Set());
  const [conflict, setConflict] = useState<"skip" | "rename" | "overwrite">("skip");
  const [groupPrefix, setGroupPrefix] = useState("");
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);

  // 导入预览：所有解析出的会话展平（带来源索引）
  const flatSessions = useMemo(() => {
    if (!parsedFiles) return [];
    const out: { session: Session; file: ImportParsedFile }[] = [];
    for (const f of parsedFiles) {
      for (const s of f.sessions) {
        out.push({ session: s, file: f });
      }
    }
    return out;
  }, [parsedFiles]);

  // 冲突检测：host+port+user+kind 与现有会话相同则标记
  const conflictKeys = useMemo(
    () =>
      new Set(
        sessions.map((s) => `${s.host}|${s.port}|${s.user}|${s.kind}`),
      ),
    [sessions],
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === sessions.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(sessions.map((s) => s.id)));
    }
  };

  const handleExport = async () => {
    if (selectedIds.size === 0) {
      setMessage("请至少选择一个要导出的连接");
      return;
    }
    setExporting(true);
    setMessage("");
    try {
      const path = await exportSessionsV2([...selectedIds], includeSecrets);
      setMessage(`已导出 ${selectedIds.size} 个连接到: ${path}`);
    } catch (e) {
      setMessage(`导出失败: ${e}`);
    } finally {
      setExporting(false);
    }
  };

  /** 选择文件（多选）或文件夹后解析 */
  const handlePick = async (directory: boolean) => {
    const picked = await dialogOpen({
      multiple: !directory,
      directory,
      title: directory ? "选择导入文件夹" : "选择导入文件",
      filters: directory
        ? undefined
        : [
            {
              name: "连接配置文件",
              extensions: ["json", "xsh", "ini", "conf", "cfg"],
            },
          ],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    setParsing(true);
    setMessage("");
    try {
      const files = await parseImportPaths(paths);
      setParsedFiles(files);
      // 默认勾选全部解析成功的会话
      let count = 0;
      for (const f of files) count += f.sessions.length;
      setCheckedIdx(new Set(Array.from({ length: count }, (_, i) => i)));
    } catch (e) {
      setMessage(`解析失败: ${e}`);
    } finally {
      setParsing(false);
    }
  };

  const toggleCheck = (idx: number) => {
    setCheckedIdx((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const toggleCheckAll = () => {
    if (checkedIdx.size === flatSessions.length) {
      setCheckedIdx(new Set());
    } else {
      setCheckedIdx(new Set(flatSessions.map((_, i) => i)));
    }
  };

  const handleImport = async () => {
    if (checkedIdx.size === 0) {
      setMessage("请至少勾选一个要导入的连接");
      return;
    }
    setImporting(true);
    setMessage("");
    try {
      const picked = flatSessions
        .filter((_, i) => checkedIdx.has(i))
        .map((x) => x.session);
      const result = await importSessionsParsed(picked, conflict, groupPrefix.trim());
      const parts: string[] = [];
      if (result.added) parts.push(`新增 ${result.added}`);
      if (result.replaced) parts.push(`覆盖 ${result.replaced}`);
      if (result.renamed) parts.push(`重命名 ${result.renamed}`);
      if (result.skipped) parts.push(`跳过 ${result.skipped}`);
      setMessage(`导入完成：${parts.join("，") || "无变更"}`);
      setParsedFiles(null);
      setCheckedIdx(new Set());
    } catch (e) {
      setMessage(`导入失败: ${e}`);
    } finally {
      setImporting(false);
    }
  };

  const kindLabel = (k: string) =>
    ({ ssh: "SSH", sftp: "SFTP", telnet: "Telnet", serial: "串口" })[k] ?? k;

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        className="dialog-content ie-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ie-header">
          <h2>连接导入 / 导出</h2>
          <button className="ie-close" onClick={onClose} title="关闭"><Icon name="x" size={14} /></button>
        </div>

        <div className="ie-tabs">
          <button
            className={`ie-tab-btn ${tab === "export" ? "active" : ""}`}
            onClick={() => setTab("export")}
          >
            导出
          </button>
          <button
            className={`ie-tab-btn ${tab === "import" ? "active" : ""}`}
            onClick={() => setTab("import")}
          >
            导入
          </button>
        </div>

        {tab === "export" && (
          <div className="ie-body">
            <div className="ie-toolbar">
              <label className="ie-check">
                <input
                  type="checkbox"
                  checked={selectedIds.size === sessions.length && sessions.length > 0}
                  onChange={toggleSelectAll}
                />
                全选（{selectedIds.size}/{sessions.length}）
              </label>
              <label className="ie-check ie-secrets">
                <input
                  type="checkbox"
                  checked={includeSecrets}
                  onChange={(e) => setIncludeSecrets(e.target.checked)}
                />
                包含密码
              </label>
              {includeSecrets && (
                <span className="ie-warning">
                  导出文件将包含明文密码，请妥善保管
                </span>
              )}
            </div>
            <div className="ie-list">
              {sessions.length === 0 && (
                <div className="ie-empty">暂无可导出的连接</div>
              )}
              {sessions.map((s) => (
                <label key={s.id} className="ie-row">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(s.id)}
                    onChange={() => toggleSelect(s.id)}
                  />
                  <span className="ie-row-name" title={s.name}>{s.name || s.host}</span>
                  <span className="ie-row-host">{s.user}@{s.host}:{s.port}</span>
                  <span className="ie-row-kind">{kindLabel(s.kind)}</span>
                  {s.group && <span className="ie-row-group">{s.group}</span>}
                </label>
              ))}
            </div>
            <div className="dialog-footer">
              <button className="btn-secondary" onClick={onClose}>
                关闭
              </button>
              <button
                className="btn-primary"
                onClick={handleExport}
                disabled={exporting || sessions.length === 0}
              >
                {exporting ? "导出中..." : `导出 ${selectedIds.size} 个连接`}
              </button>
            </div>
          </div>
        )}

        {tab === "import" && (
          <div className="ie-body">
            <div className="ie-import-hint">
              支持 Dshell 导出文件、OpenSSH config、Xshell (.xsh)、SecureCRT (.ini)；
              选择文件夹时将递归导入并保留目录结构为分组。
            </div>
            <div className="ie-toolbar">
              <button className="btn-secondary" onClick={() => handlePick(false)} disabled={parsing}>
                选择文件...
              </button>
              <button className="btn-secondary" onClick={() => handlePick(true)} disabled={parsing}>
                选择文件夹...
              </button>
              {parsing && <span className="ie-status">解析中...</span>}
            </div>

            {parsedFiles && (
              <>
                <div className="ie-file-summary">
                  {parsedFiles.map((f) => (
                    <div key={f.path} className={`ie-file-item ${f.error ? "ie-file-error" : ""}`}>
                      <span className="ie-file-format">
                        {f.error ? "错误" : FORMAT_LABELS[f.format] ?? f.format}
                      </span>
                      <span className="ie-file-path" title={f.path}>
                        {f.path.split(/[\\/]/).pop()}
                      </span>
                      <span className="ie-file-count">
                        {f.error ? f.error : `${f.sessions.length} 个连接`}
                      </span>
                    </div>
                  ))}
                </div>

                {flatSessions.length > 0 && (
                  <>
                    <div className="ie-toolbar ie-import-opts">
                      <label className="ie-check">
                        <input
                          type="checkbox"
                          checked={checkedIdx.size === flatSessions.length}
                          onChange={toggleCheckAll}
                        />
                        全选（{checkedIdx.size}/{flatSessions.length}）
                      </label>
                      <label className="ie-field">
                        冲突处理：
                        <select
                          value={conflict}
                          onChange={(e) => setConflict(e.target.value as typeof conflict)}
                        >
                          <option value="skip">跳过已存在</option>
                          <option value="rename">重命名导入</option>
                          <option value="overwrite">覆盖已存在</option>
                        </select>
                      </label>
                      <label className="ie-field">
                        分组前缀：
                        <input
                          type="text"
                          value={groupPrefix}
                          placeholder="如：导入"
                          onChange={(e) => setGroupPrefix(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className="ie-list ie-preview-list">
                      {flatSessions.map(({ session: s, file }, i) => {
                        const isConflict = conflictKeys.has(
                          `${s.host}|${s.port}|${s.user}|${s.kind}`,
                        );
                        return (
                          <label key={`${file.path}-${i}`} className="ie-row">
                            <input
                              type="checkbox"
                              checked={checkedIdx.has(i)}
                              onChange={() => toggleCheck(i)}
                            />
                            <span className="ie-row-name" title={s.name}>{s.name || s.host}</span>
                            <span className="ie-row-host">{s.user}@{s.host}:{s.port}</span>
                            <span className="ie-row-kind">{kindLabel(s.kind)}</span>
                            {(s.group || groupPrefix) && (
                              <span className="ie-row-group">
                                {groupPrefix ? `${groupPrefix}/` : ""}
                                {s.group}
                              </span>
                            )}
                            {isConflict && <span className="ie-conflict-badge">已存在</span>}
                            {s.auth === "key" && s.private_key_path && (
                              <span className="ie-key-badge">密钥</span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            <div className="dialog-footer">
              <button className="btn-secondary" onClick={onClose}>
                关闭
              </button>
              <button
                className="btn-primary"
                onClick={handleImport}
                disabled={importing || checkedIdx.size === 0}
              >
                {importing
                  ? "导入中..."
                  : `导入 ${checkedIdx.size} 个连接`}
              </button>
            </div>
          </div>
        )}

        {message && (
          <div className={`ie-message ${message.includes("失败") || message.includes("请") ? "ie-message-error" : ""}`}>
            {message}
          </div>
        )}
      </div>
    </div>
  );
}
