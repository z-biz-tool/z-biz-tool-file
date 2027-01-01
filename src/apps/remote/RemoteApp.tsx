/**
 * 「远程控制」板块主界面（对照 RustDesk 的首页：本机 ID/密码 + 连接对方）。
 *
 * 这个组件只是控制台：连接状态机、截屏、输入注入全在常驻的 RemoteHost（link.ts）里，
 * 切去别的板块会话不中断，右上/全局浮条由 RemoteHost 负责显示。
 */
import { useEffect, useState } from "react";
import { App as AntdApp, Alert, Button, Input, Modal, Segmented, Space, Switch, Tag, Tooltip } from "antd";
import {
  CheckOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DisconnectOutlined,
  HistoryOutlined,
  LinkOutlined,
  LockOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  StarFilled,
  StarOutlined,
  UnlockOutlined,
  WifiOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { writeText as clipboardWriteText } from "@tauri-apps/plugin-clipboard-manager";
import { useRemoteStore } from "./remoteStore";
import { remoteLink } from "./link";
import {
  isValidDeviceId,
  isValidPassword,
  normalizeRelayUrl,
  osLabel,
  relayHostOf,
} from "./protocol";
import { DEFAULT_RELAY_URL, QUALITY_ORDER, QUALITY_PRESETS, type QualityPreset } from "./types";
import ControlSurface from "./ControlSurface";

export default function RemoteApp() {
  const { message, modal } = AntdApp.useApp();

  const deviceId = useRemoteStore((s) => s.deviceId);
  const name = useRemoteStore((s) => s.name);
  const password = useRemoteStore((s) => s.password);
  const fixedPassword = useRemoteStore((s) => s.fixedPassword);
  const allowControl = useRemoteStore((s) => s.allowControl);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const phase = useRemoteStore((s) => s.phase);
  const relayConnected = useRemoteStore((s) => s.relayConnected);
  const session = useRemoteStore((s) => s.session);
  const notice = useRemoteStore((s) => s.notice);
  const hostDisplays = useRemoteStore((s) => s.hostDisplays);
  const requireApproval = useRemoteStore((s) => s.requireApproval);
  const allowClipboard = useRemoteStore((s) => s.allowClipboard);
  const allowFileTransfer = useRemoteStore((s) => s.allowFileTransfer);
  const addressBook = useRemoteStore((s) => s.addressBook);
  const recent = useRemoteStore((s) => s.recent);

  const setDeviceId = useRemoteStore((s) => s.setDeviceId);
  const setName = useRemoteStore((s) => s.setName);
  const setPassword = useRemoteStore((s) => s.setPassword);
  const refreshPassword = useRemoteStore((s) => s.refreshPassword);
  const setFixedPassword = useRemoteStore((s) => s.setFixedPassword);
  const setAllowControl = useRemoteStore((s) => s.setAllowControl);
  const setRelayUrl = useRemoteStore((s) => s.setRelayUrl);
  const setNotice = useRemoteStore((s) => s.setNotice);
  const setRequireApproval = useRemoteStore((s) => s.setRequireApproval);
  const setAllowClipboard = useRemoteStore((s) => s.setAllowClipboard);
  const setAllowFileTransfer = useRemoteStore((s) => s.setAllowFileTransfer);
  const addBook = useRemoteStore((s) => s.addBook);
  const removeBook = useRemoteStore((s) => s.removeBook);

  const [targetId, setTargetId] = useState("");
  const [targetPw, setTargetPw] = useState("");
  const [editServer, setEditServer] = useState(false);
  const [serverDraft, setServerDraft] = useState(relayUrl);
  const [showPw, setShowPw] = useState(true);
  const [profileOpen, setProfileOpen] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);

  const relayOk = relayConnected && phase === "online";

  useEffect(() => {
    if (!profileOpen) return;
    let alive = true;
    invoke<boolean>("remote_autostart_get")
      .then((v) => {
        if (alive) setAutostart(Boolean(v));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [profileOpen]);

  const toggleAutostart = async (v: boolean) => {
    setAutostartBusy(true);
    try {
      await invoke("remote_autostart_set", { enabled: v });
      setAutostart(v);
      if (v && (!allowControl || !fixedPassword)) {
        message.info("已开启开机自启；配合「允许被控 + 固定密码」才能无人值守");
      } else {
        message.success(v ? "已开启开机自启" : "已关闭开机自启");
      }
    } catch (e) {
      message.error(`设置开机自启失败: ${String(e)}`);
    } finally {
      setAutostartBusy(false);
    }
  };

  const bookHasTarget = addressBook.some((b) => b.id === targetId.trim());
  const toggleBook = () => {
    const id = targetId.trim();
    if (!isValidDeviceId(id)) {
      message.warning("请先填写对方的设备 ID（6-20 位字母数字）");
      return;
    }
    if (bookHasTarget) {
      removeBook(id);
      message.success("已移出地址簿");
    } else {
      const known = recent.find((r) => r.id === id);
      addBook(id, known?.name || id);
      message.success("已加入地址簿");
    }
  };

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice, setNotice]);

  const copy = async (text: string, what: string) => {
    try {
      await clipboardWriteText(text);
      message.success(`${what}已复制`);
    } catch {
      try {
        await navigator.clipboard.writeText(text);
        message.success(`${what}已复制`);
      } catch {
        message.warning("复制失败，请手动选中复制");
      }
    }
  };

  const handleConnect = () => {
    const id = targetId.trim();
    if (!isValidDeviceId(id)) {
      message.warning("请输入对方的设备 ID（6-20 位字母数字）");
      return;
    }
    if (!isValidPassword(targetPw)) {
      message.warning("请输入对方的连接密码（4-64 位）");
      return;
    }
    remoteLink.connectTo(id, targetPw);
  };

  const handleToggleAllow = (v: boolean) => {
    if (v) {
      if (!isValidDeviceId(deviceId)) {
        message.error("本机 ID 不合法（6-20 位字母数字），请先点「编辑」修改");
        return;
      }
      if (!isValidPassword(password)) {
        message.error("连接密码至少 4 位，请先修改密码");
        return;
      }
    }
    setAllowControl(v);
  };

  const onDisconnect = () => {
    modal.confirm({
      title: session?.role === "controller" ? "断开远程控制？" : "结束被控会话？",
      content:
        session?.role === "controller"
          ? "断开后需要重新输入对方 ID 和密码才能再次连接。"
          : "断开后对方将立即失去画面与输入权限。",
      okText: "断开",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: () => remoteLink.endSession("对方已主动结束会话"),
    });
  };

  const saveServer = () => {
    const norm = normalizeRelayUrl(serverDraft);
    if (!norm) {
      message.error("中继地址不合法，例如 relay.zopc.top 或 wss://relay.zopc.top");
      return;
    }
    setRelayUrl(norm);
    setEditServer(false);
    message.success(`中继地址已保存：${relayHostOf(norm)}`);
  };

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0, background: "var(--ant-color-bg-container)" }}>
      {/* ── 会话中：控制端画面 或 被控端面板 ── */}
      {session?.role === "controller" ? (
        <ControlSurface />
      ) : session?.role === "host" ? (
        <HostingPanel onDisconnect={onDisconnect} />
      ) : (
        <IdleView
          deviceId={deviceId}
          name={name}
          password={password}
          fixedPassword={fixedPassword}
          allowControl={allowControl}
          showPw={showPw}
          relayUrl={relayUrl}
          relayOk={relayOk}
          relayConnected={relayConnected}
          phase={phase}
          hostDisplays={hostDisplays}
          targetId={targetId}
          targetPw={targetPw}
          setTargetId={setTargetId}
          setTargetPw={setTargetPw}
          onConnect={handleConnect}
          onToggleAllow={handleToggleAllow}
          onCopy={copy}
          onRefreshPw={() => {
            refreshPassword();
            message.success("已更换临时密码");
          }}
          onToggleShowPw={() => setShowPw((v) => !v)}
          onOpenProfile={() => setProfileOpen(true)}
          onEditServer={() => {
            setServerDraft(relayUrl);
            setEditServer(true);
          }}
          addressBook={addressBook}
          recent={recent}
          bookHasTarget={bookHasTarget}
          onToggleBook={toggleBook}
          onRemoveBook={removeBook}
          onPickEntry={(id) => setTargetId(id)}
          notice={notice}
        />
      )}

      {/* ── 编辑本机配置 ── */}
      <Modal
        open={profileOpen}
        title="本机设置"
        onCancel={() => setProfileOpen(false)}
        onOk={() => {
          if (!isValidDeviceId(deviceId)) {
            message.error("设备 ID 需为 6-20 位字母数字（可含 - _）");
            return;
          }
          if (!isValidPassword(password)) {
            message.error("连接密码需为 4-64 位");
            return;
          }
          setProfileOpen(false);
        }}
        okText="保存"
        cancelText="取消"
      >
        <Space direction="vertical" style={{ width: "100%" }} size={12}>
          <div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 4 }}>本机 ID（对方连接时输入这个）</div>
            <Input value={deviceId} onChange={(e) => setDeviceId(e.target.value)} maxLength={20} />
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 4 }}>设备名称</div>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder="例如：办公电脑" />
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 4 }}>连接密码</div>
            <Space.Compact style={{ width: "100%" }}>
              <Input value={password} onChange={(e) => setPassword(e.target.value)} maxLength={64} />
              <Button
                icon={<ReloadOutlined />}
                aria-label="更换密码"
                onClick={() => {
                  refreshPassword();
                }}
              />
            </Space.Compact>
            <div style={{ marginTop: 6 }}>
              <Switch size="small" checked={fixedPassword} onChange={setFixedPassword} />{" "}
              <span style={{ fontSize: 12, color: "var(--ant-color-text-secondary)" }}>
                固定密码（关闭 = 每次启动随机生成临时密码）
              </span>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 4 }}>默认画质档位</div>
            <Segmented
              size="small"
              value={useRemoteStore.getState().quality}
              onChange={(v) => useRemoteStore.getState().setQuality(v as QualityPreset)}
              options={QUALITY_ORDER.map((k) => ({
                value: k,
                label: `${QUALITY_PRESETS[k].label}（${QUALITY_PRESETS[k].maxWidth}px/${QUALITY_PRESETS[k].fps}fps）`,
              }))}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 6 }}>被控权限与安全</div>
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
              <Space size={8}>
                <Switch size="small" checked={requireApproval} onChange={setRequireApproval} />
                <span style={{ fontSize: 12 }}>连接前需本机点「同意」</span>
              </Space>
              <Space size={8}>
                <Switch size="small" checked={allowClipboard} onChange={setAllowClipboard} />
                <span style={{ fontSize: 12 }}>允许对方读写剪贴板</span>
              </Space>
              <Space size={8}>
                <Switch size="small" checked={allowFileTransfer} onChange={setAllowFileTransfer} />
                <span style={{ fontSize: 12 }}>允许对方浏览/传输本机文件</span>
              </Space>
              <Space size={8}>
                <Switch
                  size="small"
                  checked={autostart}
                  loading={autostartBusy}
                  onChange={(v) => void toggleAutostart(v)}
                />
                <span style={{ fontSize: 12 }}>开机自动启动（配合「允许被控 + 固定密码」实现无人值守）</span>
              </Space>
            </Space>
          </div>
        </Space>
      </Modal>

      {/* ── 编辑中继地址 ── */}
      <Modal
        open={editServer}
        title="中继服务器"
        onCancel={() => setEditServer(false)}
        onOk={saveServer}
        okText="保存"
        cancelText="取消"
      >
        <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", marginBottom: 6 }}>
          自建中继的 WebSocket 地址。默认使用内置的 {relayHostOf(DEFAULT_RELAY_URL)}；裸域名会自动补 wss://。
        </div>
        <Input
          value={serverDraft}
          onChange={(e) => setServerDraft(e.target.value)}
          placeholder={DEFAULT_RELAY_URL}
          onPressEnter={saveServer}
        />
        <Button type="link" size="small" style={{ paddingLeft: 0, marginTop: 4 }} onClick={() => setServerDraft(DEFAULT_RELAY_URL)}>
          恢复默认
        </Button>
      </Modal>
    </div>
  );
}

