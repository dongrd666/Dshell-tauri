import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../../store/appStore";
import { useShallow } from "zustand/react/shallow";
import ImportExportDialog from "../SessionManager/ImportExportDialog";
import { Icon } from "./icons";

interface ToolbarProps {
  onOpenSettings?: () => void;
  onOpenAbout?: () => void;
  onOpenAiSettings?: () => void;
}

export default function Toolbar({
  onOpenSettings,
  onOpenAbout,
  onOpenAiSettings,
}: ToolbarProps) {
  const {
    theme,
    setTheme,
    fontSize,
    setFontSize,
    quickCommands,
    loadQuickCommands,
    tabs,
    activeTabId,
    toggleAiPanel,
    aiPanelOpen,
    language,
    setLanguage,
    importSshConfig,
  } = useAppStore(useShallow((s) => ({
    theme: s.theme,
    setTheme: s.setTheme,
    fontSize: s.fontSize,
    setFontSize: s.setFontSize,
    quickCommands: s.quickCommands,
    loadQuickCommands: s.loadQuickCommands,
    tabs: s.tabs,
    activeTabId: s.activeTabId,
    toggleAiPanel: s.toggleAiPanel,
    aiPanelOpen: s.aiPanelOpen,
    language: s.language,
    setLanguage: s.setLanguage,
    importSshConfig: s.importSshConfig,
  })));
  const [showSettings, setShowSettings] = useState(false);
  // 导入/导出对话框：null 关闭，"export"/"import" 打开对应页签
  const [importExportTab, setImportExportTab] = useState<"export" | "import" | null>(null);
  const [showQuickCmds, setShowQuickCmds] = useState(false);

  // Load quick commands on first render
  useState(() => {
    loadQuickCommands();
  });

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const isTerminal = activeTab?.kind === "terminal";
  const aiOpen = isTerminal && aiPanelOpen[activeTab.id];

  const handleExport = () => {
    setShowSettings(false);
    setImportExportTab("export");
  };

  const handleImport = () => {
    setShowSettings(false);
    setImportExportTab("import");
  };

  const handleImportSshConfig = async () => {
    setShowSettings(false);
    try {
      const hosts = await importSshConfig();
      if (hosts.length === 0) {
        alert("未在 ~/.ssh/config 中找到可导入的主机");
        return;
      }
      let imported = 0;
      for (const host of hosts) {
        const session = {
          id: crypto.randomUUID(),
          name: host.alias,
          host: host.hostname,
          port: host.port,
          user: host.user || "root",
          auth: (host.identity_file ? "key" : "password") as "password" | "key",
          password: "",
          private_key_path: host.identity_file || "",
          proxy: "",
          last_used: null,
          group: "SSH Config",
          kind: "ssh" as const,
          serial_port: "",
          baud_rate: 115200,
          data_bits: 8,
          stop_bits: 1,
          parity: "none" as const,
          flow_control: "none" as const,
          forwards: [],
          jumphost: "",
          sudo_password: "",
        };
        await useAppStore.getState().saveSession(session);
        imported++;
      }
      alert(`成功导入 ${imported} 个主机`);
    } catch (e) {
      alert(`导入失败: ${e}`);
    }
  };

  const handleLanguageToggle = () => {
    setShowSettings(false);
    const newLang = language === "zh" ? "en" : "zh";
    setLanguage(newLang);
  };

  return (
    <div className="toolbar">
      <div className="toolbar-left">
        {/* Quick commands dropdown */}
        <button
          className="toolbar-btn"
          title="快捷命令"
          onClick={() => setShowQuickCmds(!showQuickCmds)}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
        </button>
        {showQuickCmds && (
          <div className="toolbar-dropdown">
            {quickCommands.length === 0 ? (
              <div className="dropdown-empty">暂无快捷命令</div>
            ) : (
              quickCommands.map((cmd, i) => (
                <div
                  key={i}
                  className="dropdown-item"
                  onClick={() => {
                    const { tabs, activeTabId } = useAppStore.getState();
                    const tab = tabs.find((t) => t.id === activeTabId);
                    if (tab?.kind === "terminal") {
                      const bytes = new TextEncoder().encode(cmd.command);
                      const b64 = btoa(String.fromCharCode(...bytes));
                      invoke("send_input", { tabId: tab.id, data: b64 });
                    }
                    setShowQuickCmds(false);
                  }}
                >
                  <span className="cmd-name">{cmd.name}</span>
                  <span className="cmd-text">{cmd.command}</span>
                </div>
              ))
            )}
          </div>
        )}

        {/* AI assistant toggle */}
        {isTerminal && (
          <button
            className="toolbar-btn"
            title="AI 助手"
            onClick={() => toggleAiPanel(activeTab.id)}
            style={aiOpen ? { color: "var(--accent-primary)" } : undefined}
          >
            AI
          </button>
        )}
      </div>

      <div className="toolbar-right">
        {/* Font size controls */}
        <button
          className="toolbar-btn"
          title="缩小字号"
          onClick={() => setFontSize(fontSize - 1)}
        >
          A−
        </button>
        <span className="font-size-label">{fontSize}px</span>
        <button
          className="toolbar-btn"
          title="放大字号"
          onClick={() => setFontSize(fontSize + 1)}
        >
          A+
        </button>

        {/* Divider */}
        <div className="toolbar-divider" />

        {/* AI Settings */}
        {onOpenAiSettings && (
          <button
            className="toolbar-btn"
            title="AI 设置"
            onClick={onOpenAiSettings}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v4m0 14v4M4.22 4.22l2.83 2.83m9.9 9.9l2.83 2.83M1 12h4m14 0h4M4.22 19.78l2.83-2.83m9.9-9.9l2.83-2.83"/></svg>
          </button>
        )}

        {/* Theme toggle */}
        <button
          className="toolbar-btn"
          title={theme === "dark" ? "切换亮色主题" : "切换暗色主题"}
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          {theme === "dark" ? (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2m0 18v2M4.22 4.22l1.42 1.42m12.72 12.72l1.42 1.42M1 12h2m18 0h2M4.22 19.78l1.42-1.42m12.72-12.72l1.42 1.42"/></svg>
          ) : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
          )}
        </button>

        {/* Settings gear — dropdown menu */}
        <button
          className="toolbar-btn"
          title="设置"
          onClick={() => setShowSettings(!showSettings)}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 012.83 0l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
        </button>

        {showSettings && (
          <div className="toolbar-dropdown toolbar-dropdown-right settings-menu">
            <div
              className="settings-menu-item"
              onClick={() => {
                setShowSettings(false);
                onOpenSettings?.();
              }}
            >
              <span className="menu-icon"><Icon name="settings" size={13} /></span>
              <span>界面设置</span>
            </div>
            <div
              className="settings-menu-item"
              onClick={handleExport}
            >
              <span className="menu-icon"><Icon name="upload" size={13} /></span>
              <span>导出连接</span>
            </div>
            <div
              className="settings-menu-item"
              onClick={handleImport}
            >
              <span className="menu-icon"><Icon name="download" size={13} /></span>
              <span>导入连接</span>
            </div>
            <div
              className="settings-menu-item"
              onClick={handleImportSshConfig}
            >
              <span className="menu-icon">#</span>
              <span>导入 ~/.ssh/config</span>
            </div>
            <div className="settings-menu-divider" />
            <div
              className="settings-menu-item"
              onClick={handleLanguageToggle}
            >
              <span className="menu-icon">文</span>
              <span>{language === "zh" ? "Switch to English" : "切换到中文"}</span>
            </div>
            <div
              className="settings-menu-item"
              onClick={() => {
                setShowSettings(false);
                onOpenAbout?.();
              }}
            >
              <span className="menu-icon">?</span>
              <span>关于</span>
            </div>
          </div>
        )}
      </div>

      {/* 连接导入/导出对话框 */}
      {importExportTab && (
        <ImportExportDialog
          initialTab={importExportTab}
          onClose={() => setImportExportTab(null)}
        />
      )}
    </div>
  );
}
