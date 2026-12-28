import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import { markConnected, isConnected, clearConnectedTab } from "../../utils/connectedTabs";
import SftpPanel from "./SftpPanel";
import type { Session } from "../../types";

interface SftpViewProps {
  tabId: string;
  session: Session;
}

/**
 * Full-screen SFTP file manager.
 *
 * On mount it calls `connect_session` which — for `SessionKind::Sftp` —
 * starts only the SFTP worker (a dedicated SSH connection on port 22).
 * No terminal / PTY is created.
 *
 * The entire view is just the SftpPanel stretched to fill the tab area.
 */
export default function SftpView({ tabId, session }: SftpViewProps) {
  const { updateTabStatus, updateTabConnected, setSftpExpanded } = useAppStore();
  const connectedRef = useRef(false);

  useEffect(() => {
    if (connectedRef.current) return;
    connectedRef.current = true;

    // Ensure SFTP panel is expanded
    setSftpExpanded(tabId, true);

    if (!isConnected(tabId)) {
      markConnected(tabId);
      updateTabStatus(tabId, "SFTP 连接中...");
      invoke("connect_session", {
        tabId,
        sessionConfig: session,
        cols: 80,
        rows: 24,
      })
        .catch((e) => {
          clearConnectedTab(tabId);
          updateTabConnected(tabId, false);
          updateTabStatus(tabId, `连接失败: ${e}`);
        });
      // Note: "已连接" status is set by the sftp_available event handler,
      // not here — connect_session resolves before the SFTP connection is established.
    }

    return () => {
      clearConnectedTab(tabId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="sftp-view-container">
      <SftpPanel tabId={tabId} height={0} sessionKey={`${session.host}:${session.port}`} onClose={() => {}} />
    </div>
  );
}
