import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import { useAnimatedNumber } from "../../hooks/useAnimatedNumber";
import type { RemoteProcInfo, ThreadInfo, RemoteStats } from "../../types";

// ===========================================================================
//   Helpers
// ===========================================================================

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B/s";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB/s";
  return (bytes / 1024 / 1024).toFixed(1) + " MB/s";
}

function formatMem(usedMib: number, totalMib: number): string {
  const fmtG = (mib: number) => {
    const g = mib / 1024;
    if (g >= 100 || g === Math.floor(g)) return Math.floor(g) + "G";
    return g.toFixed(1) + "G";
  };
  if (totalMib >= 1024) return fmtG(usedMib) + "/" + fmtG(totalMib);
  return usedMib + "/" + totalMib + "M";
}

function pct(used: number, total: number): number {
  if (total <= 0) return 0;
  return (used / total) * 100;
}

function getLevelColor(p: number): string {
  if (p > 85) return "#ff3b30";
  if (p > 70) return "#ffcc00";
  return "#34c759";
}

// Disk filter helper — shared between sidebar and server info dialog
const RE_DEV_SYS = new RegExp("^(\\/dev\\/|\\/sys\\/|\\/proc\\/|\\/run\\/|\\/snap\\/)");
const RE_VAR_DOCKER = new RegExp("^\\/(var\\/)?(lib\\/docker|snap)\\/");
const RE_SPECIAL_FS = new RegExp("(shm|cgroup|tmpfs|overlay|nfsd)$", "i");
const RE_DOCKER_OVERLAY = new RegExp("\\bdocker\\b.*\\boverlay", "i");
const RE_MNT_DEEP = new RegExp("^\\/mnt\\/[a-zA-Z0-9._-]+\\/.+");

function isRealDisk(mount: string, totalMib: number): boolean {
  if (totalMib < 1024) return false;
  if (RE_DEV_SYS.test(mount)) return false;
  if (RE_VAR_DOCKER.test(mount)) return false;
  if (RE_SPECIAL_FS.test(mount)) return false;
  if (RE_DOCKER_OVERLAY.test(mount)) return false;
  if (RE_MNT_DEEP.test(mount)) return false;
  return true;
}

// ===========================================================================
//   StatRow with progress bar - matches sidebar.slint design
// ===========================================================================

interface ResourceMonitorProps {
  width?: number;
}

