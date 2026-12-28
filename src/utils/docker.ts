//! Docker management utilities — executes `docker` CLI commands on remote
//! servers via the existing `exec_remote_command` SSH channel, and parses
//! the JSON / text output into typed structures.
//!
//! All Docker CLI calls use `--format json` where possible for reliable
//! structured parsing. Fallbacks handle older Docker versions.
//!
//! Supports automatic sudo retry: if a `docker` command fails with
//! "permission denied" or returns empty output (stderr suppressed by 2>/dev/null),
//! it is automatically retried with sudo. If a sudo password is provided,
//! `echo 'pwd' | sudo -S` is used; otherwise `sudo -n` is used.

import { invoke } from "@tauri-apps/api/core";
import type {
  DockerInfo,
  DockerContainer,
  DockerImage,
  DockerComposeProject,
  DockerComposeService,
  DockerNetwork,
  DockerVolume,
} from "../types";

// ---------------------------------------------------------------------------
//   Low-level helper
// ---------------------------------------------------------------------------

/** Validate that a docker container/volume ID/name contains only safe characters. */
const DOCKER_ID_RE = /^[a-zA-Z0-9_.-]+$/;
function sanitizeDockerId(id: string): string {
  id = id.trim();
  if (!DOCKER_ID_RE.test(id)) {
    throw new Error(`Invalid docker identifier: "${id.slice(0, 20)}..."`);
  }
  return id;
}

/** Broader validation for compose project/service names (may include slashes for registry paths). */
const COMPOSE_NAME_RE = /^[a-zA-Z0-9_.\-\/]+$/;
function sanitizeComposeName(name: string): string {
  name = name.trim();
  if (!COMPOSE_NAME_RE.test(name)) {
    throw new Error(`Invalid compose name: "${name.slice(0, 20)}..."`);
  }
  return name;
}

/** Execute a command on the remote host and return combined stdout+stderr. */
async function execRemote(tabId: string, command: string): Promise<string> {
  return invoke<string>("exec_remote_command", { tabId, command });
}

/** Sudo config passed to all docker commands. */
export interface SudoConfig {
  /** Whether to use sudo at all */
  useSudo: boolean;
  /** Optional sudo password — if provided, uses `echo 'pwd' | sudo -S` */
  sudoPassword?: string;
}

/**
 * Build a sudo-prefixed version of a docker command.
 * - If sudoPassword is provided: `echo 'pwd' | sudo -S docker ...`
 * - If only useSudo: `sudo -n docker ...`
 */
function buildSudoCmd(command: string, sudo: SudoConfig): string {
  if (sudo.sudoPassword) {
    // Escape single quotes in password
    const escapedPwd = sudo.sudoPassword.replace(/'/g, "'\\''");
    return command.replace(/^docker\b/, `echo '${escapedPwd}' | sudo -S docker`);
  }
  return command.replace(/^docker\b/, "sudo -n docker");
}

/**
 * Check if a raw output string indicates a sudo failure (empty or sudo error message).
 * When sudo is used on a server that doesn't need it (or doesn't have sudo privileges),
 * the command returns empty or with sudo-specific error messages.
 */
function isSudoFailure(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed === "" ||
    trimmed.includes("a password is required") ||
    trimmed.includes("[sudo] password") ||
    trimmed.includes("sudo: unable to resolve") ||
    trimmed.includes("user is not in the sudoers file") ||
    trimmed.includes("not allowed to execute") ||
    trimmed.includes("incident will be reported") ||
    trimmed.includes("Sorry, try again") ||
    trimmed.includes("incorrect password") ||
    trimmed.includes("sudo: permission denied")
  );
}

/**
 * Execute a docker command with optional sudo.
 *
 * Logic:
 * 1. If sudo.useSudo is true, try with sudo first.
 *    - If sudo fails (empty result or sudo error), automatically retry WITHOUT sudo.
 *    - This handles servers that don't need sudo or don't have sudo privileges.
 * 2. If not using sudo, try without first.
 * 3. If output is empty OR contains "permission denied" + "docker.sock",
 *    automatically retry with sudo (password if available, else -n).
 */
