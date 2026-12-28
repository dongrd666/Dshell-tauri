import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile } from "@tauri-apps/plugin-fs";
import type { QueryResult } from "../../types";
import { DbResultTable } from "./DbResultTable";
import { SqlEditor } from "./SqlEditor";
import EmptyState from "../Common/EmptyState";


// --- SQL formatter ---
function formatSql(sql: string): string {
  const keywords = ["SELECT", "FROM", "WHERE", "AND", "OR", "LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "OUTER JOIN", "JOIN", "ON", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "CREATE TABLE", "ALTER TABLE", "DROP TABLE", "AS", "UNION", "UNION ALL", "WITH", "RETURNING"];
  let formatted = sql.replace(/\s+/g, " ").trim();
  for (const kw of keywords) { const re = new RegExp(`\\b${kw}\\b`, "gi"); formatted = formatted.replace(re, kw); }
  const majorKws = ["FROM", "WHERE", "AND", "OR", "LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "JOIN", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "UNION", "UNION ALL", "VALUES", "RETURNING", "SET"];
  for (const kw of majorKws) { const re = new RegExp(`\\s+${kw}\\b`, "g"); formatted = formatted.replace(re, `\n${kw}`); }
  formatted = formatted.replace(/\nON\b/g, "\n  ON");
  if (!formatted.endsWith(";")) formatted += ";";
  return formatted;
}

// --- DDL formatter (for CREATE TABLE / COMMENT statements) ---
function formatDdl(sql: string): string {
  return sql
    // Split multiple statements (separated by semicolons)
    .split(/;\s*(?=COMMENT|CREATE|ALTER|DROP)/i)
    .map(stmt => {
      let s = stmt.trim();
      if (!s.endsWith(";")) s += ";";
      // Format CREATE TABLE: put each column on its own line
      if (/CREATE TABLE/i.test(s)) {
        // Find the opening paren and split columns by comma
        const match = s.match(/^(CREATE TABLE\s+\S+\s*)\(([\s\S]*)\)\s*;$/i);
        if (match) {
          const header = match[1] + "(";
          const body = match[2];
          const trailing = ");";
          // Split by comma, but not inside parens (e.g. numeric(10,2))
          const parts: string[] = [];
          let depth = 0; let current = "";
          for (const ch of body) {
            if (ch === "(") depth++;
            if (ch === ")") depth--;
            if (ch === "," && depth === 0) { parts.push(current.trim()); current = ""; }
            else current += ch;
          }
          if (current.trim()) parts.push(current.trim());
          const cols = parts.map(p => "  " + p).join(",\n");
          s = header + "\n" + cols + "\n" + trailing;
        }
      }
      return s;
    })
    .join("\n\n");
}

// --- Types ---
interface TableColumn { name: string; type: string; nullable: string; key?: string; default?: string; comment?: string; }
interface TableNode { name: string; comment?: string; columns: TableColumn[] | null; }
interface SeqNode { name: string; }
interface SchemaNode { name: string; tables: TableNode[] | null; sequences: SeqNode[] | null; }
interface DatabaseNode { name: string; tables: TableNode[] | null; schemas: SchemaNode[] | null; }

interface TabItem {
  id: string;
  type: "table" | "query";
  title: string;
  dbName?: string;
  schemaName?: string | null;
  tableName?: string;
  whereClause?: string;
  orderBy?: string;
  lastQuery?: string;
  tablePage?: number;
  tablePageSize?: number;
  hasNextPage?: boolean;
  sql?: string;
  queryDb?: string;
  querySchema?: string | null;
  resultVisible?: boolean;
  resultRatio?: number;
  result: QueryResult | null;
  executing: boolean;
}

interface TableBrowserProps {
  dbType: "mysql" | "pg";
  connParams: Record<string, unknown>;
  execCommand: string;
  scriptCommand: string;
}

let tabIdCounter = 0;
function nextTabId() { return `tab_${++tabIdCounter}`; }

// --- SVG Icons (all stroke-only, no fill colors) ---
/** 树加载骨架占位行（脉动灰条，替代纯文本"加载中"） */
function TreeSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="db-tb-skeleton">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="db-tb-skeleton-line" style={{ width: `${72 - i * 14}%`, animationDelay: `${i * 0.08}s` }} />
      ))}
    </div>
  );
}

