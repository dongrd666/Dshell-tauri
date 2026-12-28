import { useEffect, useMemo, useState } from "react";
import type { DockerContainer, DockerImage, DockerNetwork } from "../../types";
import * as dockerApi from "../../utils/docker";
import { useDialogResize } from "../../hooks/useDialogResize";
import MacDialogButtons from "../Common/MacDialogButtons";
import { useAppStore } from "../../store/appStore";
import { Icon, type IconName } from "../Common/icons";

const Ico = Icon;

// —— 动态行数据结构 ——
interface PortRow { host: string; container: string; proto: "tcp" | "udp"; }
interface VolRow { host: string; container: string; mode: "" | "rw" | "ro"; }
interface EnvRow { key: string; value: string; }

// —— 表单状态（对应 docker run 各参数）——
interface GenForm {
  name: string;           // --name
  image: string;          // 镜像:标签
  detach: boolean;        // -d
  restart: string;        // --restart（no/always/unless-stopped/on-failure[:N]）
  network: string;        // --network
  workdir: string;        // --workdir
  user: string;           // --user 指定启动用户（如 1000:1000 / root）
  ports: PortRow[];       // -p
  volumes: VolRow[];      // -v
  envs: EnvRow[];         // -e（自定义）
  tzEnabled: boolean;     // -e TZ=Asia/Shanghai 快捷开关
  langEnabled: boolean;   // -e LANG=C.UTF-8 快捷开关
  cmd: string;            // 容器入口命令（如 redis-server / java / nginx）
  args: string;           // 命令参数（原样保留，如 -g 'daemon off;'）
}

const EMPTY_FORM: GenForm = {
  name: "", image: "", detach: true, restart: "always", network: "", workdir: "", user: "",
  ports: [], volumes: [], envs: [], tzEnabled: true, langEnabled: false,
  cmd: "", args: "",
};

