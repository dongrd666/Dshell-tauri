//! Tracks which tabs have already initiated a backend session connection.
//!
//! Tab switches unmount/remount TerminalView, but the backend SSH session
//! persists. Without this guard, each remount would call `connect_session`
//! again, closing and re-opening the connection.

const connectedTabs = new Set<string>();

/** Mark a tab as having an active (or pending) backend session. */
export function markConnected(tabId: string): void {
  connectedTabs.add(tabId);
}

/** Returns true if the tab already has a backend session. */
export function isConnected(tabId: string): boolean {
  return connectedTabs.has(tabId);
}

/** Remove a tab from the set (called when the tab is closed). */
export function clearConnectedTab(tabId: string): void {
  connectedTabs.delete(tabId);
  pendingOutput.delete(tabId);
  terminalScrollbackCache.delete(tabId);
}

/**
 * Buffer for terminal output that arrives while a tab's TerminalView
 * is unmounted (i.e., the user is viewing a different tab).
 * When the terminal remounts, the cached output is flushed via `write()`.
 */
const pendingOutput = new Map<string, string[]>();

/** Push output data for a tab that may not be mounted right now. */
export function pushPendingOutput(tabId: string, data: string): void {
  let buf = pendingOutput.get(tabId);
  if (!buf) {
    buf = [];
    pendingOutput.set(tabId, buf);
  }
  buf.push(data);
  // Cap at 500 entries to avoid unbounded growth
  if (buf.length > 500) {
    buf.splice(0, buf.length - 500);
  }
}

/** Drain & clear all pending output for a tab. Returns null if nothing pending. */
export function drainPendingOutput(tabId: string): string[] | null {
  const buf = pendingOutput.get(tabId);
  if (!buf || buf.length === 0) return null;
  pendingOutput.delete(tabId);
  return buf;
}

/**
 * Cache for terminal scrollback — persists across tab switches.
 * Uses xterm serialize format to preserve colors and formatting.
 * Important: must be cleaned up when the tab is closed.
 */
const terminalScrollbackCache = new Map<string, string>();

export function setScrollbackCache(tabId: string, data: string): void {
  terminalScrollbackCache.set(tabId, data);
}

export function getScrollbackCache(tabId: string): string | undefined {
  return terminalScrollbackCache.get(tabId);
}

export function clearScrollbackCache(tabId: string): void {
  terminalScrollbackCache.delete(tabId);
}