async function execDocker(tabId: string, command: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  if (sudo.useSudo) {
    const sudoResult = await execRemote(tabId, buildSudoCmd(command, sudo));
    // If sudo failed, fall back to non-sudo execution
    if (isSudoFailure(sudoResult)) {
      return execRemote(tabId, command);
    }
    return sudoResult;
  }

  // Try without sudo first
  let result = await execRemote(tabId, command);

  // Case 1: output explicitly contains "permission denied"
  if (result.includes("permission denied") && result.includes("docker.sock")) {
    return execRemote(tabId, buildSudoCmd(command, { useSudo: true, sudoPassword: sudo.sudoPassword }));
  }

  // Case 2: output is empty — the command used `2>/dev/null` which hides
  // the permission denied error. Probe to check if it's a permission issue.
  if (!result.trim() && command.startsWith("docker ")) {
    const probe = await execRemote(tabId, "docker ps -q 2>&1 | head -1");
    if (probe.includes("permission denied") || probe.includes("docker.sock") || probe.includes("Cannot connect to the Docker daemon")) {
      return execRemote(tabId, buildSudoCmd(command, { useSudo: true, sudoPassword: sudo.sudoPassword }));
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
//   Docker availability check
// ---------------------------------------------------------------------------

export async function checkDockerAvailable(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<boolean> {
  try {
    const result = await execRemote(tabId, `command -v docker 2>/dev/null`);
    return result.trim().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
//   Docker daemon info
// ---------------------------------------------------------------------------

export async function fetchDockerInfo(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<DockerInfo> {
  // Check if docker is installed
  const checkCmd = `command -v docker 2>/dev/null && docker --version 2>/dev/null || echo "DOCKER_NOT_FOUND"`;
  const checkResult = await execRemote(tabId, checkCmd);

  if (checkResult.includes("DOCKER_NOT_FOUND")) {
    return {
      installed: false,
      running: false,
      version: "",
      apiVersion: "",
      containers: 0,
      runningContainers: 0,
      images: 0,
      storageDriver: "",
      serverVersion: "",
      operatingSystem: "",
      kernelVersion: "",
      architecture: "",
      cpus: 0,
      memory: 0,
      registryMirrors: [],
      dockerRootDir: "",
      cgroupDriver: "",
      proxy: "",
    };
  }

  const versionMatch = checkResult.match(/Docker version ([^,\s]+)/);
  const version = versionMatch ? versionMatch[1] : "";

  let infoRaw = "";
  try {
    infoRaw = await execDocker(tabId, `docker info --format '{{json .}}' 2>/dev/null`, sudo);
  } catch {
    // ignore
  }

  let info: Record<string, unknown> = {};
  let infoParsed = false;
  try {
    if (infoRaw.trim()) {
      const raw = JSON.parse(infoRaw.trim()) as Record<string, unknown>;
      for (const k of Object.keys(raw)) {
        info[k.toLowerCase()] = raw[k];
      }
      infoParsed = true;
    }
  } catch {
    try {
      const plain = await execDocker(tabId, `docker info 2>/dev/null`, sudo);
      const lines = plain.split("\n");
      // Registry Mirrors 的值在下一行（缩进的 URL 列表），通用"key: value"解析拿不到，需单独收集
      let mirrors: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (/registry mirrors:/i.test(lines[i])) {
          for (let j = i + 1; j < lines.length; j++) {
            const t = lines[j].trim();
            if (!t) continue;
            if (/^https?:\/\//i.test(t)) mirrors.push(t);
            else break;
          }
          break;
        }
      }
      for (const line of lines) {
        const colonIdx = line.indexOf(":");
        if (colonIdx < 0) continue;
        const key = line.slice(0, colonIdx).trim().toLowerCase().replace(/[\s_]+/g, "");
        const val = line.slice(colonIdx + 1).trim();
        if (key && val) info[key] = val;
      }
      if (mirrors.length > 0) info["registrymirrors"] = mirrors;
      infoParsed = Object.keys(info).length > 0;
    } catch {
      // give up
    }
  }

  const str = (v: unknown): string => (typeof v === "string" ? v : v != null ? String(v) : "");
  const num = (v: unknown): number => {
    if (typeof v === "number") return v;
    if (typeof v === "string") {
      const n = parseInt(v, 10);
      return isNaN(n) ? 0 : n;
    }
    return 0;
  };

  // 镜像加速源：JSON 路径为数组（可能为 null），去掉末尾斜杠统一展示
  const mirrorsRaw = Array.isArray(info.registrymirrors) ? info.registrymirrors : [];
  const registryMirrors = mirrorsRaw.map((v) => str(v).replace(/\/+$/, "")).filter(Boolean);
  // daemon 代理：HTTP/HTTPS 合并为一个展示值
  const proxies = Array.from(new Set([str(info.httpproxy), str(info.httpsproxy)].filter(Boolean)));

  return {
    installed: true,
    running: infoParsed,
    version,
    apiVersion: str(info.apiversion),
    containers: num(info.containers),
    runningContainers: num(info.containersrunning),
    images: num(info.images),
    storageDriver: str(info.driver),
    serverVersion: str(info.serverversion),
    operatingSystem: str(info.operatingsystem),
    kernelVersion: str(info.kernelversion),
    architecture: str(info.architecture),
    cpus: num(info.ncpu),
    memory: num(info.memtotal),
    registryMirrors,
    dockerRootDir: str(info.dockerrootdir),
    cgroupDriver: str(info.cgroupdriver),
    proxy: proxies.join(" / "),
  };
}

// ---------------------------------------------------------------------------
//   Containers
// ---------------------------------------------------------------------------

export async function fetchDockerContainers(tabId: string, all = true, sudo: SudoConfig = { useSudo: false }): Promise<DockerContainer[]> {
  const flag = all ? "-a" : "";
  const cmd = `docker ps ${flag} --format '{{json .}}' 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  return parseJsonLines<DockerContainer>(raw, (obj) => ({
    id: strVal(obj.ID ?? obj.Id),
    name: strVal(obj.Names ?? obj.names),
    image: strVal(obj.Image ?? obj.image),
    command: strVal(obj.Command ?? obj.command),
    status: strVal(obj.Status ?? obj.status),
    state: strVal(obj.State ?? obj.state),
    createdAt: strVal(obj.CreatedAt ?? obj.createdAt ?? obj.Created),
    ports: strVal(obj.Ports ?? obj.ports),
  }));
}

export async function fetchDockerContainerStats(
  tabId: string,
  sudo: SudoConfig = { useSudo: false },
): Promise<Partial<DockerContainer>[]> {
  const cmd = `docker stats --no-stream --format '{{json .}}' 2>/dev/null`;
  let raw: string;
  try {
    raw = await execDocker(tabId, cmd, sudo);
  } catch {
    return [];
  }

  return parseJsonLines<Partial<DockerContainer>>(raw, (obj) => ({
    name: strVal(obj.Name ?? obj.name),
    id: strVal(obj.Container ?? obj.container),
    cpuPercent: parseFloatPct(obj.CPUPerc ?? obj.cpuPerc),
    memUsage: strVal(obj.MemUsage ?? obj.memUsage),
    memPercent: parseFloatPct(obj.MemPerc ?? obj.memPerc),
    netIO: strVal(obj.NetIO ?? obj.netIO),
    blockIO: strVal(obj.BlockIO ?? obj.blockIO),
  }));
}

/** Merge container stats into the container list by name. */
export function mergeStats(
  containers: DockerContainer[],
  stats: Partial<DockerContainer>[],
): DockerContainer[] {
  const statMap = new Map<string, Partial<DockerContainer>>();
  for (const s of stats) {
    if (s.name) statMap.set(s.name, s);
  }
  return containers.map((c) => {
    const s = statMap.get(c.name);
    return s ? { ...c, ...s } : c;
  });
}

// ---------------------------------------------------------------------------
//   Container operations
// ---------------------------------------------------------------------------

export async function startContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker start ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function stopContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker stop ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function restartContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker restart ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function removeContainer(tabId: string, id: string, force = false, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  const f = force ? "-f" : "";
  return execDocker(tabId, `docker rm ${f} ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function pauseContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker pause ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function unpauseContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker unpause ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function fetchContainerLogs(
  tabId: string,
  id: string,
  tail = 200,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker logs --tail ${tail} ${sanitizeDockerId(id)} 2>&1`, sudo);
}

export async function inspectContainer(tabId: string, id: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker inspect ${sanitizeDockerId(id)} 2>/dev/null`, sudo);
}

// ---------------------------------------------------------------------------
//   Images
// ---------------------------------------------------------------------------

export async function fetchDockerImages(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<DockerImage[]> {
  const cmd = `docker images --format '{{json .}}' 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  return parseJsonLines<DockerImage>(raw, (obj) => ({
    id: strVal(obj.ID ?? obj.Id),
    repository: strVal(obj.Repository ?? obj.repository),
    tag: strVal(obj.Tag ?? obj.tag),
    digest: strVal(obj.Digest ?? obj.digest),
    created: strVal(obj.CreatedSince ?? obj.createdSince ?? obj.CreatedAt),
    size: strVal(obj.Size ?? obj.size),
  }));
}

export async function removeImage(tabId: string, id: string, force = false, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  const f = force ? "-f" : "";
  return execDocker(tabId, `docker rmi ${f} ${sanitizeDockerId(id)} 2>&1`, sudo);
}

// ---------------------------------------------------------------------------
//   Docker Compose
// ---------------------------------------------------------------------------

export async function fetchComposeProjects(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<DockerComposeProject[]> {
  const cmd = `docker compose ls --format json 2>/dev/null || docker-compose ls 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  let projects: DockerComposeProject[] = [];

  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      const arr = JSON.parse(trimmed) as Record<string, unknown>[];
      projects = arr.map((obj) => ({
        name: strVal(obj.Name ?? obj.name),
        status: strVal(obj.Status ?? obj.status),
        configFiles: strVal(obj.ConfigFiles ?? obj.configFiles),
      }));
    } else if (trimmed.startsWith("{")) {
      projects = parseJsonLines<DockerComposeProject>(trimmed, (obj) => ({
        name: strVal(obj.Name ?? obj.name),
        status: strVal(obj.Status ?? obj.status),
        configFiles: strVal(obj.ConfigFiles ?? obj.configFiles),
      }));
    } else {
      const lines = trimmed.split("\n").filter((l) => l.trim() && !l.includes("NAME"));
      for (const line of lines) {
        const parts = line.split(/\s{2,}/).filter(Boolean);
        if (parts.length >= 1) {
          projects.push({
            name: parts[0] ?? "",
            status: parts[1] ?? "",
            configFiles: parts[2] ?? "",
          });
        }
      }
    }
  } catch {
    // ignore parse errors
  }

  for (const proj of projects) {
    try {
      proj.services = await fetchComposeServices(tabId, proj.name, sudo);
    } catch {
      proj.services = [];
    }
  }

  return projects;
}

export async function fetchComposeServices(
  tabId: string,
  projectName: string,
  sudo: SudoConfig = { useSudo: false },
): Promise<DockerComposeService[]> {
  const cmd = `docker compose -p ${projectName} ps --format '{{json .}}' 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  return parseJsonLines<DockerComposeService>(raw, (obj) => ({
    name: strVal(obj.Service ?? obj.service ?? obj.Name),
    container: strVal(obj.Name ?? obj.name ?? obj.Container),
    image: strVal(obj.Image ?? obj.image),
    status: strVal(obj.Status ?? obj.status),
    state: strVal(obj.State ?? obj.state),
    ports: strVal(obj.Ports ?? obj.ports ?? obj.Publishers),
  }));
}

export async function composeUp(tabId: string, projectName: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} up -d 2>&1`, sudo);
}

export async function composeDown(tabId: string, projectName: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} down 2>&1`, sudo);
}

export async function composeStart(tabId: string, projectName: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} start 2>&1`, sudo);
}

export async function composeStop(tabId: string, projectName: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} stop 2>&1`, sudo);
}

export async function composeRestart(tabId: string, projectName: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} restart 2>&1`, sudo);
}

export async function composeRestartService(
  tabId: string,
  projectName: string,
  serviceName: string,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} restart ${sanitizeComposeName(serviceName)} 2>&1`, sudo);
}

export async function composeStartService(
  tabId: string,
  projectName: string,
  serviceName: string,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} start ${sanitizeComposeName(serviceName)} 2>&1`, sudo);
}