/* ─────────────────────────── 空闲视图：本机卡片 + 连接对方 ─────────────────────────── */

function IdleView(props: {
  deviceId: string;
  name: string;
  password: string;
  fixedPassword: boolean;
  allowControl: boolean;
  showPw: boolean;
  relayUrl: string;
  relayOk: boolean;
  relayConnected: boolean;
  phase: string;
  hostDisplays: { id: number; width: number; height: number; primary: boolean }[];
  targetId: string;
  targetPw: string;
  setTargetId: (v: string) => void;
  setTargetPw: (v: string) => void;
  onConnect: () => void;
  onToggleAllow: (v: boolean) => void;
  onCopy: (text: string, what: string) => void;
  onRefreshPw: () => void;
  onToggleShowPw: () => void;
  onOpenProfile: () => void;
  onEditServer: () => void;
  addressBook: { id: string; name: string }[];
  recent: { id: string; name: string; at: number }[];
  bookHasTarget: boolean;
  onToggleBook: () => void;
  onRemoveBook: (id: string) => void;
  onPickEntry: (id: string) => void;
  notice: string | null;
}) {
  const {
    deviceId,
    name,
    password,
    fixedPassword,
    allowControl,
    showPw,
    relayUrl,
    relayOk,
    relayConnected,
    phase,
    hostDisplays,
    targetId,
    targetPw,
    setTargetId,
    setTargetPw,
    onConnect,
    onToggleAllow,
    onCopy,
    onRefreshPw,
    onToggleShowPw,
    onOpenProfile,
    onEditServer,
    addressBook,
    recent,
    bookHasTarget,
    onToggleBook,
    onRemoveBook,
    onPickEntry,
    notice,
  } = props;

  const primary = hostDisplays.find((d) => d.primary) ?? hostDisplays[0];
  const masked = "•".repeat(Math.max(4, password.length));

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 980, margin: "0 auto" }}>
        {/* 顶部提示条 */}
        <Alert
          type="info"
          showIcon
          icon={<SafetyCertificateOutlined />}
          style={{ marginBottom: 18 }}
          message="端到端用法"
          description="对方需要在本页输入你的「设备 ID」和「连接密码」才能发起控制。连接成功后你可以随时断开或锁定输入；关闭本页的「允许被控」即从集合点下线，任何人都连不上。"
        />

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18 }}>
          {/* 左：本机 */}
          <div
            style={{
              border: "1px solid var(--ant-color-border-secondary)",
              borderRadius: 10,
              padding: 20,
              background: "var(--ant-color-bg-container)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
              <Space size={8}>
                <DesktopOutlined style={{ fontSize: 16, color: "var(--ant-color-primary)" }} />
                <span style={{ fontSize: 15, fontWeight: 600 }}>本机</span>
                <Tag color={allowControl ? "green" : "default"} style={{ marginInlineEnd: 0 }}>
                  {allowControl ? (relayOk ? "允许被控 · 在线" : phase === "reconnecting" ? "允许被控 · 重连中" : "允许被控 · 连接中") : "未开放被控"}
                </Tag>
              </Space>
              <Tooltip title="修改本机 ID / 名称 / 密码 / 画质">
                <Button size="small" type="text" onClick={onOpenProfile}>
                  编辑
                </Button>
              </Tooltip>
            </div>

            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 2 }}>设备 ID（给对方）</div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  data-testid="remote-device-id"
                  style={{ fontSize: 30, fontWeight: 700, letterSpacing: 2, fontVariantNumeric: "tabular-nums" }}
                >
                  {deviceId || "—"}
                </span>
                <Button size="small" icon={<CopyOutlined />} aria-label="复制设备 ID" onClick={() => onCopy(deviceId, "设备 ID")} />
              </div>
              <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>{name || "未命名设备"}</div>
            </div>

            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 2 }}>
                连接密码（给对方）{fixedPassword ? " · 固定" : " · 本次启动有效"}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  data-testid="remote-password"
                  style={{ fontSize: 22, fontWeight: 600, letterSpacing: 3, fontFamily: "monospace" }}
                >
                  {showPw ? password : masked}
                </span>
                <Tooltip title={showPw ? "隐藏密码" : "显示密码"}>
                  <Button
                    size="small"
                    icon={showPw ? <LockOutlined /> : <UnlockOutlined />}
                    aria-label={showPw ? "隐藏密码" : "显示密码"}
                    onClick={onToggleShowPw}
                  />
                </Tooltip>
                <Button size="small" icon={<CopyOutlined />} aria-label="复制密码" onClick={() => onCopy(password, "密码")} />
                <Tooltip title="换一个随机密码">
                  <Button size="small" icon={<ReloadOutlined />} aria-label="刷新密码" onClick={onRefreshPw} />
                </Tooltip>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 12px",
                borderRadius: 8,
                background: "var(--ant-color-fill-quaternary)",
              }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>允许被控</div>
                <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>
                  打开后本机注册到中继，对方可凭 ID + 密码连接
                </div>
              </div>
              <Switch checked={allowControl} onChange={onToggleAllow} />
            </div>

            <div style={{ marginTop: 12, fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>
              {primary
                ? `本机显示器：${hostDisplays.length} 块（主屏 ${primary.width}×${primary.height}）`
                : "本机显示器：未检测（打开「允许被控」后会自动枚举）"}
            </div>
          </div>

          {/* 右：连接对方 */}
          <div
            style={{
              border: "1px solid var(--ant-color-border-secondary)",
              borderRadius: 10,
              padding: 20,
              background: "var(--ant-color-bg-container)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}>
              <LinkOutlined style={{ fontSize: 16, color: "var(--ant-color-primary)" }} />
              <span style={{ fontSize: 15, fontWeight: 600 }}>连接到对方设备</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 6 }}>对方的设备 ID</div>
            <Input
              size="large"
              placeholder="例如 123456789"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
              onPressEnter={onConnect}
              style={{ marginBottom: 12 }}
              maxLength={20}
            />
            <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 6 }}>对方的连接密码</div>
            <Input.Password
              size="large"
              placeholder="对方界面上显示的连接密码"
              value={targetPw}
              onChange={(e) => setTargetPw(e.target.value)}
              onPressEnter={onConnect}
              style={{ marginBottom: 14 }}
              maxLength={64}
            />
            <Button type="primary" size="large" block icon={<LinkOutlined />} onClick={onConnect}>
              连接
            </Button>
            <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8 }}>
              <Button size="small" icon={bookHasTarget ? <StarFilled /> : <StarOutlined />} onClick={onToggleBook}>
                {bookHasTarget ? "移出地址簿" : "收藏此设备"}
              </Button>
              <span style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>
                连接前请确认对方已在其「远程控制」页打开「允许被控」。
              </span>
            </div>

            {recent.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 4, display: "flex", alignItems: "center", gap: 4 }}>
                  <HistoryOutlined /> 最近连接
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {recent.map((r) => (
                    <Button
                      key={r.id}
                      size="small"
                      onClick={() => onPickEntry(r.id)}
                      title={`${r.name} · ${r.id}`}
                      aria-label={`填入最近连接 ${r.name || r.id} 的设备 ID`}
                    >
                      {r.name || r.id}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {addressBook.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", marginBottom: 4, display: "flex", alignItems: "center", gap: 4 }}>
                  <StarFilled /> 地址簿
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {addressBook.map((b) => (
                    <div
                      key={b.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "4px 8px",
                        borderRadius: 6,
                        background: "var(--ant-color-fill-quaternary)",
                        fontSize: 12,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => onPickEntry(b.id)}
                        title="点击填入设备 ID"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          textAlign: "left",
                          border: "none",
                          background: "transparent",
                          padding: 0,
                          font: "inherit",
                          color: "inherit",
                          cursor: "pointer",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {b.name || b.id}
                        <span style={{ marginLeft: 6, color: "var(--ant-color-text-tertiary)" }}>{b.id}</span>
                      </button>
                      <Button
                        size="small"
                        type="text"
                        icon={<DeleteOutlined />}
                        aria-label={`从地址簿移除 ${b.name || b.id}`}
                        onClick={() => onRemoveBook(b.id)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 中继服务状态 */}
        <div
          style={{
            marginTop: 18,
            border: "1px solid var(--ant-color-border-secondary)",
            borderRadius: 10,
            padding: "12px 16px",
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: 12,
          }}
        >
          <WifiOutlined style={{ color: relayConnected ? "var(--ant-color-success)" : "var(--ant-color-text-tertiary)" }} />
          <span style={{ color: "var(--ant-color-text-secondary)" }}>
            中继服务器：<strong style={{ color: "var(--ant-color-text)" }}>{relayHostOf(relayUrl)}</strong>
          </span>
          <Tag color={relayConnected ? "green" : phase === "reconnecting" ? "orange" : "default"} style={{ marginInlineEnd: 0 }}>
            {relayConnected ? "已连接" : phase === "reconnecting" ? "重连中…" : phase === "connecting" ? "连接中…" : "未连接"}
          </Tag>
          <span style={{ flex: 1 }} />
          <Button size="small" type="link" onClick={onEditServer}>
            更换中继
          </Button>
        </div>

        {notice && (
          <Alert type="warning" showIcon style={{ marginTop: 12 }} message={notice} />
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────── 被控端会话面板 ─────────────────────────── */

function HostingPanel(props: { onDisconnect: () => void }) {
  const session = useRemoteStore((s) => s.session);
  const inputLocked = useRemoteStore((s) => s.inputLocked);
  const allowClipboard = useRemoteStore((s) => s.allowClipboard);
  const allowFileTransfer = useRemoteStore((s) => s.allowFileTransfer);
  const secure = useRemoteStore((s) => s.secure);
  const sasCode = useRemoteStore((s) => s.sasCode);
  const stats = useRemoteStore((s) => s.stats);
  const setAllowClipboard = useRemoteStore((s) => s.setAllowClipboard);
  const setAllowFileTransfer = useRemoteStore((s) => s.setAllowFileTransfer);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const peer = session?.peer;
  const peerLabel = peer?.name || peer?.id || "未知设备";

  if (session?.pending) {
    return (
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "28px", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div
          data-testid="remote-approval-card"
          style={{
            maxWidth: 480,
            width: "100%",
            border: "1px solid var(--ant-color-warning-border, #faad14)",
            borderRadius: 12,
            padding: 24,
            background: "var(--ant-color-warning-bg, #fffbe6)",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", letterSpacing: 2, marginBottom: 6 }}>收到远程控制请求</div>
          <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>{peerLabel}</div>
          <div style={{ fontSize: 13, color: "var(--ant-color-text-secondary)", marginBottom: 16 }}>
            {peer?.id ? `${peer.id} · ` : ""}
            {osLabel(peer?.os || "")} 请求控制本机（对方已通过密码校验）
          </div>
          <Space size={10}>
            <Button danger icon={<CloseOutlined />} onClick={() => remoteLink.rejectSession()}>
              拒绝
            </Button>
            <Button type="primary" icon={<CheckOutlined />} onClick={() => remoteLink.acceptSession()}>
              同意
            </Button>
          </Space>
          <div style={{ marginTop: 12, fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>60 秒内未确认将自动拒绝</div>
        </div>
      </div>
    );
  }

  const started = session?.startedAt ?? now;
  const sec = Math.max(0, Math.floor((now - started) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "28px 28px" }}>
      <div style={{ maxWidth: 720, margin: "0 auto" }}>
        <div
          style={{
            border: "1px solid var(--ant-color-primary-border)",
            borderRadius: 12,
            padding: 24,
            background: "var(--ant-color-primary-bg)",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", letterSpacing: 2, marginBottom: 6 }}>正在被远程控制</div>
          <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 4 }}>{peerLabel}</div>
          <div style={{ fontSize: 13, color: "var(--ant-color-text-secondary)", marginBottom: 10 }}>
            {peer?.id ? `${peer.id} · ` : ""}
            {osLabel(peer?.os || "")} · 已控制 {mm}:{ss}
          </div>
          <div
            data-testid="remote-e2e-badge-host"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 12,
              marginBottom: 14,
              padding: "1px 10px",
              borderRadius: 12,
              color: secure ? "var(--ant-color-success)" : "var(--ant-color-warning)",
              border: "1px solid var(--ant-color-border-secondary)",
              background: "var(--ant-color-bg-container)",
            }}
            title={sasCode ? `两端一致的校验码：${sasCode}` : undefined}
          >
            {secure ? <LockOutlined /> : <SafetyCertificateOutlined />}
            {secure ? `端到端加密 ${sasCode ?? ""}` : "协商加密中…"}
          </div>
          <Space size={10} wrap style={{ justifyContent: "center" }}>
            <Button
              icon={inputLocked ? <LockOutlined /> : <UnlockOutlined />}
              onClick={() => remoteLink.setInputLocked(!inputLocked)}
              aria-label={inputLocked ? "解锁输入" : "锁定输入"}
            >
              {inputLocked ? "解锁输入" : "锁定输入"}
            </Button>
            <Button danger type="primary" icon={<DisconnectOutlined />} onClick={props.onDisconnect}>
              断开连接
            </Button>
          </Space>
          <div style={{ marginTop: 12, fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>
            {inputLocked ? "输入已锁定：对方只能看画面，键鼠事件会被丢弃。" : "对方可以操作本机的鼠标与键盘。切到其他板块不影响被控。"}
          </div>
        </div>

        <div
          style={{
            marginTop: 14,
            border: "1px solid var(--ant-color-border-secondary)",
            borderRadius: 10,
            padding: "12px 16px",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", fontWeight: 600 }}>本次会话授予的权限（可随时开关，立即生效）</div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 13 }}>允许键鼠操作</span>
            <Switch size="small" checked={!inputLocked} onChange={(v) => remoteLink.setInputLocked(!v)} />
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 13 }}>允许读取/写入剪贴板</span>
            <Switch
              size="small"
              checked={allowClipboard}
              onChange={(v) => {
                setAllowClipboard(v);
                remoteLink.syncPermissions();
              }}
            />
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 13 }}>允许浏览与传输本机文件</span>
            <Switch
              size="small"
              checked={allowFileTransfer}
              onChange={(v) => {
                setAllowFileTransfer(v);
                remoteLink.syncPermissions();
              }}
            />
          </div>
        </div>

        <div style={{ marginTop: 14, textAlign: "center", fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>
          已发送 {stats.frames} 帧 · 当前画质 {stats.frameWidth}×{stats.frameHeight} · 约 {stats.kbps} KB/s
        </div>
      </div>
    </div>
  );
}
