import { useMemo, useState, useRef, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import type { QueryResult } from "../../types";
import EmptyState from "../Common/EmptyState";

async function copyToClipboard(text: string) {
  try { await invoke("plugin:clipboard-manager|write_text", { text }); } catch {
    try { await navigator.clipboard?.writeText(text); } catch { /* ignore */ }
  }
}

interface DbResultTableProps {
result: QueryResult;
columnComments?: Record<string, string>;
columnTypes?: Record<string, string>;
sortColumn?: string;
  sortDirection?: "asc" | "desc";
  onSort?: (columnName: string) => void;
  onFilter?: (columnName: string, value: string) => void;
  querySql?: string;
  serverPagination?: boolean;
  currentPage?: number;
  hasNextPage?: boolean;
  onPrevPage?: () => void;
  onNextPage?: () => void;
}

const PAGE_SIZES = [50, 100, 200, 500];

// --- Icons ---
const SortAscIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 4l8 10H4z"/></svg>;
const SortDescIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 20l-8-10h16z"/></svg>;
const SortIdleIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.5"><path d="M8 9l4-4 4 4"/><path d="M8 15l4 4 4-4"/></svg>;
const FilterIcon = ({ active }: { active: boolean }) => <svg width="10" height="10" viewBox="0 0 24 24" fill={active ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>;
const ExportIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>;
const ChevronUpIcon = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="18 15 12 9 6 15"/></svg>;
const PrevIcon = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>;
const NextIcon = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="9 18 15 12 9 6"/></svg>;

export function DbResultTable({ result, columnComments, columnTypes, sortColumn, sortDirection, onSort, onFilter, querySql, serverPagination, currentPage, hasNextPage, onPrevPage, onNextPage }: DbResultTableProps) {
  const [clientPage, setClientPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  const [copiedCell, setCopiedCell] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [filterCol, setFilterCol] = useState<string | null>(null);
  const [filterValues, setFilterValues] = useState<Record<string, string>>({});
const [showExport, setShowExport] = useState(false);
const exportRef = useRef<HTMLDivElement>(null);
const [exportToast, setExportToast] = useState<string>("");
const [textViewer, setTextViewer] = useState<{ col: string; value: string } | null>(null);

  // Reset page when result changes
  useEffect(() => { setClientPage(0); }, [result]);

  // Close export popup on outside click
  useEffect(() => {
    if (!showExport) return;
    const handler = (e: MouseEvent) => {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setShowExport(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showExport]);

  // Client-side sort for display (when onSort is not provided, do local sort)
  const [localSortCol, setLocalSortCol] = useState<number | null>(null);
  const [localSortAsc, setLocalSortAsc] = useState(true);

  const processedRows = useMemo(() => {
    let rows = result.rows;
    if (!onSort && localSortCol !== null) {
      const col = localSortCol; const asc = localSortAsc;
      rows = [...rows].sort((a, b) => {
        const va = a[col] ?? ""; const vb = b[col] ?? "";
        const na = parseFloat(va); const nb = parseFloat(vb);
        if (!isNaN(na) && !isNaN(nb)) return asc ? na - nb : nb - na;
        return asc ? va.localeCompare(vb) : vb.localeCompare(va);
      });
    }
    return rows;
  }, [result.rows, localSortCol, localSortAsc, onSort]);

  // Server-side pagination: no client sort/page logic
  const displayRows = serverPagination ? result.rows : processedRows.slice(clientPage * pageSize, (clientPage + 1) * pageSize);
  const clientTotalPages = serverPagination ? 1 : Math.ceil(processedRows.length / pageSize);
  const clientCurrentPage = Math.min(clientPage, Math.max(0, clientTotalPages - 1));

  // 检测纯数字列：所有非空非NULL值均可解析为数字时右对齐显示
  const numericCols = useMemo(() => {
    const isNum = result.columns.map(() => true);
    const hasVal = result.columns.map(() => false);
    for (const row of result.rows) {
      row.forEach((v, i) => {
        if (v !== null && v !== "" && v !== "NULL") {
          hasVal[i] = true;
          if (isNaN(Number(v))) isNum[i] = false;
        }
      });
    }
    return result.columns.map((_, i) => hasVal[i] && isNum[i]);
  }, [result]);

  const handleHeaderSort = (colIndex: number, colName: string) => {
    if (onSort) { onSort(colName); }
    else {
      if (localSortCol === colIndex) setLocalSortAsc(!localSortAsc);
      else { setLocalSortCol(colIndex); setLocalSortAsc(true); }
      setClientPage(0);
    }
  };

  const handleCopyCell = (rowIdx: number, colIdx: number, value: string) => {
    copyToClipboard(value);
    const cellKey = `${rowIdx}-${colIdx}`;
    setCopiedCell(cellKey);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedCell(null), 1200);
  };

const exportCsv = async () => {
setShowExport(false);
const escapeCsv = (s: string) => (s.includes(",") || s.includes('"') || s.includes("\n")) ? '"' + s.replace(/"/g, '""') + '"' : s;
const lines = [result.columns.map(escapeCsv).join(",")];
for (const row of processedRows) lines.push(row.map(c => escapeCsv(c ?? "")).join(","));
try { const path = await save({ filters: [{ name: "CSV", extensions: ["csv"] }], defaultPath: "query_result.csv" }); if (path) { await writeTextFile(path, lines.join("\n")); setExportToast("CSV 导出成功"); setTimeout(() => setExportToast(""), 2500); } } catch { /* */ }
};

const exportJson = async () => {
setShowExport(false);
const jsonArr = processedRows.map(row => { const obj: Record<string, string> = {}; result.columns.forEach((col, i) => { obj[col] = row[i] ?? ""; }); return obj; });
try { const path = await save({ filters: [{ name: "JSON", extensions: ["json"] }], defaultPath: "query_result.json" }); if (path) { await writeTextFile(path, JSON.stringify(jsonArr, null, 2)); setExportToast("JSON 导出成功"); setTimeout(() => setExportToast(""), 2500); } } catch { /* */ }
};

  if (result.columns.length === 0) return null;

  return (
    <div className="db-result-container">
      {result.rows.length === 0 ? (
        <EmptyState compact icon="overview" title="结果为空" hint="该查询没有返回任何行" />
      ) : (
        <>
          <div className="db-table-scroll">
            <div className="db-table-wrapper">
              <table className="db-result-table">
                <thead>
                  <tr>
                    <th className="db-row-num">#</th>
                    {result.columns.map((col, i) => {
                      const isSorted = sortColumn?.toLowerCase() === col.toLowerCase();
                      const isAsc = isSorted && sortDirection === "asc";
                      const isDesc = isSorted && sortDirection === "desc";
                      const hasFilter = !!filterValues[col];
                      return (
                        <th key={i} className={`db-col-header ${numericCols[i] ? "numeric" : ""} ${isSorted ? (isAsc ? "sort-asc" : "sort-desc") : ""}`}>
                          <div className="db-col-header-content">
                            {/* Left column: field name / type / comment */}
                            <div className="db-col-header-info">
                              <span className="db-col-header-name" onClick={() => handleHeaderSort(i, col)}>
                                {col}
                              </span>
                              {columnTypes?.[col] && <span className="db-col-type-line" title={columnTypes[col]}>{columnTypes[col]}</span>}
                              {columnComments?.[col] && <span className="db-col-comment-line" title={columnComments[col]}>{columnComments[col]}</span>}
                            </div>
                            {/* Right column: sort indicator + filter */}
                            <div className="db-col-header-actions">
                              <span className={`db-col-sort-btn ${isSorted ? "active" : ""}`} onClick={() => handleHeaderSort(i, col)} title="排序">
                                {isAsc ? <SortAscIcon /> : isDesc ? <SortDescIcon /> : <SortIdleIcon />}
                              </span>
                              <span className={`db-col-filter-btn ${hasFilter ? "active" : ""}`} onClick={(e) => { e.stopPropagation(); setFilterCol(filterCol === col ? null : col); }} title="筛选">
                                <FilterIcon active={hasFilter} />
                              </span>
                            </div>
                          </div>
                          {onFilter && filterCol === col && (
                            <div className="db-col-filter-popover" onClick={e => e.stopPropagation()}>
                              <input
                                type="text"
                                autoFocus
                                value={filterValues[col] ?? ""}
                                onChange={e => { const v = e.target.value; setFilterValues(prev => ({ ...prev, [col]: v })); onFilter(col, v); }}
                                onKeyDown={e => { if (e.key === "Enter") setFilterCol(null); if (e.key === "Escape") setFilterCol(null); }}
                                placeholder={`${col} 筛选...`}
                              />
                            </div>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {displayRows.map((row, ri) => {
                    const absIdx = (serverPagination ? (currentPage ?? 0) * 100 : clientCurrentPage * pageSize) + ri;
                    return (
                      <tr key={absIdx}>
                        <td className="db-row-num">{absIdx + 1}</td>
                        {result.columns.map((_, ci) => {
                          const cellKey = `${absIdx}-${ci}`;
                          const isNull = row[ci] === "NULL"; // NULL 与空串区分显示
                          const cellValue = isNull ? "" : (row[ci] ?? "");
                          const isLongText = cellValue.length > 50 || cellValue.includes("\n");
                          return (
                            <td key={ci} className={`db-result-cell ${numericCols[ci] ? "numeric" : ""}`} title={`${isNull ? "NULL" : cellValue} — 点击复制`} onClick={() => handleCopyCell(absIdx, ci, String(cellValue))}>
                              {isNull ? (
                                <span className="db-cell-null">NULL</span>
                              ) : isLongText ? (
                                <>
                                  <span className="db-cell-text-preview">{cellValue.slice(0, 50).replace(/\n/g, " ↵ ")}{cellValue.length > 50 ? "..." : ""}</span>
                                  <span
                                    className="db-cell-view-btn"
                                    title="点击查看完整内容"
                                    onClick={(e) => { e.stopPropagation(); setTextViewer({ col: result.columns[ci], value: String(cellValue) }); }}
                                  >
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>
                                  </span>
                                </>
                              ) : (
                                cellValue
                              )}
                              {copiedCell === cellKey && <span className="db-cell-copied-flash">已复制</span>}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Bottom bar: SQL (left) + pagination (center) + export (right) */}
          <div className="db-result-bottom-bar">
            <div className="db-result-sql" title={querySql}>{querySql}</div>
            <div className="db-result-bottom-right">
              {/* 行数/耗时徽章：serverPagination 时显示本页行数 */}
              {(result.rows.length > 0 || result.time_ms > 0) && (
                <span className="db-result-meta">
                  {result.rows.length > 0 && (<>{serverPagination ? "本页 " : ""}<b>{result.rows.length}</b> 行</>)}
                  {result.time_ms > 0 && <> · <b>{result.time_ms}</b>ms</>}
                </span>
              )}
              {serverPagination ? (
                <div className="db-pagination-inline">
                  <button className="db-page-btn" onClick={() => onPrevPage?.()} disabled={(currentPage ?? 0) === 0}><PrevIcon /></button>
                  <span className="db-page-info">第 {(currentPage ?? 0) + 1} 页</span>
                  <button className="db-page-btn" onClick={() => onNextPage?.()} disabled={!hasNextPage}><NextIcon /></button>
                </div>
              ) : clientTotalPages > 1 ? (
                <div className="db-pagination-inline">
                  <select className="db-page-size" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setClientPage(0); }}>
                    {PAGE_SIZES.map(s => <option key={s} value={s}>{s}/页</option>)}
                  </select>
                  <button className="db-page-btn" onClick={() => setClientPage(p => Math.max(0, p - 1))} disabled={clientCurrentPage === 0}><PrevIcon /></button>
                  <span className="db-page-info">{clientCurrentPage + 1} / {clientTotalPages}</span>
                  <button className="db-page-btn" onClick={() => setClientPage(p => Math.min(clientTotalPages - 1, p + 1))} disabled={clientCurrentPage >= clientTotalPages - 1}><NextIcon /></button>
                </div>
              ) : null}
              <div className="db-export-wrapper" ref={exportRef}>
                <button className="db-export-trigger" onClick={() => setShowExport(!showExport)} title="导出">
                  <ExportIcon />
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="6 9 12 15 18 9"/></svg>
                </button>
                {showExport && (
                  <div className="db-export-popup">
                    <button className="db-export-option" onClick={exportCsv}>导出 CSV</button>
                    <button className="db-export-option" onClick={exportJson}>导出 JSON</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Export success toast */}
      {exportToast && (
        <div style={{
          position: "absolute", bottom: 50, right: 16, zIndex: 50,
          background: "var(--accent-success)", color: "#fff",
          padding: "8px 16px", borderRadius: 6, fontSize: 12, fontWeight: 600,
          boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
          display: "flex", alignItems: "center", gap: 6,
        }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>
          {exportToast}
        </div>
      )}

      {/* Text content viewer dialog */}
      {textViewer && (
        <div className="db-ddl-modal-overlay" onClick={() => setTextViewer(null)}>
          <div className="db-ddl-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: "600px", maxHeight: "80vh" }}>
            <div className="db-ddl-modal-header" style={{ background: "var(--bg-secondary)" }}>
              <span>{textViewer.col}</span>
              <button className="db-tb-icon-btn" onClick={() => setTextViewer(null)}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
            </div>
            <div className="db-ddl-modal-body" style={{ padding: "12px 16px" }}>
              <pre style={{ margin: 0, fontSize: 12, fontFamily: "monospace", color: "var(--text-primary)", whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: "55vh", overflow: "auto", lineHeight: 1.6 }}>{textViewer.value}</pre>
            </div>
            <div style={{ padding: "8px 16px", borderTop: "1px solid var(--border-color)", display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="db-tb-ddl-btn" onClick={() => { copyToClipboard(textViewer.value); setTextViewer(null); }} style={{ background: "var(--accent-primary)", color: "#fff", borderColor: "var(--accent-primary)" }}>复制并关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
