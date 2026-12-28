import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import type { PgDetectResult, DockerMysqlContainer } from "../../types";
import { TableBrowser } from "./TableBrowser";
import { Icon } from "../Common/icons";
import { saveConnConfig, loadConnConfig, savePassword, loadPassword, getConnectionState, setConnectionState } from "../../utils/dbConnectionCache";
import "./database.css";

interface PgPanelProps {
  sourceTabId: string;
}

export function PgPanel({ sourceTabId }: PgPanelProps) {
  const tabId = sourceTabId;
  const mountedRef = useRef(true);
  const tabs = useAppStore((s) => s.tabs);
  const sudoPassword = tabs.find((t) => t.id === sourceTabId)?.session?.sudo_password ?? "";
  const useSudo = useAppStore((s) => s.dbSudoEnabled);
  const setUseSudo = useAppStore((s) => s.setDbSudoEnabled);

  const [detecting, setDetecting] = useState(false);
  const [detectResult, setDetectResult] = useState<PgDetectResult | null>(null);

  const cached = loadConnConfig(sourceTabId, "pg");
  const [dbUser, setDbUser] = useState(cached?.dbUser as string ?? "postgres");
  const [dbHost, setDbHost] = useState(cached?.dbHost as string ?? "127.0.0.1");
  const [dbPort, setDbPort] = useState(cached?.dbPort as number ?? 5432);
  // Password is keyed by host+port+user, not by tab
  const [dbPassword, setDbPassword] = useState(() => loadPassword("pg", cached?.dbHost as string ?? "127.0.0.1", cached?.dbPort as number ?? 5432, cached?.dbUser as string ?? "postgres"));
  const [dbDatabase, setDbDatabase] = useState(cached?.dbDatabase as string ?? "");
  const [dockerContainer, setDockerContainer] = useState(cached?.dockerContainer as string ?? "");
  const [useDocker, setUseDocker] = useState(cached?.useDocker as boolean ?? false);

  const [connected, setConnected] = useState(() => getConnectionState(sourceTabId, "pg"));
  const [connecting, setConnecting] = useState(false);
  const [connError, setConnError] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const tableBrowserConnParams = useMemo(() => ({
    tabId, user: dbUser, password: dbPassword, database: dbDatabase,
    host: dbHost, port: dbPort, dockerContainer: useDocker ? dockerContainer : null, useSudo, sudoPassword,
  }), [tabId, dbUser, dbPassword, dbDatabase, dbHost, dbPort, useDocker, dockerContainer, useSudo, sudoPassword]);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  // Auto-restore password when connection params change
  useEffect(() => {
    const saved = loadPassword("pg", dbHost, dbPort, dbUser);
    setDbPassword(saved);
  }, [dbHost, dbPort, dbUser]);

  const detect = useCallback(async () => {
    setDetecting(true);
    try {
      const res = await invoke<PgDetectResult>("detect_pg", { tabId });
      if (!mountedRef.current) return;
      setDetectResult(res);
      if (!res.host_available && res.docker_containers.length > 0) {
        setUseDocker(true);
        setDockerContainer(res.docker_containers[0].name);
      } else if (res.host_available || res.docker_containers.length === 0) {
        setUseDocker(false);
      }
    } catch { /* */ } finally { if (mountedRef.current) setDetecting(false); }
  }, [tabId]);

  useEffect(() => { detect(); }, [detect]);

  const handleConnect = useCallback(async () => {
    setConnecting(true); setConnError("");
    try {
      await invoke<boolean>("test_pg_connection", {
        tabId, user: dbUser, password: dbPassword, database: dbDatabase,
        host: dbHost, port: dbPort, dockerContainer: useDocker ? dockerContainer : null, useSudo, sudoPassword,
      });
      if (!mountedRef.current) return;
      setConnected(true);
      setConnectionState(sourceTabId, "pg", true);
      savePassword("pg", dbHost, dbPort, dbUser, dbPassword);
      saveConnConfig(sourceTabId, "pg", { dbUser, dbDatabase, dbHost, dbPort, dockerContainer, useDocker, useSudo });
    } catch (e: unknown) { if (mountedRef.current) { setConnError(String(e instanceof Error ? e.message : e)); setConnected(false); } }
    finally { if (mountedRef.current) setConnecting(false); }
  }, [tabId, dbUser, dbPassword, dbDatabase, dbHost, dbPort, useDocker, dockerContainer, useSudo, sudoPassword, sourceTabId]);

  const handleDisconnect = useCallback(() => {
    setConnected(false); setConnError("");
    setConnectionState(sourceTabId, "pg", false);
  }, [sourceTabId]);

  return (
    <div className="db-page">
      <div className="db-page-header">
        <div className="db-header-title">
          {/* 页头图标徽章：与 Docker 面板统一规格 */}
          <span className="db-header-icon"><Icon name="database" size={16} /></span>
          <span className="db-title-text">PostgreSQL 管理</span>
          {detectResult && detectResult.host_available && (
            <span className="db-status-badge running">主机</span>
          )}
          {detectResult && detectResult.docker_containers.length > 0 && (
            <span className="db-status-badge running">Docker ({detectResult.docker_containers.length})</span>
          )}
          {detectResult && !detectResult.host_available && detectResult.docker_containers.length === 0 && (
            <span className="db-status-badge stopped">未检测到</span>
          )}
          {connected && <button className="db-disconnect-btn-inline" onClick={handleDisconnect}>断开连接</button>}
          {connected && <span className="db-connected-info-inline">{dbUser}@{useDocker ? dockerContainer : dbHost}:{dbPort}</span>}
        </div>
        <div className="dialog-header-actions">
          <label className="sudo-switch" title="非root用户需要开启sudo才能访问数据库">
            <input type="checkbox" checked={useSudo} onChange={(e) => setUseSudo(e.target.checked)} />
            <span className="sudo-switch-slider" />
            <span className="sudo-switch-label">sudo</span>
          </label>
          <button className="db-refresh-btn" onClick={detect} title="重新检测" disabled={detecting}>
            {detecting ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle></svg> : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>}
          </button>
        </div>
      </div>

      {!connected && (
        <>
          {detecting && !detectResult ? (
            <div className="db-connect-area">
              <div className="db-placeholder-fullscreen">
                <div style={{ textAlign: "center" }}>
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ marginBottom: 12, color: "var(--accent-primary)" }}>
                    <circle cx="12" cy="12" r="10" strokeDasharray="4 2"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></circle>
                  </svg>
                  <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text-secondary)" }}>正在检测可连接 PostgreSQL 信息…</div>
                </div>
              </div>
            </div>
          ) : detectResult && !detectResult.host_available && detectResult.docker_containers.length === 0 ? (
            <div className="db-connect-area">
              <div className="db-placeholder-fullscreen">
                <div style={{ textAlign: "center" }}>
                  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ opacity: 0.3, marginBottom: 12 }}>
                    <ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
                  </svg>
                  <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>未检测到 PostgreSQL</div>
                  <div style={{ fontSize: 12 }}>该服务器上未安装 PostgreSQL，也未发现相关 Docker 容器</div>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="db-connect-form">
                <div className="db-form-header">
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
                  </svg>
                  <div className="db-form-header-title">连接到 PostgreSQL</div>
                  <div className="db-form-header-sub">填写连接信息以管理数据库</div>
                </div>
                    {detectResult && detectResult.host_available && detectResult.docker_containers.length > 0 && (
                      <div className="db-form-row">
                        <label>连接方式</label>
                        <div className="seg-group">
                          <button className={`seg-btn ${!useDocker ? "active" : ""}`} onClick={() => setUseDocker(false)}>直接连接</button>
                          <button className={`seg-btn ${useDocker ? "active" : ""}`} onClick={() => setUseDocker(true)}>Docker</button>
                        </div>
                      </div>
                    )}
                    {useDocker && detectResult && detectResult.docker_containers.length > 0 ? (
                      <div className="db-form-row">
                        <label>容器</label>
                        <select value={dockerContainer} onChange={(e) => setDockerContainer(e.target.value)}>
                          {detectResult.docker_containers.map((c: DockerMysqlContainer) => <option key={c.id} value={c.name}>{c.name}</option>)}
                        </select>
                      </div>
                    ) : (
                      <div className="db-form-row db-form-row-2">
                        <div>
                          <label>主机</label>
                          <input type="text" value={dbHost} onChange={(e) => setDbHost(e.target.value)} placeholder="127.0.0.1" />
                        </div>
                        <div>
                          <label>端口</label>
                          <input type="number" value={dbPort} onChange={(e) => setDbPort(Number(e.target.value))} />
                        </div>
                      </div>
                    )}
                    <div className="db-form-row db-form-row-2">
                      <div>
                        <label>用户名</label>
                        <input type="text" value={dbUser} onChange={(e) => setDbUser(e.target.value)} placeholder="postgres" />
                      </div>
                      <div>
                        <label>密码</label>
                        <div className="db-input-with-toggle">
                          <input type={showPassword ? "text" : "password"} autoComplete="off" value={dbPassword} onChange={(e) => setDbPassword(e.target.value)} placeholder="••••••••" />
                          <button className="db-toggle-btn" type="button" onClick={() => setShowPassword(!showPassword)} title={showPassword ? "隐藏密码" : "显示密码"}>{showPassword ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg> : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>}</button>
                        </div>
                      </div>
                    </div>
                    <div className="db-form-row">
                      <label>数据库</label>
                      <input type="text" value={dbDatabase} onChange={(e) => setDbDatabase(e.target.value)} placeholder="可选，留空则连接默认数据库" />
                    </div>
                    {connError && (
                      <div className="db-conn-error-box">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                        <span>{connError}</span>
                      </div>
                    )}
                    <div className="db-form-actions">
                      <button className="db-connect-btn" onClick={handleConnect} disabled={connecting}>{connecting ? "连接中…" : "连接"}</button>
                    </div>
              </div>
            </>
          )}
        </>
      )}

      {connected && (
        <TableBrowser dbType="pg" connParams={tableBrowserConnParams} execCommand="exec_pg_query" scriptCommand="exec_pg_script" />
      )}
    </div>
  );
}
