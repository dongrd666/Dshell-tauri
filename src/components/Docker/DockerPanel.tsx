import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import React from "react";
import type {
  DockerInfo,
  DockerContainer,
  DockerImage,
  DockerComposeProject,
  DockerNetwork,
  DockerVolume,
} from "../../types";
import { useAppStore } from "../../store/appStore";
import * as dockerApi from "../../utils/docker";
import { useDialogResize } from "../../hooks/useDialogResize";
import MacDialogButtons from "../Common/MacDialogButtons";
import ConfirmDialog from "../Common/ConfirmDialog";
import EmptyState from "../Common/EmptyState";
import { renderAnsi, stripAnsi, parseAnsiForHighlight } from "../../utils/ansi";
import { Icon, type IconName } from "../Common/icons";
import { RunCommandGenerator } from "./RunCommandGenerator";

type TabKey = "overview" | "containers" | "images" | "compose" | "networks" | "volumes";

// 图标统一使用全局共享库（Lucide 线性风格）
const Ico = Icon;

// Module-level cache: preserves Docker data across tab switches (component unmount/remount).
// Keyed by sourceTabId. Each entry stores the fetched data and which tabs have been loaded.
interface DockerCacheEntry {
  info: DockerInfo | null;
  containers: DockerContainer[];
  images: DockerImage[];
  composeProjects: DockerComposeProject[];
  networks: DockerNetwork[];
  volumes: DockerVolume[];
  activeTab: TabKey;
  loadedTabs: Set<TabKey>;
}
const dockerCache = new Map<string, DockerCacheEntry>();

function getCache(key: string): DockerCacheEntry {
  return dockerCache.get(key) ?? {
    info: null,
    containers: [],
    images: [],
    composeProjects: [],
    networks: [],
    volumes: [],
    activeTab: "overview",
    loadedTabs: new Set<TabKey>(),
  };
}

// --- Container summary builder ---
/**
 * 将 docker inspect 的 JSON 文本按 token 着色为 React 节点：
 * key 蓝 / 字符串绿 / 数字橙 / 布尔与 null 品红，提升完整信息视图可读性
 */