function StatRow({
  label,
  percent,
  detail,
  barColor = "#34c759",
}: {
  label: string;
  percent: number;
  detail?: string;
  barColor?: string;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const dynColor = p > 85 ? "#ff3b30" : p > 70 ? "#ffcc00" : barColor;
  // 百分比数字补间：与进度条宽度过渡（motion.css 0.6s）同步，读数不再跳变
  const shown = useAnimatedNumber(p, 600);

  return (
    <div className="stat-row-slint">
      <span className="stat-row-label">{label}</span>
      <div className="stat-row-bar-bg">
        <div
          className="stat-row-bar-fill"
          style={{ width: p + "%", background: dynColor }}
        />
        <span className="stat-row-percent">{Math.round(shown)}%</span>
      </div>
      {detail && <span className="stat-row-detail">{detail}</span>}
      {!detail && <span className="stat-row-detail">&nbsp;</span>}
    </div>
  );
}

// ===========================================================================
//   NetGraph with bar chart and NIC selector
// ===========================================================================

function NetGraph({
  upText,
  downText,
  history,
  ifaces,
  selected,
  onSelect,
}: {
  upText: string;
  downText: string;
  history: number[];
  ifaces?: string[];
  selected?: string;
  onSelect?: (iface: string) => void;
}) {
  const [showSelector, setShowSelector] = useState(false);
  const maxVal = Math.max(...history, 1);
  const bars = history.slice(-30);

  return (
    <div className="net-graph">
      <div className="net-graph-header">
        <span className="net-arrow net-up">&#x2191;</span>
        <span className="net-text">{upText}</span>
        <span className="net-arrow net-down">&#x2193;</span>
        <span className="net-text">{downText}</span>
        <div style={{ flex: 1 }} />
        {ifaces && ifaces.length > 1 && onSelect && (
          <div className="net-iface-selector">
            <button
              className="net-iface-btn"
              onClick={() => setShowSelector(!showSelector)}
            >
              {selected || ifaces[0]}
              <span className="net-iface-arrow">&#x25bc;</span>
            </button>
            {showSelector && (
              <div className="net-iface-dropdown">
                {ifaces.map((iface) => (
                  <div
                    key={iface}
                    className={`net-iface-option ${iface === selected ? 'active' : ''}`}
                    onClick={() => {
                      onSelect(iface);
                      setShowSelector(false);
                    }}
                  >
                    {iface}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="net-bar-chart">
        {bars.map((v, i) => {
          const h = Math.max(2, (v / maxVal) * 100);
          return (
            <div
              key={i}
              className="net-bar"
              style={{ height: h + "%" }}
            />
          );
        })}
      </div>
    </div>
  );
}

// ===========================================================================
//   Disk row with background progress bar - matches sidebar.slint
// ===========================================================================

function DiskRow({
  path,
  detail,
  percent,
}: {
  path: string;
  detail: string;
  percent: number;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const bgColor =
    p > 90 ? "rgba(255, 59, 48, 0.30)"
    : p > 75 ? "rgba(255, 204, 0, 0.28)"
    : "rgba(52, 199, 89, 0.20)";

  return (
    <div className="disk-row-slint">
      <div className="disk-row-bg" style={{ width: p + "%", background: bgColor }} />
      <div className="disk-row-content">
        <span className="disk-path" title={path}>{path}</span>
        <span className="disk-detail">{detail}</span>
      </div>
    </div>
  );
}

// ===========================================================================
//   CPU color: green < 50%, yellow 50-80%, red > 80%
// ===========================================================================

function cpuColor(cpu: number): string {
  if (cpu > 80) return "var(--accent-danger)";
  if (cpu > 50) return "var(--accent-warning)";
  return "var(--accent-success)";
}

type SortCol = "pid" | "cpu" | "mem" | "user";

type ProcFilter = "all" | "highcpu" | "highmem";

// ===========================================================================
//   Process list modal dialog — two-panel layout: processes | threads
// ===========================================================================

function ProcessDialog({
  initialProcs,
  tabId,
  onClose,
}: {
  initialProcs: RemoteProcInfo[];
  tabId: string;
  onClose: () => void;
}) {
  const [procs, setProcs] = useState(initialProcs);
  const [search, setSearch] = useState("");
  const [sortCol, setSortCol] = useState<SortCol>("cpu");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [procFilter, setProcFilter] = useState<ProcFilter>("all");
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; pid: number } | null>(null);

  const remoteStats = useAppStore((s) => s.remoteStats);
  const procsThreads = useAppStore((s) => s.procsThreads);
  const fetchThreads = useAppStore((s) => s.fetchThreads);
  const killProcess = useAppStore((s) => s.killProcess);

  // Auto-select top CPU process on initial mount and refresh
  const autoSelectTop = useCallback((list: RemoteProcInfo[]) => {
    if (list.length === 0) return;
    const top = [...list].sort((a, b) => b.cpu - a.cpu)[0];
    if (top) {
      setSelectedPid(top.pid);
      fetchThreads(tabId, top.pid);
    }
  }, [fetchThreads, tabId]);

  const doRefresh = useCallback(() => {
    const fresh = remoteStats[tabId]?.procs;
    if (fresh) {
      setProcs(fresh);
      autoSelectTop(fresh);
    }
    setCtxMenu(null);
  }, [remoteStats, tabId, autoSelectTop]);

  // Auto-select top process on mount
  useEffect(() => {
    autoSelectTop(initialProcs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filtered = useMemo(() => {
    let list = [...procs];
    // Apply quick filter
    if (procFilter === "highcpu") {
      list = list.filter((p) => p.cpu >= 10);
    } else if (procFilter === "highmem") {
      list = list.filter((p) => p.mem >= 5);
    }
    // Apply search
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (p) =>
          String(p.pid).includes(q) ||
          p.user.toLowerCase().includes(q) ||
          p.command.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => {
      let cmp = 0;
      if (sortCol === "pid") cmp = a.pid - b.pid;
      else if (sortCol === "cpu") cmp = a.cpu - b.cpu;
      else if (sortCol === "mem") cmp = a.mem - b.mem;
      else if (sortCol === "user") cmp = a.user.localeCompare(b.user);
      return sortDir === "asc" ? cmp : -cmp;
    });
    return list;
  }, [procs, search, sortCol, sortDir, procFilter]);

  const handleSort = useCallback((col: SortCol) => {
    setSortCol((prev) => {
      if (prev === col) {
        setSortDir((d) => (d === "asc" ? "desc" : "asc"));
        return prev;
      }
      setSortDir(col === "cpu" || col === "mem" ? "desc" : "asc");
      return col;
    });
  }, []);

  // 排序指示图标：未排序为上下双箭头，激活时为方向单箭头
  const sortIcon = (col: SortCol) => {
    if (sortCol !== col) {
      return (
        <svg className="proc-sort-icon" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>
      );
    }
    return sortDir === "asc" ? (
      <svg className="proc-sort-icon active" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="m18 15-6-6-6 6"/></svg>
    ) : (
      <svg className="proc-sort-icon active" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
    );
  };

  const handleSelectProc = (pid: number) => {
    setSelectedPid(pid);
    fetchThreads(tabId, pid);
    setCtxMenu(null);
  };

  // Sorted threads (by CPU desc)
  const threads = selectedPid ? (procsThreads[tabId]?.[selectedPid] ?? null) : null;
  const sortedThreads = useMemo(() => {
    if (!threads) return [];
    return [...threads].sort((a, b) => b.cpu - a.cpu);
  }, [threads]);

  const selectedProc = selectedPid ? procs.find((p) => p.pid === selectedPid) : null;

  const handleContextMenu = (e: React.MouseEvent, pid: number) => {
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, pid });
  };

  const handleKill = async (pid: number, signal: number) => {
    await killProcess(tabId, pid, signal);
    setCtxMenu(null);
  };

  useEffect(() => {
    const close = () => setCtxMenu(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, []);

  // Summary stats
  const totalProcs = procs.length;
  const topCpuProc = useMemo(() => [...procs].sort((a, b) => b.cpu - a.cpu)[0], [procs]);
  const topMemProc = useMemo(() => [...procs].sort((a, b) => b.mem - a.mem)[0], [procs]);

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        className="dialog-content dialog-process"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h2>进程监控</h2>
          <div className="dialog-header-actions">
            <button className="btn-icon" onClick={doRefresh} title="刷新">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
            </button>
            <button className="btn-icon" onClick={onClose}>&times;</button>
          </div>
        </div>

        {/* Summary bar: 三统计项带图标锚点 */}
        <div className="proc-summary-bar">
          <span className="proc-summary-item">
            <span className="proc-summary-icon">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>
            </span>
            <span className="proc-summary-text">
              <span className="proc-summary-label">进程总数</span>
              <span className="proc-summary-value">{totalProcs}</span>
            </span>
          </span>
          {topCpuProc && (
            <span className="proc-summary-item">
              <span className="proc-summary-icon">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg>
              </span>
              <span className="proc-summary-text">
                <span className="proc-summary-label">CPU 最高</span>
                <span className="proc-summary-value" style={{ color: cpuColor(topCpuProc.cpu) }} title={topCpuProc.command}>
                  {topCpuProc.command.slice(0, 20)} ({topCpuProc.cpu.toFixed(1)}%)
                </span>
              </span>
            </span>
          )}
          {topMemProc && (
            <span className="proc-summary-item">
              <span className="proc-summary-icon">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/></svg>
              </span>
              <span className="proc-summary-text">
                <span className="proc-summary-label">内存最高</span>
                <span className="proc-summary-value" style={{ color: "var(--accent-success)" }} title={topMemProc.command}>
                  {topMemProc.command.slice(0, 20)} ({topMemProc.mem.toFixed(1)}%)
                </span>
              </span>
            </span>
          )}
        </div>

        {/* Search + filter tabs */}
        <div className="proc-toolbar">
          <div className="proc-search">
            <input
              type="text"
              className="proc-search-input"
              placeholder="搜索 PID / 用户 / 命令..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
            {search && (
              <button className="proc-search-clear" onClick={() => setSearch("")}>
                &times;
              </button>
            )}
          </div>
          <div className="proc-filter-tabs">
            {(["all", "highcpu", "highmem"] as const).map((f) => (
              <button
                key={f}
                className={`proc-filter-btn ${procFilter === f ? "active" : ""}`}
                onClick={() => setProcFilter(f)}
              >
                {f === "all" ? "全部" : f === "highcpu" ? "CPU>10%" : "内存>5%"}
              </button>
            ))}
          </div>
        </div>

        <div className="dialog-body">
          <div className="proc-two-panel">
            {/* Left: Process list */}
            <div className="proc-panel-left">
              <div className="proc-list-body" onClick={() => setCtxMenu(null)}>
                <div className="proc-header-row">
                  <span className="proc-col-pid proc-sortable" onClick={() => handleSort("pid")}>
                    PID{sortIcon("pid")}
                  </span>
                  <span className="proc-col-user proc-sortable" onClick={() => handleSort("user")}>
                    用户{sortIcon("user")}
                  </span>
                  <span className="proc-col-cpu proc-sortable" onClick={() => handleSort("cpu")}>
                    CPU{sortIcon("cpu")}
                  </span>
                  <span className="proc-col-mem proc-sortable" onClick={() => handleSort("mem")}>
                    MEM{sortIcon("mem")}
                  </span>
                  <span className="proc-col-cmd">命令</span>
                </div>
                {filtered.length === 0 ? (
                  <div className="proc-empty">无匹配进程</div>
                ) : (
                  filtered.map((p) => {
                    const isSelected = selectedPid === p.pid;
                    const isHighCpu = p.cpu >= 50;
                    return (
                      <div
                        key={p.pid}
                        className={`proc-row-v2 ${isSelected ? "selected" : ""} ${isHighCpu ? "high-cpu" : ""}`}
                        onClick={() => handleSelectProc(p.pid)}
                        onContextMenu={(e) => handleContextMenu(e, p.pid)}
                      >
                        <span className="proc-col-pid">{p.pid}</span>
                        <span className="proc-col-user" title={p.user}>{p.user}</span>
                        {/* CPU 列：数字 + mini 进度条 */}
                        <span className="proc-col-cpu">
                          <span className="proc-cell">
                            <span className="proc-cell-num" style={{ color: cpuColor(p.cpu) }}>{p.cpu.toFixed(1)}</span>
                            <span className="proc-cell-bar">
                              <i style={{ width: `${Math.min(100, p.cpu)}%`, background: cpuColor(p.cpu) }} />
                            </span>
                          </span>
                        </span>
                        {/* MEM 列：数字 + mini 进度条（mem% 值偏小，×4 放大可视性） */}
                        <span className="proc-col-mem">
                          <span className="proc-cell">
                            <span className="proc-cell-num" style={{ color: "var(--accent-success)" }}>{p.mem.toFixed(1)}</span>
                            <span className="proc-cell-bar">
                              <i style={{ width: `${Math.min(100, p.mem * 4)}%`, background: "var(--accent-success)" }} />
                            </span>
                          </span>
                        </span>
                        <span className="proc-col-cmd" title={p.command}>{p.command}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right: Thread details */}
            <div className="proc-panel-right">
              {selectedProc ? (
                <>
                  <div className="proc-detail-header">
                    <div className="proc-detail-title">
                      <span className="proc-detail-name" title={selectedProc.command}>
                        {selectedProc.command}
                      </span>
                      <span className="proc-detail-pid">PID: {selectedProc.pid}</span>
                    </div>
                    <div className="proc-detail-stats">
                      <span className="proc-detail-stat" style={{ color: cpuColor(selectedProc.cpu) }}>
                        CPU {selectedProc.cpu.toFixed(1)}%
                      </span>
                      <span className="proc-detail-stat" style={{ color: "var(--accent-success)" }}>
                        MEM {selectedProc.mem.toFixed(1)}%
                      </span>
                      <span className="proc-detail-stat proc-detail-user">{selectedProc.user}</span>
                    </div>
                  </div>

                  <div className="proc-detail-subtitle">线程详情（按 CPU 排序）</div>

                  <div className="proc-thread-list">
                    <div className="proc-thread-header-row">
                      <span className="proc-thread-col-tid">TID</span>
                      <span className="proc-thread-col-cpu">CPU</span>
                      <span className="proc-thread-col-cmd">名称</span>
                    </div>
                    {threads === null ? (
                      <div className="proc-thread-loading">加载线程中...</div>
                    ) : sortedThreads.length === 0 ? (
                      <div className="proc-thread-loading">无线程信息</div>
                    ) : (
                      sortedThreads.map((t) => (
                        <div key={t.tid} className="proc-thread-row-v2">
                          <span className="proc-thread-col-tid">{t.tid}</span>
                          <span className="proc-thread-col-cpu" style={{ color: cpuColor(t.cpu) }}>
                            {t.cpu.toFixed(1)}
                          </span>
                          <span className="proc-thread-col-cmd" title={t.command}>
                            {t.command || `线程 ${t.tid}`}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </>
              ) : (
                <div className="proc-detail-empty">
                  <p>点击左侧进程查看线程详情</p>
                </div>
              )}
            </div>
          </div>
        </div>

        {ctxMenu && (
          <div
            className="proc-context-menu"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="proc-context-item" onClick={() => handleKill(ctxMenu.pid, 15)}>
              终止 (SIGTERM)
            </div>
            <div className="proc-context-item danger" onClick={() => handleKill(ctxMenu.pid, 9)}>
              强制终止 (SIGKILL)
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// --- Server Info Dialog ----------------------------------------------------

interface ServerStaticInfo {
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  uptime: string;
  cpuModel: string;
  cpuCores: string;
}

/** Parse a key: value line, trimming whitespace from both sides. */
function parseKv(line: string): [string, string] {
  const idx = line.indexOf(":");
  if (idx < 0) return [line.trim(), ""];
  return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
}

/** Run a remote shell script to collect static server info. */
async function fetchServerInfo(tabId: string): Promise<ServerStaticInfo> {
  const script = `echo __SI_HOST__; hostname 2>/dev/null; echo __SI_OS__; grep -m1 '^PRETTY_NAME=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '"'; echo __SI_KERNEL__; uname -r 2>/dev/null; echo __SI_ARCH__; uname -m 2>/dev/null; echo __SI_UPTIME__; cat /proc/uptime 2>/dev/null | awk '{printf "%d days, %d hours, %d mins", $1/86400, ($1%86400)/3600, ($1%3600)/60}'; echo __SI_CPU_MODEL__; grep -m1 'model name' /proc/cpuinfo 2>/dev/null; echo __SI_CPU_CORES__; nproc 2>/dev/null; echo __SI_END__`;

  const raw = await invoke<string>("exec_remote_command", { tabId, command: script });

  const getSection = (tag: string): string => {
    const startTag = "__SI_" + tag + "__";
    const si = raw.indexOf(startTag);
    if (si < 0) return "";
    const after = si + startTag.length;
    let end = raw.indexOf("__SI_", after);
    if (end < 0) end = raw.length;
    return raw.slice(after, end).trim();
  };

  const osRaw = getSection("OS");
  let os = osRaw;
  const pretty = osRaw.split("\n").find((l) => l.startsWith("PRETTY_NAME"));
  if (pretty) {
    const [, v] = parseKv(pretty);
    os = v.replace(/^["']|["']$/g, "");
  } else {
    const firstLine = osRaw.split("\n")[0];
    if (firstLine) os = firstLine;
  }

  const cpuModelRaw = getSection("CPU_MODEL");
  let cpuModel = cpuModelRaw;
  const [, mv] = parseKv(cpuModelRaw);
  if (mv) cpuModel = mv;

  const uptimeRaw = getSection("UPTIME");
  let uptime = uptimeRaw;
  const m = uptimeRaw.match(/(\d+) days, (\d+) hours, (\d+) mins/);
  if (m) {
    uptime = `${m[1]}天 ${m[2]}小时 ${m[3]}分`;
  }

  return {
    hostname: getSection("HOST") || "未知",
    os: os || "未知",
    kernel: getSection("KERNEL") || "未知",
    arch: getSection("ARCH") || "未知",
    uptime: uptime || "未知",
    cpuModel: cpuModel || "未知",
    cpuCores: getSection("CPU_CORES") || "未知",
  };
}

/** Copy text to clipboard and flash a checkmark. */
function CopyText({ text, children, className, title }: {
  text: string;
  children: React.ReactNode;
  className?: string;
  title?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleCopy = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1200);
  }, [text]);

  return (
    <span
      className={`copyable-text ${className ?? ""}`}
      onClick={handleCopy}
      title={title ?? `点击复制: ${text}`}
    >
      {children}
      {copied && <span className="copy-flash">&#x2713;</span>}
    </span>
  );
}

/** A key-value info row. Click value to copy. */
function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="sinfo-row">
      <span className="sinfo-row-label">{label}</span>
      <CopyText text={value} className="sinfo-row-value">{value}</CopyText>
    </div>
  );
}

/** SVG ring/donut chart for percentage metrics. */
function RingChart({
  percent,
  color,
  size = 84,
  stroke = 7,
  children,
}: {
  percent: number;
  color: string;
  size?: number;
  stroke?: number;
  children?: React.ReactNode;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - p / 100);

  return (
    <div className="ring-chart" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="ring-chart-svg">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke="var(--bg-elevated)"
          strokeWidth={stroke}
        />
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${cx} ${cy})`}
          className="ring-chart-arc"
        />
      </svg>
      <div className="ring-chart-center">{children}</div>
    </div>
  );
}

/** A metric card with ring chart (borderless, divider-separated). */
function MetricCard({
  label,
  value,
  sub,
  percent,
  color,
}: {
  label: string;
  value: string;
  sub?: string;
  percent: number;
  color: string;
}) {
  const p = Math.min(100, Math.max(0, percent));
  return (
    <div className="sinfo-metric">
      <span className="sinfo-metric-label">{label}</span>
      <RingChart percent={p} color={color}>
        <CopyText text={value} className="ring-chart-value">{value}</CopyText>
      </RingChart>
      {sub && <span className="sinfo-metric-sub">{sub}</span>}
    </div>
  );
}

/** Horizontal bar metric（内存/Swap），与圆环混排增加图表多样性 */
function BarMetric({
  label,
  value,
  total,
  percent,
  sub,
}: {
  label: string;
  value: string;
  total?: string;
  percent: number;
  sub?: string;
}) {
  const p = Math.min(100, Math.max(0, percent));
  const color = p > 85 ? "var(--accent-danger)" : p > 70 ? "var(--accent-warning)" : "var(--accent-success)";
  return (
    <div className="sinfo-barmetric">
      <span className="sinfo-metric-label">{label}</span>
      {/* 大字号当前值 + 弱化总量 */}
      <CopyText text={total ? `${value} / ${total}` : value} className="sinfo-barmetric-value">
        {value} {total && <span className="sinfo-barmetric-total">/ {total}</span>}
      </CopyText>
      <div className="sinfo-barmetric-bar">
        <div className="sinfo-barmetric-fill" style={{ width: `${p}%`, background: color }} />
      </div>
      {/* 占比或说明文字 */}
      <span className="sinfo-metric-sub">{sub ?? `${p.toFixed(1)}%`}</span>
    </div>
  );
}

/** A compact stat card for network (borderless, divider-separated). */
function StatCard({
  label,
  value,
  color,
  direction,
}: {
  label: string;
  value: string;
  color: string;
  direction: "down" | "up";
}) {
  return (
    <div className="sinfo-net-stat">
      <span className="sinfo-stat-icon" style={{ color }}>
        {direction === "down" ? (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
        )}
      </span>
      <div className="sinfo-stat-body">
        <span className="sinfo-metric-label">{label}</span>
        <CopyText text={value} className="sinfo-stat-value" >{value}</CopyText>
      </div>
    </div>
  );
}

function ServerInfoDialog({
  tabId,
  remote,
  sessionInfo,
  onClose,
}: {
  tabId: string;
  remote: RemoteStats | null;
  sessionInfo: { host: string; port: number; user: string };
  onClose: () => void;
}) {
  const [staticInfo, setStaticInfo] = useState<ServerStaticInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const info = await fetchServerInfo(tabId);
      setStaticInfo(info);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, [tabId]);

  useEffect(() => {
    load();
  }, [load]);

  const memPct = remote ? pct(remote.mem_used_mib, remote.mem_total_mib) : 0;
  const swapPct = remote && remote.swap_total_mib > 0
    ? pct(remote.swap_used_mib, remote.swap_total_mib)
    : 0;

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div className="dialog-content dialog-sinfo" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-header">
          <h2>服务器信息看板</h2>
          <div className="dialog-header-actions">
            <button className="btn-icon" onClick={load} title="刷新">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
            </button>
            <button className="btn-icon" onClick={onClose}>&times;</button>
          </div>
        </div>

        <div className="dialog-body sinfo-body">
          {loading && <div className="sinfo-loading">正在采集服务器信息...</div>}

          {error && (
            <div className="sinfo-error">
              采集失败: {error}
              <button className="btn-secondary" onClick={load} style={{ marginTop: 8 }}>重试</button>
            </div>
          )}

          {!loading && !error && staticInfo && (
            <>
              {/* Hero: 图标块 + 大字号连接信息 + 状态徽章 */}
              <div className="sinfo-hero">
                <div className="sinfo-hero-left">
                  <div className="sinfo-hero-icon">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><path d="M6 6h.01"/><path d="M10 6h.01"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><path d="M6 18h.01"/><path d="M10 18h.01"/></svg>
                  </div>
                  <div className="sinfo-hero-info">
                    <CopyText text={`${sessionInfo.user}@${sessionInfo.host}:${sessionInfo.port}`} className="sinfo-hero-conn">
                      {sessionInfo.user}@{sessionInfo.host}:{sessionInfo.port}
                    </CopyText>
                    <div className="sinfo-hero-sub">{staticInfo.hostname} · {staticInfo.os}</div>
                  </div>
                </div>
                <div className="sinfo-hero-right">
                  <span className="sinfo-badge">
                    <span className="sinfo-badge-dot" />
                    在线
                  </span>
                  <span className="sinfo-badge">运行 {staticInfo.uptime}</span>
                </div>
              </div>

              <div className="sinfo-body-inner">
                {/* Live metrics: 圆环 + 横条 + 速率混排，直接铺在 hero 下形成视觉中心 */}
                {remote && (() => {
                  const [memUsed, memTotal] = formatMem(remote.mem_used_mib, remote.mem_total_mib).split(" / ");
                  const hasSwap = remote.swap_total_mib > 0;
                  const [swapUsed, swapTotal] = hasSwap
                    ? formatMem(remote.swap_used_mib, remote.swap_total_mib).split(" / ")
                    : ["N/A", ""];
                  return (
                    <div className="sinfo-metrics">
                      <div className="sinfo-charts-row">
                        <MetricCard
                          label="CPU 使用率"
                          value={`${remote.cpu_percent.toFixed(0)}%`}
                          percent={remote.cpu_percent}
                          color={remote.cpu_percent > 80 ? "var(--accent-danger)" : remote.cpu_percent > 50 ? "var(--accent-warning)" : "var(--accent-success)"}
                        />
                        <BarMetric
                          label="内存"
                          value={memUsed ?? "未知"}
                          total={memTotal}
                          percent={memPct}
                        />
                        <BarMetric
                          label="Swap"
                          value={swapUsed ?? "N/A"}
                          total={hasSwap ? swapTotal : undefined}
                          percent={swapPct}
                          sub={hasSwap ? undefined : "无交换分区"}
                        />
                      </div>

                      <div className="sinfo-net-row">
                        <StatCard
                          label="下行速率"
                          value={formatBytes(remote.net_rx_per_sec)}
                          color="var(--accent-primary)"
                          direction="down"
                        />
                        <StatCard
                          label="上行速率"
                          value={formatBytes(remote.net_tx_per_sec)}
                          color="var(--accent-warning)"
                          direction="up"
                        />
                      </div>
                    </div>
                  );
                })()}

                {/* System info grouped list */}
                <section className="sinfo-group">
                  <div className="sinfo-group-title">系统信息</div>
                  <div className="sinfo-grid">
                    <InfoRow label="主机名" value={staticInfo.hostname} />
                    <InfoRow label="架构" value={staticInfo.arch} />
                    <InfoRow label="操作系统" value={staticInfo.os} />
                    <InfoRow label="内核版本" value={staticInfo.kernel} />
                    <InfoRow label="CPU 型号" value={staticInfo.cpuModel} />
                    <InfoRow label="CPU 核心" value={`${staticInfo.cpuCores} 核`} />
                    {remote && <InfoRow label="内存" value={formatMem(remote.mem_used_mib, remote.mem_total_mib)} />}
                    <InfoRow label="运行时间" value={staticInfo.uptime} />
                  </div>
                </section>

                {/* Disk usage with bar charts — filtered & deduplicated */}
                {remote && remote.disks.length > 0 && (() => {
                  const seen = new Set<string>();
                  const filtered = remote.disks
                    .filter((d) => isRealDisk(d.mount, d.total_mib))
                    .filter((d) => {
                      const key = Math.round(d.total_mib / 1024) + "G";
                      if (seen.has(key)) return false;
                      seen.add(key);
                      return true;
                    })
                    .sort((a, b) => b.total_mib - a.total_mib)
                    .slice(0, 6);
                  if (filtered.length === 0) return null;
                  return (
                    <section className="sinfo-group">
                      <div className="sinfo-group-title">磁盘使用</div>
                      <div className="sinfo-disk-list">
                        {filtered.map((d) => {
                          const dp = pct(d.used_mib, d.total_mib);
                          const diskColor = dp > 90 ? "var(--accent-danger)" : dp > 75 ? "var(--accent-warning)" : "var(--accent-success)";
                          const usedStr = formatMem(d.used_mib, 0).split("/")[0];
                          const totalStr = formatMem(0, d.total_mib).split("/")[1] ?? formatMem(0, d.total_mib);
                          return (
                            <div key={d.mount} className="sinfo-disk-item">
                              <div className="sinfo-disk-header">
                                <CopyText text={d.mount} className="sinfo-disk-mount">{d.mount}</CopyText>
                                <CopyText text={`${usedStr} / ${totalStr}`} className="sinfo-disk-detail">
                                  {usedStr} / {totalStr}
                                </CopyText>
                                <CopyText text={`${dp.toFixed(1)}%`} className="sinfo-disk-pct">
                                  <span style={{ color: diskColor }}>{dp.toFixed(1)}%</span>
                                </CopyText>
                              </div>
                              <div className="sinfo-disk-bar">
                                <div
                                  className="sinfo-disk-bar-fill"
                                  style={{
                                    width: `${Math.min(100, dp)}%`,
                                    background: diskColor,
                                  }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })()}

                {/* Network interfaces — only show ones with traffic */}
                {remote && (() => {
                  const activeIfaces = remote.net_ifaces.filter((iface) => {
                    const s = remote.net_iface_stats?.[iface];
                    return s && ((s.rx > 1024 * 100 || s.tx > 1024 * 100));
                  });
                  if (activeIfaces.length === 0) return null;
                  return (
                    <section className="sinfo-group">
                      <div className="sinfo-group-title">网络接口</div>
                      <div className="sinfo-iface-list">
                        {activeIfaces.map((iface) => {
                          const s = remote.net_iface_stats?.[iface];
                          return (
                            <div key={iface} className="sinfo-iface-item">
                              <CopyText text={iface} className="sinfo-iface-name">{iface}</CopyText>
                              <CopyText text={`RX ${formatBytes(s?.rx ?? 0)}`} className="sinfo-iface-stat sinfo-iface-rx">RX {formatBytes(s?.rx ?? 0)}</CopyText>
                              <CopyText text={`TX ${formatBytes(s?.tx ?? 0)}`} className="sinfo-iface-stat sinfo-iface-tx">TX {formatBytes(s?.tx ?? 0)}</CopyText>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })()}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
//   Main Resource Monitor Component (Sidebar)
// ===========================================================================

export default function ResourceMonitor({ width = 220 }: ResourceMonitorProps) {
  const {
    systemStats,
    refreshSystemStats,
    tabs,
    activeTabId,
    remoteStats,
    openDockerTab,
    openDatabaseTab,
    openRedisTab,
    openPgTab,
    featureDocker,
    featureMysql,
    featureRedis,
    featurePg,
  } = useAppStore();
  const timerRef = useRef<number | null>(null);
  const [showProcDialog, setShowProcDialog] = useState(false);
  const [showServerInfo, setShowServerInfo] = useState(false);

  // Network state
  const [netTopHistory, setNetTopHistory] = useState<number[]>([]);
  const [netBotHistory, setNetBotHistory] = useState<number[]>([]);
  const [selectedIface, setSelectedIface] = useState<string>("");

  useEffect(() => {
    refreshSystemStats();
    timerRef.current = window.setInterval(refreshSystemStats, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [refreshSystemStats]);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  // If the active tab is a docker tab, resolve back to its source terminal tab
  // so the sidebar keeps showing the remote resource stats for that session.
  const resolvedTab =
    activeTab?.kind === "docker" && activeTab.sourceTabId
      ? tabs.find((t) => t.id === activeTab.sourceTabId)
      : activeTab;
  const isTerminal = resolvedTab?.kind === "terminal" && resolvedTab.session;
  const session = resolvedTab?.session;
  const connected = resolvedTab?.connected;
  const terminalTabId = resolvedTab?.id;

  const remote = isTerminal && terminalTabId ? remoteStats[terminalTabId] : null;
  const isRemote = isTerminal && remote && connected;
  const hasProcs = isRemote && remote.procs && remote.procs.length > 0;

  let connLabel = "未连接";
  let connState = 0;
  if (isTerminal && session) {
    if (connected) {
      connState = 1;
      connLabel =
        session.kind === "serial"
          ? `${session.serial_port}`
          : `${session.user}@${session.host}:${session.port}`;
    } else {
      connState = 2;
      connLabel =
        session.kind === "serial"
          ? `${session.serial_port} 已断开`
          : `${session.host} 已断开`;
    }
  }

// Get network interfaces from remote or local
  const netIfaces = isRemote && remote.net_ifaces ? remote.net_ifaces : [];
  const currentIface = selectedIface || (netIfaces.length > 0 ? netIfaces[0] : "");

  // Update network history
  useEffect(() => {
    if (isRemote && remote) {
      const rx = currentIface && remote.net_iface_stats?.[currentIface]?.rx
        ? remote.net_iface_stats[currentIface].rx
        : remote.net_rx_per_sec;
      const tx = currentIface && remote.net_iface_stats?.[currentIface]?.tx
        ? remote.net_iface_stats[currentIface].tx
        : remote.net_tx_per_sec;
      const topVal = (rx + tx) / 2;
      setNetTopHistory((prev) => {
        const next = [...prev, topVal];
        if (next.length > 40) next.shift();
        return next;
      });
    }
    if (systemStats) {
      const botVal = (systemStats.net_rx_per_sec + systemStats.net_tx_per_sec) / 2;
      setNetBotHistory((prev) => {
        const next = [...prev, botVal];
        if (next.length > 40) next.shift();
        return next;
      });
    }
  }, [isRemote, remote, systemStats, currentIface]);

  // Prepare disk data — filter virtual fs & deduplicate by size
  const MAX_DISK_ROWS = 6;

  const diskData = isRemote && remote?.disks
    ? (() => {
        const seen = new Set<string>();
        return remote.disks
          .filter((d) => isRealDisk(d.mount, d.total_mib))
          .filter((d) => {
            const key = Math.round(d.total_mib / 1024) + "G";
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .sort((a, b) => b.total_mib - a.total_mib)
          .slice(0, MAX_DISK_ROWS)
          .map((d) => ({
            path: d.mount,
            detail: formatMem(d.used_mib, d.total_mib),
            percent: pct(d.used_mib, d.total_mib),
          }));
      })()
    : systemStats?.disks
    ? (() => {
        const seen = new Set<string>();
        return systemStats.disks
          .filter(([mount, , total]) => {
            const t = total / (1024 * 1024);
            return isRealDisk(mount, t);
          })
          .filter(([,, total]) => {
            const key = Math.round(total / (1024 * 1024 * 1024)) + "G";
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .sort(([, , a], [, , b]) => b - a)
          .slice(0, MAX_DISK_ROWS)
          .map(([mount, avail, total]) => {
            const totalMib = total / (1024 * 1024);
            const usedMib = total > 0 ? (total - avail) / (1024 * 1024) : 0;
            return {
              path: mount,
              detail: formatMem(usedMib, totalMib),
              percent: pct(usedMib, totalMib),
            };
          });
      })()
    : [];

  // Pre-compute network values outside JSX
  const remoteTx = isRemote && currentIface && remote?.net_iface_stats?.[currentIface]
    ? remote.net_iface_stats[currentIface].tx
    : remote?.net_tx_per_sec ?? 0;
  const remoteRx = isRemote && currentIface && remote?.net_iface_stats?.[currentIface]
    ? remote.net_iface_stats[currentIface].rx
    : remote?.net_rx_per_sec ?? 0;

  return (
    <div className="sidebar-slint" style={{ width: `${width}px` }}>
      {/* Status header - compact */}
      <div className="sidebar-status-header">
        <span
          className={`conn-dot ${
            connState === 1
              ? "dot-connected"
              : connState === 2
              ? "dot-disconnected"
              : "dot-muted"
          }`}
        />
        <span className="sidebar-status-label">运行状态</span>
      </div>

      <div
        className="sidebar-conn-info"
        title="点击复制"
        onClick={() => {
          if (connLabel && connLabel !== "未连接") {
            navigator.clipboard?.writeText(connLabel).catch(() => {});
          }
        }}
      >
        {connLabel}
      </div>

      <div className="sidebar-divider" />

      {/* Resource title + process button */}
      <div className="sidebar-header-row">
        {isRemote ? (
          <button
            className="resource-title-btn"
            onClick={() => setShowServerInfo(true)}
            title="点击查看服务器详情"
          >
            <span>服务器资源</span>
            <span className="resource-title-arrow">&#x203a;</span>
          </button>
        ) : (
          <span className="resource-title">本机资源</span>
        )}
        {hasProcs && (
          <button
            className="proc-toggle-btn"
            onClick={() => setShowProcDialog(true)}
            title="查看进程"
          >
            进程
          </button>
        )}
      </div>

      {/* CPU / Memory / Swap with progress bars */}
      <div className="sidebar-section">
        {isRemote ? (
          <>
            <StatRow
              label="CPU"
              percent={remote.cpu_percent}
              barColor="#34c759"
            />
            <StatRow
              label="内存"
              percent={pct(remote.mem_used_mib, remote.mem_total_mib)}
              detail={formatMem(remote.mem_used_mib, remote.mem_total_mib)}
              barColor="#34c759"
            />
            {remote.swap_total_mib > 0 && (
              <StatRow
                label="交换"
                percent={pct(remote.swap_used_mib, remote.swap_total_mib)}
                detail={formatMem(remote.swap_used_mib, remote.swap_total_mib)}
              />
            )}
          </>
        ) : systemStats ? (
          <>
            <StatRow
              label="CPU"
              percent={systemStats.cpu_percent}
              barColor="#34c759"
            />
            <StatRow
              label="内存"
              percent={systemStats.mem_percent}
              detail={formatMem(systemStats.mem_used_mib, systemStats.mem_total_mib)}
              barColor="#34c759"
            />
            {systemStats.swap_total_mib > 0 && (
              <StatRow
                label="交换"
                percent={systemStats.swap_percent}
                detail={formatMem(systemStats.swap_used_mib, systemStats.swap_total_mib)}
              />
            )}
          </>
        ) : (
          <div className="sidebar-section">加载中...</div>
        )}
      </div>

      <div className="sidebar-divider" />

      {/* Network graphs */}
      <div className="sidebar-section">
        {isRemote && remote && (
          <NetGraph
            upText={formatBytes(remoteTx)}
            downText={formatBytes(remoteRx)}
            history={netTopHistory}
            ifaces={netIfaces}
            selected={currentIface}
            onSelect={setSelectedIface}
          />
        )}
        {systemStats && (
          <>
            <div className="net-local-label">本机</div>
            <NetGraph
              upText={formatBytes(systemStats.net_tx_per_sec)}
              downText={formatBytes(systemStats.net_rx_per_sec)}
              history={netBotHistory}
            />
          </>
        )}
      </div>

      <div className="sidebar-divider" />

      {/* Disk usage */}
      {diskData.length > 0 && (
        <div className="sidebar-section disk-section">
          <div className="disk-table-header">
            <span>挂载点</span>
            <span>已用/总量</span>
          </div>
          <div className="disk-list">
            {diskData.map((d) => (
              <DiskRow
                key={d.path}
                path={d.path}
                detail={d.detail}
                percent={d.percent}
              />
            ))}
          </div>
        </div>
      )}

      {/* Feature management buttons */}
      {isTerminal && connected && terminalTabId && (featureDocker || featureMysql || featureRedis) && (
        <div className="sidebar-feature-btns">
          {featureDocker && (
            <button
              className="sidebar-feature-btn docker-btn"
              onClick={() => openDockerTab(terminalTabId, connLabel)}
              title="Docker 管理"
            >Docker</button>
          )}
          {featureMysql && (
            <button
              className="sidebar-feature-btn mysql-btn"
              onClick={() => openDatabaseTab(terminalTabId, connLabel)}
              title="MySQL 管理"
            >MySQL</button>
          )}
          {featurePg && (
            <button
              className="sidebar-feature-btn mysql-btn"
              onClick={() => openPgTab(terminalTabId, connLabel)}
              title="PostgreSQL 管理"
            >PG</button>
          )}
          {featureRedis && (
            <button
              className="sidebar-feature-btn redis-btn"
              onClick={() => openRedisTab(terminalTabId, connLabel)}
              title="Redis 管理"
            >Redis</button>
          )}
        </div>
      )}

      {/* Process dialog */}
      {showProcDialog && hasProcs && (
        <ProcessDialog
          initialProcs={remote.procs}
          tabId={terminalTabId!}
          onClose={() => setShowProcDialog(false)}
        />
      )}

      {/* Server info dialog */}
      {showServerInfo && isRemote && remote && session && (
        <ServerInfoDialog
          tabId={terminalTabId!}
          remote={remote}
          sessionInfo={{ host: session.host, port: session.port, user: session.user }}
          onClose={() => setShowServerInfo(false)}
        />
      )}

    </div>
  );
}