export async function composeStopService(
  tabId: string,
  projectName: string,
  serviceName: string,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} stop ${sanitizeComposeName(serviceName)} 2>&1`, sudo);
}

// ---------------------------------------------------------------------------
//   Compose logs & file editing
// ---------------------------------------------------------------------------

export async function composeLogs(
  tabId: string,
  projectName: string,
  tail = 200,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} logs --tail ${tail} 2>&1`, sudo);
}

export async function composeServiceLogs(
  tabId: string,
  projectName: string,
  serviceName: string,
  tail = 200,
  sudo: SudoConfig = { useSudo: false },
): Promise<string> {
  return execDocker(tabId, `docker compose -p ${sanitizeComposeName(projectName)} logs --tail ${tail} ${sanitizeComposeName(serviceName)} 2>&1`, sudo);
}

/** Read a remote file's content via cat. */
export async function readRemoteFile(tabId: string, filePath: string): Promise<string> {
  return execRemote(tabId, `cat '${filePath}' 2>&1`);
}

/** Write content to a remote file using a heredoc. */
export async function writeRemoteFile(
  tabId: string,
  filePath: string,
  content: string,
): Promise<string> {
  const delimiter = "DCOMPOSE_EOF_9f8a2c";
  const safeContent = content.replace(/\r\n/g, "\n");
  const cmd = `cat > '${filePath}' << '${delimiter}'\n${safeContent}\n${delimiter}`;
  return execRemote(tabId, cmd);
}