const Icon = {
  Play: () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>,
  Search: () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>,
  Format: () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><line x1="21" y1="10" x2="3" y2="10"/><line x1="21" y1="6" x2="3" y2="6"/><line x1="10" y1="14" x2="3" y2="14"/><line x1="10" y1="18" x2="3" y2="18"/><path d="M14 14l4 4 4-4"/><path d="M18 18V6"/></svg>,
  Plus: () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>,
  Refresh: (p?: { size?: number }) => <svg width={p?.size ?? 16} height={p?.size ?? 16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>,
  ChevronDown: () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"/></svg>,
  ChevronRight: () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>,
  Close: () => <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>,
  Table: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>,
  Code: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>,
  Error: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>,
  Db: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v6c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 11v6c0 1.66 4 3 9 3s9-1.34 9-3v-6"/></svg>,
  Schema: ({ open }: { open: boolean }) => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7v12a1 1 0 001 1h16a1 1 0 001-1V9a1 1 0 00-1-1h-8l-2-2H4a1 1 0 00-1 1z"/></svg>,
  Seq: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7l4-4 4 4"/><path d="M12 17l4 4 4-4"/><line x1="8" y1="3" x2="8" y2="21" strokeDasharray="2 2"/></svg>,
  Info: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>,
  ChevronUp: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15"/></svg>,
  ChevronDownSmall: () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"/></svg>,
};

export function TableBrowser({ dbType, connParams, execCommand }: TableBrowserProps) {
  const mountedRef = useRef(true);
  const initFetchedRef = useRef(false);
  const cancelExecutionRef = useRef(false);
  const [canceling, setCanceling] = useState(false);
  const [starting, setStarting] = useState(false);
  const [databases, setDatabases] = useState<DatabaseNode[]>([]);
  const [loadingDatabases, setLoadingDatabases] = useState(true);
  const [listError, setListError] = useState("");
  const [expandedDbs, setExpandedDbs] = useState<Set<string>>(new Set());
  const [expandedSchemas, setExpandedSchemas] = useState<Set<string>>(new Set());
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const draggingRef = useRef(false);
  const [tabs, setTabs] = useState<TabItem[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [currentDb, setCurrentDb] = useState("");
  const [currentSchema, setCurrentSchema] = useState<string | null>(null);
  const [searchFilter, setSearchFilter] = useState("");
  const splitterDraggingRef = useRef(false);
  const [ddlModal, setDdlModal] = useState<{ open: boolean; loading: boolean; sql: string; error: string; copied: boolean }>({ open: false, loading: false, sql: "", error: "", copied: false });
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; dbName: string; schemaName: string | null; tableName: string | null } | null>(null);
  const [sqlFileModal, setSqlFileModal] = useState<{
    open: boolean; phase: "config" | "executing" | "done";
    filePath: string; fileName: string; sqlContent: string;
    selectedDb: string; selectedSchema: string | null;
    continueOnError: boolean;
    total: number; current: number; successCount: number; failCount: number; affectedRows: number;
    errors: string[]; currentSql: string;
    startTime: number; elapsed: string;
  }>({ open: false, phase: "config", filePath: "", fileName: "", sqlContent: "", selectedDb: "", selectedSchema: null, continueOnError: true, total: 0, current: 0, successCount: 0, failCount: 0, affectedRows: 0, errors: [], currentSql: "", startTime: 0, elapsed: "0.0" });

  // Build SQL autocomplete schema from loaded databases
  const sqlAutocompleteSchema = useMemo((): Record<string, Record<string, string>> => {
    const result: Record<string, Record<string, string>> = {};
    for (const db of databases) {
      if (dbType === "mysql" && db.tables) {
        for (const t of db.tables) {
          const cols: Record<string, string> = {};
          if (t.columns) for (const c of t.columns) cols[c.name] = c.type;
          result[t.name] = cols;
        }
      } else if (dbType === "pg" && db.schemas) {
        for (const s of db.schemas) {
          if (!s.tables) continue;
          for (const t of s.tables) {
            const cols: Record<string, string> = {};
            if (t.columns) for (const c of t.columns) cols[c.name] = c.type;
            result[t.name] = cols;
          }
        }
      }
    }
    return result;
  }, [databases, dbType]);

  const connParamsRef = useRef(connParams);
  connParamsRef.current = connParams;

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const startDrag = useCallback((e: React.MouseEvent) => {
    e.preventDefault(); draggingRef.current = true;
    const startX = e.clientX; const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => { if (!draggingRef.current) return; setSidebarWidth(Math.max(160, Math.min(500, startW + ev.clientX - startX))); };
    const onUp = () => { draggingRef.current = false; document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); };
    document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
  }, [sidebarWidth]);

  const updateTab = useCallback((tabId: string, patch: Partial<TabItem>) => { setTabs(prev => prev.map(t => t.id === tabId ? { ...t, ...patch } : t)); }, []);

  const startSplitterDrag = useCallback((e: React.MouseEvent, tabId: string) => {
    e.preventDefault(); splitterDraggingRef.current = true;
    const container = (e.currentTarget.parentElement as HTMLElement);
    const totalH = container?.offsetHeight ?? 400;
    const startY = e.clientY; const tab = tabs.find(t => t.id === tabId); const startRatio = tab?.resultRatio ?? 50;
    const onMove = (ev: MouseEvent) => {
      if (!splitterDraggingRef.current) return;
      const delta = ev.clientY - startY;
      // Drag down = editor area grows (result shrinks); drag up = result grows
      const newRatio = Math.max(15, Math.min(85, startRatio - (delta / totalH) * 100));
      updateTab(tabId, { resultRatio: newRatio });
    };
    const onUp = () => { splitterDraggingRef.current = false; document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); };
    document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
  }, [tabs, updateTab]);

  const runQuery = useCallback(async (database: string, query: string): Promise<QueryResult> => {
    return invoke<QueryResult>(execCommand, { ...connParamsRef.current, database, query });
  }, [execCommand]);

  const runQueryWithSchema = useCallback(async (database: string, schema: string | null, query: string): Promise<QueryResult> => {
    if (dbType === "pg" && schema && schema !== "public") {
      const wrapped = `SET search_path TO "${schema.replace(/"/g, '""')}";\n${query}`;
      return invoke<QueryResult>(execCommand, { ...connParamsRef.current, database, query: wrapped });
    }
    return runQuery(database, query);
  }, [dbType, execCommand, runQuery]);

  const fetchDatabases = useCallback(async () => {
    setLoadingDatabases(true); setListError("");
    try {
      const dbQuery = dbType === "mysql"
        ? "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY 1"
        : "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY 1";
      const fallbackDb = dbType === "mysql" ? "information_schema" : "postgres";
      const res = await runQuery(fallbackDb, dbQuery);
      if (!mountedRef.current) return;
      if (res.error) { setListError(res.error); setDatabases([]); return; }
      const names = res.rows.map(r => r[0] ?? "").filter(n => n);
      setDatabases(names.map(n => ({ name: n, tables: null, schemas: null })));
    } catch (e: unknown) { if (mountedRef.current) { setListError(String(e instanceof Error ? e.message : e)); setDatabases([]); } }
    finally { if (mountedRef.current) setLoadingDatabases(false); }
  }, [dbType, runQuery]);

  useEffect(() => { if (initFetchedRef.current) return; initFetchedRef.current = true; fetchDatabases(); }, [fetchDatabases]);

  const handleDbClick = useCallback(async (dbName: string) => {
    setExpandedDbs(prev => { const n = new Set(prev); n.has(dbName) ? n.delete(dbName) : n.add(dbName); return n; });
    setCurrentDb(dbName); setCurrentSchema(null);
    const db = databases.find(d => d.name === dbName); if (!db) return;
    if (dbType === "mysql" && db.tables === null) {
      try {
        const q = `SELECT table_name, IFNULL(table_comment, '') AS tc FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "''")}' AND table_type = 'BASE TABLE' ORDER BY 1`;
        const res = await runQuery(dbName, q);
        if (!mountedRef.current || res.error) return;
        setDatabases(prev => prev.map(d => d.name === dbName ? { ...d, tables: res.rows.map(r => ({ name: r[0] ?? "", comment: r[1] || undefined, columns: null })) } : d));
      } catch { /* */ }
    } else if (dbType === "pg" && db.schemas === null) {
      try {
        const q = "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name != 'information_schema' ORDER BY 1";
        const res = await runQuery(dbName, q);
        if (!mountedRef.current || res.error) return;
        setDatabases(prev => prev.map(d => d.name === dbName ? { ...d, schemas: res.rows.map(r => ({ name: r[0] ?? "", tables: null, sequences: null })) } : d));
      } catch { /* */ }
    }
  }, [databases, dbType, runQuery]);

  const handleSchemaClick = useCallback(async (dbName: string, schemaName: string) => {
    const key = `${dbName}.${schemaName}`;
    setExpandedSchemas(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
    setCurrentDb(dbName); setCurrentSchema(schemaName);
    const db = databases.find(d => d.name === dbName); const schema = db?.schemas?.find(s => s.name === schemaName);
    if (!schema || schema.tables !== null) return;
    try {
      const q = `SELECT t.tablename, pg_catalog.obj_description(pgc.oid, 'pg_class') AS tc FROM pg_tables t LEFT JOIN pg_catalog.pg_class pgc ON pgc.relname = t.tablename LEFT JOIN pg_catalog.pg_namespace pgn ON pgn.oid = pgc.relnamespace WHERE t.schemaname = '${schemaName.replace(/'/g, "''")}' AND pgn.nspname = '${schemaName.replace(/'/g, "''")}' ORDER BY 1`;
      const res = await runQuery(dbName, q);
      if (!mountedRef.current || res.error) return;
      const tables = res.rows.map(r => ({ name: r[0] ?? "", comment: r[1] || undefined, columns: null as TableColumn[] | null }));
      let sequences: SeqNode[] = [];
      try { const sr = await runQuery(dbName, `SELECT sequencename FROM pg_sequences WHERE schemaname = '${schemaName.replace(/'/g, "''")}' ORDER BY 1`); if (sr && !sr.error) sequences = sr.rows.map(r => ({ name: r[0] ?? "" })); } catch { /* */ }
      setDatabases(prev => prev.map(d => d.name !== dbName ? d : { ...d, schemas: (d.schemas ?? []).map(s => s.name === schemaName ? { ...s, tables, sequences } : s) }));
    } catch { /* */ }
  }, [databases, runQuery]);

  const quoteTable = useCallback((db: string, schema: string | null, table: string) => {
    if (dbType === "mysql") return `\`${db}\`.\`${table}\``;
    return `"${schema || "public"}"."${table}"`;
  }, [dbType]);

  const fetchColumns = useCallback(async (dbName: string, schemaName: string | null, tableName: string) => {
    try {
      if (dbType === "mysql") {
        const colQuery = `SELECT column_name, data_type, is_nullable, column_key, column_default, column_comment FROM information_schema.columns WHERE table_schema = '${dbName.replace(/'/g, "''")}' AND table_name = '${tableName.replace(/'/g, "''")}' ORDER BY ordinal_position`;
        const res = await runQuery(dbName, colQuery);
        if (!mountedRef.current || res.error) return;
        const cols: TableColumn[] = res.rows.map(r => ({ name: r[0] ?? "", type: r[1] ?? "", nullable: r[2] ?? "", key: r[3] ?? undefined, default: r[4] ?? undefined, comment: r[5] ?? undefined }));
        setDatabases(prev => prev.map(d => d.name !== dbName ? d : { ...d, tables: d.tables?.map(t => t.name === tableName ? { ...t, columns: cols } : t) ?? null }));
      } else {
        const colQuery = `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, col_description(pgc.oid, pga.attnum) AS column_comment FROM information_schema.columns c JOIN pg_catalog.pg_class pgc ON pgc.relname = c.table_name JOIN pg_catalog.pg_namespace pgn ON pgn.oid = pgc.relnamespace AND pgn.nspname = c.table_schema LEFT JOIN pg_catalog.pg_attribute pga ON pga.attrelid = pgc.oid AND pga.attname = c.column_name AND pga.attnum = c.ordinal_position WHERE c.table_schema = '${(schemaName || "public").replace(/'/g, "''")}' AND c.table_name = '${tableName.replace(/'/g, "''")}' ORDER BY c.ordinal_position`;
        const res = await runQuery(dbName, colQuery);
        if (!mountedRef.current || res.error) return;
        const cols: TableColumn[] = res.rows.map(r => ({ name: r[0] ?? "", type: r[1] ?? "", nullable: r[2] ?? "", default: r[3] ?? undefined, comment: r[4] ?? undefined }));
        setDatabases(prev => prev.map(d => d.name !== dbName ? d : { ...d, schemas: d.schemas?.map(s => s.name !== (schemaName || "public") ? s : { ...s, tables: s.tables?.map(t => t.name === tableName ? { ...t, columns: cols } : t) ?? null }) ?? null }));
      }
    } catch { /* */ }
  }, [dbType, runQuery]);

  const buildTableQuery = useCallback((tab: TabItem, page: number, pageSize: number) => {
    let q = `SELECT * FROM ${quoteTable(tab.dbName!, tab.schemaName ?? null, tab.tableName!)}`;
    const where = (tab.whereClause ?? "").trim();
    if (where) q += ` WHERE ${where}`;
    const orderBy = (tab.orderBy ?? "").trim();
    if (orderBy) q += ` ORDER BY ${orderBy}`;
    q += ` LIMIT ${pageSize + 1} OFFSET ${page * pageSize}`;
    return q;
  }, [quoteTable]);

  const openTableTab = useCallback(async (dbName: string, schemaName: string | null, tableName: string) => {
    setCurrentDb(dbName); setCurrentSchema(schemaName);
    const existing = tabs.find(t => t.type === "table" && t.tableName === tableName && t.dbName === dbName && t.schemaName === schemaName);
    if (existing) { setActiveTabId(existing.id); return; }
    const tabId = nextTabId();
    const newTab: TabItem = { id: tabId, type: "table", title: tableName, dbName, schemaName, tableName, whereClause: "", orderBy: "", result: null, executing: true };
    setTabs(prev => [...prev, newTab]); setActiveTabId(tabId);
    const db = databases.find(d => d.name === dbName);
    let tableNode: TableNode | undefined;
    if (dbType === "mysql") tableNode = db?.tables?.find(t => t.name === tableName);
    else { const sc = db?.schemas?.find(s => s.name === (schemaName || "public")); tableNode = sc?.tables?.find(t => t.name === tableName); }
    if (tableNode && tableNode.columns === null) fetchColumns(dbName, schemaName, tableName);
    try {
      const q = buildTableQuery(newTab, 0, 100);
      const res = await runQuery(dbName, q);
      if (!mountedRef.current) return;
      updateTab(tabId, { result: res, executing: false, lastQuery: q, tablePage: 0, tablePageSize: 100, hasNextPage: res.rows.length > 100 });
      if (res.rows.length > 100) { updateTab(tabId, { result: { ...res, rows: res.rows.slice(0, 100) } }); }
    } catch (e: unknown) { if (mountedRef.current) updateTab(tabId, { result: { columns: [], rows: [], affected: 0, time_ms: 0, error: String(e instanceof Error ? e.message : e), info: "" }, executing: false }); }
  }, [tabs, databases, dbType, fetchColumns, runQuery, updateTab, buildTableQuery]);

  const openQueryTab = useCallback(() => {
    const tabId = nextTabId();
    // Only set defaultDb from actually loaded databases, not from connParams
    const defaultDb = databases.length > 0 ? (currentDb || databases[0]?.name || "") : "";
    const newTab: TabItem = { id: tabId, type: "query", title: "查询", sql: "", queryDb: defaultDb, querySchema: dbType === "pg" ? (currentSchema || "public") : null, result: null, executing: false, resultVisible: false, resultRatio: 50 };
    setTabs(prev => [...prev, newTab]); setActiveTabId(tabId);
  }, [currentDb, currentSchema, databases, dbType]);

  const closeTab = useCallback((tabId: string) => {
    setTabs(prev => { const idx = prev.findIndex(t => t.id === tabId); const next = prev.filter(t => t.id !== tabId);
      if (activeTabId === tabId) { if (next.length === 0) setActiveTabId(null); else setActiveTabId(next[Math.max(0, idx - 1)].id); }
      return next;
    });
  }, [activeTabId]);

  const executeQuery = useCallback(async (tabId: string) => {
    const tab = tabs.find(t => t.id === tabId); if (!tab || tab.executing) return;
    const query = (tab.sql ?? "").trim(); if (!query) return;
    updateTab(tabId, { executing: true, result: null, resultVisible: true });
    try {
      const db = tab.queryDb || (dbType === "mysql" ? "information_schema" : "postgres");
      const res = await runQueryWithSchema(db, tab.querySchema ?? null, query);
      if (!mountedRef.current) return;
      updateTab(tabId, { result: res, executing: false });
    } catch (e: unknown) { if (mountedRef.current) updateTab(tabId, { result: { columns: [], rows: [], affected: 0, time_ms: 0, error: String(e instanceof Error ? e.message : e), info: "" }, executing: false }); }
  }, [tabs, updateTab, runQueryWithSchema, dbType]);

  const refreshTableTab = useCallback(async (tabId: string) => {
    const tab = tabs.find(t => t.id === tabId); if (!tab || tab.type !== "table") return;
    updateTab(tabId, { executing: true, result: null });
    try {
      const page = tab.tablePage ?? 0;
      const pageSize = tab.tablePageSize ?? 100;
      const q = buildTableQuery(tab, page, pageSize);
      const res = await runQuery(tab.dbName!, q);
      if (!mountedRef.current) return;
      const hasNextPage = res.rows.length > pageSize;
      const displayRows = hasNextPage ? res.rows.slice(0, pageSize) : res.rows;
      updateTab(tabId, { result: { ...res, rows: displayRows }, executing: false, lastQuery: q, hasNextPage });
    } catch (e: unknown) { if (mountedRef.current) updateTab(tabId, { result: { columns: [], rows: [], affected: 0, time_ms: 0, error: String(e instanceof Error ? e.message : e), info: "" }, executing: false }); }
  }, [tabs, updateTab, buildTableQuery, runQuery]);

  const handleTableSort = useCallback((tabId: string, columnName: string) => {
    const tab = tabs.find(t => t.id === tabId); if (!tab) return;
    const current = (tab.orderBy ?? "").trim();
    const colLower = columnName.toLowerCase();
    if (current.toLowerCase() === `${colLower} asc`) { updateTab(tabId, { orderBy: `${columnName} DESC` }); }
    else if (current.toLowerCase() === `${colLower} desc`) { updateTab(tabId, { orderBy: "" }); }
    else { updateTab(tabId, { orderBy: `${columnName} ASC` }); }
  }, [tabs, updateTab]);

  const handleTableFilter = useCallback((tabId: string, columnName: string, value: string) => {
    const tab = tabs.find(t => t.id === tabId); if (!tab) return;
    const current = (tab.whereClause ?? "").trim();
    const pattern = `${columnName} = '${value.replace(/'/g, "''")}'`;
    const re = new RegExp(`\\b${columnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} = '[^']*'`, "i");
    if (re.test(current)) {
      const newWhere = value ? current.replace(re, pattern) : current.replace(re, "").replace(/^\s*AND\s+/i, "").replace(/\s+AND\s*$/i, "").trim();
      updateTab(tabId, { whereClause: newWhere });
    } else if (value) {
      const newWhere = current ? `${current} AND ${pattern}` : pattern;
      updateTab(tabId, { whereClause: newWhere });
    }
  }, [tabs, updateTab]);

  const handleTableClick = useCallback((dbName: string, schemaName: string | null, tableName: string) => {
    openTableTab(dbName, schemaName, tableName);
  }, [openTableTab]);

  // DDL modal
  const showDdl = useCallback(async (tab: TabItem) => {
    if (!tab.dbName || !tab.tableName) return;
    setDdlModal({ open: true, loading: true, sql: "", error: "", copied: false });
    try {
      const q = dbType === "mysql"
        ? `SHOW CREATE TABLE ${quoteTable(tab.dbName, tab.schemaName ?? null, tab.tableName!)}`
        : `SELECT pg_get_tabledef('${(tab.schemaName || "public").replace(/'/g, "''")}'::text, '${tab.tableName!.replace(/'/g, "''")}'::text, false) AS ddl`;
      let res: QueryResult;
      if (dbType === "mysql") {
        res = await runQuery(tab.dbName, q);
        if (res.error) throw new Error(res.error);
        const ddl = res.rows[0]?.[1] ?? res.rows[0]?.[0] ?? "";
        setDdlModal(prev => ({ ...prev, open: true, loading: false, sql: ddl, error: "", copied: false }));
      } else {
        // PG: use pg_dump-like approach via pg_catalog
        const pgDdl = `SELECT 'CREATE TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) || ' (' || string_agg(quote_ident(a.attname) || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), ''), ', ' ORDER BY a.attnum) || ');' AS ddl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum WHERE c.relname = '${tab.tableName!.replace(/'/g, "''")}' AND n.nspname = '${(tab.schemaName || "public").replace(/'/g, "''")}' GROUP BY c.relname, n.nspname`;
        res = await runQuery(tab.dbName, pgDdl);
        if (res.error) throw new Error(res.error);
        let ddl = res.rows[0]?.[0] ?? "";
        // Also fetch comments
        try {
          const commentQ = `SELECT 'COMMENT ON COLUMN ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) || '.' || quote_ident(a.attname) || ' IS ' || quote_literal(col_description(c.oid, a.attnum)) || ';' FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 WHERE c.relname = '${tab.tableName!.replace(/'/g, "''")}' AND n.nspname = '${(tab.schemaName || "public").replace(/'/g, "''")}' AND col_description(c.oid, a.attnum) IS NOT NULL`;
          const cmtRes = await runQuery(tab.dbName, commentQ);
          if (!cmtRes.error && cmtRes.rows.length > 0) {
            ddl += "\n\n" + cmtRes.rows.map(r => r[0]).join("\n");
          }
        } catch { /* */ }
        setDdlModal(prev => ({ ...prev, open: true, loading: false, sql: ddl, error: "", copied: false }));
      }
    } catch (e: unknown) {
      setDdlModal(prev => ({ ...prev, open: true, loading: false, sql: "", error: String(e instanceof Error ? e.message : e), copied: false }));
    }
  }, [dbType, runQuery, quoteTable]);

const getColumnComments = useCallback((tab: TabItem): Record<string, string> | undefined => {
if (tab.type !== "table") return undefined;
const db = databases.find(d => d.name === tab.dbName);
let cols: TableColumn[] | null = null;
if (dbType === "mysql") cols = db?.tables?.find(t => t.name === tab.tableName)?.columns ?? null;
else { const sc = db?.schemas?.find(s => s.name === (tab.schemaName || "public")); cols = sc?.tables?.find(t => t.name === tab.tableName)?.columns ?? null; }
if (!cols) return undefined;
const map: Record<string, string> = {};
for (const c of cols) if (c.comment) map[c.name] = c.comment;
return Object.keys(map).length > 0 ? map : undefined;
}, [databases, dbType]);

const getColumnTypes = useCallback((tab: TabItem): Record<string, string> | undefined => {
if (tab.type !== "table") return undefined;
const db = databases.find(d => d.name === tab.dbName);
let cols: TableColumn[] | null = null;
if (dbType === "mysql") cols = db?.tables?.find(t => t.name === tab.tableName)?.columns ?? null;
else { const sc = db?.schemas?.find(s => s.name === (tab.schemaName || "public")); cols = sc?.tables?.find(t => t.name === tab.tableName)?.columns ?? null; }
if (!cols) return undefined;
const map: Record<string, string> = {};
for (const c of cols) if (c.type) map[c.name] = c.type;
return Object.keys(map).length > 0 ? map : undefined;
}, [databases, dbType]);

  // Context menu actions
  const openQueryWithSelect = useCallback((dbName: string, schemaName: string | null, tableName: string) => {
    const tabId = nextTabId();
    const qt = quoteTable(dbName, schemaName, tableName);
    const sqlText = `SELECT * FROM ${qt} LIMIT 100;`;
    const newTab: TabItem = { id: tabId, type: "query", title: tableName, sql: sqlText, queryDb: dbName, querySchema: schemaName, result: null, executing: false, resultVisible: false, resultRatio: 50 };
    setTabs(prev => [...prev, newTab]); setActiveTabId(tabId);
  }, [quoteTable]);

  const openQueryWithCount = useCallback((dbName: string, schemaName: string | null, tableName: string) => {
    const tabId = nextTabId();
    const qt = quoteTable(dbName, schemaName, tableName);
    const sqlText = `SELECT COUNT(*) AS total FROM ${qt};`;
    const newTab: TabItem = { id: tabId, type: "query", title: `统计`, sql: sqlText, queryDb: dbName, querySchema: schemaName, result: null, executing: false, resultVisible: false, resultRatio: 50 };
    setTabs(prev => [...prev, newTab]); setActiveTabId(tabId);
  }, [quoteTable]);

  const showDdlFromTree = useCallback((dbName: string, schemaName: string | null, tableName: string) => {
    const fakeTab: TabItem = { id: "ddl", type: "table", title: tableName, dbName, schemaName, tableName, result: null, executing: false };
    showDdl(fakeTab);
  }, [showDdl]);

  const handleContextMenu = useCallback((e: React.MouseEvent, dbName: string, schemaName: string | null, tableName: string | null) => {
    e.preventDefault(); e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, dbName, schemaName, tableName });
  }, []);

  useEffect(() => {
    const close = () => setContextMenu(null);
    if (contextMenu) { document.addEventListener("click", close); document.addEventListener("contextmenu", close); return () => { document.removeEventListener("click", close); document.removeEventListener("contextmenu", close); }; }
  }, [contextMenu]);

  const copyDdl = useCallback(() => {
    navigator.clipboard.writeText(ddlModal.sql).then(() => {
      setDdlModal(prev => ({ ...prev, copied: true }));
      setTimeout(() => setDdlModal(prev => ({ ...prev, copied: false })), 2000);
    });
  }, [ddlModal.sql]);

  const pickSqlFile = useCallback(async () => {
    try {
      const selected = await open({
        filters: [{ name: "SQL", extensions: ["sql", "txt"] }],
        multiple: false,
      });
      if (!selected || typeof selected !== "string") return;
      const content = await readTextFile(selected);
      const fileName = selected.split(/[/\\]/).pop() || selected;
      setSqlFileModal(prev => ({ ...prev, filePath: selected, fileName, sqlContent: content }));
    } catch { /* */ }
  }, []);

  const executeSqlFile = useCallback((contextDb?: string, contextSchema?: string | null) => {
    setContextMenu(null);
    const db = contextDb || currentDb || (databases[0]?.name ?? "");
    const schema = contextSchema !== undefined ? contextSchema : currentSchema;
    setSqlFileModal({
      open: true, phase: "config", filePath: "", fileName: "", sqlContent: "",
      selectedDb: db, selectedSchema: schema, continueOnError: true,
      total: 0, current: 0, successCount: 0, failCount: 0, affectedRows: 0,
      errors: [], currentSql: "", startTime: 0, elapsed: "0.0",
    });
  }, [currentDb, currentSchema, databases]);

  const startSqlExecution = useCallback(async () => {
    const { sqlContent, selectedDb, selectedSchema, continueOnError } = sqlFileModal;
    if (!sqlContent) return;

    // Split SQL into individual statements
    const statements: string[] = [];
    let current_stmt = "";
    let in_string = false;
    let string_char = "";
    let in_comment_line = false;
    let in_comment_block = false;
    for (let i = 0; i < sqlContent.length; i++) {
      const ch = sqlContent[i];
      const next = sqlContent[i + 1] ?? "";
      if (in_comment_block) { if (ch === "*" && next === "/") { in_comment_block = false; i++; } current_stmt += ch + next; continue; }
      if (in_comment_line) { if (ch === "\n") { in_comment_line = false; } current_stmt += ch; continue; }
      if (in_string) { current_stmt += ch; if (ch === string_char && sqlContent[i - 1] !== "\\") { in_string = false; } continue; }
      if (ch === "-" && next === "-") { in_comment_line = true; current_stmt += ch; continue; }
      if (ch === "/" && next === "*") { in_comment_block = true; current_stmt += ch; continue; }
      if (ch === "'" || ch === '"') { in_string = true; string_char = ch; current_stmt += ch; continue; }
      if (ch === ";") { const s = current_stmt.trim(); if (s) statements.push(s); current_stmt = ""; continue; }
      current_stmt += ch;
    }
    const lastStmt = current_stmt.trim();
    if (lastStmt) statements.push(lastStmt);
    if (statements.length === 0) return;

    const startTime = Date.now();
    cancelExecutionRef.current = false;
    setCanceling(false);
    setStarting(false);
    setSqlFileModal(prev => ({ ...prev, phase: "executing", total: statements.length, current: 0, successCount: 0, failCount: 0, affectedRows: 0, errors: [], currentSql: "", startTime, elapsed: "0.0" }));

    for (let i = 0; i < statements.length; i++) {
      if (!mountedRef.current || cancelExecutionRef.current) {
        if (mountedRef.current) setSqlFileModal(prev => ({ ...prev, phase: "done", elapsed: ((Date.now() - startTime) / 1000).toFixed(1) }));
        return;
      }
      setSqlFileModal(prev => ({ ...prev, current: i + 1, currentSql: statements[i], elapsed: ((Date.now() - startTime) / 1000).toFixed(1) }));
      try {
        const res = await runQueryWithSchema(selectedDb, selectedSchema, statements[i]);
        if (!mountedRef.current) return;
        const hasError = res.error && res.error.trim().length > 0;
        if (hasError) {
          setSqlFileModal(prev => ({ ...prev, failCount: prev.failCount + 1, errors: [...prev.errors, `语句 ${i + 1}: ${res.error}`] }));
          if (!continueOnError) { setSqlFileModal(prev => ({ ...prev, phase: "done", elapsed: ((Date.now() - startTime) / 1000).toFixed(1) })); return; }
        } else {
          setSqlFileModal(prev => ({ ...prev, successCount: prev.successCount + 1, affectedRows: prev.affectedRows + (res.affected || 0) }));
        }
      } catch (e: unknown) {
        if (!mountedRef.current) return;
        setSqlFileModal(prev => ({ ...prev, failCount: prev.failCount + 1, errors: [...prev.errors, `语句 ${i + 1}: ${String(e instanceof Error ? e.message : e)}`] }));
        if (!continueOnError) { setSqlFileModal(prev => ({ ...prev, phase: "done", elapsed: ((Date.now() - startTime) / 1000).toFixed(1) })); return; }
      }
    }
    if (mountedRef.current) setSqlFileModal(prev => ({ ...prev, phase: "done", elapsed: ((Date.now() - startTime) / 1000).toFixed(1) }));
  }, [sqlFileModal, runQueryWithSchema]);

  const getSchemasForDb = useCallback((dbName: string): string[] => {
    const db = databases.find(d => d.name === dbName); if (!db?.schemas) return []; return db.schemas.map(s => s.name);
  }, [databases]);

  const activeTab = tabs.find(t => t.id === activeTabId) ?? null;

  const filteredDatabases = useMemo(() => {
    if (!searchFilter.trim()) return databases;
    const lower = searchFilter.toLowerCase();
    return databases.map(db => {
      if (db.name.toLowerCase().includes(lower)) return db;
      if (dbType === "mysql" && db.tables) { const tables = db.tables.filter(t => t.name.toLowerCase().includes(lower)); if (tables.length > 0) return { ...db, tables }; }
      if (dbType === "pg" && db.schemas) { const schemas = db.schemas.map(s => { if (!s.tables) return s; const tables = s.tables.filter(t => t.name.toLowerCase().includes(lower)); return tables.length > 0 ? { ...s, tables } : null; }).filter(Boolean) as SchemaNode[]; if (schemas.length > 0) return { ...db, schemas }; }
      return null;
    }).filter(Boolean) as DatabaseNode[];
  }, [databases, searchFilter, dbType]);

  return (
    <div className="db-table-browser">
      {/* Sidebar */}
      <div className="db-tb-sidebar" style={{ width: sidebarWidth, flexShrink: 0 }}>
        {/* 搜索框：内嵌放大镜图标 */}
        <div className="db-tb-search-wrap">
          <span className="db-tb-search-icon"><Icon.Search /></span>
          <input className="db-tb-search" type="text" value={searchFilter} onChange={e => setSearchFilter(e.target.value)} placeholder="筛选..." />
        </div>
        <div className="db-tb-tree">
          {loadingDatabases && <TreeSkeleton rows={4} />}
          {!loadingDatabases && listError && <div className="db-tb-loading">{listError}</div>}
          {!loadingDatabases && !listError && filteredDatabases.length === 0 && (
            <EmptyState compact icon="database" title="无数据库" hint="当前连接中没有可展示的数据库，或均已被筛选隐藏" />
          )}
          {!loadingDatabases && !listError && filteredDatabases.map(db => {
            const dbExpanded = expandedDbs.has(db.name);
            return (
              <div key={db.name}>
                <div className={`db-tb-tree-item db-tb-db ${dbExpanded ? "expanded" : ""}`} onClick={() => handleDbClick(db.name)} onContextMenu={e => handleContextMenu(e, db.name, null, null)} title={db.name}>
                  <span className="db-tb-arrow">{dbExpanded ? <Icon.ChevronDown /> : <Icon.ChevronRight />}</span>
                  <span className="db-tb-icon icon-db"><Icon.Db /></span>
                  <span className="db-tb-label">{db.name}</span>
                </div>
                {dbExpanded && dbType === "mysql" && (
                  <div className="db-tb-tree-children">
                    {db.tables === null && <TreeSkeleton rows={2} />}
                    {db.tables && db.tables.length === 0 && (
                      <EmptyState compact icon="logs" title="无表" />
                    )}
                    {db.tables && db.tables.map(table => (
                      <div key={table.name} className={`db-tb-tree-item db-tb-table ${activeTab?.type === "table" && activeTab?.tableName === table.name && activeTab?.dbName === db.name ? "selected" : ""}`} onClick={() => handleTableClick(db.name, null, table.name)} onContextMenu={e => handleContextMenu(e, db.name, null, table.name)} title={table.comment ? `${table.name} — ${table.comment}` : table.name}>
                        <span className="db-tb-arrow-spacer" />
                        <span className="db-tb-icon icon-table"><Icon.Table /></span>
                        <span className="db-tb-label">{table.name}</span>
                        {table.comment && <span className="db-tb-table-comment" title={table.comment}>{table.comment}</span>}
                      </div>
                    ))}
                  </div>
                )}
                {dbExpanded && dbType === "pg" && (
                  <div className="db-tb-tree-children">
                    {db.schemas === null && <TreeSkeleton rows={2} />}
                    {db.schemas && db.schemas.length === 0 && (
                      <EmptyState compact icon="overview" title="无模式" />
                    )}
                    {db.schemas && db.schemas.map(schema => {
                      const sk = `${db.name}.${schema.name}`; const se = expandedSchemas.has(sk);
                      return (
                        <div key={schema.name}>
                          <div className={`db-tb-tree-item db-tb-schema ${se ? "expanded" : ""}`} onClick={() => handleSchemaClick(db.name, schema.name)} onContextMenu={e => handleContextMenu(e, db.name, schema.name, null)} title={schema.name}>
                            <span className="db-tb-arrow">{se ? <Icon.ChevronDown /> : <Icon.ChevronRight />}</span>
                            <span className="db-tb-icon icon-schema"><Icon.Schema open={se} /></span>
                            <span className="db-tb-label">{schema.name}</span>
                          </div>
                          {se && (
                            <div className="db-tb-tree-children">
                              {schema.tables === null && <TreeSkeleton rows={2} />}
                              {schema.tables && schema.tables.length === 0 && (
                                <EmptyState compact icon="logs" title="无表" />
                              )}
                              {schema.tables && schema.tables.map(table => (
                                <div key={table.name} className={`db-tb-tree-item db-tb-table ${activeTab?.type === "table" && activeTab?.tableName === table.name && activeTab?.dbName === db.name && activeTab?.schemaName === schema.name ? "selected" : ""}`} onClick={() => handleTableClick(db.name, schema.name, table.name)} onContextMenu={e => handleContextMenu(e, db.name, schema.name, table.name)} title={table.comment ? `${table.name} — ${table.comment}` : table.name}>
                                  <span className="db-tb-arrow-spacer" />
                                  <span className="db-tb-icon icon-table"><Icon.Table /></span>
                                  <span className="db-tb-label">{table.name}</span>
                                  {table.comment && <span className="db-tb-table-comment" title={table.comment}>{table.comment}</span>}
                                </div>
                              ))}
                              {schema.sequences && schema.sequences.length > 0 && schema.sequences.map(seq => (
                                <div key={seq.name} className="db-tb-tree-item db-tb-seq" title={`Sequence: ${seq.name}`}>
                                  <span className="db-tb-arrow-spacer" />
                                  <span className="db-tb-icon icon-seq"><Icon.Seq /></span>
                                  <span className="db-tb-label">{seq.name}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="db-tb-resizer" onMouseDown={startDrag} />

      {/* Main area */}
      <div className="db-tb-main">
        <div className="db-tb-tabbar">
          {tabs.map(tab => (
            <div key={tab.id} className={`db-tb-tab ${activeTabId === tab.id ? "active" : ""}`} onClick={() => setActiveTabId(tab.id)}>
              <span className="db-tb-tab-icon">{tab.type === "table" ? <Icon.Table /> : <Icon.Code />}</span>
              <span className="db-tb-tab-title">{tab.title}</span>
              <button className="db-tb-tab-close" onClick={e => { e.stopPropagation(); closeTab(tab.id); }}><Icon.Close /></button>
            </div>
          ))}
          {tabs.length === 0 && <div style={{ flex: 0 }} />}
          <button className="db-tb-tab-add" onClick={openQueryTab} title="新建查询"><Icon.Plus /></button>
        </div>

        {activeTab ? (
          <div className="db-tb-tab-content">
            {/* === Query Tab === */}
            {activeTab.type === "query" && (
              <>
                <div className="db-tb-query-toolbar">
                  <div className="db-tb-query-left">
                    <button className="db-tb-icon-btn db-tb-icon-btn-primary" onClick={() => executeQuery(activeTab.id)} disabled={activeTab.executing || !(activeTab.sql ?? "").trim()} title="执行">
                      {activeTab.executing ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle></svg> : <Icon.Play />}
                    </button>
                    <button className="db-tb-icon-btn" onClick={() => updateTab(activeTab.id, { sql: formatSql(activeTab.sql ?? "") })} title="格式化 SQL"><Icon.Format /></button>
                  </div>
                  <div className="db-tb-query-right">
                    <label className="db-tb-query-selector">
                      <span>数据库</span>
                      <select value={activeTab.queryDb ?? ""} onChange={e => updateTab(activeTab.id, { queryDb: e.target.value })} disabled={databases.length === 0}>
                        {databases.length === 0 && <option value="">加载中…</option>}
                        {databases.map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
                      </select>
                    </label>
                    {dbType === "pg" && (
                      <label className="db-tb-query-selector">
                        <span>模式</span>
                        <select value={activeTab.querySchema ?? "public"} onChange={e => updateTab(activeTab.id, { querySchema: e.target.value })}>
                          {getSchemasForDb(activeTab.queryDb ?? "").map(s => <option key={s} value={s}>{s}</option>)}
                          {getSchemasForDb(activeTab.queryDb ?? "").length === 0 && <option value="public">public</option>}
                        </select>
                      </label>
                    )}
                    {activeTab.resultVisible && (
                      <button className="db-tb-icon-btn" onClick={() => updateTab(activeTab.id, { resultVisible: false })} title="隐藏结果"><Icon.ChevronUp /></button>
                    )}
                    {!activeTab.resultVisible && activeTab.result && (
                      <button className="db-tb-icon-btn" onClick={() => updateTab(activeTab.id, { resultVisible: true })} title="显示结果"><Icon.ChevronDownSmall /></button>
                    )}
                  </div>
                </div>

                <div className="db-tb-query-split-container">
                  <div className="db-tb-query-editor-area" style={activeTab.resultVisible ? { flex: 'none', height: `${100 - (activeTab.resultRatio ?? 50)}%` } : { flex: 1 }}>
                    <SqlEditor value={activeTab.sql ?? ""} onChange={v => updateTab(activeTab.id, { sql: v })} onExecute={() => executeQuery(activeTab.id)} placeholder="输入 SQL 语句... (Ctrl+Enter 执行)" schema={sqlAutocompleteSchema} />
                  </div>
                  {activeTab.resultVisible && (
                    <div className="db-tb-query-splitter" onMouseDown={e => startSplitterDrag(e, activeTab.id)}>
                      <div className="db-tb-query-splitter-line" />
                    </div>
                  )}
                  {activeTab.resultVisible && (
                    <div className="db-tb-query-result-area" style={{ height: `${activeTab.resultRatio ?? 50}%` }}>
                      <div className="db-tb-data-area">
                        {activeTab.executing && <div className="db-placeholder">加载中…</div>}
                        {activeTab.result?.error && !activeTab.executing && <div className="db-error-box"><Icon.Error /><span>{activeTab.result.error}</span></div>}
                        {!activeTab.executing && activeTab.result && !activeTab.result.error && activeTab.result.columns.length > 0 && (
                          <DbResultTable result={activeTab.result} />
                        )}
                        {!activeTab.executing && activeTab.result && !activeTab.result.error && activeTab.result.columns.length === 0 && (
                          <div className="db-result-info">{activeTab.result.info || (activeTab.result.affected > 0 ? `${activeTab.result.affected} 行受影响` : "执行成功")}{activeTab.result.time_ms > 0 && ` · ${activeTab.result.time_ms}ms`}</div>
                        )}
                        {!activeTab.executing && !activeTab.result && <div className="db-placeholder">输入 SQL 并执行</div>}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* === Table Tab === */}
            {activeTab.type === "table" && (
              <>
                <div className="db-tb-table-toolbar">
                  <label className="db-tb-where-input">
                    <span>WHERE</span>
                    <input type="text" value={activeTab.whereClause ?? ""} onChange={e => updateTab(activeTab.id, { whereClause: e.target.value })} onKeyDown={e => { if (e.key === "Enter") refreshTableTab(activeTab.id); }} placeholder="条件..." />
                  </label>
                  <label className="db-tb-where-input">
                    <span>ORDER BY</span>
                    <input type="text" value={activeTab.orderBy ?? ""} onChange={e => updateTab(activeTab.id, { orderBy: e.target.value })} onKeyDown={e => { if (e.key === "Enter") refreshTableTab(activeTab.id); }} placeholder="排序..." />
                  </label>
                  <button className="db-tb-icon-btn" onClick={() => refreshTableTab(activeTab.id)} disabled={activeTab.executing} title="刷新">
                    {activeTab.executing ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle></svg> : <Icon.Refresh />}
                  </button>
                  <button className="db-tb-ddl-btn" onClick={() => showDdl(activeTab)}>表属性</button>
                </div>

                <div className="db-tb-data-area">
                  {activeTab.executing && <div className="db-placeholder">加载中…</div>}
                  {activeTab.result?.error && !activeTab.executing && <div className="db-error-box"><Icon.Error /><span>{activeTab.result.error}</span></div>}
                  {!activeTab.executing && activeTab.result && !activeTab.result.error && activeTab.result.columns.length > 0 && (
                    <DbResultTable
                      result={activeTab.result}
                      columnComments={getColumnComments(activeTab)}
columnTypes={getColumnTypes(activeTab)}
                      sortColumn={(activeTab.orderBy ?? "").split(/\s+/)[0] || undefined}
                      sortDirection={/desc/i.test(activeTab.orderBy ?? "") ? "desc" : /asc/i.test(activeTab.orderBy ?? "") ? "asc" : undefined}
                      onSort={(col) => handleTableSort(activeTab.id, col)}
                      onFilter={(col, val) => handleTableFilter(activeTab.id, col, val)}
                      querySql={activeTab.lastQuery ?? ""}
                      serverPagination={true}
                      currentPage={activeTab.tablePage ?? 0}
                      hasNextPage={activeTab.hasNextPage ?? false}
                      onPrevPage={() => { updateTab(activeTab.id, { tablePage: Math.max(0, (activeTab.tablePage ?? 0) - 1) }); setTimeout(() => refreshTableTab(activeTab.id), 0); }}
                      onNextPage={() => { updateTab(activeTab.id, { tablePage: (activeTab.tablePage ?? 0) + 1 }); setTimeout(() => refreshTableTab(activeTab.id), 0); }}
                    />
                  )}
                  {!activeTab.executing && activeTab.result && !activeTab.result.error && activeTab.result.columns.length === 0 && (
                    <div className="db-result-info">{activeTab.result.info || (activeTab.result.affected > 0 ? `${activeTab.result.affected} 行受影响` : "执行成功")}{activeTab.result.time_ms > 0 && ` · ${activeTab.result.time_ms}ms`}</div>
                  )}
                  {!activeTab.executing && !activeTab.result && <div className="db-placeholder">点击刷新加载数据</div>}
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="db-tb-data-area">
            <div className="db-placeholder">从左侧选择表或点击「新建查询」开始</div>
          </div>
        )}
      </div>

      {/* DDL Modal */}
      {ddlModal.open && (
        <div className="db-ddl-modal-overlay" onClick={() => setDdlModal(prev => ({ ...prev, open: false }))}>
          <div className="db-ddl-modal" onClick={e => e.stopPropagation()}>
            <div className="db-ddl-modal-header">
              <span>建表语句</span>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {!ddlModal.loading && !ddlModal.error && ddlModal.sql && (
                  <button className="db-tb-ddl-btn" onClick={copyDdl}>{ddlModal.copied ? "已复制" : "复制"}</button>
                )}
                <button className="db-tb-icon-btn" onClick={() => setDdlModal(prev => ({ ...prev, open: false }))}><Icon.Close /></button>
              </div>
            </div>
            <div className="db-ddl-modal-body">
              {ddlModal.loading && <div className="db-placeholder">加载中…</div>}
              {ddlModal.error && !ddlModal.loading && <div className="db-error-box"><Icon.Error /><span>{ddlModal.error}</span></div>}
              {!ddlModal.loading && !ddlModal.error && <pre className="db-ddl-sql">{formatDdl(ddlModal.sql)}</pre>}
            </div>
          </div>
        </div>
      )}

      {/* SQL File Execution Modal */}
      {sqlFileModal.open && (
        <div className="db-ddl-modal-overlay" onClick={() => sqlFileModal.phase !== "executing" && setSqlFileModal(prev => ({ ...prev, open: false }))}>
          <div className="db-ddl-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: "920px", maxHeight: "92vh", background: "var(--term-bg, var(--bg-primary))" }}>
            <div className="db-ddl-modal-header" style={{ background: "var(--bg-secondary)" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent-primary)" strokeWidth="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                执行SQL文件
              </span>
              {sqlFileModal.phase !== "executing" && (
                <button className="db-tb-icon-btn" onClick={() => setSqlFileModal(prev => ({ ...prev, open: false }))}><Icon.Close /></button>
              )}
            </div>
            <div className="db-ddl-modal-body" style={{ display: "flex", flexDirection: "column", padding: "16px 20px" }}>
              {/* Config section — always visible */}
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Row 1: File picker */}
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", width: 64, flexShrink: 0 }}>SQL文件</span>
                  <input type="text" readOnly value={sqlFileModal.filePath || sqlFileModal.fileName} placeholder="请选择SQL文件..." style={{ flex: 1, padding: "7px 12px", fontSize: 12, background: "var(--bg-secondary)", border: "1px solid var(--border-color)", borderRadius: 4, color: "var(--text-primary)" }} />
                  <button className="db-tb-ddl-btn" onClick={pickSqlFile} disabled={sqlFileModal.phase === "executing"} style={{ opacity: sqlFileModal.phase === "executing" ? 0.5 : 1 }}>选择文件</button>
                </div>
                {/* Row 2: Database and Schema */}
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", width: 64, flexShrink: 0 }}>数据库</span>
                  <select value={sqlFileModal.selectedDb} onChange={e => setSqlFileModal(prev => ({ ...prev, selectedDb: e.target.value }))} disabled={sqlFileModal.phase === "executing"} style={{ flex: 1, padding: "7px 12px", fontSize: 12, background: "var(--bg-secondary)", border: "1px solid var(--border-color)", borderRadius: 4, color: "var(--text-primary)" }}>
                    {databases.map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
                  </select>
                  {dbType === "pg" && (
                    <select value={sqlFileModal.selectedSchema ?? ""} onChange={e => setSqlFileModal(prev => ({ ...prev, selectedSchema: e.target.value || null }))} disabled={sqlFileModal.phase === "executing"} style={{ flex: 1, padding: "7px 12px", fontSize: 12, background: "var(--bg-secondary)", border: "1px solid var(--border-color)", borderRadius: 4, color: "var(--text-primary)" }}>
                      <option value="">默认模式</option>
                      {getSchemasForDb(sqlFileModal.selectedDb).map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                  )}
                </div>
                {/* Row 3: Continue on error */}
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", width: 64, flexShrink: 0 }}>选项</span>
                  <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: sqlFileModal.phase === "executing" ? "default" : "pointer", fontSize: 12 }}>
                    <input type="checkbox" checked={sqlFileModal.continueOnError} onChange={e => setSqlFileModal(prev => ({ ...prev, continueOnError: e.target.checked }))} disabled={sqlFileModal.phase === "executing"} />
                    <span>出错后继续执行</span>
                  </label>
                </div>
              </div>

              {/* Execution results — always visible (config / executing / done) */}
              <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--border-color)" }}>
                {/* Progress bar + elapsed time */}
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: 11, color: "var(--text-muted)" }}>
                    <span>{sqlFileModal.phase === "config" ? "待执行" : sqlFileModal.phase === "executing" ? "执行中" : (cancelExecutionRef.current ? "已取消" : "已完成")}: {sqlFileModal.current}/{sqlFileModal.total}</span>
                    <span>耗时: {sqlFileModal.elapsed}s</span>
                  </div>
                  <div style={{ height: 4, background: "var(--border-color)", borderRadius: 2, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${sqlFileModal.total > 0 ? (sqlFileModal.current / sqlFileModal.total) * 100 : 0}%`, background: sqlFileModal.failCount > 0 && sqlFileModal.phase === "done" ? "var(--accent-warning)" : "var(--accent-primary)", borderRadius: 2, transition: "width 0.2s" }} />
                  </div>
                </div>

                {/* Stat cards */}
                <div style={{ display: "flex", gap: 6 }}>
                  {[
                    { label: "语句", value: sqlFileModal.total, color: "var(--text-primary)", bg: "var(--bg-secondary)" },
                    { label: "成功", value: sqlFileModal.successCount, color: "var(--accent-success)", bg: "color-mix(in srgb, var(--accent-success) 10%, var(--bg-secondary))" },
                    { label: "失败", value: sqlFileModal.failCount, color: sqlFileModal.failCount > 0 ? "var(--accent-danger)" : "var(--text-muted)", bg: sqlFileModal.failCount > 0 ? "color-mix(in srgb, var(--accent-danger) 10%, var(--bg-secondary))" : "var(--bg-secondary)" },
                    { label: "影响行数", value: sqlFileModal.affectedRows, color: "var(--accent-primary)", bg: "color-mix(in srgb, var(--accent-primary) 10%, var(--bg-secondary))" },
                  ].map((card, i) => (
                    <div key={i} style={{ flex: 1, padding: "12px 8px", background: card.bg, borderRadius: 6, textAlign: "center", border: "1px solid var(--border-color)" }}>
                      <div style={{ fontSize: 18, fontWeight: 700, color: card.color }}>{card.value}</div>
                      <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 2 }}>{card.label}</div>
                    </div>
                  ))}
                </div>

                {/* Current executing SQL — show during executing, and also in done if there was an error */}
                {sqlFileModal.currentSql && (sqlFileModal.phase === "executing" || (sqlFileModal.phase === "done" && sqlFileModal.errors.length > 0)) && (
                  <div style={{ padding: "6px 10px", background: "var(--bg-secondary)", borderRadius: 4, border: "1px solid var(--border-color)", maxHeight: 80, overflow: "auto" }}>
                    <div style={{ fontSize: 10, color: "var(--text-muted)", marginBottom: 2 }}>{sqlFileModal.phase === "executing" ? `当前执行语句` : `出错语句`} (第 {sqlFileModal.current} 条):</div>
                    <pre style={{ fontSize: 11, fontFamily: "monospace", color: "var(--text-primary)", margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{sqlFileModal.currentSql}</pre>
                  </div>
                )}

                {/* Errors */}
                {sqlFileModal.errors.length > 0 && (
                  <div style={{ maxHeight: 120, overflow: "auto", padding: "6px 10px", background: "color-mix(in srgb, var(--accent-danger) 8%, transparent)", borderRadius: 4, border: "1px solid color-mix(in srgb, var(--accent-danger) 22%, var(--border-color))" }}>
                    <div style={{ fontSize: 10, color: "var(--accent-danger)", marginBottom: 2, fontWeight: 600 }}>错误信息:</div>
                    {sqlFileModal.errors.map((err, i) => (
                      <div key={i} style={{ fontSize: 11, fontFamily: "monospace", color: "var(--accent-danger)", padding: "1px 0", whiteSpace: "pre-wrap", wordBreak: "break-all", display: "flex", gap: 4 }}><span style={{ flexShrink: 0, marginTop: 2 }}><Icon.Error /></span><span>{err}</span></div>
                    ))}
                  </div>
                )}
              </div>

              {/* Bottom buttons — always visible, with divider */}
              <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px solid var(--border-color)", display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
                {sqlFileModal.phase === "executing" ? (
                  <button className="db-tb-ddl-btn" onClick={() => { setCanceling(true); cancelExecutionRef.current = true; }} disabled={canceling} style={{ color: "var(--accent-danger)", borderColor: "var(--accent-danger)", opacity: canceling ? 0.5 : 1, cursor: canceling ? "not-allowed" : "pointer" }}>{canceling ? "取消中…" : "取消执行"}</button>
                ) : (
                  <>
                    <button className="db-tb-ddl-btn" onClick={() => setSqlFileModal(prev => ({ ...prev, open: false }))}>关闭</button>
                    {sqlFileModal.phase === "config" && (
                      <button className="db-tb-ddl-btn" onClick={() => { if (starting) return; setStarting(true); startSqlExecution(); }} disabled={!sqlFileModal.sqlContent || starting} style={{ opacity: (!sqlFileModal.sqlContent || starting) ? 0.5 : 1, background: "var(--accent-primary)", color: "#fff", borderColor: "var(--accent-primary)", cursor: (!sqlFileModal.sqlContent || starting) ? "not-allowed" : "pointer" }}>{starting ? "启动中…" : "执行"}</button>
                    )}
                    {sqlFileModal.phase === "done" && (
                      <button className="db-tb-ddl-btn" onClick={() => { setCanceling(false); setStarting(false); setSqlFileModal(prev => ({ ...prev, phase: "config", current: 0, successCount: 0, failCount: 0, affectedRows: 0, errors: [], currentSql: "", elapsed: "0.0" })); }} style={{ background: "var(--accent-primary)", color: "#fff", borderColor: "var(--accent-primary)" }}>重新执行</button>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <div className="db-context-menu" style={{
          left: Math.min(contextMenu.x, window.innerWidth - 180),
          top: Math.min(contextMenu.y, window.innerHeight - (contextMenu.tableName ? 230 : 50)),
        }} onClick={e => e.stopPropagation()}>
          {contextMenu.tableName ? (
            <>
              <div className="db-context-item" onClick={() => { handleTableClick(contextMenu.dbName, contextMenu.schemaName, contextMenu.tableName!); setContextMenu(null); }}>打开表数据</div>
              <div className="db-context-item" onClick={() => { openQueryWithSelect(contextMenu.dbName, contextMenu.schemaName, contextMenu.tableName!); setContextMenu(null); }}>查询前100行</div>
              <div className="db-context-item" onClick={() => { openQueryWithCount(contextMenu.dbName, contextMenu.schemaName, contextMenu.tableName!); setContextMenu(null); }}>统计行数</div>
              <div className="db-context-sep" />
              <div className="db-context-item" onClick={() => { executeSqlFile(contextMenu.dbName, contextMenu.schemaName); setContextMenu(null); }}>执行SQL文件</div>
              <div className="db-context-item" onClick={() => { showDdlFromTree(contextMenu.dbName, contextMenu.schemaName, contextMenu.tableName!); setContextMenu(null); }}>查看建表语句</div>
            </>
          ) : (
            <>
              <div className="db-context-item" onClick={() => { setCurrentDb(contextMenu.dbName); setContextMenu(null); }}>设为当前数据库</div>
              <div className="db-context-item" onClick={() => { openQueryTab(); setContextMenu(null); }}>新建查询</div>
              <div className="db-context-sep" />
              <div className="db-context-item" onClick={() => { executeSqlFile(contextMenu.dbName, contextMenu.schemaName); setContextMenu(null); }}>执行SQL文件</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
