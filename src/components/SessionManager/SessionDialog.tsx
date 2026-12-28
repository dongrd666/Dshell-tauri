import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "../../store/appStore";
import type { Session, AuthMethod, SessionKind, PortForward } from "../../types";
import GroupManager from "./GroupManager";
import { Icon } from "../Common/icons";

// 密码显隐切换按钮（复用共享图标，避免重复内联 SVG）
function EyeToggle({ show, onClick }: { show: boolean; onClick: () => void }) {
  return (
    <button className="toggle-btn" type="button" onClick={onClick} title={show ? "隐藏密码" : "显示密码"}>
      <Icon name={show ? "eyeOff" : "eye"} size={14} />
    </button>
  );
}

// 可折叠表单分组头部（含折叠箭头）
function SectionHeader({
  title,
  collapsible = false,
  open = true,
  onToggle,
}: {
  title: string;
  collapsible?: boolean;
  open?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div
      className={`form-section-header${collapsible ? " collapsible" : ""}`}
      onClick={collapsible ? onToggle : undefined}
    >
      {collapsible && (
        <span className="section-chevron"><Icon name={open ? "chevronDown" : "chevronRight"} size={12} /></span>
      )}
      <span>{title}</span>
    </div>
  );
}

interface SessionDialogProps {
  session: Session | null;
  onClose: () => void;
  onConnect?: (session: Session) => void;
}

