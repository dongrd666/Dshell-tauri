import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Allotment } from "allotment";
import type { RedisDetectResult, RedisKeyEntry, RedisKeyDetail, DockerRedisContainer } from "../../types";
import { saveConnConfig, loadConnConfig, savePassword, loadPassword } from "../../utils/dbConnectionCache";
import { useAppStore } from "../../store/appStore";
import ConfirmDialog from "../Common/ConfirmDialog";
import InputDialog from "../Common/InputDialog";
import { Icon } from "../Common/icons";
import "allotment/dist/style.css";
import "./redis.css";

interface RedisPanelProps {
  sourceTabId: string;
}

interface HistoryEntry {
  cmd: string;
  timestamp: string;
  success: boolean;
}

// --- Tree node types ---
interface TreeNode {
  name: string;
  fullPath: string;
  isLeaf: boolean;
  key?: RedisKeyEntry;
  children: Map<string, TreeNode>;
  childCount: number;
}

function buildKeyTree(keys: RedisKeyEntry[]): TreeNode {
  const root: TreeNode = { name: "", fullPath: "", isLeaf: false, children: new Map(), childCount: 0 };
  for (const k of keys) {
    const parts = k.key.split(":");
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const fullPath = parts.slice(0, i + 1).join(":");
      if (!current.children.has(part)) {
        current.children.set(part, { name: part, fullPath, isLeaf: isLast, key: isLast ? k : undefined, children: new Map(), childCount: 0 });
      }
      current = current.children.get(part)!;
    }
    current.key = k;
    current.isLeaf = true;
  }
  function computeChildCount(node: TreeNode): number {
    if (node.isLeaf) { node.childCount = 1; return 1; }
    let total = 0;
    for (const child of node.children.values()) total += computeChildCount(child);
    node.childCount = total;
    return total;
  }
  computeChildCount(root);
  return root;
}

function formatTtl(ttl: number): string {
  if (ttl < 0) return "永不过期";
  if (ttl === 0) return "已过期";
  if (ttl < 60) return `${ttl}s`;
  if (ttl < 3600) return `${Math.floor(ttl / 60)}m${ttl % 60}s`;
  if (ttl < 86400) return `${Math.floor(ttl / 3600)}h${Math.floor((ttl % 3600) / 60)}m`;
  return `${Math.floor(ttl / 86400)}d`;
}

function typeBadgeClass(type: string): string {
  switch (type) {
    case "string": return "rd-type-string";
    case "list": return "rd-type-list";
    case "hash": return "rd-type-hash";
    case "set": return "rd-type-set";
    case "zset": return "rd-type-zset";
    default: return "rd-type-other";
  }
}

function typeLabel(type: string): string {
  const map: Record<string, string> = { string: "string", list: "list", hash: "hash", set: "set", zset: "zset", stream: "stream", none: "—" };
  return map[type] || type;
}

interface DbNode { index: number; keyCount: number; keys: RedisKeyEntry[]; loaded: boolean; }

/** 每个 DB Tab 的独立 UI 状态 */
interface DbTabState {
  selectedKey: string | null;
  detail: RedisKeyDetail | null;
  loadingDetail: boolean;
  editingValue: boolean;
  editValueText: string;
  rightTab: "detail" | "console";
  cmd: string;
  cmdResult: string | null;
  executing: boolean;
  expandedNodes: Set<string>;
  cmdHistory: { cmd: string; result: string; success: boolean }[];
  formatJson: boolean;
}

function createDbTabState(): DbTabState {
  return {
    selectedKey: null,
    detail: null,
    loadingDetail: false,
    editingValue: false,
    editValueText: "",
    rightTab: "detail",
    cmd: "",
    cmdResult: null,
    executing: false,
    expandedNodes: new Set(),
    cmdHistory: [],
    formatJson: false,
  };
}

export function RedisPanel({ sourceTabId }: RedisPanelProps) {
  const tabId = sourceTabId;
  const mountedRef = useRef(true);
  const cmdInputRef = useRef<HTMLInputElement>(null);
  const terminalOutputRef = useRef<HTMLDivElement>(null);
  const appTabs = useAppStore((s) => s.tabs);
  const sudoPassword = appTabs.find((t) => t.id === sourceTabId)?.session?.sudo_password ?? "";
  const useSudo = useAppStore((s) => s.redisSudoEnabled);
  const setUseSudo = useAppStore((s) => s.setRedisSudoEnabled);
  const [detecting, setDetecting] = useState(false);
  const [detectResult, setDetectResult] = useState<RedisDetectResult | null>(null);
  const rdCached = loadConnConfig(sourceTabId, "redis");
  const [rdHost, setRdHost] = useState(rdCached?.rdHost as string ?? "127.0.0.1");
  const [rdPort, setRdPort] = useState(rdCached?.rdPort as number ?? 6379);
  // Password is keyed by host+port (Redis has no username)
  const [rdPassword, setRdPassword] = useState(() => loadPassword("redis", rdCached?.rdHost as string ?? "127.0.0.1", rdCached?.rdPort as number ?? 6379, ""));
  const [rdDbIndex, setRdDbIndex] = useState(rdCached?.rdDbIndex as number ?? 0);
  const [dockerContainer, setDockerContainer] = useState(rdCached?.dockerContainer as string ?? "");
  const [useDocker, setUseDocker] = useState(rdCached?.useDocker as boolean ?? false);
  const [clusterMode, setClusterMode] = useState(rdCached?.clusterMode as boolean ?? false);
  const [dbMap, setDbMap] = useState<Map<number, DbNode>>(new Map());
  const [scanningDb, setScanningDb] = useState<number | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
const [confirmDialog, setConfirmDialog] = useState<{ message: string; onConfirm: () => void } | null>(null);
const [inputDialog, setInputDialog] = useState<{ title: string; message: string; defaultValue: string; onSubmit: (val: string) => void } | null>(null);
const [addKeyDialog, setAddKeyDialog] = useState<{ dbIndex: number } | null>(null);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connError, setConnError] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [searchPattern, setSearchPattern] = useState("*");

  // === DB Tab 管理 ===
  const [openDbTabs, setOpenDbTabs] = useState<number[]>([]);
  const [activeDbTab, setActiveDbTab] = useState<number | null>(null);
  const [dbTabStates, setDbTabStates] = useState<Map<number, DbTabState>>(new Map());

  /** 获取当前激活 Tab 的状态 */
  const curTabState = useMemo<DbTabState>(() => {
    if (activeDbTab === null) return createDbTabState();
    return dbTabStates.get(activeDbTab) ?? createDbTabState();
  }, [activeDbTab, dbTabStates]);

  /** 更新当前激活 Tab 的状态 */
  const updateTabState = useCallback((patch: Partial<DbTabState> | ((prev: DbTabState) => Partial<DbTabState>)) => {
    if (activeDbTab === null) return;
    setDbTabStates(prev => {
      const next = new Map(prev);
      const cur = next.get(activeDbTab) ?? createDbTabState();
      const p = typeof patch === "function" ? patch(cur) : patch;
      next.set(activeDbTab, { ...cur, ...p });
      return next;
    });
  }, [activeDbTab]);

  /** 更新任意 Tab 的状态 */
  const updateTabStateById = useCallback((dbIndex: number, patch: Partial<DbTabState> | ((prev: DbTabState) => Partial<DbTabState>)) => {
    setDbTabStates(prev => {
      const next = new Map(prev);
      const cur = next.get(dbIndex) ?? createDbTabState();
      const p = typeof patch === "function" ? patch(cur) : patch;
      next.set(dbIndex, { ...cur, ...p });
      return next;
    });
  }, []);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  // Auto-restore password when connection params change
  useEffect(() => {
    const saved = loadPassword("redis", rdHost, rdPort, "");
    setRdPassword(saved);
  }, [rdHost, rdPort]);

  // 自动滚动终端输出到底部
  useEffect(() => {
    if (terminalOutputRef.current) {
      terminalOutputRef.current.scrollTop = terminalOutputRef.current.scrollHeight;
    }
  }, [curTabState.cmdHistory, curTabState.executing]);

  const detect = useCallback(async () => {
    setDetecting(true);
    try {
      const res = await invoke<RedisDetectResult>("detect_redis", { tabId });
      if (!mountedRef.current) return;
      setDetectResult(res);
      if (!res.host_available && res.docker_containers.length > 0) {
        setUseDocker(true);
        setDockerContainer(res.docker_containers[0].name);
      } else if (res.host_available || res.docker_containers.length === 0) {
        // Host has redis-cli installed, or no Docker containers found — use direct connection
        setUseDocker(false);
      }
    } catch { /* */ } finally { if (mountedRef.current) setDetecting(false); }
  }, [tabId]);
  useEffect(() => { detect(); }, [detect]);

