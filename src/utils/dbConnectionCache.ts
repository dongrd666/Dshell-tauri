/**
 * Database connection parameter persistence.
 * - Connection params (user, password, host, etc.) via localStorage (persist across app restarts)
 * - Passwords are keyed by host+port+user so different connections don't overwrite each other
 * - Connection STATE (connected/disconnected) via in-memory Map (persists across tab switches,
 *   but NOT across SSH session close+reopen, since each SSH session has a unique sourceTabId)
 */

export type DbType = "mysql" | "pg" | "redis";

export interface MysqlConnConfig {
  dbUser: string;
  dbPassword: string;
  dbDatabase: string;
  dbHost: string;
  dbPort: number;
  dockerContainer: string;
  useDocker: boolean;
  useSudo: boolean;
}

export interface PgConnConfig {
  dbUser: string;
  dbPassword: string;
  dbDatabase: string;
  dbHost: string;
  dbPort: number;
  dockerContainer: string;
  useDocker: boolean;
  useSudo: boolean;
}

export interface RedisConnConfig {
  rdPassword: string;
  rdDbIndex: number;
  rdHost: string;
  rdPort: number;
  dockerContainer: string;
  useDocker: boolean;
  clusterMode: boolean;
}

// --- Password vault: keyed by host+port+user (persists across app restarts) ---
// This ensures passwords are saved per-connection, not per-tab, so switching
// between different database servers won't overwrite each other's passwords.

function passwordKey(dbType: DbType, host: string, port: number, user: string): string {
  return `dshell_dbpwd_${dbType}_${host}_${port}_${user}`;
}

export function savePassword(dbType: DbType, host: string, port: number, user: string, password: string): void {
  try {
    if (password) {
      localStorage.setItem(passwordKey(dbType, host, port, user), password);
    } else {
      localStorage.removeItem(passwordKey(dbType, host, port, user));
    }
  } catch { /* ignore quota errors */ }
}

export function loadPassword(dbType: DbType, host: string, port: number, user: string): string {
  try {
    return localStorage.getItem(passwordKey(dbType, host, port, user)) ?? "";
  } catch { return ""; }
}

// --- Connection params (non-password): localStorage persistence ---

function storageKey(tabId: string, dbType: DbType): string {
  return `dshell_dbconn_${tabId}_${dbType}`;
}

export function saveConnConfig(tabId: string, dbType: DbType, config: Record<string, unknown>): void {
  try {
    localStorage.setItem(storageKey(tabId, dbType), JSON.stringify(config));
  } catch { /* ignore quota errors */ }
}

export function loadConnConfig(tabId: string, dbType: DbType): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(storageKey(tabId, dbType));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

export function clearConnConfig(tabId: string, dbType: DbType): void {
  try {
    localStorage.removeItem(storageKey(tabId, dbType));
  } catch { /* ignore */ }
}

// --- Connection state: in-memory Map ---
// Persists across tab switches (component unmount/remount within same SSH session),
// but NOT across SSH session close+reopen (different sourceTabId → no entry in Map).

const connectionStates = new Map<string, boolean>();

export function getConnectionState(tabId: string, dbType: DbType): boolean {
  return connectionStates.get(`${tabId}:${dbType}`) ?? false;
}

export function setConnectionState(tabId: string, dbType: DbType, connected: boolean): void {
  if (connected) {
    connectionStates.set(`${tabId}:${dbType}`, true);
  } else {
    connectionStates.delete(`${tabId}:${dbType}`);
  }
}