function highlightJson(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // 依次匹配：键名+冒号、字符串、布尔/null、数字
  const re = /("(?:\\.|[^"\\])*")(\s*:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[2] !== undefined) {
      // 键名
      nodes.push(<span key={k++} className="json-key">{m[1]}</span>);
      nodes.push(m[2]);
    } else if (m[3] !== undefined) {
      // 字符串值
      nodes.push(<span key={k++} className="json-str">{m[3]}</span>);
    } else if (m[4] !== undefined) {
      // 布尔 / null
      nodes.push(<span key={k++} className="json-bool">{m[4]}</span>);
    } else if (m[5] !== undefined) {
      // 数字
      nodes.push(<span key={k++} className="json-num">{m[5]}</span>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function buildContainerSummary(inspect: any, container: DockerContainer): { label: string; value: string }[] {
  const cfg = inspect?.Config || {};
  const state = inspect?.State || {};
  const ports = (cfg.ExposedPorts && Object.keys(cfg.ExposedPorts)) || [];
  const portBindings = inspect?.HostConfig?.PortBindings || {};
  const bindingStrs: string[] = [];
  for (const [containerPort, bindings] of Object.entries(portBindings)) {
    if (Array.isArray(bindings)) {
      for (const b of bindings) {
        bindingStrs.push(`${b.HostIp || "0.0.0.0"}:${b.HostPort} -> ${containerPort}`);
      }
    }
  }
  const env = (cfg.Env || []).filter((e: string) => !e.startsWith("PATH="));
  const created = inspect?.Created ? new Date(inspect.Created).toLocaleString() : "";
  const restartCount = inspect?.RestartCount ?? 0;
  const startTs = state.StartedAt ? new Date(state.StartedAt).toLocaleString() : "";
  // Build full command string from Entrypoint + Cmd
  const entrypointArr = Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint : (cfg.Entrypoint ? [cfg.Entrypoint] : []);
  const cmdArr = Array.isArray(cfg.Cmd) ? cfg.Cmd : (cfg.Cmd ? [cfg.Cmd] : []);
  const fullCommand = [...entrypointArr, ...cmdArr].join(" ");
  // Restart policy
  const restartPolicy = inspect?.HostConfig?.RestartPolicy?.Name || "no";

  return [
    { label: "名称", value: container.name },
    { label: "ID", value: container.id },
    { label: "镜像", value: cfg.Image || "" },
    { label: "状态", value: `${state.Status || container.status} (${state.Running ? "运行中" : "已停止"})` },
    { label: "创建时间", value: created },
    { label: "启动时间", value: startTs },
    { label: "重启次数", value: String(restartCount) },
    { label: "重启策略", value: restartPolicy },
    { label: "端口映射", value: bindingStrs.join("\n") || "无" },
    { label: "暴露端口", value: ports.join(", ") || "无" },
    { label: "环境变量", value: env.join("\n") || "无" },
    { label: "启动命令", value: fullCommand || "无" },
    { label: "工作目录", value: cfg.WorkingDir || "/" },
    { label: "标签", value: Object.entries(cfg.Labels || {}).map(([k, v]) => `${k}=${v}`).join("\n") || "无" },
  ];
}

interface DockerPanelProps {
  /** The source terminal tab ID whose SSH session is used for docker commands */
  sourceTabId: string;
}

// ---------------------------------------------------------------------------
//   Helpers
// ---------------------------------------------------------------------------

function formatDate(raw: string): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (isNaN(d.getTime())) {
    const cleaned = raw.replace(/ UTC$/, "").replace(/ +0000$/, "");
    const d2 = new Date(cleaned);
    if (!isNaN(d2.getTime())) {
      return d2.toISOString().slice(0, 19).replace("T", " ");
    }
    return raw;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function DockerPanel({ sourceTabId }: DockerPanelProps) {
  const tabId = sourceTabId; // keep internal variable name for docker API calls
  const { openContainerTab, tabs: appTabs, dockerSudoEnabled, setDockerSudoEnabled, titleBarStyle: dockerTitleBarStyle } = useAppStore();
  const mountedRef = useRef(true);
  const _cache = getCache(sourceTabId);
  const [activeTab, setActiveTab] = useState<TabKey>(_cache.activeTab);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [info, setInfo] = useState<DockerInfo | null>(_cache.info);
  const [containers, setContainers] = useState<DockerContainer[]>(_cache.containers);
  const [images, setImages] = useState<DockerImage[]>(_cache.images);
  const [composeProjects, setComposeProjects] = useState<DockerComposeProject[]>(_cache.composeProjects);
  const useSudo = dockerSudoEnabled;
  // Look up sudo password from the source terminal tab's session config
  const sourceTab = appTabs.find((t) => t.id === sourceTabId);
  const sudoPassword = sourceTab?.session?.sudo_password ?? "";
  // Memoize so the object identity is stable unless useSudo/sudoPassword change
  const sudoConfig = useMemo<dockerApi.SudoConfig>(
    () => ({ useSudo, sudoPassword: useSudo ? sudoPassword : undefined }),
    [useSudo, sudoPassword]
  );
  const [networks, setNetworks] = useState<DockerNetwork[]>(_cache.networks);
  const [volumes, setVolumes] = useState<DockerVolume[]>(_cache.volumes);

  const loadedTabs = useRef<Set<TabKey>>(_cache.loadedTabs);

  // Sub-dialog states
  const [logContainer, setLogContainer] = useState<DockerContainer | null>(null);
  const [inspectData, setInspectData] = useState<string>("");
  const [inspectName, setInspectName] = useState<string>("");
  const [inspectSummary, setInspectSummary] = useState<{ label: string; value: string }[] | null>(null);
  const [inspectShowRaw, setInspectShowRaw] = useState(false);
  // 详情弹框头部状态徽章（从概要"状态"项判断运行中/已停止）
  const inspectRunning = inspectSummary?.some((s) => s.label === "状态" && s.value.includes("运行中")) ?? false;
  // 完整信息视图的着色 JSON 节点（仅展开弹框时计算）
  const inspectJsonNodes = useMemo(
    () => (inspectShowRaw && inspectData ? highlightJson(inspectData) : null),
    [inspectShowRaw, inspectData]
  );
  // 容器详情弹框初始尺寸放大，便于查看完整 JSON/概要信息
  const { ref: inspectDialogRef, style: inspectDialogSize, startResize: startInspectResize, startMove: startInspectMove, maximized: inspectMaximized, toggleMaximize: toggleInspectMaximize } = useDialogResize(1000, 720);
  const [toast, setToast] = useState<string>("");
  const [actionLoading, setActionLoading] = useState<string>("");
  // 二次确认弹窗状态：Tauri WebView 中 window.confirm 不会弹窗，必须用自定义 ConfirmDialog
  const [confirmState, setConfirmState] = useState<{ message: string; onConfirm: () => void } | null>(null);
  const askConfirm = (message: string, onConfirm: () => void) => setConfirmState({ message, onConfirm });

  // Compose-specific dialog states
  const [composeLogProject, setComposeLogProject] = useState<{ project: DockerComposeProject; serviceName?: string } | null>(null);
  const [composeEditorFile, setComposeEditorFile] = useState<{ path: string; project: DockerComposeProject } | null>(null);

  // 启动命令生成器弹框状态（importContainer 非空时打开即从容器 inspect 反填）
  const [generatorState, setGeneratorState] = useState<{ importContainer: DockerContainer | null } | null>(null);
  const handleOpenGenerator = (c: DockerContainer | null) => {
    setGeneratorState({ importContainer: c });
    // 静默补拉镜像与网络列表供下拉联想（未加载过时）
    if (images.length === 0) {
      dockerApi.fetchDockerImages(tabId, sudoConfig).then((d) => { if (mountedRef.current) setImages(d); }).catch(() => { /* 联想失败不影响弹框 */ });
    }
    if (networks.length === 0) {
      dockerApi.fetchDockerNetworks(tabId, sudoConfig).then((d) => { if (mountedRef.current) setNetworks(d); }).catch(() => { /* 联想失败不影响弹框 */ });
    }
  };

  // --- Data fetching ---

  const loadOverview = useCallback(async () => {
    setLoading(true); setError("");
    try { const data = await dockerApi.fetchDockerInfo(tabId, sudoConfig); if (mountedRef.current) setInfo(data); }
    catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  const loadContainers = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const list = await dockerApi.fetchDockerContainers(tabId, true, sudoConfig);
      try { const merged = dockerApi.mergeStats(list, await dockerApi.fetchDockerContainerStats(tabId, sudoConfig)); if (mountedRef.current) setContainers(merged); }
      catch { if (mountedRef.current) setContainers(list); }
    } catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  // Silent refresh: updates container data without loading flicker
  const silentRefreshContainers = useCallback(async () => {
    try {
      const list = await dockerApi.fetchDockerContainers(tabId, true, sudoConfig);
      try { const merged = dockerApi.mergeStats(list, await dockerApi.fetchDockerContainerStats(tabId, sudoConfig)); if (mountedRef.current) setContainers(merged); }
      catch { if (mountedRef.current) setContainers(list); }
    } catch { /* silent */ }
  }, [tabId, sudoConfig]);

  const loadImages = useCallback(async () => {
    setLoading(true); setError("");
    try { const data = await dockerApi.fetchDockerImages(tabId, sudoConfig); if (mountedRef.current) setImages(data); }
    catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  const loadCompose = useCallback(async () => {
    setLoading(true); setError("");
    try { const data = await dockerApi.fetchComposeProjects(tabId, sudoConfig); if (mountedRef.current) setComposeProjects(data); }
    catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  const loadNetworks = useCallback(async () => {
    setLoading(true); setError("");
    try { const data = await dockerApi.fetchDockerNetworks(tabId, sudoConfig); if (mountedRef.current) setNetworks(data); }
    catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  const loadVolumes = useCallback(async () => {
    setLoading(true); setError("");
    try { const data = await dockerApi.fetchDockerVolumes(tabId, sudoConfig); if (mountedRef.current) setVolumes(data); }
    catch (e: unknown) { if (mountedRef.current) setError(String(e instanceof Error ? e.message : e)); }
    finally { if (mountedRef.current) setLoading(false); }
  }, [tabId, sudoConfig]);

  const loadAll = useCallback(async (tab: TabKey) => {
    switch (tab) {
      case "overview": await loadOverview(); break;
      case "containers": await loadContainers(); break;
      case "images": await loadImages(); break;
      case "compose": await loadCompose(); break;
      case "networks": await loadNetworks(); break;
      case "volumes": await loadVolumes(); break;
    }
  }, [loadOverview, loadContainers, loadImages, loadCompose, loadNetworks, loadVolumes, sudoConfig]);

  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab);
    if (!loadedTabs.current.has(tab)) {
      loadedTabs.current.add(tab);
      loadAll(tab);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    // Only fetch if no cached data exists for this sourceTabId
    if (!dockerCache.has(sourceTabId)) {
      loadedTabs.current.add("overview");
      loadAll("overview");
    }
    return () => {
      // Save state to cache before unmount
      dockerCache.set(sourceTabId, {
        info, containers, images, composeProjects, networks, volumes,
        activeTab, loadedTabs: loadedTabs.current,
      });
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reload current tab data when sudo is toggled — clear cache first
  useEffect(() => {
    if (mountedRef.current) {
      dockerCache.delete(sourceTabId);
      loadedTabs.current.clear();
      loadedTabs.current.add(activeTab);
      loadAll(activeTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useSudo]);

  const handleRefresh = () => loadAll(activeTab);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3000);
  };

  // --- Container actions (no pause/unpause) ---

  const handleContainerAction = (
    container: DockerContainer,
    action: "start" | "stop" | "restart" | "remove",
  ) => {
    // 启动/停止/重启/删除全部需要二次确认，防止误操作
    const confirmMap: Record<typeof action, string> = {
      start: `确认启动容器 "${container.name}"？`,
      stop: `确认停止容器 "${container.name}"？`,
      restart: `确认重启容器 "${container.name}"？`,
      remove: `确认删除容器 "${container.name}"？此操作不可撤销！`,
    };
    askConfirm(confirmMap[action], async () => {
      const actionLabel = { start: "启动", stop: "停止", restart: "重启", remove: "删除" }[action];
      setActionLoading(`${actionLabel}容器 "${container.name}"...`);
      try {
        let result = "";
        switch (action) {
          case "start": result = await dockerApi.startContainer(tabId, container.id, sudoConfig); break;
          case "stop": result = await dockerApi.stopContainer(tabId, container.id, sudoConfig); break;
          case "restart": result = await dockerApi.restartContainer(tabId, container.id, sudoConfig); break;
          case "remove": result = await dockerApi.removeContainer(tabId, container.id, true, sudoConfig); break;
        }
        showToast(result.includes("Error") ? result : `${action} 操作完成`);
        await silentRefreshContainers();
      } catch (e) { showToast(`操作失败: ${e}`); }
      finally { setActionLoading(""); }
    });
  };

  const handleViewLogs = (container: DockerContainer) => setLogContainer(container);

  const handleInspect = async (container: DockerContainer) => {
    try {
      const raw = await dockerApi.inspectContainer(tabId, container.id, sudoConfig);
      let parsed: any = null;
      try { parsed = JSON.parse(raw); } catch { /* not json */ }
      try { setInspectData(JSON.stringify(parsed ?? raw, null, 2)); }
      catch { setInspectData(raw); }
      setInspectName(container.name);
      // Build summary from parsed JSON
      if (parsed && Array.isArray(parsed) && parsed[0]) {
        setInspectSummary(buildContainerSummary(parsed[0], container));
      } else {
        setInspectSummary(null);
      }
    } catch (e) { showToast(`获取详情失败: ${e}`); }
  };

  const handleExecContainer = async (container: DockerContainer) => {
    // 进入容器属于无破坏性操作，无需二次确认；
    // 即使面板开启了 sudo，也先探测无 sudo 是否可访问 docker，
    // 可直接进入则去掉 sudo，避免不必要的密码输入
    let sudoForExec = useSudo;
    if (useSudo) {
      try {
        await dockerApi.inspectContainer(tabId, container.id, { useSudo: false });
        sudoForExec = false;
      } catch { sudoForExec = true; }
    }
    openContainerTab(sourceTabId, container.name, container.id, sudoForExec);
  };

  // --- Image actions ---

  const handleRemoveImage = (image: DockerImage) => {
    askConfirm(`确认删除镜像 "${image.repository}:${image.tag}"？`, async () => {
      try {
        const result = await dockerApi.removeImage(tabId, image.id, true, sudoConfig);
        showToast(result.includes("Error") ? result : "镜像已删除");
        await loadImages();
      } catch (e) { showToast(`删除失败: ${e}`); }
    });
  };

  // --- Compose project actions ---

  const handleComposeAction = (
    project: DockerComposeProject,
    action: "up" | "down" | "start" | "stop" | "restart",
  ) => {
    const confirmMap: Record<typeof action, string> = {
      up: `确认启动 compose 项目 "${project.name}"？`,
      down: `确认停止并移除 compose 项目 "${project.name}" 的所有容器？`,
      start: `确认启动 compose 项目 "${project.name}"？`,
      stop: `确认停止 compose 项目 "${project.name}"？`,
      restart: `确认重启 compose 项目 "${project.name}"？`,
    };
    askConfirm(confirmMap[action], async () => {
      const actionLabel = { up: "启动", down: "停止并移除", start: "启动", stop: "停止", restart: "重启" }[action];
      setActionLoading(`${actionLabel} compose "${project.name}"...`);
      try {
        let result = "";
        switch (action) {
          case "up": result = await dockerApi.composeUp(tabId, project.name, sudoConfig); break;
          case "down": result = await dockerApi.composeDown(tabId, project.name, sudoConfig); break;
          case "start": result = await dockerApi.composeStart(tabId, project.name, sudoConfig); break;
          case "stop": result = await dockerApi.composeStop(tabId, project.name, sudoConfig); break;
          case "restart": result = await dockerApi.composeRestart(tabId, project.name, sudoConfig); break;
        }
        showToast(result.includes("Error") ? result.slice(0, 100) : `${action} 操作完成`);
        await loadCompose();
      } catch (e) { showToast(`操作失败: ${e}`); }
      finally { setActionLoading(""); }
    });
  };

  // --- Compose service actions ---

  const handleComposeRestartService = (project: DockerComposeProject, serviceName: string) => {
    askConfirm(`确认重启服务 "${serviceName}"（项目: ${project.name}）？`, async () => {
      try {
        const result = await dockerApi.composeRestartService(tabId, project.name, serviceName, sudoConfig);
        showToast(result.includes("Error") ? result.slice(0, 100) : `服务 ${serviceName} 已重启`);
        await loadCompose();
      } catch (e) { showToast(`操作失败: ${e}`); }
    });
  };

  const handleComposeStartService = (project: DockerComposeProject, serviceName: string) => {
    askConfirm(`确认启动服务 "${serviceName}"（项目: ${project.name}）？`, async () => {
      try {
        const result = await dockerApi.composeStartService(tabId, project.name, serviceName, sudoConfig);
        showToast(result.includes("Error") ? result.slice(0, 100) : `服务 ${serviceName} 已启动`);
        await loadCompose();
      } catch (e) { showToast(`操作失败: ${e}`); }
    });
  };

  const handleComposeStopService = (project: DockerComposeProject, serviceName: string) => {
    askConfirm(`确认停止服务 "${serviceName}"（项目: ${project.name}）？`, async () => {
      try {
        const result = await dockerApi.composeStopService(tabId, project.name, serviceName, sudoConfig);
        showToast(result.includes("Error") ? result.slice(0, 100) : `服务 ${serviceName} 已停止`);
        await loadCompose();
      } catch (e) { showToast(`操作失败: ${e}`); }
    });
  };

  // Compose: view logs (all services or single service)
  const handleComposeViewLogs = (project: DockerComposeProject, serviceName?: string) => {
    setComposeLogProject({ project, serviceName });
  };

  // Compose: exec into a service's container
  const handleComposeExecService = async (project: DockerComposeProject, containerName: string) => {
    // 同 handleExecContainer：进入容器无破坏性，无需二次确认；
    // sudo 开启时先探测无 sudo 权限，可直接进入则去掉 sudo
    let sudoForExec = useSudo;
    if (useSudo) {
      try {
        await dockerApi.inspectContainer(tabId, containerName, { useSudo: false });
        sudoForExec = false;
      } catch { sudoForExec = true; }
    }
    openContainerTab(sourceTabId, containerName, containerName, sudoForExec);
  };

  // Compose: edit docker-compose.yml
  const handleComposeEditFile = (project: DockerComposeProject) => {
    if (!project.configFiles) {
      showToast("无法获取配置文件路径");
      return;
    }
    setComposeEditorFile({ path: project.configFiles, project });
  };

  // Compose: save edited file
  const handleComposeSaveFile = async (path: string, content: string) => {
    try {
      const result = await dockerApi.writeRemoteFile(tabId, path, content);
      showToast(result.includes("Error") ? result.slice(0, 100) : "文件已保存");
    } catch (e) { showToast(`保存失败: ${e}`); }
  };

  // --- Volume actions ---

  const handleRemoveVolume = (volume: DockerVolume) => {
    askConfirm(`确认删除数据卷 "${volume.name}"？`, async () => {
      try {
        const result = await dockerApi.removeVolume(tabId, volume.name, sudoConfig);
        showToast(result.includes("Error") ? result : "数据卷已删除");
        await loadVolumes();
      } catch (e) { showToast(`删除失败: ${e}`); }
    });
  };

  // --- Render helpers ---

  const tabs: { key: TabKey; label: string; badge?: number; icon: IconName }[] = [
    { key: "overview", label: "概览", icon: "overview" },
    { key: "containers", label: "容器", badge: containers.length, icon: "containers" },
    { key: "images", label: "镜像", badge: images.length, icon: "images" },
    { key: "compose", label: "Compose", badge: composeProjects.length, icon: "compose" },
    { key: "networks", label: "网络", badge: networks.length, icon: "networks" },
    { key: "volumes", label: "数据卷", badge: volumes.length, icon: "volumes" },
  ];

  return (
    <div className="docker-page">
      <div className="docker-page-header docker-header">
        <div className="docker-header-title">
          <h2>Docker 管理</h2>
          {info && (
            <span className={`docker-status-badge ${info.running ? "running" : "stopped"}`}>
              {info.running ? "运行中" : info.installed ? "已停止" : "未安装"}
            </span>
          )}
        </div>
        <div className="dialog-header-actions">
          <label className="docker-switch-wrap" title="非root用户访问Docker时需要开启">
            <input type="checkbox" className="toggle-switch" checked={useSudo} onChange={(e) => setDockerSudoEnabled(e.target.checked)} />
            <span>sudo</span>
          </label>
          <button className="btn-icon" onClick={handleRefresh} title="刷新" disabled={loading}>
            {loading ? <span className="docker-spin"><Ico name="refresh" size={14} /></span> : <Ico name="refresh" size={14} />}
          </button>
        </div>
      </div>

      <div className="docker-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            className={`docker-tab ${activeTab === tab.key ? "active" : ""}`}
            onClick={() => handleTabChange(tab.key)}
          >
            <span className="docker-tab-icon"><Ico name={tab.icon} size={14} /></span>
            <span className="docker-tab-label">{tab.label}</span>
            {tab.badge != null && tab.badge > 0 && (
              <span className="docker-tab-badge">{tab.badge}</span>
            )}
          </button>
        ))}
      </div>

      <div className="docker-body">
          {error && (
            <div className="docker-error">
              {error}
              <button className="btn-secondary docker-retry-btn" onClick={handleRefresh}>重试</button>
            </div>
          )}
          {loading && !error && <div className="docker-loading"><span className="docker-loading-spinner" />加载中...</div>}
          {!loading && !error && activeTab === "overview" && info && <OverviewTab info={info} />}
          {!loading && !error && activeTab === "containers" && (
            <ContainersTab
              containers={containers}
              onAction={handleContainerAction}
              onViewLogs={handleViewLogs}
              onInspect={handleInspect}
              onExec={handleExecContainer}
              onGenerate={handleOpenGenerator}
            />
          )}
          {!loading && !error && activeTab === "images" && (
            <ImagesTab images={images} onRemove={handleRemoveImage} />
          )}
          {!loading && !error && activeTab === "compose" && (
            <ComposeTab
              projects={composeProjects}
              onAction={handleComposeAction}
              onRestartService={handleComposeRestartService}
              onStartService={handleComposeStartService}
              onStopService={handleComposeStopService}
              onViewLogs={handleComposeViewLogs}
              onExecService={handleComposeExecService}
              onEditFile={handleComposeEditFile}
            />
          )}
          {!loading && !error && activeTab === "networks" && <NetworksTab networks={networks} />}
          {!loading && !error && activeTab === "volumes" && (
            <VolumesTab volumes={volumes} onRemove={handleRemoveVolume} />
          )}

          {/* Action loading overlay */}
          {actionLoading && (
            <div className="docker-action-overlay">
              <div className="docker-progress-bar">
                <div className="docker-progress-bar-fill" />
              </div>
              <span className="docker-action-overlay-text">{actionLoading}</span>
            </div>
          )}
        </div>

        {toast && <div className="docker-toast" onClick={() => setToast("")}>{toast}</div>}

        {logContainer && (
          <ContainerLogsDialog container={logContainer} tabId={tabId} sudoConfig={sudoConfig} onClose={() => setLogContainer(null)} />
        )}

        {composeLogProject && (
          <ComposeLogsDialog
            project={composeLogProject.project}
            serviceName={composeLogProject.serviceName}
            tabId={tabId}
            sudoConfig={sudoConfig}
            onClose={() => setComposeLogProject(null)}
          />
        )}

        {composeEditorFile && (
          <ComposeFileEditor
            filePath={composeEditorFile.path}
            projectName={composeEditorFile.project.name}
            tabId={tabId}
            onClose={() => setComposeEditorFile(null)}
            onSave={handleComposeSaveFile}
          />
        )}

        {/* 启动命令生成器弹框：importContainer 非空时从容器详情反填表单 */}
        {generatorState && (
          <RunCommandGenerator
            tabId={tabId}
            sudoConfig={sudoConfig}
            images={images}
            networks={networks}
            importContainer={generatorState.importContainer}
            onClose={() => setGeneratorState(null)}
            showToast={showToast}
          />
        )}

        {/* 二次确认弹窗：容器/镜像/数据卷/Compose 的启动、停止、重启、删除、进入等操作 */}
        {confirmState && (
          <ConfirmDialog
            title="操作确认"
            message={confirmState.message}
            confirmLabel="确认"
            onConfirm={() => {
              const cb = confirmState.onConfirm;
              setConfirmState(null);
              cb();
            }}
            onCancel={() => setConfirmState(null)}
          />
        )}

        {inspectData && (
          <div className="dialog-overlay docker-inspect-overlay" onClick={() => { setInspectData(""); setInspectShowRaw(false); }}>
            <div className={`dialog-content docker-inspect-dialog${inspectMaximized ? " is-maximized" : ""}`} ref={inspectDialogRef} style={inspectDialogSize} onClick={(e) => e.stopPropagation()}>
              {!inspectMaximized && (
                <>
              <div className="resize-handle resize-handle-n" onMouseDown={startInspectResize("n")} />
              <div className="resize-handle resize-handle-s" onMouseDown={startInspectResize("s")} />
              <div className="resize-handle resize-handle-w" onMouseDown={startInspectResize("w")} />
              <div className="resize-handle resize-handle-e" onMouseDown={startInspectResize("e")} />
              <div className="resize-handle resize-handle-nw" onMouseDown={startInspectResize("nw")} />
              <div className="resize-handle resize-handle-ne" onMouseDown={startInspectResize("ne")} />
              <div className="resize-handle resize-handle-sw" onMouseDown={startInspectResize("sw")} />
              <div className="resize-handle resize-handle-se" onMouseDown={startInspectResize("se")} />
                </>
              )}
              <div className="dialog-header" onMouseDown={startInspectMove} onDoubleClick={toggleInspectMaximize}>
                <span className="toolpop-icon toolpop-icon-accent"><Ico name="inspect" size={14} /></span>
                <div className="toolpop-titles">
                  <h2 className="docker-inspect-title">{inspectName}</h2>
                  <span className="toolpop-sub">docker inspect 容器详情</span>
                </div>
                <span className={`toolpop-badge ${inspectRunning ? "tb-success" : "tb-danger"}`}>
                  {inspectRunning ? "运行中" : "已停止"}
                </span>
                {/* 最大化 / 还原（双击标题栏同样生效） */}
                <button className="btn-icon" title={inspectMaximized ? "还原" : "最大化"} onClick={toggleInspectMaximize}>
                  <Ico name={inspectMaximized ? "minimize" : "maximize"} size={14} />
                </button>
                <MacDialogButtons onClose={() => { setInspectData(""); setInspectShowRaw(false); }} />
                {dockerTitleBarStyle !== "mac" && (
                  <button className="btn-icon" onClick={() => { setInspectData(""); setInspectShowRaw(false); }} title="关闭">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                )}
              </div>
              <div className="docker-inspect-toolbar">
                <div className="docker-inspect-tabs">
                  <button
                    className={`docker-tab-btn ${!inspectShowRaw ? "active" : ""}`}
                    onClick={() => setInspectShowRaw(false)}
                  >概要</button>
                  <button
                    className={`docker-tab-btn ${inspectShowRaw ? "active" : ""}`}
                    onClick={() => setInspectShowRaw(true)}
                  >完整信息</button>
                </div>
                <button
                  className="btn-icon"
                  onClick={() => {
                    navigator.clipboard?.writeText(inspectData).catch(() => {});
                  }}
                  title="复制完整 JSON"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                </button>
              </div>
              <div className="docker-body">
                {inspectShowRaw ? (
                  <pre className="docker-inspect-json">{inspectJsonNodes ?? inspectData}</pre>
                ) : inspectSummary ? (
                  <div className="docker-inspect-summary">
                    {inspectSummary.map((item) => (
                      <div key={item.label} className={`docker-inspect-summary-item${item.value.includes("\n") ? " span-full" : ""}`}>
                        <span className="docker-inspect-summary-label">{item.label}</span>
                        <pre className="docker-inspect-summary-value">{item.value}</pre>
                      </div>
                    ))}
                  </div>
                ) : (
                  <pre className="docker-inspect-json">{inspectData}</pre>
                )}
              </div>
            </div>
          </div>
        )}
    </div>
  );
}

// ===========================================================================
//   Overview Tab
// ===========================================================================

function OverviewTab({ info }: { info: DockerInfo }) {
  const [copied, setCopied] = useState(false);
  if (!info.installed) {
    return (
      <EmptyState
        icon="alert"
        title="服务器上未安装 Docker"
        hint="请先安装 Docker Engine"
      />
    );
  }
  const memGib = info.memory > 0 ? (info.memory / 1024 / 1024 / 1024).toFixed(2) : "0";
  const stats: [string, string][] = [
    ["Docker 版本", info.version], ["API 版本", info.apiVersion],
    ["服务器版本", info.serverVersion], ["存储驱动", info.storageDriver],
    ["Cgroup 驱动", info.cgroupDriver], ["镜像加速源", info.registryMirrors.length > 0 ? info.registryMirrors.join(" , ") : "未配置"],
    ["操作系统", info.operatingSystem], ["内核版本", info.kernelVersion],
    ["架构", info.architecture], ["CPU 核心数", String(info.cpus)],
    ["内存", `${memGib} GB`], ["数据根目录", info.dockerRootDir],
  ];
  // daemon 配置了代理才展示，避免大量"很快就一个 —"的无意义行
  if (info.proxy) stats.push(["代理", info.proxy]);
  const counts: { label: string; value: number }[] = [
    { label: "容器总数", value: info.containers },
    { label: "运行中", value: info.runningContainers },
    { label: "已停止", value: info.containers - info.runningContainers },
    { label: "镜像数", value: info.images },
  ];

  const handleCopy = async () => {
    const text = stats.map(([label, value]) => `${label}: ${value || "—"}`).join("\n") +
      "\n" + counts.map(c => `${c.label}: ${c.value}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Copy failed:", e);
    }
  };

  return (
    <div className="docker-overview">
      <div className="docker-overview-copy-row">
        <button className="docker-copy-btn" onClick={handleCopy} title="复制 Docker 信息">
          {copied ? "已复制" : "复制信息"}
        </button>
      </div>
      <div className="docker-count-cards">
        {counts.map((c) => (
          <div key={c.label} className="docker-count-card">
            <span className="docker-count-value">{c.value}</span>
            <span className="docker-count-label">{c.label}</span>
          </div>
        ))}
      </div>
      <div className="docker-info-grid">
        {stats.map(([label, value]) => (
          <div key={label} className="docker-info-row">
            <span className="docker-info-label">{label}</span>
            <span
              className={`docker-info-value${label === "镜像加速源" ? " wrap" : ""}`}
              title={value}
            >{value || "—"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
//   Containers Tab (no pause/unpause)
// ===========================================================================

function ContainersTab({
  containers,
  onAction,
  onViewLogs,
  onInspect,
  onExec,
  onGenerate,
}: {
  containers: DockerContainer[];
  onAction: (container: DockerContainer, action: "start" | "stop" | "restart" | "remove") => void;
  onViewLogs: (container: DockerContainer) => void;
  onInspect: (container: DockerContainer) => void;
  onExec: (container: DockerContainer) => void;
  onGenerate: (container: DockerContainer | null) => void;
}) {
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(true);

  const filtered = containers.filter((c) => {
    if (!showAll && c.state !== "running") return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      // 纯数字搜索：只按端口号精确匹配，避免容器 ID 子串误匹配
      if (/^\d+$/.test(q)) {
        const portsStr = (c.ports || "").toLowerCase();
        if (portsStr) {
          const allPortNumbers = new Set<string>();
          // 主机端口：冒号后面的数字（如 :6001->）
          for (const m of portsStr.matchAll(/:(\d+)->/g)) allPortNumbers.add(m[1]);
          // 容器端口：-> 后面的数字（如 ->8080/）
          for (const m of portsStr.matchAll(/->(\d+)\//g)) allPortNumbers.add(m[1]);
          // 暴露端口：行首或逗号后的数字（如 3306/tcp）
          for (const m of portsStr.matchAll(/(?:^|,)\s*(\d+)\//g)) allPortNumbers.add(m[1]);
          if (allPortNumbers.has(q)) return true;
        }
        return false;
      }
      // 非纯数字：对 name / image / id / state / ports 做 includes 匹配
      return c.name.toLowerCase().includes(q) || c.image.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) || c.state.toLowerCase().includes(q) ||
        (c.ports || "").toLowerCase().includes(q);
    }
    return true;
  });

  const stateBadge = (state: string) => {
    const cls = state === "running" ? "running" : state === "exited" ? "stopped" : state === "paused" ? "paused" : "created";
    return <span className={`docker-state-badge ${cls}`}>{state}</span>;
  };

  return (
    <div className="docker-containers">
      <div className="docker-filter-bar">
        <input type="text" className="docker-search-input" placeholder="搜索容器名 / 镜像 / ID / 端口..."
          value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
        <label className="docker-switch-wrap" title="是否显示已停止的容器">
          <input type="checkbox" className="toggle-switch" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          <span>显示所有</span>
        </label>
        <button className="docker-gen-open-btn" title="docker run 启动命令生成器" onClick={() => onGenerate(null)}>
          <Ico name="wand" size={13} /> 命令生成器
        </button>
      </div>

      {filtered.length === 0 ? (
        <EmptyState icon="containers" title="暂无容器" hint="运行中的容器会显示在这里" />
      ) : (
        <div className="docker-table docker-container-table">
          <div className="docker-table-header">
            <span className="docker-col-name">名称</span>
            <span className="docker-col-cid">容器ID</span>
            <span className="docker-col-image">镜像</span>
            <span className="docker-col-state">状态</span>
            <span className="docker-col-ports">端口</span>
            <span className="docker-col-actions">操作</span>
          </div>
          <div className="docker-table-body">
            {filtered.map((c) => (
              <div key={c.id} className="docker-table-row-group">
                <div className="docker-table-row">
                  <span className="docker-col-name" title={c.name}><span className="docker-name-text">{c.name}</span></span>
                  <span className="docker-col-cid mono" title={c.id}>{c.id.slice(0, 12)}</span>
                  <span className="docker-col-image" title={c.image}>{c.image}</span>
                  <span className="docker-col-state">
                    {stateBadge(c.state)}
                    <span className="docker-status-text">{c.status}</span>
                  </span>
                  <span className="docker-col-ports" title={c.ports}>{c.ports || "—"}</span>
                  <span className="docker-col-actions">
                    {c.state === "running" ? (
                      <>
                        <button className="docker-action-btn stop" title="停止" onClick={() => onAction(c, "stop")}><Ico name="stop" /></button>
                        <button className="docker-action-btn" title="重启" onClick={() => onAction(c, "restart")}><Ico name="restart" /></button>
                        <button className="docker-action-btn start" title="进入容器" onClick={() => onExec(c)}><Ico name="exec" /></button>
                      </>
                    ) : (
                      <button className="docker-action-btn start" title="启动" onClick={() => onAction(c, "start")}><Ico name="start" /></button>
                    )}
                    <button className="docker-action-btn" title="日志" onClick={() => onViewLogs(c)}><Ico name="logs" /></button>
                    <button className="docker-action-btn" title="详情" onClick={() => onInspect(c)}><Ico name="inspect" /></button>
                    <button className="docker-action-btn" title="生成启动命令（从容器详情导入）" onClick={() => onGenerate(c)}><Ico name="wand" /></button>
                    <button className="docker-action-btn danger" title="删除" onClick={() => onAction(c, "remove")}><Ico name="remove" /></button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
//   Images Tab
// ===========================================================================

function ImagesTab({ images, onRemove }: { images: DockerImage[]; onRemove: (image: DockerImage) => void; }) {
  const [search, setSearch] = useState("");
  const filtered = images.filter((img) => {
    if (search.trim()) {
      const q = search.toLowerCase();
      return img.repository.toLowerCase().includes(q) || img.tag.toLowerCase().includes(q) || img.id.toLowerCase().includes(q);
    }
    return true;
  });

  return (
    <div className="docker-images">
      <div className="docker-filter-bar">
        <input type="text" className="docker-search-input" placeholder="搜索镜像..."
          value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
        <span className="docker-count-text">共 {images.length} 个镜像</span>
      </div>
      {filtered.length === 0 ? (
        <EmptyState icon="images" title="暂无镜像" hint="docker pull 拉取的镜像会显示在这里" />
      ) : (
        <div className="docker-table docker-image-table">
          <div className="docker-table-header">
            <span className="docker-col-repo">仓库</span>
            <span className="docker-col-tag">标签</span>
            <span className="docker-col-id">ID</span>
            <span className="docker-col-created">创建时间</span>
            <span className="docker-col-size">大小</span>
            <span className="docker-col-actions">操作</span>
          </div>
          <div className="docker-table-body">
            {filtered.map((img, i) => (
              <div key={img.id + i} className="docker-table-row">
                <span className="docker-col-repo" title={img.repository}>{img.repository}</span>
                <span className="docker-col-tag"><span className="docker-tag-badge">{img.tag || "<none>"}</span></span>
                <span className="docker-col-id mono" title={img.id}>{img.id.slice(7, 19)}</span>
                <span className="docker-col-created">{img.created}</span>
                <span className="docker-col-size">{img.size}</span>
                <span className="docker-col-actions">
                  <button className="docker-action-btn danger" title="删除镜像" onClick={() => onRemove(img)}><Ico name="remove" /></button>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
//   Compose Tab (buttons are mutually exclusive based on running state)
// ===========================================================================

function ComposeTab({
  projects,
  onAction,
  onRestartService,
  onStartService,
  onStopService,
  onViewLogs,
  onExecService,
  onEditFile,
}: {
  projects: DockerComposeProject[];
  onAction: (project: DockerComposeProject, action: "up" | "down" | "start" | "stop" | "restart") => void;
  onRestartService: (project: DockerComposeProject, serviceName: string) => void;
  onStartService: (project: DockerComposeProject, serviceName: string) => void;
  onStopService: (project: DockerComposeProject, serviceName: string) => void;
  onViewLogs: (project: DockerComposeProject, serviceName?: string) => void;
  onExecService: (project: DockerComposeProject, containerName: string) => void;
  onEditFile: (project: DockerComposeProject) => void;
}) {
  const [expandedProject, setExpandedProject] = useState<string | null>(null);

  if (projects.length === 0) {
    return (
      <EmptyState
        icon="compose"
        title="暂无 Docker Compose 项目"
        hint="使用 docker compose up -d 启动的项目将显示在这里"
      />
    );
  }

  return (
    <div className="docker-compose">
      {projects.map((proj) => {
        const isExpanded = expandedProject === proj.name;
        const isRunning = proj.status.toLowerCase().includes("running");
        return (
          <div key={proj.name} className="docker-compose-card">
            <div className="docker-compose-header" onClick={() => setExpandedProject(isExpanded ? null : proj.name)}>
              <span className={`docker-compose-status-dot ${isRunning ? "running" : "stopped"}`} />
              <span className="docker-compose-name">{proj.name}</span>
              <span className="docker-compose-status">{proj.status}</span>
              {proj.configFiles && (
                <span className="docker-compose-config" title={proj.configFiles}>
                  {proj.configFiles.split("/").pop() || proj.configFiles}
                </span>
              )}
              <span className="docker-compose-expand">{isExpanded ? <Ico name="chevronDown" size={12} /> : <Ico name="chevronRight" size={12} />}</span>
            </div>
            <div className="docker-compose-actions">
              {isRunning ? (
                <>
                  <button className="docker-compose-btn stop" onClick={() => onAction(proj, "stop")} title="stop 停止"><Ico name="stop" /></button>
                  <button className="docker-compose-btn" onClick={() => onAction(proj, "restart")} title="restart 重启"><Ico name="restart" /></button>
                </>
              ) : (
                <button className="docker-compose-btn start" onClick={() => onAction(proj, "up")} title="up -d 启动"><Ico name="start" /></button>
              )}
              <button className="docker-compose-btn" onClick={() => onViewLogs(proj)} title="查看所有容器日志"><Ico name="logs" /></button>
              <button className="docker-compose-btn" onClick={() => onEditFile(proj)} title="编辑 docker-compose.yml"><Ico name="edit" /></button>
              <button className="docker-compose-btn danger" onClick={() => onAction(proj, "down")} title="down 停止并移除所有容器"><Ico name="down" /></button>
            </div>
            {isExpanded && (
              <div className="docker-compose-services">
                {proj.services && proj.services.length > 0 ? (
                  <>
                    <div className="docker-compose-svc-header">
                      <span>服务</span>
                      <span>容器</span>
                      <span>镜像</span>
                      <span>状态</span>
                      <span>端口</span>
                      <span>操作</span>
                    </div>
                    {proj.services.map((svc) => (
                      <div key={svc.name + svc.container} className="docker-compose-svc-row">
                        <span className="docker-svc-name" title={svc.name}>{svc.name}</span>
                        <span className="docker-svc-container mono" title={svc.container}>{svc.container}</span>
                        <span className="docker-svc-image" title={svc.image}>{svc.image}</span>
                        <span className="docker-svc-state">
                          <span className={`docker-state-badge ${svc.state === "running" ? "running" : "stopped"}`}>{svc.state}</span>
                        </span>
                        <span className="docker-svc-ports" title={svc.ports}>{svc.ports || "—"}</span>
                        <span className="docker-svc-actions">
                          {svc.state === "running" ? (
                            <>
                              <button className="docker-action-btn stop" title="停止此服务" onClick={() => onStopService(proj, svc.name)}><Ico name="stop" /></button>
                              <button className="docker-action-btn" title="重启此服务" onClick={() => onRestartService(proj, svc.name)}><Ico name="restart" /></button>
                              <button className="docker-action-btn" title="查看日志" onClick={() => onViewLogs(proj, svc.name)}><Ico name="logs" /></button>
                              <button className="docker-action-btn start" title="进入容器" onClick={() => onExecService(proj, svc.container)}><Ico name="exec" /></button>
                            </>
                          ) : (
                            <>
                              <button className="docker-action-btn start" title="启动此服务" onClick={() => onStartService(proj, svc.name)}><Ico name="start" /></button>
                              <button className="docker-action-btn" title="查看日志" onClick={() => onViewLogs(proj, svc.name)}><Ico name="logs" /></button>
                            </>
                          )}
                        </span>
                      </div>
                    ))}
                  </>
                ) : (
                  <div className="docker-compose-no-svc">无服务信息</div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ===========================================================================
//   Networks Tab
// ===========================================================================

function NetworksTab({ networks }: { networks: DockerNetwork[] }) {
  if (networks.length === 0) {
    return <EmptyState icon="networks" title="暂无网络" />;
  }
  return (
    <div className="docker-networks">
      <div className="docker-table docker-network-table">
        <div className="docker-table-header">
          <span className="docker-col-net-name">名称</span>
          <span className="docker-col-net-id">ID</span>
          <span className="docker-col-driver">驱动</span>
          <span className="docker-col-scope">范围</span>
          <span className="docker-col-created">创建时间</span>
        </div>
        <div className="docker-table-body">
          {networks.map((net, i) => (
            <div key={net.id + i} className="docker-table-row">
              <span className="docker-col-net-name" title={net.name}>{net.name}</span>
              <span className="docker-col-net-id mono" title={net.id}>{net.id.slice(0, 12)}</span>
              <span className="docker-col-driver">{net.driver}</span>
              <span className="docker-col-scope">{net.scope}</span>
              <span className="docker-col-created">{formatDate(net.created)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
//   Volumes Tab
// ===========================================================================

function VolumesTab({ volumes, onRemove }: { volumes: DockerVolume[]; onRemove: (volume: DockerVolume) => void; }) {
  if (volumes.length === 0) {
    return <EmptyState icon="volumes" title="暂无数据卷" />;
  }
  return (
    <div className="docker-volumes">
      <div className="docker-table docker-volume-table">
        <div className="docker-table-header">
          <span className="docker-col-vol-name">名称</span>
          <span className="docker-col-driver">驱动</span>
          <span className="docker-col-mountpoint">挂载路径</span>
          <span className="docker-col-created">创建时间</span>
          <span className="docker-col-size">大小</span>
          <span className="docker-col-actions">操作</span>
        </div>
        <div className="docker-table-body">
          {volumes.map((vol, i) => (
            <div key={vol.name + i} className="docker-table-row">
              <span className="docker-col-vol-name" title={vol.name}>{vol.name}</span>
              <span className="docker-col-driver">{vol.driver}</span>
              <span className="docker-col-mountpoint mono" title={vol.mountpoint}>{vol.mountpoint}</span>
              <span className="docker-col-created">{formatDate(vol.created)}</span>
              <span className="docker-col-size">{vol.size || "—"}</span>
              <span className="docker-col-actions">
                <button className="docker-action-btn danger" title="删除数据卷" onClick={() => onRemove(vol)}><Ico name="remove" /></button>
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
//   Container Logs Dialog (with search)
// ===========================================================================

function ContainerLogsDialog({ container, tabId, sudoConfig, onClose }: { container: DockerContainer; tabId: string; sudoConfig: dockerApi.SudoConfig; onClose: () => void; }) {
  const [logs, setLogs] = useState("加载中...");
  const [tailLines, setTailLines] = useState(200);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [search, setSearch] = useState("");
  const [searchIdx, setSearchIdx] = useState(0);
  const logsRef = useRef<HTMLDivElement>(null);
  const titleBarStyle = useAppStore((s) => s.titleBarStyle);
  const { ref: logsDialogRef, style: logsDialogSize, startResize: startLogsResize, startMove: startLogsMove, maximized: logsMaximized, toggleMaximize: toggleLogsMaximize } = useDialogResize(1100, 750);

  const fetchLogs = useCallback(async () => {
    try { setLogs(await dockerApi.fetchContainerLogs(tabId, container.id, tailLines, sudoConfig)); }
    catch (e) { setLogs(`获取日志失败: ${e}`); }
  }, [tabId, container.id, tailLines, sudoConfig]);

  useEffect(() => { fetchLogs(); }, [fetchLogs]);
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(fetchLogs, 3000);
    return () => clearInterval(timer);
  }, [autoRefresh, fetchLogs]);

  // 日志更新后自动滚动到底部
  useEffect(() => {
    if (autoScroll && logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  // 去除 ANSI 码后的纯文本行，用于搜索匹配和日志级别检测
  const allLines = logs.split("\n");
  const plainLines = allLines.map(stripAnsi);

  // Find all match line indices (基于纯文本)
  const matchLines = (() => {
    if (!search.trim()) return [];
    const q = search.toLowerCase();
    const matches: number[] = [];
    for (let i = 0; i < plainLines.length; i++) {
      if (plainLines[i].toLowerCase().includes(q)) matches.push(i);
    }
    return matches;
  })();

  const doSearchNav = (dir: "next" | "prev") => {
    if (matchLines.length === 0) return;
    let nextIdx = searchIdx;
    if (dir === "next") nextIdx = (searchIdx + 1) % matchLines.length;
    else nextIdx = (searchIdx - 1 + matchLines.length) % matchLines.length;
    setSearchIdx(nextIdx);
    // Scroll to the matched line
    const targetLine = matchLines[nextIdx];
    if (logsRef.current) {
      const lineEl = logsRef.current.querySelector(`[data-line="${targetLine}"]`);
      if (lineEl) lineEl.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  // 渲染日志行：先解析 ANSI 颜色码，再在每个纯文本段落上做搜索高亮
  const renderLogLine = (rawLine: string, lineIdx: number): React.ReactNode => {
    if (!search.trim()) {
      // 无搜索时直接渲染 ANSI 颜色
      return renderAnsi(rawLine, `log-${lineIdx}`);
    }
    // 有搜索时：解析 ANSI 为段落，在每个段落的纯文本上做高亮
    const q = search.toLowerCase();
    const segments = parseAnsiForHighlight(rawLine);
    const result: React.ReactNode[] = [];
    let partKey = 0;
    for (const seg of segments) {
      const text = seg.text;
      let lastIdx = 0;
      let idx = text.toLowerCase().indexOf(q);
      const segParts: React.ReactNode[] = [];
      let subKey = 0;
      while (idx >= 0) {
        if (idx > lastIdx) segParts.push(<span key={subKey++}>{text.slice(lastIdx, idx)}</span>);
        segParts.push(<mark key={subKey++} className="docker-log-highlight">{text.slice(idx, idx + search.length)}</mark>);
        lastIdx = idx + search.length;
        idx = text.toLowerCase().indexOf(q, lastIdx);
      }
      if (lastIdx < text.length) segParts.push(<span key={subKey++}>{text.slice(lastIdx)}</span>);
      if (seg.hasStyle) {
        result.push(<span key={partKey++} style={seg.css}>{segParts}</span>);
      } else {
        result.push(<React.Fragment key={partKey++}>{segParts}</React.Fragment>);
      }
    }
    return result;
  };
  const currentMatchLine = matchLines.length > 0 ? matchLines[searchIdx] : -1;
  const getLogLevelClass = (plainLine: string): string => {
    const lower = plainLine.toLowerCase();
    if (/\berror\b|\berr\b|\bfatal\b|\bpanic\b/.test(lower)) return "docker-log-error";
    if (/\bwarn\b|\bwarning\b/.test(lower)) return "docker-log-warn";
    if (/\binfo\b/.test(lower)) return "docker-log-info";
    if (/\bdebug\b|\btrace\b/.test(lower)) return "docker-log-debug";
    return "";
  };

  return (
    <div className="dialog-overlay docker-logs-overlay" onClick={onClose}>
      <div className={`dialog-content docker-logs-dialog${logsMaximized ? " is-maximized" : ""}`} ref={logsDialogRef} style={logsDialogSize} onClick={(e) => e.stopPropagation()}>
        {!logsMaximized && (
          <>
        <div className="resize-handle resize-handle-n" onMouseDown={startLogsResize("n")} />
        <div className="resize-handle resize-handle-s" onMouseDown={startLogsResize("s")} />
        <div className="resize-handle resize-handle-w" onMouseDown={startLogsResize("w")} />
        <div className="resize-handle resize-handle-e" onMouseDown={startLogsResize("e")} />
        <div className="resize-handle resize-handle-nw" onMouseDown={startLogsResize("nw")} />
        <div className="resize-handle resize-handle-ne" onMouseDown={startLogsResize("ne")} />
        <div className="resize-handle resize-handle-sw" onMouseDown={startLogsResize("sw")} />
        <div className="resize-handle resize-handle-se" onMouseDown={startLogsResize("se")} />
          </>
        )}
        <div className="dialog-header" onMouseDown={startLogsMove} onDoubleClick={toggleLogsMaximize}>
          <MacDialogButtons onClose={onClose} />
          <h2>容器日志 - {container.name}</h2>
          <div className="dialog-header-actions">
            <select className="docker-tail-select" value={tailLines} onChange={(e) => setTailLines(Number(e.target.value))}>
              <option value={50}>最近 50 行</option>
              <option value={200}>最近 200 行</option>
              <option value={500}>最近 500 行</option>
              <option value={1000}>最近 1000 行</option>
              <option value={5000}>最近 5000 行</option>
            </select>
            <label className="docker-checkbox-label">
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
              <span>自动刷新</span>
            </label>
            <label className="docker-checkbox-label">
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
              <span>自动滚动</span>
            </label>
            <button className="btn-icon" onClick={fetchLogs} title="刷新"><Icon name="rotateCw" /></button>
            <button className="btn-icon" title={logsMaximized ? "还原" : "最大化"} onClick={toggleLogsMaximize}>
              <Icon name={logsMaximized ? "minimize" : "maximize"} />
            </button>
            {titleBarStyle !== "mac" && <button className="btn-icon" onClick={onClose} title="关闭"><Icon name="x" size={12} /></button>}
          </div>
        </div>
        <div className="docker-logs-search-bar">
          <input type="text" className="docker-search-input" placeholder="搜索日志内容..." value={search} onChange={(e) => { setSearch(e.target.value); setSearchIdx(0); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); doSearchNav(e.shiftKey ? "prev" : "next"); } else if (e.key === "Escape") { setSearch(""); } }} />
          {search.trim() && (
            <span className="docker-search-count">
              {matchLines.length > 0 ? `${searchIdx + 1}/${matchLines.length}` : "无匹配"}
            </span>
          )}
          {search.trim() && (
            <>
              <button className="btn-icon" onClick={() => doSearchNav("prev")} title="上一个 (Shift+Enter)"><Icon name="chevronUp" /></button>
              <button className="btn-icon" onClick={() => doSearchNav("next")} title="下一个 (Enter)"><Icon name="chevronDown" /></button>
            </>
          )}
        </div>
        <div className="docker-body">
          <div className="docker-logs-output" ref={logsRef}>
            {allLines.map((line, i) => (
              <div key={i} data-line={i} className={`docker-log-line ${getLogLevelClass(plainLines[i])} ${i === currentMatchLine ? "current-match" : ""}`}>
                <span className="docker-log-linenum">{i + 1}</span>
                <span className="docker-log-content">{renderLogLine(line || "", i)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function ComposeLogsDialog({
  project,
  serviceName,
  tabId,
  sudoConfig,
  onClose,
}: {
  project: DockerComposeProject;
  serviceName?: string;
  tabId: string;
  sudoConfig: dockerApi.SudoConfig;
  onClose: () => void;
}) {
  const [logs, setLogs] = useState("加载中...");
  const [tailLines, setTailLines] = useState(200);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [search, setSearch] = useState("");
  const [searchIdx, setSearchIdx] = useState(0);
  const logsRef = useRef<HTMLDivElement>(null);
  const titleBarStyle = useAppStore((s) => s.titleBarStyle);
  const { ref: logsDialogRef, style: logsDialogSize, startResize: startLogsResize, startMove: startLogsMove, maximized: logsMaximized, toggleMaximize: toggleLogsMaximize } = useDialogResize(1100, 750);

  const fetchLogs = useCallback(async () => {
    try {
      const result = serviceName
        ? await dockerApi.composeServiceLogs(tabId, project.name, serviceName, tailLines, sudoConfig)
        : await dockerApi.composeLogs(tabId, project.name, tailLines, sudoConfig);
      setLogs(result);
    } catch (e) { setLogs(`获取日志失败: ${e}`); }
  }, [tabId, project.name, serviceName, tailLines, sudoConfig]);

  useEffect(() => { fetchLogs(); }, [fetchLogs]);
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(fetchLogs, 3000);
    return () => clearInterval(timer);
  }, [autoRefresh, fetchLogs]);

  // 日志更新后自动滚动到底部
  useEffect(() => {
    if (autoScroll && logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  // 去除 ANSI 码后的纯文本行，用于搜索匹配和日志级别检测
  const allLines = logs.split("\n");
  const plainLines = allLines.map(stripAnsi);

  const matchLines = (() => {
    if (!search.trim()) return [];
    const q = search.toLowerCase();
    const matches: number[] = [];
    for (let i = 0; i < plainLines.length; i++) {
      if (plainLines[i].toLowerCase().includes(q)) matches.push(i);
    }
    return matches;
  })();

  const doSearchNav = (dir: "next" | "prev") => {
    if (matchLines.length === 0) return;
    let nextIdx = searchIdx;
    if (dir === "next") nextIdx = (searchIdx + 1) % matchLines.length;
    else nextIdx = (searchIdx - 1 + matchLines.length) % matchLines.length;
    setSearchIdx(nextIdx);
    const targetLine = matchLines[nextIdx];
    if (logsRef.current) {
      const lineEl = logsRef.current.querySelector(`[data-line="${targetLine}"]`);
      if (lineEl) lineEl.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  // 渲染日志行：先解析 ANSI 颜色码，再在每个纯文本段落上做搜索高亮
  const renderLogLine = (rawLine: string, lineIdx: number): React.ReactNode => {
    if (!search.trim()) {
      return renderAnsi(rawLine, `clog-${lineIdx}`);
    }
    const q = search.toLowerCase();
    const segments = parseAnsiForHighlight(rawLine);
    const result: React.ReactNode[] = [];
    let partKey = 0;
    for (const seg of segments) {
      const text = seg.text;
      let lastIdx = 0;
      let idx = text.toLowerCase().indexOf(q);
      const segParts: React.ReactNode[] = [];
      let subKey = 0;
      while (idx >= 0) {
        if (idx > lastIdx) segParts.push(<span key={subKey++}>{text.slice(lastIdx, idx)}</span>);
        segParts.push(<mark key={subKey++} className="docker-log-highlight">{text.slice(idx, idx + search.length)}</mark>);
        lastIdx = idx + search.length;
        idx = text.toLowerCase().indexOf(q, lastIdx);
      }
      if (lastIdx < text.length) segParts.push(<span key={subKey++}>{text.slice(lastIdx)}</span>);
      if (seg.hasStyle) {
        result.push(<span key={partKey++} style={seg.css}>{segParts}</span>);
      } else {
        result.push(<React.Fragment key={partKey++}>{segParts}</React.Fragment>);
      }
    }
    return result;
  };

  const currentMatchLine = matchLines.length > 0 ? matchLines[searchIdx] : -1;
  const getLogLevelClass = (plainLine: string): string => {
    const lower = plainLine.toLowerCase();
    if (/\berror\b|\berr\b|\bfatal\b|\bpanic\b/.test(lower)) return "docker-log-error";
    if (/\bwarn\b|\bwarning\b/.test(lower)) return "docker-log-warn";
    if (/\binfo\b/.test(lower)) return "docker-log-info";
    if (/\bdebug\b|\btrace\b/.test(lower)) return "docker-log-debug";
    return "";
  };

  const title = serviceName
    ? `Compose 日志 - ${project.name} / ${serviceName}`
    : `Compose 日志 - ${project.name} (所有服务)`;

  return (
    <div className="dialog-overlay docker-logs-overlay" onClick={onClose}>
      <div className={`dialog-content docker-logs-dialog${logsMaximized ? " is-maximized" : ""}`} ref={logsDialogRef} style={logsDialogSize} onClick={(e) => e.stopPropagation()}>
        {!logsMaximized && (
          <>
        <div className="resize-handle resize-handle-n" onMouseDown={startLogsResize("n")} />
        <div className="resize-handle resize-handle-s" onMouseDown={startLogsResize("s")} />
        <div className="resize-handle resize-handle-w" onMouseDown={startLogsResize("w")} />
        <div className="resize-handle resize-handle-e" onMouseDown={startLogsResize("e")} />
        <div className="resize-handle resize-handle-nw" onMouseDown={startLogsResize("nw")} />
        <div className="resize-handle resize-handle-ne" onMouseDown={startLogsResize("ne")} />
        <div className="resize-handle resize-handle-sw" onMouseDown={startLogsResize("sw")} />
        <div className="resize-handle resize-handle-se" onMouseDown={startLogsResize("se")} />
          </>
        )}
        <div className="dialog-header" onMouseDown={startLogsMove} onDoubleClick={toggleLogsMaximize}>
          <MacDialogButtons onClose={onClose} />
          <h2>{title}</h2>
          <div className="dialog-header-actions">
            <select className="docker-tail-select" value={tailLines} onChange={(e) => setTailLines(Number(e.target.value))}>
              <option value={50}>最近 50 行</option>
              <option value={200}>最近 200 行</option>
              <option value={500}>最近 500 行</option>
              <option value={1000}>最近 1000 行</option>
              <option value={5000}>最近 5000 行</option>
            </select>
            <label className="docker-checkbox-label">
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
              <span>自动刷新</span>
            </label>
            <label className="docker-checkbox-label">
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
              <span>自动滚动</span>
            </label>
            <button className="btn-icon" onClick={fetchLogs} title="刷新"><Icon name="rotateCw" /></button>
            <button className="btn-icon" title={logsMaximized ? "还原" : "最大化"} onClick={toggleLogsMaximize}>
              <Icon name={logsMaximized ? "minimize" : "maximize"} />
            </button>
            {titleBarStyle !== "mac" && <button className="btn-icon" onClick={onClose} title="关闭"><Icon name="x" size={12} /></button>}
          </div>
        </div>
        <div className="docker-logs-search-bar">
          <input type="text" className="docker-search-input" placeholder="搜索日志内容..." value={search} onChange={(e) => { setSearch(e.target.value); setSearchIdx(0); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); doSearchNav(e.shiftKey ? "prev" : "next"); } else if (e.key === "Escape") { setSearch(""); } }} />
          {search.trim() && (
            <span className="docker-search-count">
              {matchLines.length > 0 ? `${searchIdx + 1}/${matchLines.length}` : "无匹配"}
            </span>
          )}
          {search.trim() && (
            <>
              <button className="btn-icon" onClick={() => doSearchNav("prev")} title="上一个 (Shift+Enter)"><Icon name="chevronUp" /></button>
              <button className="btn-icon" onClick={() => doSearchNav("next")} title="下一个 (Enter)"><Icon name="chevronDown" /></button>
            </>
          )}
        </div>
        <div className="docker-body">
          <div className="docker-logs-output" ref={logsRef}>
            {allLines.map((line, i) => (
              <div key={i} data-line={i} className={`docker-log-line ${getLogLevelClass(plainLines[i])} ${i === currentMatchLine ? "current-match" : ""}`}>
                <span className="docker-log-linenum">{i + 1}</span>
                <span className="docker-log-content">{renderLogLine(line || "", i)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
//   Compose File Editor (edit docker-compose.yml)
// ===========================================================================

function ComposeFileEditor({
  filePath,
  projectName,
  tabId,
  onClose,
  onSave,
}: {
  filePath: string;
  projectName: string;
  tabId: string;
  onClose: () => void;
  onSave: (path: string, content: string) => Promise<void>;
}) {
  const [content, setContent] = useState("加载中...");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const lineNumRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const titleBarStyle = useAppStore((s) => s.titleBarStyle);
  const { ref: editorDialogRef, style: editorDialogSize, startResize: startEditorResize, startMove: startEditorMove, maximized: editorMaximized, toggleMaximize: toggleEditorMaximize } = useDialogResize(800, 600);

  useEffect(() => {
    (async () => {
      try {
        const raw = await dockerApi.readRemoteFile(tabId, filePath);
        setContent(raw);
      } catch (e) {
        setContent(`加载失败: ${e}`);
      } finally {
        setLoading(false);
      }
    })();
  }, [tabId, filePath]);

  const handleSave = async () => {
    setSaving(true);
    await onSave(filePath, content);
    setDirty(false);
    setSaving(false);
  };

  // Sync scroll between textarea and line numbers
  const handleScroll = () => {
    if (lineNumRef.current && textareaRef.current) {
      lineNumRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  // Generate line numbers
  const lineCount = content.split("\n").length;
  const lineNumbers = Array.from({ length: lineCount }, (_, i) => i + 1).join("\n");

  return (
    <div className="dialog-overlay docker-editor-overlay" onClick={onClose}>
      <div className={`dialog-content docker-editor-dialog${editorMaximized ? " is-maximized" : ""}`} ref={editorDialogRef} style={editorDialogSize} onClick={(e) => e.stopPropagation()}>
        {!editorMaximized && (
          <>
        <div className="resize-handle resize-handle-n" onMouseDown={startEditorResize("n")} />
        <div className="resize-handle resize-handle-s" onMouseDown={startEditorResize("s")} />
        <div className="resize-handle resize-handle-w" onMouseDown={startEditorResize("w")} />
        <div className="resize-handle resize-handle-e" onMouseDown={startEditorResize("e")} />
        <div className="resize-handle resize-handle-nw" onMouseDown={startEditorResize("nw")} />
        <div className="resize-handle resize-handle-ne" onMouseDown={startEditorResize("ne")} />
        <div className="resize-handle resize-handle-sw" onMouseDown={startEditorResize("sw")} />
        <div className="resize-handle resize-handle-se" onMouseDown={startEditorResize("se")} />
          </>
        )}
        <div className="dialog-header docker-editor-header" onMouseDown={startEditorMove} onDoubleClick={toggleEditorMaximize}>
          <MacDialogButtons onClose={onClose} />
          <h2>编辑 - {filePath.split("/").pop() || filePath}</h2>
          <span className="docker-compose-config" title={filePath}>{projectName}</span>
          <button className="btn-icon" title={editorMaximized ? "还原" : "最大化"} onClick={toggleEditorMaximize}>
            <Icon name={editorMaximized ? "minimize" : "maximize"} size={14} />
          </button>
          {titleBarStyle !== "mac" && <button className="btn-icon" onClick={onClose} title="关闭"><Icon name="x" size={12} /></button>}
        </div>
        <div className="docker-editor-body">
          <div className="docker-editor-gutter" ref={lineNumRef}>
            <pre>{lineNumbers}</pre>
          </div>
          <textarea
            ref={textareaRef}
            className="docker-compose-editor"
            value={content}
            onChange={(e) => { setContent(e.target.value); setDirty(true); }}
            onScroll={handleScroll}
            disabled={loading}
            spellCheck={false}
          />
        </div>
        <div className="docker-editor-footer">
          <span className="docker-editor-status">
            {loading ? "加载中..." : dirty ? "已修改" : "共 " + lineCount + " 行"}
          </span>
          <button
            className="docker-compose-btn start"
            onClick={handleSave}
            disabled={saving || loading || !dirty}
          >
            {saving ? "保存中..." : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}