// ---------------------------------------------------------------------------
//   Networks
// ---------------------------------------------------------------------------

export async function fetchDockerNetworks(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<DockerNetwork[]> {
  const cmd = `docker network ls --format '{{json .}}' 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  return parseJsonLines<DockerNetwork>(raw, (obj) => ({
    id: strVal(obj.ID ?? obj.Id ?? obj.id),
    name: strVal(obj.Name ?? obj.name),
    driver: strVal(obj.Driver ?? obj.driver),
    scope: strVal(obj.Scope ?? obj.scope),
    created: strVal(obj.CreatedAt ?? obj.createdAt ?? obj.Created),
  }));
}

// ---------------------------------------------------------------------------
//   Volumes
// ---------------------------------------------------------------------------

export async function fetchDockerVolumes(tabId: string, sudo: SudoConfig = { useSudo: false }): Promise<DockerVolume[]> {
  const cmd = `docker volume ls --format '{{json .}}' 2>/dev/null`;
  const raw = await execDocker(tabId, cmd, sudo);

  return parseJsonLines<DockerVolume>(raw, (obj) => ({
    name: strVal(obj.Name ?? obj.name ?? obj.VolumeName),
    driver: strVal(obj.Driver ?? obj.driver),
    mountpoint: strVal(obj.Mountpoint ?? obj.mountpoint),
    created: strVal(obj.CreatedAt ?? obj.createdAt ?? obj.Created),
    size: strVal(obj.Size ?? obj.size),
  }));
}

export async function removeVolume(tabId: string, name: string, sudo: SudoConfig = { useSudo: false }): Promise<string> {
  return execDocker(tabId, `docker volume rm ${sanitizeDockerId(name)} 2>&1`, sudo);
}

// ---------------------------------------------------------------------------
//   Internal helpers
// ---------------------------------------------------------------------------

function parseJsonLines<T>(
  raw: string,
  map: (obj: Record<string, unknown>) => T,
): T[] {
  const result: T[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return result;

  const lines = trimmed.split("\n");

  for (const line of lines) {
    const l = line.trim();
    if (!l) continue;
    try {
      const obj = JSON.parse(l) as Record<string, unknown>;
      result.push(map(obj));
    } catch {
      // skip unparseable lines (e.g. error messages)
    }
  }

  return result;
}

function strVal(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.join(", ");
  return JSON.stringify(v);
}

function parseFloatPct(v: unknown): number | undefined {
  if (v == null) return undefined;
  const s = String(v).replace(/%/g, "").trim();
  const n = parseFloat(s);
  return isNaN(n) ? undefined : n;
}