// —— 引号策略（与 SFTP 跳终端一致）：仅含安全字符时裸写，否则单引号包裹转义 ——
const SAFE_RE = /^[A-Za-z0-9_\-./@%+=:,~]+$/;
const q = (s: string) => (s === "" || SAFE_RE.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// —— 内置模板：来自实际部署命令的参数化版本，一键填充后可再修改 ——
const TEMPLATES: { key: string; label: string; icon: IconName; form: GenForm }[] = [
  {
    key: "redis", label: "Redis", icon: "gem",
    form: {
      ...EMPTY_FORM,
      name: "ykd-redis", image: "redis:6.2-alpine", restart: "always", network: "ykd-net", workdir: "/data",
      ports: [{ host: "16379", container: "6379", proto: "tcp" }],
      volumes: [
        { host: "/data3/ykd_server/redis/data", container: "/data", mode: "" },
        { host: "/data3/ykd_server/redis/redis.conf", container: "/usr/local/etc/redis/redis.conf", mode: "" },
      ],
      cmd: "redis-server", args: "/usr/local/etc/redis/redis.conf",
    },
  },
  {
    key: "java", label: "Java 应用", icon: "zap",
    form: {
      ...EMPTY_FORM,
      name: "ykd-admin", image: "eclipse-temurin:17-jdk", restart: "always", network: "ykd-net", workdir: "/home/work/",
      ports: [{ host: "6001", container: "8080", proto: "tcp" }],
      volumes: [
        { host: "/data3/ykd_server/server/", container: "/home/work/", mode: "rw" },
        { host: "/data3/ykd_files", container: "/data3/ykd_files", mode: "rw" },
      ],
      cmd: "java", args: "-jar ykd-admin.jar --spring.profiles.active=prod",
    },
  },
  {
    key: "nginx", label: "Nginx", icon: "globe",
    form: {
      ...EMPTY_FORM,
      name: "ykd-nginx", image: "nginx:latest", restart: "always", network: "ykd-net",
      ports: [{ host: "5001", container: "80", proto: "tcp" }],
      volumes: [
        { host: "/data3/ykd_server/nginx/logs", container: "/var/log/nginx", mode: "" },
        { host: "/data3/ykd_server/nginx/nginx.conf", container: "/etc/nginx/nginx.conf", mode: "" },
        { host: "/data3/ykd_server/pc/dist", container: "/usr/share/nginx/html", mode: "" },
      ],
      tzEnabled: true, langEnabled: true,
      cmd: "nginx", args: "-g 'daemon off;'",
    },
  },
  {
    key: "nginx2", label: "Nginx 双站点", icon: "globe",
    form: {
      ...EMPTY_FORM,
      name: "ykd-nginx", image: "nginx:latest", restart: "always", network: "ykd-net",
      ports: [{ host: "5001", container: "80", proto: "tcp" }],
      volumes: [
        { host: "/data3/ykd_server/nginx/logs", container: "/var/log/nginx", mode: "" },
        { host: "/data3/ykd_server/nginx/nginx.conf", container: "/etc/nginx/nginx.conf", mode: "" },
        { host: "/data3/ykd_server/pc/dist", container: "/usr/share/nginx/html", mode: "" },
        { host: "/data3/ykd_server/ohif/dist", container: "/usr/share/nginx/ohif", mode: "" },
      ],
      tzEnabled: true, langEnabled: true,
      cmd: "nginx", args: "-g 'daemon off;'",
    },
  },
];

// —— 组装 docker run 参数序列（顺序与实际部署命令一致）——
function buildParts(f: GenForm): string[] {
  const parts: string[] = [];
  if (f.detach) parts.push("-d");
  if (f.name) parts.push(`--name ${q(f.name)}`);
  for (const v of f.volumes) {
    if (!v.host || !v.container) continue;
    parts.push(`-v ${q(v.host)}:${q(v.container)}${v.mode ? `:${v.mode}` : ""}`);
  }
  if (f.workdir) parts.push(`--workdir=${q(f.workdir)}`);
  if (f.user) parts.push(`--user ${q(f.user)}`);
  for (const p of f.ports) {
    if (!p.host || !p.container) continue;
    parts.push(`-p ${p.host}:${p.container}${p.proto === "udp" ? "/udp" : ""}`);
  }
  const envList: string[] = [];
  for (const e of f.envs) if (e.key) envList.push(`${e.key}=${e.value}`);
  if (f.tzEnabled) envList.push("TZ=Asia/Shanghai");
  if (f.langEnabled) envList.push("LANG=C.UTF-8");
  for (const e of envList) {
    const i = e.indexOf("=");
    parts.push(`-e ${q(e.slice(0, i))}=${q(e.slice(i + 1))}`);
  }
  if (f.restart && f.restart !== "no") parts.push(`--restart=${f.restart}`);
  if (f.network) parts.push(`--network ${q(f.network)}`);
  if (f.image) parts.push(q(f.image));
  if (f.cmd) parts.push(f.args ? `${f.cmd} ${f.args}` : f.cmd);
  return parts;
}

// 单行 / 多行（\ 续行）两种排版
function buildCommand(f: GenForm, multiline: boolean): string {
  const parts = buildParts(f);
  if (parts.length === 0) return "";
  if (!multiline) return `docker run ${parts.join(" ")}`;
  const lines = ["docker run " + parts[0], ...parts.slice(1).map((p) => "  " + p)];
  return lines.join(" \\\n");
}

interface RunCommandGeneratorProps {
  tabId: string;                              // 源终端 tab（inspect 拉取）
  sudoConfig: dockerApi.SudoConfig;
  images: DockerImage[];                      // 镜像联想候选
  networks: DockerNetwork[];                  // 网络联想候选
  importContainer: DockerContainer | null;    // 非空时打开即从容器 inspect 反填
  onClose: () => void;
  showToast: (msg: string) => void;
}

export function RunCommandGenerator({ tabId, sudoConfig, images, networks, importContainer, onClose, showToast }: RunCommandGeneratorProps) {
  const titleBarStyle = useAppStore((s) => s.titleBarStyle);
  const [form, setForm] = useState<GenForm>(EMPTY_FORM);
  const [multiline, setMultiline] = useState(true);
  const [importing, setImporting] = useState(false);
  const [copied, setCopied] = useState(false);
  const { ref, style, startResize, startMove, maximized, toggleMaximize } = useDialogResize(920, 720, 680, 500);

  // 从容器 inspect 反填表单（还原 run 参数：端口/卷/环境变量/重启策略/启动命令）
  const importFromContainer = async () => {
    if (!importContainer) return;
    setImporting(true);
    try {
      const raw = await dockerApi.inspectContainer(tabId, importContainer.id, sudoConfig);
      const parsed = JSON.parse(raw);
      const ins = Array.isArray(parsed) ? parsed[0] : parsed;
      const c = ins?.Config ?? {};
      const hc = ins?.HostConfig ?? {};
      const f: GenForm = { ...EMPTY_FORM };
      f.name = importContainer.name.replace(/^\//, "");
      f.image = c.Image ?? "";
      f.detach = true;
      // 重启策略（on-failure 带最大重试次数一并还原）
      const rpName = hc.RestartPolicy?.Name ?? "no";
      f.restart = rpName === "on-failure" && hc.RestartPolicy?.MaximumRetryCount > 0
        ? `on-failure:${hc.RestartPolicy.MaximumRetryCount}` : rpName;
      f.network = typeof hc.NetworkMode === "string" ? hc.NetworkMode : "";
      f.workdir = c.WorkingDir ?? "";
      f.user = c.User ?? "";
      // 端口映射：HostConfig.PortBindings { "6379/tcp": [{HostPort, HostIp}] }
      const portRows: PortRow[] = [];
      for (const [cport, binds] of Object.entries(hc.PortBindings ?? {})) {
        const segs = cport.split("/");
        const proto = segs[1] === "udp" ? "udp" as const : "tcp" as const;
        for (const b of (Array.isArray(binds) ? binds : [])) {
          if (b?.HostPort) portRows.push({ host: b.HostPort, container: segs[0], proto });
        }
      }
      f.ports = portRows;
      // 卷挂载：HostConfig.Binds ["/host:/container[:mode]"]
      f.volumes = (hc.Binds ?? []).map((b: string) => {
        const segs = b.split(":");
        if (segs.length >= 3) return { host: segs[0], container: segs[1], mode: segs[2] === "ro" ? "ro" as const : "rw" as const };
        if (segs.length === 2) return { host: segs[0], container: segs[1], mode: "" as const };
        return { host: b, container: "", mode: "" as const };
      });
      // 环境变量：过滤 shell/镜像自动注入的 PATH、HOSTNAME、HOME
      f.envs = (c.Env ?? [])
        .filter((e: string) => !/^(PATH|HOSTNAME|HOME)=/.test(e))
        .map((e: string) => { const i = e.indexOf("="); return { key: e.slice(0, i), value: e.slice(i + 1) }; });
      // TZ / LANG 若命中快捷开关则归入开关，避免重复行
      const tzIdx = f.envs.findIndex((e) => e.key === "TZ");
      if (tzIdx >= 0) { f.tzEnabled = f.envs[tzIdx].value === "Asia/Shanghai"; f.envs.splice(tzIdx, 1); } else { f.tzEnabled = false; }
      const langIdx = f.envs.findIndex((e) => e.key === "LANG");
      if (langIdx >= 0) {
        f.langEnabled = f.envs[langIdx].value === "C.UTF-8";
        if (f.langEnabled) f.envs.splice(langIdx, 1);
      } else { f.langEnabled = false; }
      // 启动命令：Entrypoint 优先整体作为命令，否则取 Cmd 首元素（元素含空格时重新加引号）
      const ep: string[] = Array.isArray(c.Entrypoint) ? c.Entrypoint : (c.Entrypoint ? [c.Entrypoint] : []);
      const cm: string[] = Array.isArray(c.Cmd) ? c.Cmd : (c.Cmd ? [c.Cmd] : []);
      if (ep.length > 0) {
        f.cmd = ep.map(q).join(" ");
        f.args = cm.map(q).join(" ");
      } else if (cm.length > 0) {
        f.cmd = cm[0];
        f.args = cm.slice(1).map(q).join(" ");
      }
      setForm(f);
    } catch (e) {
      showToast(`读取容器详情失败: ${e instanceof Error ? e.message : e}`);
    } finally {
      setImporting(false);
    }
  };

  // 以"从容器生成"方式打开时导入一次
  useEffect(() => {
    if (importContainer) importFromContainer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 实时生成的命令文本
  const cmdText = useMemo(() => buildCommand(form, multiline), [form, multiline]);

  // 镜像联想候选：按当前输入过滤，最多 12 个
  const imageChips = useMemo(() => {
    const kw = form.image.trim().toLowerCase();
    const list = kw
      ? images.filter((i) => `${i.repository}:${i.tag}`.toLowerCase().includes(kw))
      : images;
    return list.slice(0, 12).map((i) => (i.tag && i.tag !== "<none>" ? `${i.repository}:${i.tag}` : i.repository));
  }, [images, form.image]);

  // 网络联想候选：内置网络 + 服务器自定义网络
  const networkChips = useMemo(() => {
    const base = ["bridge", "host", "none"];
    return [...base, ...networks.map((n) => n.name)].slice(0, 14);
  }, [networks]);

  // 复制到剪贴板（当前排版格式）
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(cmdText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) { showToast(`复制失败: ${e instanceof Error ? e.message : e}`); }
  };

  return (
    <div className="dialog-overlay docker-generator-overlay" onClick={onClose}>
      <div className={`dialog-content docker-generator-dialog${maximized ? " is-maximized" : ""}`} ref={ref} style={style} onClick={(e) => e.stopPropagation()}>
        {!maximized && (
          <>
        <div className="resize-handle resize-handle-n" onMouseDown={startResize("n")} />
        <div className="resize-handle resize-handle-s" onMouseDown={startResize("s")} />
        <div className="resize-handle resize-handle-w" onMouseDown={startResize("w")} />
        <div className="resize-handle resize-handle-e" onMouseDown={startResize("e")} />
        <div className="resize-handle resize-handle-nw" onMouseDown={startResize("nw")} />
        <div className="resize-handle resize-handle-ne" onMouseDown={startResize("ne")} />
        <div className="resize-handle resize-handle-sw" onMouseDown={startResize("sw")} />
        <div className="resize-handle resize-handle-se" onMouseDown={startResize("se")} />
          </>
        )}
        <div className="dialog-header" onMouseDown={startMove} onDoubleClick={toggleMaximize}>
          <span className="toolpop-icon toolpop-icon-accent"><Ico name="wand" size={14} /></span>
          <div className="toolpop-titles">
            <h2 className="toolpop-title">容器启动命令生成器</h2>
            <span className="toolpop-sub">docker run 参数化构建</span>
          </div>
          {importContainer && (
            <span className="toolpop-badge" title="从容器详情导入参数">导入: {importContainer.name}</span>
          )}
          <button className="btn-icon" title={maximized ? "还原" : "最大化"} onClick={toggleMaximize}>
            <Ico name={maximized ? "minimize" : "maximize"} size={14} />
          </button>
          <MacDialogButtons onClose={onClose} />
          {titleBarStyle !== "mac" && (
            <button className="btn-icon" onClick={onClose} title="关闭">
              <Ico name="x" size={14} />
            </button>
          )}
        </div>

        <div className="docker-gen-body">
          {/* 模板行：一键填充常用部署参数 */}
          <div className="docker-gen-templates">
            <span className="docker-gen-templates-label">模板</span>
            {TEMPLATES.map((t) => (
              <button key={t.key} className="docker-gen-tpl-btn" onClick={() => setForm({ ...t.form, ports: t.form.ports.map((p) => ({ ...p })), volumes: t.form.volumes.map((v) => ({ ...v })), envs: t.form.envs.map((e) => ({ ...e })) })}>
                <Ico name={t.icon} size={12} /> {t.label}
              </button>
            ))}
            <button className="docker-gen-tpl-btn is-blank" onClick={() => setForm({ ...EMPTY_FORM, ports: [], volumes: [], envs: [] })}>
              <Ico name="file" size={12} /> 空白
            </button>
            {importContainer && (
              <button className="docker-gen-tpl-btn is-import" onClick={importFromContainer} disabled={importing}>
                <Ico name="download" size={12} /> {importing ? "导入中..." : "重新导入容器"}
              </button>
            )}
          </div>

          {/* 基础配置 */}
          <div className="form-section">
            <div className="form-section-header">基础配置</div>
            <div className="form-section-body">
              <div className="docker-gen-grid2">
                <label className="docker-gen-field">
                  <span>容器名 <em>--name</em></span>
                  <input type="text" value={form.name} placeholder="ykd-redis"
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
                </label>
                <label className="docker-gen-field">
                  <span>重启策略 <em>--restart</em></span>
                  <select value={form.restart} onChange={(e) => setForm((f) => ({ ...f, restart: e.target.value }))}>
                    <option value="no">no（不自动重启）</option>
                    <option value="always">always（总是重启）</option>
                    <option value="unless-stopped">unless-stopped</option>
                    <option value="on-failure">on-failure（异常退出时）</option>
                  </select>
                </label>
              </div>
              <label className="docker-gen-field">
                <span>镜像 <em>repository:tag</em></span>
                <input type="text" value={form.image} placeholder="redis:6.2-alpine"
                  onChange={(e) => setForm((f) => ({ ...f, image: e.target.value }))} />
                {imageChips.length > 0 && (
                  <div className="docker-gen-chips" title="点击填入镜像">
                    {imageChips.map((img) => (
                      <button key={img} className={`docker-gen-chip${img === form.image ? " is-active" : ""}`}
                        onClick={() => setForm((f) => ({ ...f, image: img }))}>{img}</button>
                    ))}
                  </div>
                )}
              </label>
              <div className="docker-gen-grid2">
                <label className="docker-gen-field">
                  <span>网络 <em>--network</em></span>
                  <input type="text" value={form.network} placeholder="留空使用默认 bridge"
                    onChange={(e) => setForm((f) => ({ ...f, network: e.target.value }))} />
                  <div className="docker-gen-chips" title="点击填入网络">
                    {networkChips.map((n) => (
                      <button key={n} className={`docker-gen-chip${n === form.network ? " is-active" : ""}`}
                        onClick={() => setForm((f) => ({ ...f, network: n }))}>{n}</button>
                    ))}
                  </div>
                </label>
                <label className="docker-gen-field">
                  <span>工作目录 <em>--workdir</em></span>
                  <input type="text" value={form.workdir} placeholder="/data"
                    onChange={(e) => setForm((f) => ({ ...f, workdir: e.target.value }))} />
                </label>
              </div>
              <div className="docker-gen-grid2">
                <label className="docker-gen-field">
                  <span>启动用户 <em>--user</em></span>
                  <input type="text" value={form.user} placeholder="如 1000:1000 / root / nginx"
                    onChange={(e) => setForm((f) => ({ ...f, user: e.target.value }))} />
                </label>
                <div className="docker-gen-field">
                  <span>运行方式</span>
                  <label className="docker-gen-check">
                    <input type="checkbox" checked={form.detach}
                      onChange={(e) => setForm((f) => ({ ...f, detach: e.target.checked }))} />
                    后台运行 <em>-d</em>
                  </label>
                </div>
              </div>
            </div>
          </div>

          {/* 端口映射（动态行） */}
          <div className="form-section">
            <div className="form-section-header">
              端口映射 <em>-p</em>
              <button className="docker-gen-add-btn" onClick={() => setForm((f) => ({ ...f, ports: [...f.ports, { host: "", container: "", proto: "tcp" }] }))}>
                <Ico name="plus" size={12} /> 添加
              </button>
            </div>
            <div className="form-section-body">
              {form.ports.length === 0 && <div className="docker-gen-empty-hint">未配置端口映射（容器内端口将不对外暴露）</div>}
              {form.ports.map((p, i) => (
                <div key={i} className="docker-gen-row docker-gen-row-port">
                  <input type="text" className="w-host" value={p.host} placeholder="宿主机端口 如 16379"
                    onChange={(e) => setForm((f) => ({ ...f, ports: f.ports.map((r, j) => j === i ? { ...r, host: e.target.value } : r) }))} />
                  <span className="docker-gen-row-sep">:</span>
                  <input type="text" className="w-container" value={p.container} placeholder="容器端口 如 6379"
                    onChange={(e) => setForm((f) => ({ ...f, ports: f.ports.map((r, j) => j === i ? { ...r, container: e.target.value } : r) }))} />
                  <select value={p.proto}
                    onChange={(e) => setForm((f) => ({ ...f, ports: f.ports.map((r, j) => j === i ? { ...r, proto: e.target.value as "tcp" | "udp" } : r) }))}>
                    <option value="tcp">tcp</option>
                    <option value="udp">udp</option>
                  </select>
                  <button className="docker-gen-row-del" title="删除此映射"
                    onClick={() => setForm((f) => ({ ...f, ports: f.ports.filter((_, j) => j !== i) }))}>
                    <Ico name="x" size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* 卷挂载（动态行） */}
          <div className="form-section">
            <div className="form-section-header">
              卷挂载 <em>-v</em>
              <button className="docker-gen-add-btn" onClick={() => setForm((f) => ({ ...f, volumes: [...f.volumes, { host: "", container: "", mode: "" }] }))}>
                <Ico name="plus" size={12} /> 添加
              </button>
            </div>
            <div className="form-section-body">
              {form.volumes.length === 0 && <div className="docker-gen-empty-hint">未挂载卷（容器数据将不会持久化到宿主机）</div>}
              {form.volumes.map((v, i) => (
                <div key={i} className="docker-gen-row docker-gen-row-vol">
                  <input type="text" className="w-host" value={v.host} placeholder="宿主机路径 如 /data3/ykd_server/redis/data"
                    onChange={(e) => setForm((f) => ({ ...f, volumes: f.volumes.map((r, j) => j === i ? { ...r, host: e.target.value } : r) }))} />
                  <span className="docker-gen-row-sep">:</span>
                  <input type="text" className="w-container" value={v.container} placeholder="容器内路径 如 /data"
                    onChange={(e) => setForm((f) => ({ ...f, volumes: f.volumes.map((r, j) => j === i ? { ...r, container: e.target.value } : r) }))} />
                  <select value={v.mode} title="挂载读写权限"
                    onChange={(e) => setForm((f) => ({ ...f, volumes: f.volumes.map((r, j) => j === i ? { ...r, mode: e.target.value as "" | "rw" | "ro" } : r) }))}>
                    <option value="">省略（默认）</option>
                    <option value="rw">rw</option>
                    <option value="ro">ro</option>
                  </select>
                  <button className="docker-gen-row-del" title="删除此挂载"
                    onClick={() => setForm((f) => ({ ...f, volumes: f.volumes.filter((_, j) => j !== i) }))}>
                    <Ico name="x" size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* 环境变量（动态行 + 快捷开关） */}
          <div className="form-section">
            <div className="form-section-header">
              环境变量 <em>-e</em>
              <button className="docker-gen-add-btn" onClick={() => setForm((f) => ({ ...f, envs: [...f.envs, { key: "", value: "" }] }))}>
                <Ico name="plus" size={12} /> 添加
              </button>
            </div>
            <div className="form-section-body">
              <div className="docker-gen-checks">
                <label className="docker-gen-check">
                  <input type="checkbox" checked={form.tzEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, tzEnabled: e.target.checked }))} />
                  TZ=Asia/Shanghai
                </label>
                <label className="docker-gen-check">
                  <input type="checkbox" checked={form.langEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, langEnabled: e.target.checked }))} />
                  LANG=C.UTF-8
                </label>
              </div>
              {form.envs.map((e, i) => (
                <div key={i} className="docker-gen-row docker-gen-row-env">
                  <input type="text" className="w-host" value={e.key} placeholder="变量名 如 SPRING_PROFILES_ACTIVE"
                    onChange={(ev) => setForm((f) => ({ ...f, envs: f.envs.map((r, j) => j === i ? { ...r, key: ev.target.value } : r) }))} />
                  <span className="docker-gen-row-sep">=</span>
                  <input type="text" className="w-container" value={e.value} placeholder="变量值"
                    onChange={(ev) => setForm((f) => ({ ...f, envs: f.envs.map((r, j) => j === i ? { ...r, value: ev.target.value } : r) }))} />
                  <span className="docker-gen-row-spacer" />
                  <button className="docker-gen-row-del" title="删除此变量"
                    onClick={() => setForm((f) => ({ ...f, envs: f.envs.filter((_, j) => j !== i) }))}>
                    <Ico name="x" size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* 启动命令（镜像后的 CMD，可选） */}
          <div className="form-section">
            <div className="form-section-header">启动命令 <em>镜像后的 CMD，可选</em></div>
            <div className="form-section-body">
              <div className="docker-gen-row docker-gen-row-cmd">
                <input type="text" className="w-host" value={form.cmd} placeholder="入口命令 如 redis-server / java / nginx"
                  onChange={(e) => setForm((f) => ({ ...f, cmd: e.target.value }))} />
                <input type="text" className="w-container is-wide" value={form.args} placeholder="命令参数（原样拼接）如 -jar app.jar / -g 'daemon off;'"
                  onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))} />
              </div>
            </div>
          </div>
        </div>

        {/* 底部：排版切换 + 复制 + 命令预览 */}
        <div className="docker-gen-footer">
          <div className="docker-gen-cmd-bar">
            <span className="docker-gen-cmd-bar-label">生成命令</span>
            <div className="docker-gen-format">
              <button className={`docker-gen-fmt-btn${!multiline ? " is-active" : ""}`} onClick={() => setMultiline(false)}>单行</button>
              <button className={`docker-gen-fmt-btn${multiline ? " is-active" : ""}`} onClick={() => setMultiline(true)}>多行</button>
            </div>
            <button className="docker-gen-copy-btn" onClick={handleCopy} disabled={!cmdText}>
              <Ico name={copied ? "check" : "copy"} size={12} /> {copied ? "已复制" : "复制"}
            </button>
          </div>
          <pre className={`docker-gen-cmd-preview${cmdText ? "" : " is-empty"}`}>{cmdText || "填写参数后自动生成命令"}</pre>
        </div>
      </div>
    </div>
  );
}