export default function SessionDialog({ session, onClose, onConnect }: SessionDialogProps) {
  const { saveSession, sessions, addKnownGroup, knownGroups } = useAppStore();
  const isEdit = !!session;

  const existingGroups = [...new Set([...sessions.map(s => s.group).filter(Boolean), ...knownGroups])];
  const [showGroupManager, setShowGroupManager] = useState(false);

  const handleGroupCreated = (name: string) => {
    addKnownGroup(name);
    update("group", name);
  };

  const [form, setForm] = useState<Session>(
    session ?? {
      id: crypto.randomUUID(),
      name: "",
      host: "",
      port: 22,
      user: "root",
      auth: "password",
      password: "",
      private_key_path: "",
      proxy: "",
      last_used: null,
      group: "",
      kind: "ssh",
      serial_port: "",
      baud_rate: 115200,
      data_bits: 8,
      stop_bits: 1,
      parity: "none",
      flow_control: "none",
      forwards: [],
      jumphost: "",
      sudo_password: "",
      home_path: "",
    }
  );

  const [showForwardForm, setShowForwardForm] = useState(false);
  const [fwdKind, setFwdKind] = useState<string>("local");
  const [fwdBindAddr, setFwdBindAddr] = useState("127.0.0.1");
  const [fwdBindPort, setFwdBindPort] = useState("");
  const [fwdHost, setFwdHost] = useState("");
  const [fwdHostPort, setFwdHostPort] = useState("");

  const [showAuth, setShowAuth] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showSudoPassword, setShowSudoPassword] = useState(false);
  const [serialPorts, setSerialPorts] = useState<string[]>([]);
  const [loadingPorts, setLoadingPorts] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const [testOk, setTestOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const proxyType = form.proxy.startsWith("socks5://")
    ? "socks5"
    : form.proxy.startsWith("http://")
    ? "http"
    : "none";
  const proxyHostport = form.proxy.replace(/^socks5:\/\//, "").replace(/^http:\/\//, "");

  const update = (field: keyof Session, value: unknown) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setTestResult("");
    setError("");
  };

  const updateProxy = (type: string, hostport: string) => {
    if (type === "none") {
      update("proxy", "");
    } else {
      const currentHostport = hostport || proxyHostport;
      update("proxy", currentHostport.trim() ? `${type}://${currentHostport}` : `${type}://`);
    }
  };

  const validate = (): string | null => {
    if (form.kind === "ssh" || form.kind === "telnet") {
      if (!form.host.trim()) return "请输入主机地址";
      if (!form.user.trim()) return "请输入用户名";
      if (form.port < 1 || form.port > 65535) return "端口号范围: 1-65535";
    }
    if (form.kind === "serial") {
      if (!form.serial_port.trim()) return "请输入串口设备路径";
    }
    if (form.kind === "ssh" && form.auth === "key" && !form.private_key_path.trim()) {
      return "请选择私钥文件";
    }
    return null;
  };

  const handleSave = async (connectAfterSave: boolean = false) => {
    const err = validate();
    if (err) { setError(err); return; }
    setSaving(true);
    try {
      const saveData = form;
      if (connectAfterSave) {
        await saveSession(saveData);
        onConnect?.(saveData);
        onClose();
      } else {
        await saveSession(saveData);
        onClose();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    if (form.kind === "serial") {
      setTestResult("串口连接不支持测试");
      setTestOk(false);
      return;
    }
    if (!form.host.trim()) {
      setTestResult("请先填写主机地址");
      setTestOk(false);
      return;
    }
    setTesting(true);
    setTestResult("");
    setError("");
    try {
      const result = await invoke<string>("test_connection", { sessionConfig: form });
      setTestResult(result);
      setTestOk(true);
    } catch (e) {
      setTestResult(String(e));
      setTestOk(false);
    } finally {
      setTesting(false);
    }
  };

  const handleBrowseKey = async () => {
    try {
      const selected = await openDialog({
        title: "选择私钥文件",
        filters: [
          { name: "密钥文件", extensions: ["pem", "key", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (selected) {
        update("private_key_path", selected);
      }
    } catch (e) {
      console.error("Failed to open file dialog:", e);
    }
  };

  const handleRefreshSerialPorts = async () => {
    setLoadingPorts(true);
    try {
      const ports = await invoke<string[]>("list_serial_ports");
      setSerialPorts(ports);
    } catch (e) {
      console.error("Failed to list serial ports:", e);
    } finally {
      setLoadingPorts(false);
    }
  };

  const addForward = () => {
    const port = parseInt(fwdBindPort) || 0;
    const hostPort = parseInt(fwdHostPort) || 0;
    if (port === 0) {
      setError("请输入有效的监听端口");
      return;
    }
    const fwd: PortForward = {
      kind: fwdKind,
      bind_addr: fwdBindAddr,
      bind_port: port,
      host: fwdHost,
      host_port: hostPort,
    };
    update("forwards", [...form.forwards, fwd]);
    setShowForwardForm(false);
    setFwdBindPort("");
    setFwdHost("");
    setFwdHostPort("");
  };

  const removeForward = (index: number) => {
    update("forwards", form.forwards.filter((_, i) => i !== index));
  };

  const fwdLabel = (kind: string) =>
    kind === "local" ? "本地转发" : kind === "remote" ? "远程转发" : "动态转发";

  const fwdSummary = (f: PortForward) => {
    const prefix = fwdLabel(f.kind);
    if (f.kind === "dynamic") {
      return `${prefix} ${f.bind_addr}:${f.bind_port}`;
    }
    return `${prefix} ${f.bind_addr}:${f.bind_port} → ${f.host}:${f.host_port}`;
  };

  const isSerial = form.kind === "serial";
  const isSsh = form.kind === "ssh";
  const isSftp = form.kind === "sftp";

  return (
    <div className="dialog-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog-content dialog-wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="dialog-header">
          <h2>{isEdit ? "编辑连接" : "新建连接"}</h2>
          <button className="btn-icon" onClick={onClose} title="关闭"><Icon name="x" size={14} /></button>
        </div>

        <div className="dialog-body">
          {/* ===== 分组一：连接信息（类型 / 名称 / 主机 / 串口参数）===== */}
          <SectionHeader title="连接信息" />
          <div className="form-section-body">
            {/* Session type selector */}
            <div className="form-row">
              <label>连接类型</label>
              <div className="seg-group">
                <button className={`seg-btn ${form.kind === "ssh" ? "active" : ""}`} onClick={() => { update("kind", "ssh" as SessionKind); update("port", 22); }}>SSH</button>
                <button className={`seg-btn ${form.kind === "sftp" ? "active" : ""}`} onClick={() => { update("kind", "sftp" as SessionKind); update("port", 22); }}>SFTP</button>
                <button className={`seg-btn ${form.kind === "serial" ? "active" : ""}`} onClick={() => update("kind", "serial" as SessionKind)}>串口</button>
                <button className={`seg-btn ${form.kind === "telnet" ? "active" : ""}`} onClick={() => { update("kind", "telnet" as SessionKind); update("port", 23); }}>Telnet</button>
              </div>
            </div>

            <div className="form-row form-row-2">
              <div>
                <label>名称</label>
                <input type="text" value={form.name} onChange={(e) => update("name", e.target.value)} placeholder={form.host && form.user ? `${form.user}@${form.host}:${form.port}` : "可选，如：生产服务器"} />
              </div>
              <div>
                <label>分组</label>
                <div className="group-field-row">
                  <select value={form.group} onChange={(e) => update("group", e.target.value)}>
                    <option value="">无分组</option>
                    {existingGroups.map(g => <option key={g} value={g}>{g}</option>)}
                  </select>
                  <button className="browse-btn" type="button" onClick={() => setShowGroupManager(true)} title="管理分组">管理</button>
                </div>
              </div>
            </div>

            {isSerial ? (
              <>
                <div className="form-row">
                  <label>串口设备<span className="required-star">*</span></label>
                  <div className="input-with-browse">
                    <input type="text" list="serial-port-list" value={form.serial_port} onChange={(e) => update("serial_port", e.target.value)} placeholder="COM3 (Windows) 或 /dev/ttyUSB0 (Linux)" />
                    <button className="browse-btn" type="button" onClick={handleRefreshSerialPorts} disabled={loadingPorts} title="刷新串口列表">{loadingPorts ? "..." : "刷新"}</button>
                  </div>
                  <datalist id="serial-port-list">{serialPorts.map(p => <option key={p} value={p} />)}</datalist>
                </div>
                <div className="form-row form-row-2">
                  <div>
                    <label>波特率</label>
                    <select value={form.baud_rate} onChange={(e) => update("baud_rate", parseInt(e.target.value))}>
                      <option value={9600}>9600</option>
                      <option value={19200}>19200</option>
                      <option value={38400}>38400</option>
                      <option value={57600}>57600</option>
                      <option value={115200}>115200</option>
                      <option value={230400}>230400</option>
                      <option value={460800}>460800</option>
                      <option value={921600}>921600</option>
                    </select>
                  </div>
                  <div>
                    <label>数据位</label>
                    <select value={form.data_bits} onChange={(e) => update("data_bits", parseInt(e.target.value))}>
                      {[5, 6, 7, 8].map(v => <option key={v} value={v}>{v}</option>)}
                    </select>
                  </div>
                </div>
                <div className="form-row form-row-3">
                  <div>
                    <label>停止位</label>
                    <select value={form.stop_bits} onChange={(e) => update("stop_bits", parseInt(e.target.value))}>
                      <option value={1}>1</option>
                      <option value={2}>2</option>
                    </select>
                  </div>
                  <div>
                    <label>校验</label>
                    <select value={form.parity} onChange={(e) => update("parity", e.target.value)}>
                      <option value="none">无</option>
                      <option value="odd">奇</option>
                      <option value="even">偶</option>
                    </select>
                  </div>
                  <div>
                    <label>流控</label>
                    <select value={form.flow_control} onChange={(e) => update("flow_control", e.target.value)}>
                      <option value="none">无</option>
                      <option value="hardware">硬件</option>
                      <option value="software">软件</option>
                    </select>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="form-row form-row-2">
                  <div>
                    <label>主机<span className="required-star">*</span></label>
                    <input type="text" value={form.host} onChange={(e) => update("host", e.target.value)} placeholder="192.168.1.1 或 example.com" />
                  </div>
                  <div>
                    <label>端口<span className="required-star">*</span></label>
                    <input type="number" min={1} max={65535} value={form.port} onChange={(e) => update("port", parseInt(e.target.value) || 22)} />
                  </div>
                </div>

                <div className="form-row form-row-2">
                  <div>
                    <label>用户名<span className="required-star">*</span></label>
                    <input type="text" value={form.user} onChange={(e) => update("user", e.target.value)} placeholder="root" />
                  </div>
                  {(isSsh || form.kind === "telnet" || isSftp) && (
                    <div>
                      <label>密码</label>
                      <div className="input-with-toggle">
                        <input type={showPassword ? "text" : "password"} value={form.password} onChange={(e) => update("password", e.target.value)} placeholder={isEdit ? "留空则保持当前密码" : "••••••••"} />
                        {form.password && <EyeToggle show={showPassword} onClick={() => setShowPassword(!showPassword)} />}
                      </div>
                    </div>
                  )}
                </div>

                {(isSsh || isSftp) && (
                  <div className="form-row">
                    <label>首页路径</label>
                    <input type="text" value={form.home_path} onChange={(e) => update("home_path", e.target.value)} placeholder="留空使用服务器默认 home 目录，如 /data/app" />
                    <div className="form-hint">连接成功后终端和 SFTP 自动切换到此目录（目录不存在时忽略，使用默认 home）</div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* ===== 分组二：认证设置（仅 SSH，可折叠）===== */}
          {isSsh && (
            <div className="form-section">
              <SectionHeader
                title="认证设置"
                collapsible
                open={showAuth}
                onToggle={() => setShowAuth(!showAuth)}
              />
              {showAuth && (
                <div className="form-section-body">
                  <div className="form-row">
                    <label>认证方式</label>
                    <div className="seg-group">
                      <button className={`seg-btn ${form.auth === "password" ? "active" : ""}`} onClick={() => update("auth", "password" as AuthMethod)}>密码</button>
                      <button className={`seg-btn ${form.auth === "key" ? "active" : ""}`} onClick={() => update("auth", "key" as AuthMethod)}>私钥</button>
                    </div>
                  </div>

                  {form.auth === "key" && (
                    <>
                      <div className="form-row">
                        <label>私钥文件<span className="required-star">*</span></label>
                        <div className="input-with-browse">
                          <input type="text" value={form.private_key_path} onChange={(e) => update("private_key_path", e.target.value)} placeholder="/home/you/.ssh/id_ed25519" />
                          <button className="browse-btn" type="button" onClick={handleBrowseKey} title="浏览…">浏览…</button>
                        </div>
                        <div className="form-hint">选择私钥本身（不是 .pub 公钥文件）</div>
                      </div>
                      <div className="form-row">
                        <label>密码短语</label>
                        <div className="input-with-toggle">
                          <input type={showPassword ? "text" : "password"} value={form.password} onChange={(e) => update("password", e.target.value)} placeholder={isEdit ? "留空则保持当前密码短语" : "如私钥未加密则留空"} />
                        </div>
                      </div>
                    </>
                  )}

                  <div className="form-row">
                    <label>sudo 密码</label>
                    <div className="input-with-toggle">
                      <input type={showSudoPassword ? "text" : "password"} value={form.sudo_password} onChange={(e) => update("sudo_password", e.target.value)} placeholder="自动提权" />
                      {form.sudo_password && <EyeToggle show={showSudoPassword} onClick={() => setShowSudoPassword(!showSudoPassword)} />}
                    </div>
                    <div className="form-hint">配置后终端 sudo 模式自动提权（密码会在终端回显）</div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ===== 分组三：高级设置（仅 SSH，可折叠）===== */}
          {isSsh && (
            <div className="form-section">
              <SectionHeader
                title="高级设置（跳板机、代理、隧道）"
                collapsible
                open={showAdvanced}
                onToggle={() => setShowAdvanced(!showAdvanced)}
              />
              {showAdvanced && (
                <div className="form-section-body">
                  {/* Jumphost */}
                  <div className="form-row">
                    <label>跳板机（可选）</label>
                    <select value={form.jumphost} onChange={(e) => update("jumphost", e.target.value)}>
                      <option value="">不使用跳板机（直连）</option>
                      {sessions.filter(s => s.id !== form.id && s.kind === "ssh").map(s => (
                        <option key={s.id} value={s.id}>{s.name || `${s.user}@${s.host}:${s.port}`}</option>
                      ))}
                    </select>
                    <div className="form-hint">通过另一个 SSH 连接连接到目标服务器（跳板机/堡垒机）</div>
                  </div>

                  {/* Proxy */}
                  <div className="form-row">
                    <label>代理（可选）</label>
                    <div className="seg-group">
                      <button className={`seg-btn ${proxyType === "none" ? "active" : ""}`} onClick={() => updateProxy("none", "")}>无</button>
                      <button className={`seg-btn ${proxyType === "socks5" ? "active" : ""}`} onClick={() => updateProxy("socks5", proxyHostport)}>SOCKS5</button>
                      <button className={`seg-btn ${proxyType === "http" ? "active" : ""}`} onClick={() => updateProxy("http", proxyHostport)}>HTTP</button>
                    </div>
                    {proxyType !== "none" && (
                      <input className="proxy-input" type="text" value={proxyHostport} onChange={(e) => updateProxy(proxyType, e.target.value)} placeholder="127.0.0.1:1080" />
                    )}
                    <div className="form-hint">{proxyType === "none" ? "不使用代理 — 直连或使用 $ALL_PROXY 环境变量" : "格式: host:port  (带认证: user:pass@host:port)"}</div>
                  </div>

                  {/* Port forwarding */}
                  <div className="form-row">
                    <label>端口转发</label>
                    {form.forwards.length > 0 && (
                      <div className="fwd-list">{form.forwards.map((f, i) => (
                        <div key={i} className="fwd-item">
                          <span className="fwd-summary">{fwdSummary(f)}</span>
                          <button className="btn-icon btn-danger" onClick={() => removeForward(i)} title="删除"><Icon name="x" size={12} /></button>
                        </div>
                      ))}</div>
                    )}
                    {!showForwardForm ? (
                      <div className="fwd-presets">
                        <button className="btn-secondary btn-sm" onClick={() => setShowForwardForm(true)}><Icon name="plus" size={12} /> 添加转发</button>
                        <span className="fwd-presets-label">快速隧道:</span>
                        <button className="fwd-preset-btn" onClick={() => { setFwdKind("local"); setFwdBindPort("3306"); setFwdHost("localhost"); setFwdHostPort("3306"); setShowForwardForm(true); }} title="MySQL">MySQL</button>
                        <button className="fwd-preset-btn" onClick={() => { setFwdKind("local"); setFwdBindPort("5432"); setFwdHost("localhost"); setFwdHostPort("5432"); setShowForwardForm(true); }} title="PostgreSQL">PG</button>
                        <button className="fwd-preset-btn" onClick={() => { setFwdKind("local"); setFwdBindPort("6379"); setFwdHost("localhost"); setFwdHostPort("6379"); setShowForwardForm(true); }} title="Redis">Redis</button>
                        <button className="fwd-preset-btn" onClick={() => { setFwdKind("local"); setFwdBindPort("27017"); setFwdHost("localhost"); setFwdHostPort("27017"); setShowForwardForm(true); }} title="MongoDB">Mongo</button>
                      </div>
                    ) : (
                      <div className="fwd-form">
                        <div className="seg-group seg-sm">
                          <button className={`seg-btn ${fwdKind === "local" ? "active" : ""}`} onClick={() => setFwdKind("local")}>本地转发</button>
                          <button className={`seg-btn ${fwdKind === "remote" ? "active" : ""}`} onClick={() => setFwdKind("remote")}>远程转发</button>
                          <button className={`seg-btn ${fwdKind === "dynamic" ? "active" : ""}`} onClick={() => setFwdKind("dynamic")}>动态转发</button>
                        </div>
                        <div className="fwd-row">
                          <div className="fwd-field">
                            <label>绑定地址</label>
                            <input type="text" value={fwdBindAddr} onChange={(e) => setFwdBindAddr(e.target.value)} placeholder="127.0.0.1" />
                          </div>
                          <div className="fwd-field">
                            <label>监听端口</label>
                            <input type="number" value={fwdBindPort} onChange={(e) => setFwdBindPort(e.target.value)} placeholder="3306" />
                          </div>
                          {fwdKind !== "dynamic" && (
                            <>
                              <div className="fwd-field">
                                <label>目标主机</label>
                                <input type="text" value={fwdHost} onChange={(e) => setFwdHost(e.target.value)} placeholder="localhost" />
                              </div>
                              <div className="fwd-field">
                                <label>目标端口</label>
                                <input type="number" value={fwdHostPort} onChange={(e) => setFwdHostPort(e.target.value)} placeholder="3306" />
                              </div>
                            </>
                          )}
                        </div>
                        <div className="fwd-actions">
                          <button className="btn-secondary btn-sm" onClick={() => setShowForwardForm(false)}>取消</button>
                          <button className="btn-primary btn-sm" onClick={addForward}>添加</button>
                        </div>
                        <div className="form-hint">
                          {fwdKind === "local" ? "本地转发: 监听本地端口 → 转发到目标" : fwdKind === "remote" ? "远程转发: 监听服务器端口 → 转发到本地" : "动态转发: 本地 SOCKS5 代理（无需目标地址）"}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Inline error */}
          {error && <div className="form-error">{error}</div>}

        </div>

        <div className="dialog-footer">
          <div className="footer-left">
            {(isSsh || form.kind === "telnet") && (
              <button className="btn-ghost" onClick={handleTestConnection} disabled={testing}>
                {testing ? "测试中…" : "测试连接"}
              </button>
            )}
            {testResult && (
              <span className={`test-inline ${testOk ? "test-inline-ok" : "test-inline-fail"}`}>
                {testOk ? <><Icon name="check" size={12} /> 连接成功</> : <><Icon name="x" size={12} /> {testResult}</>}
              </span>
            )}
          </div>
          <button className="btn-secondary" onClick={onClose} disabled={saving}>取消</button>
          <button className="btn-secondary" onClick={() => handleSave(false)} disabled={saving}>
            {saving ? "保存中…" : (isEdit ? "保存" : "保存")}
          </button>
          {onConnect && (
            <button className="btn-primary" onClick={() => handleSave(true)} disabled={saving}>
              {saving ? "保存中…" : "保存并连接"}
            </button>
          )}
        </div>
        {showGroupManager && (
          <GroupManager
            groups={existingGroups}
            onClose={() => setShowGroupManager(false)}
            onGroupCreated={handleGroupCreated}
          />
        )}
      </div>
    </div>
  );
}