const connParams = useCallback(() => ({
tabId, password: rdPassword, dbIndex: rdDbIndex, host: rdHost, port: rdPort,
dockerContainer: useDocker ? dockerContainer : null, clusterMode,
useSudo, sudoPassword,
}), [tabId, rdPassword, rdDbIndex, rdHost, rdPort, useDocker, dockerContainer, clusterMode, useSudo, sudoPassword]);

const connParamsForDb = useCallback((dbIndex: number) => ({
tabId, password: rdPassword, dbIndex, host: rdHost, port: rdPort,
dockerContainer: useDocker ? dockerContainer : null, clusterMode,
useSudo, sudoPassword,
}), [tabId, rdPassword, rdHost, rdPort, useDocker, dockerContainer, clusterMode, useSudo, sudoPassword]);

  const scanDbKeyCounts = useCallback(async () => {
    setScanningDb(-1);
    try {
      const res = await invoke<string>("redis_exec_cmd", { ...connParams(), command: "INFO keyspace" });
      if (!mountedRef.current) return;
      const keyCounts = new Map<number, number>();
      for (const line of res.split("\n")) {
        const m = line.trim().match(/^db(\d+):keys=(\d+)/);
        if (m) keyCounts.set(parseInt(m[1], 10), parseInt(m[2], 10));
      }
      setDbMap(prev => {
        const next = new Map<number, DbNode>();
        for (let i = 0; i < 16; i++) {
          const existing = prev.get(i);
          next.set(i, { index: i, keyCount: keyCounts.get(i) ?? 0, keys: existing?.keys ?? [], loaded: existing?.loaded ?? false });
        }
        return next;
      });
    } catch {
      setDbMap(prev => {
        const next = new Map<number, DbNode>();
        for (let i = 0; i < 16; i++) {
          const existing = prev.get(i);
          next.set(i, { index: i, keyCount: 0, keys: existing?.keys ?? [], loaded: existing?.loaded ?? false });
        }
        return next;
      });
    } finally { if (mountedRef.current) setScanningDb(null); }
  }, [connParams]);

  const scanDbKeys = useCallback(async (dbIndex: number, pattern?: string) => {
    setScanningDb(dbIndex);
    try {
      const res = await invoke<RedisKeyEntry[]>("redis_scan_keys", { ...connParamsForDb(dbIndex), pattern: pattern ?? "*" });
      if (!mountedRef.current) return;
      setDbMap(prev => { const next = new Map(prev); next.set(dbIndex, { index: dbIndex, keyCount: res.length, keys: res, loaded: true }); return next; });
    } catch { /* */ } finally { if (mountedRef.current) setScanningDb(null); }
  }, [connParamsForDb]);

  const handleDisconnect = useCallback(() => {
    setConnected(false); setConnError(""); setDbMap(new Map());
    setOpenDbTabs([]); setActiveDbTab(null); setDbTabStates(new Map());
    setHistory([]); setExpandedNodes(new Set());
  }, []);

  const handleConnect = useCallback(async () => {
    setConnecting(true); setConnError("");
    try {
      await invoke<boolean>("test_redis_connection", { ...connParams() });
      if (!mountedRef.current) return;
      setConnected(true);
      savePassword("redis", rdHost, rdPort, "", rdPassword);
      saveConnConfig(sourceTabId, "redis", { rdDbIndex, rdHost, rdPort, dockerContainer, useDocker, clusterMode });
      setExpandedNodes(new Set(["conn"]));
      scanDbKeyCounts();
    } catch (e: unknown) {
      if (mountedRef.current) { setConnError(String(e instanceof Error ? e.message : e)); setConnected(false); }
    } finally { if (mountedRef.current) setConnecting(false); }
  }, [connParams, scanDbKeyCounts, sourceTabId, rdPassword, rdDbIndex, rdHost, rdPort, dockerContainer, useDocker, clusterMode]);

  // === 打开/切换/关闭 DB Tab ===
  const openOrSwitchDbTab = useCallback((dbIndex: number) => {
    setOpenDbTabs(prev => prev.includes(dbIndex) ? prev : [...prev, dbIndex]);
    setDbTabStates(prev => {
      if (prev.has(dbIndex)) return prev;
      const next = new Map(prev);
      next.set(dbIndex, createDbTabState());
      return next;
    });
    setActiveDbTab(dbIndex);
    const db = dbMap.get(dbIndex);
    if (!db?.loaded) scanDbKeys(dbIndex);
  }, [dbMap, scanDbKeys]);

  const closeDbTab = useCallback((dbIndex: number, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenDbTabs(prev => {
      const idx = prev.indexOf(dbIndex);
      const next = prev.filter(d => d !== dbIndex);
      if (activeDbTab === dbIndex) {
        if (next.length === 0) { setActiveDbTab(null); }
        else { const newIdx = Math.min(idx, next.length - 1); setActiveDbTab(next[newIdx]); }
      }
      return next;
    });
    setDbTabStates(prev => { const next = new Map(prev); next.delete(dbIndex); return next; });
  }, [activeDbTab]);

  // === Key 操作 ===
  const handleSelectKey = useCallback(async (key: string, dbIndex: number) => {
    updateTabStateById(dbIndex, { selectedKey: key, loadingDetail: true, detail: null, editingValue: false });
    try {
      const res = await invoke<RedisKeyDetail>("redis_get_detail", { ...connParamsForDb(dbIndex), key });
      if (!mountedRef.current) return;
      updateTabStateById(dbIndex, { detail: res, loadingDetail: false });
    } catch (e: unknown) {
      if (mountedRef.current) updateTabStateById(dbIndex, { detail: { key, key_type: "none", ttl: -1, size: 0, value: "", error: String(e instanceof Error ? e.message : e) }, loadingDetail: false });
    }
  }, [connParamsForDb, updateTabStateById]);

  const handleDeleteKey = useCallback((key: string, dbIndex: number) => {
    setConfirmDialog({ message: `确认删除键 "${key}"?`, onConfirm: async () => {
      setConfirmDialog(null);
      try {
        await invoke("redis_delete_key", { ...connParamsForDb(dbIndex), key });
        if (!mountedRef.current) return;
        setDbMap(prev => { const next = new Map(prev); const db = next.get(dbIndex); if (db) next.set(dbIndex, { ...db, keys: db.keys.filter(k => k.key !== key), keyCount: Math.max(0, db.keyCount - 1) }); return next; });
        const ts = dbTabStates.get(dbIndex);
        if (ts?.selectedKey === key) { updateTabStateById(dbIndex, { selectedKey: null, detail: null }); }
      } catch { /* */ }
    }});
  }, [connParamsForDb, dbTabStates, updateTabStateById]);

  const handleSetTtl = useCallback(() => {
    if (activeDbTab === null || !curTabState.detail) return;
    const detail = curTabState.detail;
    setInputDialog({
      title: "设置 TTL", message: `设置 TTL (秒, -1=永不过期)`, defaultValue: detail.ttl > 0 ? String(detail.ttl) : "-1",
      onSubmit: async (val: string) => {
        setInputDialog(null);
        const seconds = parseInt(val, 10);
        if (isNaN(seconds)) return;
        try {
          await invoke("redis_set_ttl", { ...connParamsForDb(activeDbTab), key: detail.key, ttlSeconds: seconds });
          if (!mountedRef.current) return;
          handleSelectKey(detail.key, activeDbTab);
          setDbMap(prev => { const next = new Map(prev); const db = next.get(activeDbTab); if (db) next.set(activeDbTab, { ...db, keys: db.keys.map(k => k.key === detail.key ? { ...k, ttl: seconds } : k) }); return next; });
        } catch (e: unknown) { if (mountedRef.current) updateTabState({ cmdResult: `(error) ${String(e instanceof Error ? e.message : e)}` }); }
      }
    });
  }, [activeDbTab, curTabState, connParamsForDb, handleSelectKey, updateTabState]);

  const handleRenameKey = useCallback(() => {
    if (activeDbTab === null || !curTabState.detail) return;
    const detail = curTabState.detail;
    setInputDialog({
      title: "重命名键", message: "请输入新键名", defaultValue: detail.key,
      onSubmit: async (newKey: string) => {
        setInputDialog(null);
        if (!newKey || newKey === detail.key) return;
        try {
          await invoke("redis_rename_key", { ...connParamsForDb(activeDbTab), key: detail.key, newKey });
          if (!mountedRef.current) return;
          handleSelectKey(newKey, activeDbTab); scanDbKeys(activeDbTab);
        } catch (e: unknown) { if (mountedRef.current) updateTabState({ cmdResult: `(error) ${String(e instanceof Error ? e.message : e)}` }); }
      }
    });
  }, [activeDbTab, curTabState, connParamsForDb, handleSelectKey, scanDbKeys, updateTabState]);

  const handleStartEdit = useCallback(() => {
    if (!curTabState.detail || curTabState.detail.key_type !== "string") return;
    updateTabState({ editValueText: curTabState.detail.value, editingValue: true });
  }, [curTabState, updateTabState]);

  const handleSaveEdit = useCallback(async () => {
    if (activeDbTab === null || !curTabState.detail) return;
    try {
      await invoke("redis_set_value", { ...connParamsForDb(activeDbTab), key: curTabState.detail.key, value: curTabState.editValueText });
      if (!mountedRef.current) return;
      updateTabState({ editingValue: false });
      handleSelectKey(curTabState.detail.key, activeDbTab); scanDbKeys(activeDbTab);
    } catch (e: unknown) { if (mountedRef.current) updateTabState({ cmdResult: `(error) ${String(e instanceof Error ? e.message : e)}` }); }
  }, [activeDbTab, curTabState, connParamsForDb, handleSelectKey, scanDbKeys, updateTabState]);

  const handleExecCmd = useCallback(async () => {
    if (activeDbTab === null) return;
    // 直接从 dbTabStates 读取当前状态，避免闭包问题
    const curState = dbTabStates.get(activeDbTab) ?? createDbTabState();
    const c = curState.cmd.trim();
    if (!c || curState.executing) return;
    updateTabState({ executing: true, cmdResult: null });
    try {
      const res = await invoke<string>("redis_exec_cmd", { ...connParamsForDb(activeDbTab), command: c });
      if (!mountedRef.current) return;
      const isSuccess = !res.startsWith("(error)");
      updateTabState(prev => ({
        executing: false,
        cmdResult: res,
        cmdHistory: [...(prev.cmdHistory || []), { cmd: c, result: res, success: isSuccess }],
        cmd: "",
      }));
      setHistory(prev => [{ cmd: c, timestamp: new Date().toLocaleTimeString(), success: isSuccess }, ...prev].slice(0, 50));
      if (/^(set|del|hset|lpush|rpush|sadd|zadd|hdel|lrem|srem|zrem|expire|persist|rename|setnx)/i.test(c)) {
        scanDbKeys(activeDbTab); scanDbKeyCounts();
      }
    } catch (e: unknown) {
      if (mountedRef.current) {
        const err = `(error) ${String(e instanceof Error ? e.message : e)}`;
        updateTabState(prev => ({
          cmdResult: err, executing: false,
          cmdHistory: [...(prev.cmdHistory || []), { cmd: c, result: err, success: false }],
          cmd: "",
        }));
        setHistory(prev => [{ cmd: c, timestamp: new Date().toLocaleTimeString(), success: false }, ...prev].slice(0, 50));
      }
    }
  }, [activeDbTab, dbTabStates, connParamsForDb, scanDbKeys, scanDbKeyCounts, updateTabState]);

  const handleCmdKeyDown = (e: React.KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); handleExecCmd(); } };

  const toggleNode = useCallback((nodeId: string) => {
    if (activeDbTab === null) return;
    updateTabStateById(activeDbTab, prev => {
      const next = new Set(prev.expandedNodes);
      if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId);
      return { expandedNodes: next };
    });
  }, [activeDbTab, updateTabStateById]);

  const handleSearchInDb = useCallback((dbIndex: number) => { scanDbKeys(dbIndex, searchPattern || "*"); }, [scanDbKeys, searchPattern]);

  const renderKeyTree = (node: TreeNode, depth: number, dbIndex: number, tabState: DbTabState): React.ReactNode[] => {
    const nodes: React.ReactNode[] = [];
    const sortedChildren = Array.from(node.children.values()).sort((a, b) => {
      const aFolder = !a.isLeaf && a.children.size > 0;
      const bFolder = !b.isLeaf && b.children.size > 0;
      if (aFolder && !bFolder) return -1;
      if (!aFolder && bFolder) return 1;
      return a.name.localeCompare(b.name);
    });
    for (const child of sortedChildren) {
      const isFolder = !child.isLeaf && child.children.size > 0;
      const isLeaf = child.isLeaf && child.key;
      const expanded = tabState.expandedNodes.has(`db${dbIndex}:${child.fullPath}`);
      const indent = (depth + 1) * 16 + 8;
      if (isFolder) {
        nodes.push(
          <div key={`db${dbIndex}-${child.fullPath}`} className="rd-tree-folder" style={{ paddingLeft: indent }} onClick={() => toggleNode(`db${dbIndex}:${child.fullPath}`)}>
            <span className="rd-tree-arrow">{expanded ? <Icon name="chevronDown" size={10} /> : <Icon name="chevronRight" size={10} />}</span>
            <span className="rd-tree-folder-icon">{expanded
              ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 7v12a1 1 0 001 1h16a1 1 0 001-1V9a1 1 0 00-1-1h-8l-2-2H4a1 1 0 00-1 1z"/></svg>
              : <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 7v12a1 1 0 001 1h16a1 1 0 001-1V9a1 1 0 00-1-1h-8l-2-2H4a1 1 0 00-1 1z"/></svg>}
            </span>
            <span className="rd-tree-folder-name">{child.name}</span>
            <span className="rd-tree-count">{child.childCount}</span>
          </div>
        );
        if (expanded) nodes.push(...renderKeyTree(child, depth + 1, dbIndex, tabState));
      } else if (isLeaf && child.key) {
        const k = child.key;
        const hasType = k.key_type && k.key_type.length > 0;
        nodes.push(
          <div key={`db${dbIndex}-${child.fullPath}`} className={`rd-key-item ${tabState.selectedKey === k.key ? "selected" : ""}`} style={{ paddingLeft: indent + 18 }} onClick={() => handleSelectKey(k.key, dbIndex)}>
            <span className="rd-key-icon" title={hasType ? typeLabel(k.key_type) : ""}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="7" cy="15" r="4"/><path d="M10.5 12.5L21 2"/><path d="M17 6l3 3"/><path d="M14 9l3 3"/></svg>
            </span>
            <span className="rd-key-name" title={k.key}>{child.name}</span>
            {hasType && <span className="rd-key-ttl">{formatTtl(k.ttl)}</span>}
          </div>
        );
      }
    }
    return nodes;
  };

  const connName = useMemo(() => useDocker ? `Docker: ${dockerContainer}` : `${rdHost}:${rdPort}`, [useDocker, dockerContainer, rdHost, rdPort]);
  const sortedDbs = useMemo(() => Array.from(dbMap.values()).sort((a, b) => a.index - b.index), [dbMap]);
  const connExpanded = expandedNodes.has("conn");

  // 当前激活 Tab 对应的 DB 数据
  const activeDbData = activeDbTab !== null ? dbMap.get(activeDbTab) : null;

  return (
    <div className="rd-page">
      {/* Header — hide when connected */}
      {!connected && (
        <div className="rd-page-header">
          <div className="rd-header-title">
            <span className="rd-title-text">Redis 管理</span>
            {detectResult && detectResult.host_available && (<span className="rd-status-badge running">主机</span>)}
            {detectResult && detectResult.docker_containers.length > 0 && (<span className="rd-status-badge running">Docker ({detectResult.docker_containers.length})</span>)}
            {detectResult && !detectResult.host_available && detectResult.docker_containers.length === 0 && (<span className="rd-status-badge stopped">未检测到</span>)}
          </div>
          <div className="dialog-header-actions">
            <label className="sudo-switch" title="非root用户需要开启sudo才能访问Redis">
              <input type="checkbox" checked={useSudo} onChange={(e) => setUseSudo(e.target.checked)} />
              <span className="sudo-switch-slider" />
              <span className="sudo-switch-label">sudo</span>
            </label>
            <button className="rd-refresh-btn" onClick={detect} title="重新检测" disabled={detecting}>
              {detecting ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle></svg> : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>}
            </button>
          </div>
        </div>
      )}

      {/* Connection form */}
      {!connected && (
        <>
          {detecting && !detectResult ? (
            <div className="rd-connect-area">
              <div className="rd-placeholder-fullscreen">
                <div style={{ textAlign: "center" }}>
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ marginBottom: 12, color: "var(--accent-primary)" }}>
                    <circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle>
                  </svg>
                  <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text-secondary)" }}>正在检测可连接 Redis 信息…</div>
                </div>
              </div>
            </div>
          ) : detectResult && !detectResult.host_available && detectResult.docker_containers.length === 0 ? (
            <div className="rd-connect-area">
              <div className="rd-placeholder-fullscreen">
                <div style={{ textAlign: "center" }}>
                  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ opacity: 0.3, marginBottom: 12 }}>
                    <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>
                  </svg>
                  <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>未检测到 Redis</div>
                  <div style={{ fontSize: 12 }}>该服务器上未安装 Redis，也未发现相关 Docker 容器</div>
                </div>
              </div>
            </div>
          ) : (
            <div className="rd-connect-form">
              <div className="rd-form-header">
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>
                </svg>
                <div className="rd-form-header-title">连接到 Redis</div>
                <div className="rd-form-header-sub">填写连接信息以管理键值数据</div>
              </div>
              <>
                  {detectResult && detectResult.host_available && detectResult.docker_containers.length > 0 && (
                    <div className="rd-form-row">
                      <label>连接方式</label>
                      <div className="seg-group">
                        <button className={`seg-btn ${!useDocker ? "active" : ""}`} onClick={() => setUseDocker(false)}>直接连接</button>
                        <button className={`seg-btn ${useDocker ? "active" : ""}`} onClick={() => setUseDocker(true)}>Docker</button>
                      </div>
                    </div>
                  )}
                  {useDocker && detectResult && detectResult.docker_containers.length > 0 ? (
                    <div className="rd-form-row">
                      <label>容器</label>
                      <select value={dockerContainer} onChange={(e) => setDockerContainer(e.target.value)}>
                        {detectResult.docker_containers.map((c: DockerRedisContainer) => (<option key={c.id} value={c.name}>{c.name}</option>))}
                      </select>
                    </div>
                  ) : (
                    <div className="rd-form-row rd-form-row-2">
                      <div><label>主机</label><input type="text" value={rdHost} onChange={(e) => setRdHost(e.target.value)} placeholder="127.0.0.1" /></div>
                      <div><label>端口</label><input type="number" value={rdPort} onChange={(e) => setRdPort(Number(e.target.value))} /></div>
                    </div>
                  )}
                  <div className="rd-form-row">
                    <label>密码</label>
                    <div className="rd-input-with-toggle">
                      <input type={showPassword ? "text" : "password"} value={rdPassword} onChange={(e) => setRdPassword(e.target.value)} placeholder="••••••••" />
                      <button className="rd-toggle-btn" type="button" onClick={() => setShowPassword(!showPassword)} title={showPassword ? "隐藏密码" : "显示密码"}>
                        {showPassword
                          ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                          : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>}
                      </button>
                    </div>
                  </div>
                  <div className="rd-form-row">
                    <label>连接模式</label>
                    <div className="seg-group">
                      <button className={`seg-btn ${!clusterMode ? "active" : ""}`} onClick={() => setClusterMode(false)}>直连</button>
                      <button className={`seg-btn ${clusterMode ? "active" : ""}`} onClick={() => setClusterMode(true)}>集群</button>
                    </div>
                  </div>
                  {connError && (
                    <div className="rd-conn-error-box">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                      <span>{connError}</span>
                    </div>
                  )}
                  <div className="rd-form-actions">
                    <button className="rd-connect-btn" onClick={handleConnect} disabled={connecting}>{connecting ? "连接中…" : "连接"}</button>
                  </div>
                </>
            </div>
          )}
        </>
      )}

      {/* Connected: RDM-style tree + detail */}
      {connected && (
        <div className="rd-browser">
          <Allotment>
            {/* Left sidebar: connection + DB list */}
            <Allotment.Pane minSize={180} preferredSize={260} snap>
              <div className="rd-sidebar">
                <div className="rd-sidebar-scroll">
                  {/* 连接节点 - 始终展开，不支持收起 */}
                  <div className="rd-tree-conn-node expanded">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="rd-tree-conn-icon">
                      <ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
                    </svg>
                    <span className="rd-tree-conn-name" title={connName}>{connName}</span>
                    {scanningDb === -1 && <span className="rd-tree-loading">…</span>}
                  </div>
                  <>
                    {sortedDbs.length === 0 && scanningDb === -1 && <div className="rd-tree-placeholder">加载中…</div>}
                    {sortedDbs.map((db) => {
                      const dbScanning = scanningDb === db.index;
                      const dbSelected = activeDbTab === db.index;
                      return (
                        <div key={db.index}>
                          <div
                            className={`rd-tree-db-node ${dbSelected ? "selected" : ""}`}
                            style={{ paddingLeft: 32 }}
                            onClick={() => openOrSwitchDbTab(db.index)}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="rd-tree-db-icon">
                              <ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
                            </svg>
                            <span className="rd-tree-db-name">db{db.index}</span>
                            <span className="rd-tree-db-count">({db.keyCount})</span>
                            {dbScanning && <span className="rd-tree-loading">…</span>}
                          </div>
                        </div>
                      );
                    })}
                  </>
                </div>
              </div>
            </Allotment.Pane>

            {/* Middle + Right: DB Tab content */}
            <Allotment.Pane minSize={400}>
              <div className="rd-dbtab-container">
                  {/* DB Tab bar - 始终显示，包含断开连接按钮 */}
                  <div className="rd-dbtab-bar">
                    <div className="rd-dbtab-tabs">
                      {openDbTabs.map((dbIdx) => (
                        <div
                          key={dbIdx}
                          className={`rd-dbtab-tab ${activeDbTab === dbIdx ? "active" : ""}`}
                          onClick={() => setActiveDbTab(dbIdx)}
                        >
                          <span className="rd-dbtab-label">db{dbIdx}</span>
                          <button className="rd-dbtab-close" onClick={(e) => closeDbTab(dbIdx, e)} title="关闭">
                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="rd-dbtab-toolbar">
                      <button className="rd-tab-action-btn rd-disconnect-btn" onClick={handleDisconnect} title="断开连接">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>
                      </button>
                    </div>
                  </div>

                {/* Tab content area */}
                {activeDbTab === null ? (
                  <div className="rd-detail-placeholder">
                    <div style={{ textAlign: "center" }}>
                      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ opacity: 0.2, marginBottom: 12 }}>
                        <ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
                      </svg>
                      <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 4 }}>点击左侧数据库打开 Tab</div>
                      <div style={{ fontSize: 12 }}>选择一个数据库开始浏览键</div>
                    </div>
                  </div>
                ) : (
                  <Allotment vertical={false}>
                    {/* Middle: key tree */}
                    <Allotment.Pane minSize={250} preferredSize={380}>
                      <div className="rd-keylist-panel">
                        <div className="rd-keylist-header">
                          <span className="rd-keylist-title">db{activeDbTab} 的键</span>
                          <div className="rd-keylist-header-actions">
                            <span className="rd-keylist-count">
                              {activeDbData?.loaded ? `${activeDbData.keys.length} 个键` : "加载中…"}
                            </span>
                            <button className="rd-tab-action-btn" onClick={() => activeDbTab !== null && scanDbKeys(activeDbTab)} title="刷新键列表" disabled={scanningDb === activeDbTab}>
                              {scanningDb === activeDbTab ? (
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle></svg>
                              ) : (
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>
                              )}
                            </button>
                            <button className="rd-tab-action-btn" onClick={() => setAddKeyDialog({ dbIndex: activeDbTab })} title="新增键">
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                            </button>
                          </div>
                        </div>
                        <div className="rd-keylist-body">
                          {(() => {
                            if (!activeDbData) return <div className="rd-keylist-empty">加载中…</div>;
                            if (scanningDb === activeDbTab && !activeDbData.loaded) return <div className="rd-keylist-empty">扫描中…</div>;
                            if (activeDbData.keys.length === 0) return <div className="rd-keylist-empty">无键</div>;
                            const tree = buildKeyTree(activeDbData.keys);
                            return renderKeyTree(tree, 0, activeDbTab, curTabState);
                          })()}
                        </div>
                      </div>
                    </Allotment.Pane>

                    {/* Right: detail / console */}
                    <Allotment.Pane minSize={300}>
                      <div className="rd-detail-panel">
                        <div className="rd-tab-bar">
                          <div className="rd-tab-tabs">
                            <button className={`rd-tab-btn ${curTabState.rightTab === "detail" ? "active" : ""}`} onClick={() => updateTabState({ rightTab: "detail" })}>键详情</button>
                            <button className={`rd-tab-btn ${curTabState.rightTab === "console" ? "active" : ""}`} onClick={() => updateTabState({ rightTab: "console" })}>命令行</button>
                          </div>
                          <div className="rd-tab-actions">
                          </div>
                        </div>

                        {/* === 键详情 === */}
                        {curTabState.rightTab === "detail" && (
                          <>
                            {curTabState.detail?.error && (<div className="rd-error-box">! {curTabState.detail.error}</div>)}
                            {curTabState.loadingDetail && (<div className="rd-detail-placeholder">加载中…</div>)}

                            {curTabState.detail && !curTabState.detail.error && !curTabState.loadingDetail && (
                              <div className="rd-detail-content">
                                {/* 顶部：键名 + 操作按钮 */}
                                <div className="rd-detail-header">
                                  <span className="rd-detail-key" title={curTabState.detail.key}>{curTabState.detail.key}</span>
                                  <div className="rd-detail-actions">
                                    <button className="rd-action-btn" onClick={handleSetTtl} title="设置 TTL">
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                                    </button>
                                    <button className="rd-action-btn" onClick={handleRenameKey} title="重命名">
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V7"/><path d="M3 7l9 6 9-6"/></svg>
                                    </button>
                                    {curTabState.detail.key_type === "string" && !curTabState.editingValue && (
                                      <button className="rd-action-btn" onClick={handleStartEdit} title="编辑值">
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                                      </button>
                                    )}
                                    <button className="rd-action-btn rd-copy-btn" onClick={() => { navigator.clipboard.writeText(curTabState.detail!.value); }} title="复制值">
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9"/></svg>
                                    </button>
                                    <button className="rd-action-btn rd-delete-icon-btn" onClick={() => activeDbTab !== null && handleDeleteKey(curTabState.detail!.key, activeDbTab)} title="删除此键">
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6"/><path d="M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                                    </button>
                                  </div>
                                </div>

                                {/* 标签栏 - 类型、TTL、大小、JSON开关 */}
                                <div className="rd-detail-tags-bar">
                                  <span className={`rd-detail-tag type-tag ${typeBadgeClass(curTabState.detail.key_type)}`}>{typeLabel(curTabState.detail.key_type)}</span>
                                  <span className="rd-detail-tag">TTL: {formatTtl(curTabState.detail.ttl)}</span>
                                  {curTabState.detail.size > 0 && <span className="rd-detail-tag">{curTabState.detail.size} 字节</span>}
                                  <div className="rd-json-switch-wrap" title="JSON 格式化">
                                    <span className="rd-json-switch-label">JSON</span>
                                    <button 
                                      className={`rd-json-switch ${curTabState.formatJson ? "on" : "off"}`} 
                                      onClick={() => updateTabState({ formatJson: !curTabState.formatJson })} 
                                    >
                                      <span className="rd-json-switch-knob" />
                                    </button>
                                  </div>
                                </div>

                                {/* 内容区域 — 根据类型分别渲染 */}
                                {curTabState.editingValue ? (
                                  <div className="rd-edit-value-area">
                                    <textarea className="rd-edit-textarea" value={curTabState.editValueText} onChange={(e) => updateTabState({ editValueText: e.target.value })} spellCheck={false} autoFocus />
                                    <div className="rd-edit-actions">
                                      <button className="rd-edit-save-btn" onClick={handleSaveEdit}>保存</button>
                                      <button className="rd-edit-cancel-btn" onClick={() => updateTabState({ editingValue: false })}>取消</button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="rd-value-viewer-wrap">
                                    {(() => {
                                      const d = curTabState.detail!;
                                      const raw = d.value;
                                      // 尝试解析为 JSON 以做结构化展示
                                      let parsed: unknown = null;
                                      if (curTabState.formatJson || d.key_type !== "string") {
                                        try { parsed = JSON.parse(raw); } catch { parsed = null; }
                                      }

                                      if (d.key_type === "string") {
                                        // string 类型：纯文本展示，可开 JSON 格式化
                                        if (curTabState.formatJson && parsed !== null) {
                                          return <pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre>;
                                        }
                                        return <pre className="rd-value-viewer">{raw}</pre>;
                                      }

                                      if (d.key_type === "hash" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                                        const entries = Object.entries(parsed as Record<string, unknown>);
                                        return (
                                          <div className="rd-struct-view">
                                            <div className="rd-struct-header">
                                              <span>{entries.length} 个字段{d.size > entries.length ? ` (共 ${d.size})` : ""}</span>
                                            </div>
                                            <div className="rd-struct-table-wrap">
                                              <table className="rd-struct-table">
                                                <thead><tr><th>字段</th><th>值</th></tr></thead>
                                                <tbody>
                                                  {entries.map(([k, v], i) => (
                                                    <tr key={i}>
                                                      <td className="rd-struct-key">{k}</td>
                                                      <td className="rd-struct-val">{typeof v === "string" ? v : JSON.stringify(v)}</td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                            <details className="rd-raw-json-toggle"><summary>查看原始 JSON</summary><pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre></details>
                                          </div>
                                        );
                                      }

                                      if (d.key_type === "list" && Array.isArray(parsed)) {
                                        return (
                                          <div className="rd-struct-view">
                                            <div className="rd-struct-header">
                                              <span>{parsed.length} 个元素{d.size > parsed.length ? ` (共 ${d.size})` : ""}</span>
                                            </div>
                                            <div className="rd-struct-table-wrap">
                                              <table className="rd-struct-table">
                                                <thead><tr><th style={{ width: 48 }}>#</th><th>值</th></tr></thead>
                                                <tbody>
                                                  {parsed.map((v, i) => (
                                                    <tr key={i}>
                                                      <td className="rd-struct-idx">{i}</td>
                                                      <td className="rd-struct-val">{typeof v === "string" ? v : JSON.stringify(v)}</td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                            <details className="rd-raw-json-toggle"><summary>查看原始 JSON</summary><pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre></details>
                                          </div>
                                        );
                                      }

                                      if (d.key_type === "set" && Array.isArray(parsed)) {
                                        return (
                                          <div className="rd-struct-view">
                                            <div className="rd-struct-header">
                                              <span>{parsed.length} 个成员{d.size > parsed.length ? ` (共 ${d.size})` : ""}</span>
                                            </div>
                                            <div className="rd-struct-table-wrap">
                                              <table className="rd-struct-table">
                                                <thead><tr><th style={{ width: 48 }}>#</th><th>成员</th></tr></thead>
                                                <tbody>
                                                  {parsed.map((v, i) => (
                                                    <tr key={i}>
                                                      <td className="rd-struct-idx">{i}</td>
                                                      <td className="rd-struct-val">{typeof v === "string" ? v : JSON.stringify(v)}</td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                            <details className="rd-raw-json-toggle"><summary>查看原始 JSON</summary><pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre></details>
                                          </div>
                                        );
                                      }

                                      if (d.key_type === "zset" && Array.isArray(parsed)) {
                                        const items = parsed as Array<Record<string, unknown>>;
                                        return (
                                          <div className="rd-struct-view">
                                            <div className="rd-struct-header">
                                              <span>{items.length} 个成员{d.size > items.length ? ` (共 ${d.size})` : ""}</span>
                                            </div>
                                            <div className="rd-struct-table-wrap">
                                              <table className="rd-struct-table">
                                                <thead><tr><th style={{ width: 80 }}>分数</th><th>成员</th></tr></thead>
                                                <tbody>
                                                  {items.map((item, i) => (
                                                    <tr key={i}>
                                                      <td className="rd-struct-score">{String(item.score ?? "")}</td>
                                                      <td className="rd-struct-val">{typeof item.member === "string" ? item.member : JSON.stringify(item.member)}</td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                            <details className="rd-raw-json-toggle"><summary>查看原始 JSON</summary><pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre></details>
                                          </div>
                                        );
                                      }

                                      // 其他类型 / 解析失败：回退到纯文本
                                      if (curTabState.formatJson && parsed !== null) {
                                        return <pre className="rd-value-viewer rd-value-json">{JSON.stringify(parsed, null, 2)}</pre>;
                                      }
                                      return <pre className="rd-value-viewer">{raw}</pre>;
                                    })()}
                                  </div>
                                )}
                              </div>
                            )}

                            {!curTabState.detail && !curTabState.loadingDetail && (
                              <div className="rd-detail-placeholder">
                                <div style={{ textAlign: "center" }}>
                                  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ opacity: 0.2, marginBottom: 12 }}>
                                    <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>
                                  </svg>
                                  <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 4 }}>选择一个键查看详情</div>
                                  <div style={{ fontSize: 12 }}>在中间面板选择键进行浏览</div>
                                </div>
                              </div>
                            )}
                          </>
                        )}

                        {/* === 命令行 — 终端风格 === */}
                        {curTabState.rightTab === "console" && (
                          <div className="rd-console-tab-content">
                            {/* Terminal output area */}
                            <div className="rd-terminal-output" ref={terminalOutputRef}>
                              <div className="rd-terminal-welcome">欢迎使用 Redis 命令行控制台</div>
                              {curTabState.cmdHistory?.map((entry, i) => (
                                <div key={i} className="rd-terminal-entry">
                                  <div className="rd-terminal-line">
                                    <span className="rd-terminal-prompt">{activeDbTab !== null ? `db${activeDbTab}` : "redis"}&gt;</span>
                                    <span className="rd-terminal-cmd">{entry.cmd}</span>
                                  </div>
                                  {entry.result !== null && entry.result !== undefined && (
                                    <pre className={`rd-terminal-result ${entry.success ? "" : "error"}`}>{entry.result || "(nil)"}</pre>
                                  )}
                                </div>
                              ))}
                              {curTabState.executing && (
                                <div className="rd-terminal-entry">
                                  <div className="rd-terminal-line">
                                    <span className="rd-terminal-prompt">{activeDbTab !== null ? `db${activeDbTab}` : "redis"}&gt;</span>
                                    <span className="rd-terminal-cmd">{curTabState.cmd}</span>
                                    <span className="rd-terminal-executing"><Icon name="clock" size={12} /></span>
                                  </div>
                                </div>
                              )}
                            </div>

                             {/* Input bar at bottom */}
                             <div className="rd-console-bar rd-terminal-input-bar">
                               <span className="rd-terminal-prompt-label">{activeDbTab !== null ? `db${activeDbTab}>` : "redis>"}</span>
                               <div className="rd-terminal-input-wrapper">
                                 <input
                                   ref={cmdInputRef}
                                   className="rd-cmd-input rd-terminal-input"
                                   type="text"
                                   value={curTabState.cmd}
                                   onChange={(e) => {
                                     const val = e.target.value;
                                     const upper = val.toUpperCase().trim();
                                     // 检测是否刚从 datalist 选择了某个命令
                                     const cmdTemplates: Record<string, string> = {
                                       "GET": "GET [key]",
                                       "SET": "SET [key] [value]",
                                       "DEL": "DEL [key1] [key2...]",
                                       "EXISTS": "EXISTS [key]",
                                       "TYPE": "TYPE [key]",
                                       "KEYS": "KEYS [pattern]",
                                       "SCAN": "SCAN [cursor]",
                                       "TTL": "TTL [key]",
                                       "EXPIRE": "EXPIRE [key] [seconds]",
                                       "PERSIST": "PERSIST [key]",
                                       "RENAME": "RENAME [key] [newkey]",
                                       "HGET": "HGET [key] [field]",
                                       "HSET": "HSET [key] [field] [value]",
                                       "HGETALL": "HGETALL [key]",
                                       "HDEL": "HDEL [key] [field]",
                                       "HMSET": "HMSET [key] [field1] [value1] [field2] [value2]",
                                       "HLEN": "HLEN [key]",
                                       "LLEN": "LLEN [key]",
                                       "LRANGE": "LRANGE [key] [start] [stop]",
                                       "LPUSH": "LPUSH [key] [value1] [value2...]",
                                       "RPUSH": "RPUSH [key] [value1] [value2...]",
                                       "LPOP": "LPOP [key] [count]",
                                       "RPOP": "RPOP [key] [count]",
                                       "SCARD": "SCARD [key]",
                                       "SADD": "SADD [key] [member1] [member2...]",
                                       "SMEMBERS": "SMEMBERS [key]",
                                       "SREM": "SREM [key] [member1] [member2...]",
                                       "ZCARD": "ZCARD [key]",
                                       "ZADD": "ZADD [key] [score1] [member1] [score2] [member2]",
                                       "ZRANGE": "ZRANGE [key] [start] [stop]",
                                       "ZREM": "ZREM [key] [member1] [member2...]",
                                       "INCR": "INCR [key]",
                                       "DECR": "DECR [key]",
                                       "INCRBY": "INCRBY [key] [increment]",
                                       "DECRBY": "DECRBY [key] [decrement]",
                                       "APPEND": "APPEND [key] [value]",
                                       "STRLEN": "STRLEN [key]",
                                       "PING": "PING",
                                       "INFO": "INFO [section]",
                                       "DBSIZE": "DBSIZE",
                                       "FLUSHDB": "FLUSHDB",
                                       "FLUSHALL": "FLUSHALL",
                                       "SELECT": "SELECT [index]",
                                       "AUTH": "AUTH [password]",
                                       "ECHO": "ECHO [message]",
                                       "MGET": "MGET [key1] [key2...]",
                                       "MSET": "MSET [key1] [value1] [key2] [value2]",
                                       "SETEX": "SETEX [key] [seconds] [value]",
                                       "SETNX": "SETNX [key] [value]",
                                       "GETSET": "GETSET [key] [value]",
                                     };
                                     const template = cmdTemplates[upper];
                                     // 判断用户是否刚选择了一个命令（输入值是命令名本身或命令名加空格）
                                     if (template && (val === upper || val === upper + " ") && curTabState.cmd !== template) {
                                       updateTabState({ cmd: template });
                                       // 选中第一个占位符让用户直接替换
                                       setTimeout(() => {
                                         const input = cmdInputRef.current;
                                         if (input) {
                                           const startIdx = template.indexOf("[");
                                           const endIdx = template.indexOf("]") + 1;
                                           if (startIdx >= 0 && endIdx > 0) {
                                             input.focus();
                                             input.setSelectionRange(startIdx, endIdx);
                                           } else {
                                             input.focus();
                                             input.setSelectionRange(template.length, template.length);
                                           }
                                         }
                                       }, 0);
                                     } else {
                                       updateTabState({ cmd: val });
                                     }
                                   }}
                                   onKeyDown={handleCmdKeyDown}
                                   placeholder="输入 Redis 命令... (回车执行)"
                                   spellCheck={false}
                                   autoFocus
                                   list="redis-cmd-suggestions"
                                 />
                                 <datalist id="redis-cmd-suggestions">
                                   <option value="GET" />
                                   <option value="SET" />
                                   <option value="DEL" />
                                   <option value="EXISTS" />
                                   <option value="TYPE" />
                                   <option value="KEYS" />
                                   <option value="SCAN" />
                                   <option value="TTL" />
                                   <option value="EXPIRE" />
                                   <option value="PERSIST" />
                                   <option value="RENAME" />
                                   <option value="HGET" />
                                   <option value="HSET" />
                                   <option value="HGETALL" />
                                   <option value="HDEL" />
                                   <option value="HMSET" />
                                   <option value="HLEN" />
                                   <option value="LLEN" />
                                   <option value="LRANGE" />
                                   <option value="LPUSH" />
                                   <option value="RPUSH" />
                                   <option value="LPOP" />
                                   <option value="RPOP" />
                                   <option value="SCARD" />
                                   <option value="SADD" />
                                   <option value="SMEMBERS" />
                                   <option value="SREM" />
                                   <option value="ZCARD" />
                                   <option value="ZADD" />
                                   <option value="ZRANGE" />
                                   <option value="ZREM" />
                                   <option value="INCR" />
                                   <option value="DECR" />
                                   <option value="INCRBY" />
                                   <option value="DECRBY" />
                                   <option value="APPEND" />
                                   <option value="STRLEN" />
                                   <option value="PING" />
                                   <option value="INFO" />
                                   <option value="DBSIZE" />
                                   <option value="FLUSHDB" />
                                   <option value="FLUSHALL" />
                                   <option value="SELECT" />
                                   <option value="AUTH" />
                                   <option value="ECHO" />
                                   <option value="MGET" />
                                   <option value="MSET" />
                                   <option value="SETEX" />
                                   <option value="SETNX" />
                                   <option value="GETSET" />
                                 </datalist>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    </Allotment.Pane>
                  </Allotment>
                )}
              </div>
            </Allotment.Pane>
          </Allotment>
        </div>
      )}

      {/* Custom dialogs */}
      {confirmDialog && (
        <ConfirmDialog
          message={confirmDialog.message}
          confirmLabel="确认"
          cancelLabel="取消"
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => setConfirmDialog(null)}
        />
      )}
      {inputDialog && (
        <InputDialog
          title={inputDialog.title}
          message={inputDialog.message}
          defaultValue={inputDialog.defaultValue}
          submitLabel="确认"
          cancelLabel="取消"
          onSubmit={inputDialog.onSubmit}
          onCancel={() => setInputDialog(null)}
        />
      )}
      {addKeyDialog && (
        <AddKeyDialog
          dbIndex={addKeyDialog.dbIndex}
          onCancel={() => setAddKeyDialog(null)}
          onSubmit={async (key, type, value, ttl) => {
            const dbIndex = addKeyDialog.dbIndex;
            setAddKeyDialog(null);
            try {
              let cmd: string;
              switch (type) {
                case "string":
                  cmd = `SET ${JSON.stringify(key)} ${JSON.stringify(value)}`;
                  break;
                case "hash": {
                  const lines = value.split("\n").filter(l => l.trim());
                  const pairs: string[] = [];
                  for (const line of lines) {
                    const sep = line.indexOf(" ");
                    if (sep > 0) {
                      pairs.push(JSON.stringify(line.slice(0, sep)), JSON.stringify(line.slice(sep + 1)));
                    }
                  }
                  cmd = `HSET ${JSON.stringify(key)} ${pairs.join(" ")}`;
                  break;
                }
                case "list": {
                  const items = value.split("\n").filter(l => l.trim()).map(l => JSON.stringify(l.trim()));
                  cmd = `RPUSH ${JSON.stringify(key)} ${items.join(" ")}`;
                  break;
                }
                case "set": {
                  const items = value.split("\n").filter(l => l.trim()).map(l => JSON.stringify(l.trim()));
                  cmd = `SADD ${JSON.stringify(key)} ${items.join(" ")}`;
                  break;
                }
                case "zset": {
                  const lines = value.split("\n").filter(l => l.trim());
                  const pairs: string[] = [];
                  for (const line of lines) {
                    const sep = line.indexOf(" ");
                    if (sep > 0) {
                      const score = line.slice(0, sep);
                      const member = line.slice(sep + 1);
                      pairs.push(score, JSON.stringify(member));
                    }
                  }
                  cmd = `ZADD ${JSON.stringify(key)} ${pairs.join(" ")}`;
                  break;
                }
                default:
                  cmd = `SET ${JSON.stringify(key)} ${JSON.stringify(value)}`;
              }
              await invoke<string>("redis_exec_cmd", { ...connParamsForDb(dbIndex), command: cmd });
              if (!mountedRef.current) return;
              if (ttl > 0) {
                await invoke("redis_set_ttl", { ...connParamsForDb(dbIndex), key, ttlSeconds: ttl });
              }
              if (!mountedRef.current) return;
              scanDbKeys(dbIndex); scanDbKeyCounts();
              handleSelectKey(key, dbIndex);
            } catch (e: unknown) {
              if (mountedRef.current) setConfirmDialog({ message: `新增键失败: ${String(e instanceof Error ? e.message : e)}`, onConfirm: () => setConfirmDialog(null) });
            }
          }}
        />
      )}
    </div>
  );
}

/* === 新增键弹框组件 === */
type KeyType = "string" | "hash" | "list" | "set" | "zset";

interface HashEntry { field: string; value: string; }
interface ZsetEntry { score: string; member: string; }

function AddKeyDialog({ dbIndex, onSubmit, onCancel }: { dbIndex: number; onSubmit: (key: string, type: KeyType, value: string, ttl: number) => void; onCancel: () => void }) {
  const [key, setKey] = useState("");
  const [type, setType] = useState<KeyType>("string");
  const [strValue, setStrValue] = useState("");
  // hash 条目
  const [hashEntries, setHashEntries] = useState<HashEntry[]>([{ field: "", value: "" }]);
  // list / set 条目
  const [listEntries, setListEntries] = useState<string[]>([""]);
  // zset 条目
  const [zsetEntries, setZsetEntries] = useState<ZsetEntry[]>([{ score: "", member: "" }]);
  const [ttl, setTtl] = useState(-1);
  const keyRef = useRef<HTMLInputElement>(null);
  useEffect(() => { keyRef.current?.focus(); }, []);

  // 切换类型时重置条目
  const switchType = (t: KeyType) => {
    setType(t);
    setStrValue("");
    setHashEntries([{ field: "", value: "" }]);
    setListEntries([""]);
    setZsetEntries([{ score: "", member: "" }]);
  };

  // 构建最终值字符串
  const buildValue = (): string => {
    switch (type) {
      case "string":
        return strValue;
      case "hash": {
        const valid = hashEntries.filter(e => e.field.trim() && e.value.trim());
        return valid.map(e => `${e.field} ${e.value}`).join("\n");
      }
      case "list":
      case "set": {
        const valid = listEntries.filter(v => v.trim());
        return valid.join("\n");
      }
      case "zset": {
        const valid = zsetEntries.filter(e => e.score.trim() && e.member.trim());
        return valid.map(e => `${e.score} ${e.member}`).join("\n");
      }
    }
  };

  const canSubmit = key.trim().length > 0 && buildValue().trim().length > 0;

  // hash 条目操作
  const addHashEntry = () => setHashEntries(prev => [...prev, { field: "", value: "" }]);
  const removeHashEntry = (idx: number) => setHashEntries(prev => prev.filter((_, i) => i !== idx));
  const updateHashEntry = (idx: number, field: keyof HashEntry, val: string) =>
    setHashEntries(prev => prev.map((e, i) => i === idx ? { ...e, [field]: val } : e));

  // list/set 条目操作
  const addListEntry = () => setListEntries(prev => [...prev, ""]);
  const removeListEntry = (idx: number) => setListEntries(prev => prev.filter((_, i) => i !== idx));
  const updateListEntry = (idx: number, val: string) =>
    setListEntries(prev => prev.map((v, i) => i === idx ? val : v));

  // zset 条目操作
  const addZsetEntry = () => setZsetEntries(prev => [...prev, { score: "", member: "" }]);
  const removeZsetEntry = (idx: number) => setZsetEntries(prev => prev.filter((_, i) => i !== idx));
  const updateZsetEntry = (idx: number, field: keyof ZsetEntry, val: string) =>
    setZsetEntries(prev => prev.map((e, i) => i === idx ? { ...e, [field]: val } : e));

  const handleSubmit = () => {
    if (canSubmit) onSubmit(key.trim(), type, buildValue(), ttl);
  };

  const removeIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
      <line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/>
    </svg>
  );
  const addIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  );

  return (
    <div className="dialog-overlay" onClick={onCancel}>
      <div className="dialog-content dialog-confirm rd-addkey-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="confirm-header">
          <span className="confirm-icon">+</span>
          <h2>新增键 (db{dbIndex})</h2>
        </div>
        <div className="confirm-body">
          <div className="rd-addkey-field">
            <label>键名</label>
            <input ref={keyRef} type="text" className="dialog-input" value={key} placeholder="请输入键名" onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (type === "string") handleSubmit(); } }} />
          </div>
          <div className="rd-addkey-field">
            <label>类型</label>
            <div className="seg-group rd-addkey-type-seg">
              {(["string", "hash", "list", "set", "zset"] as KeyType[]).map(t => (
                <button key={t} className={`seg-btn ${type === t ? "active" : ""}`} onClick={() => switchType(t)}>{t}</button>
              ))}
            </div>
          </div>

          {type === "string" && (
            <div className="rd-addkey-field">
              <label>值</label>
              <textarea className="rd-addkey-textarea" value={strValue} placeholder="输入字符串值" onChange={(e) => setStrValue(e.target.value)} spellCheck={false} />
            </div>
          )}

          {type === "hash" && (
            <div className="rd-addkey-field">
              <label>字段值对</label>
              <div className="rd-addkey-entries">
                {hashEntries.map((entry, idx) => (
                  <div key={idx} className="rd-addkey-entry-row rd-addkey-entry-2col">
                    <input type="text" className="dialog-input rd-addkey-entry-input" placeholder="字段名" value={entry.field}
                      onChange={(e) => updateHashEntry(idx, "field", e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === hashEntries.length - 1) addHashEntry(); } }} />
                    <input type="text" className="dialog-input rd-addkey-entry-input" placeholder="值" value={entry.value}
                      onChange={(e) => updateHashEntry(idx, "value", e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === hashEntries.length - 1) addHashEntry(); } }} />
                    <button className="rd-addkey-entry-del" onClick={() => removeHashEntry(idx)} title="删除此行" disabled={hashEntries.length <= 1}>{removeIcon}</button>
                  </div>
                ))}
                <button className="rd-addkey-entry-add" onClick={addHashEntry}>{addIcon} 添加字段</button>
              </div>
            </div>
          )}

          {type === "list" && (
            <div className="rd-addkey-field">
              <label>元素列表</label>
              <div className="rd-addkey-entries">
                {listEntries.map((val, idx) => (
                  <div key={idx} className="rd-addkey-entry-row rd-addkey-entry-1col">
                    <input type="text" className="dialog-input rd-addkey-entry-input" placeholder={`元素 ${idx + 1}`} value={val}
                      onChange={(e) => updateListEntry(idx, e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === listEntries.length - 1) addListEntry(); } }} />
                    <button className="rd-addkey-entry-del" onClick={() => removeListEntry(idx)} title="删除此行" disabled={listEntries.length <= 1}>{removeIcon}</button>
                  </div>
                ))}
                <button className="rd-addkey-entry-add" onClick={addListEntry}>{addIcon} 添加元素</button>
              </div>
            </div>
          )}

          {type === "set" && (
            <div className="rd-addkey-field">
              <label>成员列表</label>
              <div className="rd-addkey-entries">
                {listEntries.map((val, idx) => (
                  <div key={idx} className="rd-addkey-entry-row rd-addkey-entry-1col">
                    <input type="text" className="dialog-input rd-addkey-entry-input" placeholder={`成员 ${idx + 1}`} value={val}
                      onChange={(e) => updateListEntry(idx, e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === listEntries.length - 1) addListEntry(); } }} />
                    <button className="rd-addkey-entry-del" onClick={() => removeListEntry(idx)} title="删除此行" disabled={listEntries.length <= 1}>{removeIcon}</button>
                  </div>
                ))}
                <button className="rd-addkey-entry-add" onClick={addListEntry}>{addIcon} 添加成员</button>
              </div>
            </div>
          )}

          {type === "zset" && (
            <div className="rd-addkey-field">
              <label>分数成员对</label>
              <div className="rd-addkey-entries">
                {zsetEntries.map((entry, idx) => (
                  <div key={idx} className="rd-addkey-entry-row rd-addkey-entry-2col">
                    <input type="text" className="dialog-input rd-addkey-entry-input rd-addkey-entry-score" placeholder="分数" value={entry.score}
                      onChange={(e) => updateZsetEntry(idx, "score", e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === zsetEntries.length - 1) addZsetEntry(); } }} />
                    <input type="text" className="dialog-input rd-addkey-entry-input" placeholder="成员" value={entry.member}
                      onChange={(e) => updateZsetEntry(idx, "member", e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (idx === zsetEntries.length - 1) addZsetEntry(); } }} />
                    <button className="rd-addkey-entry-del" onClick={() => removeZsetEntry(idx)} title="删除此行" disabled={zsetEntries.length <= 1}>{removeIcon}</button>
                  </div>
                ))}
                <button className="rd-addkey-entry-add" onClick={addZsetEntry}>{addIcon} 添加成员</button>
              </div>
            </div>
          )}

          <div className="rd-addkey-field">
            <label>过期时间 (秒)</label>
            <input type="number" className="dialog-input rd-addkey-ttl-input" value={ttl} onChange={(e) => setTtl(parseInt(e.target.value, 10) || -1)} placeholder="-1 = 永不过期" />
          </div>
        </div>
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onCancel}>取消</button>
          <button className="btn-primary-solid" disabled={!canSubmit} onClick={handleSubmit}>确认</button>
        </div>
      </div>
    </div>
  );
}
