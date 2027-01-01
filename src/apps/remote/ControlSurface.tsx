/**
 * 控制端画面与输入：把对端发来的 JPEG 帧画到 canvas，并把本机的鼠标/键盘/滚轮
 * 换算成 0~1 比例坐标 + 物理键位（KeyboardEvent.code）回传。
 *
 * 坐标只用比例：分辨率缩放、多屏原点、DPI 差异全由宿主 Rust 按自己的显示器换算，
 * 中继和画质档位怎么变都不影响落点。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Segmented, Select, Tooltip } from "antd";
import {
  CopyOutlined,
  DisconnectOutlined,
  FolderOpenOutlined,
  LockOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  SafetyCertificateOutlined,
  ScissorOutlined,
} from "@ant-design/icons";
import { readText as clipboardReadText } from "@tauri-apps/plugin-clipboard-manager";
import { remoteLink } from "./link";
import { useRemoteStore } from "./remoteStore";
import { QUALITY_ORDER, QUALITY_PRESETS, type RemoteFrame, type QualityPreset } from "./types";
import { formatDuration, formatRate, osLabel, wheelDeltaToNotches } from "./protocol";
import FileTransferPanel from "./FileTransferPanel";

export default function ControlSurface() {
  const session = useRemoteStore((s) => s.session);
  const stats = useRemoteStore((s) => s.stats);
  const quality = useRemoteStore((s) => s.quality);
  const peerDisplays = useRemoteStore((s) => s.peerDisplays);
  const viewingDisplayId = useRemoteStore((s) => s.viewingDisplayId);
  const notice = useRemoteStore((s) => s.notice);
  const secure = useRemoteStore((s) => s.secure);
  const sasCode = useRemoteStore((s) => s.sasCode);
  const peerPermissions = useRemoteStore((s) => s.peerPermissions);
  const setQuality = useRemoteStore((s) => s.setQuality);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [paused, setPaused] = useState(false);
  const [fsOpen, setFsOpen] = useState(false);
  const sessionPending = session?.pending === true;
  const canInput = !sessionPending && peerPermissions.input;
  const [kbFocus, setKbFocus] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const pausedRef = useRef(false);
  pausedRef.current = paused;
  const pressedRef = useRef<Set<string>>(new Set());
  const lastMoveRef = useRef<{ t: number; x: number; y: number }>({ t: 0, x: 0, y: 0 });
  const moveRafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);

  const startedAt = session?.startedAt ?? Date.now();

  // 订阅帧：base64 → ImageBitmap → canvas
  useEffect(() => {
    setHasFrame(remoteLink.getLatestFrame() !== null);
    let alive = true;
    let busy = false;
    let queued: RemoteFrame | null = null;
    const draw = async (frame: RemoteFrame) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      busy = true;
      try {
        const bin = atobBytes(frame.b64);
        const bmp = await createImageBitmap(new Blob([bin], { type: "image/jpeg" }));
        if (!alive) {
          bmp.close();
          return;
        }
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        canvas.getContext("2d", { alpha: false })?.drawImage(bmp, 0, 0);
        bmp.close();
        setHasFrame(true);
      } catch {
        // 单帧解码失败忽略
      } finally {
        busy = false;
        if (queued) {
          const next = queued;
          queued = null;
          void draw(next);
        }
      }
    };
    const off = remoteLink.onFrame((frame) => {
      if (pausedRef.current) return;
      if (busy) {
        queued = frame; // 只保留最新一帧，慢就丢中间帧
        return;
      }
      void draw(frame);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  // 会话计时
  useEffect(() => {
    const t = setInterval(() => setElapsed(Date.now() - startedAt), 1000);
    return () => clearInterval(t);
  }, [startedAt]);

  // 切屏后画布先清空等新帧
  useEffect(() => {
    setHasFrame(remoteLink.getLatestFrame() !== null);
  }, [viewingDisplayId]);

  const ratioOf = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (clientY - r.top) / r.height)),
    };
  }, []);

  const displayId = viewingDisplayId ?? undefined;

  const flushMove = useCallback(() => {
    moveRafRef.current = null;
    const p = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!p) return;
    remoteLink.sendInput({ kind: "mouseMove", x: p.x, y: p.y, displayId });
  }, [displayId]);

  const sendMove = useCallback(
    (clientX: number, clientY: number, force = false) => {
      const pos = ratioOf(clientX, clientY);
      if (!pos) return;
      const now = performance.now();
      const last = lastMoveRef.current;
      // 节流：同一帧内最多一次；位移 < 1px 的微动直接并掉
      if (!force && now - last.t < 14 && Math.abs(pos.x - last.x) < 0.001 && Math.abs(pos.y - last.y) < 0.001) {
        return;
      }
      lastMoveRef.current = { t: now, x: pos.x, y: pos.y };
      pendingMoveRef.current = pos;
      if (moveRafRef.current == null) {
        moveRafRef.current = requestAnimationFrame(flushMove);
      }
    },
    [ratioOf, flushMove],
  );

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse" || !canInput) return;
    e.preventDefault();
    (e.target as HTMLElement).focus?.();
    try {
      // 合成 PointerEvent 的 pointerId 是任意数字，真实指针不归浏览器管时 capture 会抛
      // NotFoundError —— 不能让它打断后面的按下事件发送（右键曾因此丢了 down）
      (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const pos = ratioOf(e.clientX, e.clientY);
    if (!pos) return;
    remoteLink.sendInput({ kind: "mouseMove", x: pos.x, y: pos.y, displayId });
    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    remoteLink.sendInput({ kind: "mouseButton", button, down: true, x: pos.x, y: pos.y, displayId });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse" || !canInput) return;
    const pos = ratioOf(e.clientX, e.clientY);
    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    if (pos) remoteLink.sendInput({ kind: "mouseButton", button, down: false, x: pos.x, y: pos.y, displayId });
    try {
      (e.currentTarget as HTMLCanvasElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse" || !canInput) return;
    sendMove(e.clientX, e.clientY, e.buttons !== 0);
  };

  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (!canInput) return;
    const pos = ratioOf(e.clientX, e.clientY);
    if (!pos) return;
    const n = wheelDeltaToNotches(e.deltaX, e.deltaY);
    if (n.dx === 0 && n.dy === 0) return;
    remoteLink.sendInput({ kind: "wheel", deltaX: n.dx * 120, deltaY: n.dy * 120, x: pos.x, y: pos.y, displayId });
  };

  // 键盘：聚焦画布后接管
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (!e.code) return;
    e.preventDefault();
    e.stopPropagation();
    if (!canInput) return;
    pressedRef.current.add(e.code);
    remoteLink.sendInput({ kind: "key", code: e.code, key: e.key, down: true });
  };

  const onKeyUp = (e: React.KeyboardEvent) => {
    if (!e.code) return;
    e.preventDefault();
    e.stopPropagation();
    pressedRef.current.delete(e.code);
    if (!canInput) return;
    remoteLink.sendInput({ kind: "key", code: e.code, key: e.key, down: false });
  };

  // 失焦时把所有按下的键松开，避免远端修饰键卡住
  const onBlur = () => {
    setKbFocus(false);
    for (const code of pressedRef.current) {
      remoteLink.sendInput({ kind: "key", code, key: "", down: false });
    }
    pressedRef.current.clear();
  };

  const pasteToRemote = async () => {
    try {
      const text = await clipboardReadText();
      if (text) remoteLink.sendInput({ kind: "text", text });
    } catch {
      // 剪贴板不可用（非 Tauri 环境或权限被拒）——忽略
    }
  };

  const peer = session?.peer;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      {/* 控制工具条 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "6px 12px",
          borderBottom: "1px solid var(--ant-color-border-secondary)",
          flexWrap: "wrap",
        }}
      >
        <Button danger size="small" icon={<DisconnectOutlined />} onClick={() => remoteLink.endSession("已断开控制")}>
          断开
        </Button>
        <Tooltip title={paused ? "继续刷新画面" : "暂停画面（仍保持连接）"}>
          <Button
            size="small"
            icon={paused ? <PlayCircleOutlined /> : <PauseOutlined />}
            aria-label={paused ? "继续画面" : "暂停画面"}
            onClick={() => {
              const next = !paused;
              setPaused(next);
              remoteLink.setPeerPaused(next);
            }}
          />
        </Tooltip>
        {peerDisplays.length > 1 && (
          <Select
            size="small"
            style={{ width: 150 }}
            value={viewingDisplayId ?? undefined}
            onChange={(id: number) => remoteLink.requestDisplay(id)}
            options={peerDisplays.map((d, i) => ({
              value: d.id,
              label: `显示器 ${i + 1}${d.primary ? "（主）" : ""} ${d.width}×${d.height}`,
            }))}
          />
        )}
        <Segmented
          size="small"
          value={quality}
          onChange={(v) => {
            const q = v as QualityPreset;
            setQuality(q);
            const c = QUALITY_PRESETS[q];
            remoteLink.applyQuality(c.maxWidth, c.quality, c.fps);
          }}
          options={QUALITY_ORDER.map((k) => ({ value: k, label: QUALITY_PRESETS[k].label }))}
        />
        <Tooltip title="把本机剪贴板文字粘贴到远端（当前光标处）">
          <Button size="small" icon={<ScissorOutlined />} disabled={!canInput} onClick={pasteToRemote}>
            粘贴到远端
          </Button>
        </Tooltip>
        <Tooltip title="复制远端剪贴板内容到本机">
          <Button
            size="small"
            icon={<CopyOutlined />}
            disabled={sessionPending || !peerPermissions.clipboard}
            onClick={() => remoteLink.requestClipboard()}
          >
            取远端剪贴板
          </Button>
        </Tooltip>
        <Tooltip title={peerPermissions.fileTransfer ? "浏览/上传/下载远端文件" : "对方已关闭文件传输"}>
          <Button
            size="small"
            type={fsOpen ? "primary" : "default"}
            icon={<FolderOpenOutlined />}
            disabled={sessionPending || !peerPermissions.fileTransfer}
            onClick={() => setFsOpen((v) => !v)}
          >
            文件传输
          </Button>
        </Tooltip>
        <Tooltip title={sasCode ? `两端一致的校验码：${sasCode}（与对方屏幕上一致即无中间人）` : "配对后自动协商端到端加密"}>
          <span
            data-testid="remote-e2e-badge"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 12,
              padding: "0 8px",
              lineHeight: "22px",
              borderRadius: 4,
              color: secure ? "var(--ant-color-success)" : "var(--ant-color-warning)",
              border: "1px solid var(--ant-color-border-secondary)",
              whiteSpace: "nowrap",
            }}
          >
            {secure ? <LockOutlined /> : <SafetyCertificateOutlined />}
            {secure ? `端到端加密 ${sasCode ?? ""}` : "协商加密中…"}
          </span>
        </Tooltip>
        <Tooltip title={kbFocus ? "键盘已接入画面（点击窗口其它处可释放）" : "点击画面以捕获键盘"}>
          <span
            style={{
              fontSize: 12,
              padding: "0 8px",
              lineHeight: "22px",
              borderRadius: 4,
              color: kbFocus ? "var(--ant-color-success)" : "var(--ant-color-text-tertiary)",
              border: "1px solid var(--ant-color-border-secondary)",
            }}
          >
            {kbFocus ? "键盘已接入" : "键盘未接入 · 点击画面"}
          </span>
        </Tooltip>
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: "var(--ant-color-text-secondary)" }}>
          {peer ? `${peer.name || peer.id} · ${osLabel(peer.os)}` : "已连接"} · {formatDuration(elapsed)} · {stats.fps} fps ·{" "}
          {formatRate(stats.kbps)}
          {stats.frameWidth ? ` · ${stats.frameWidth}×${stats.frameHeight}` : ""}
          {stats.rttMs != null ? ` · ${stats.rttMs}ms` : ""}
        </span>
      </div>

      {notice && (
        <div
          style={{
            padding: "4px 12px",
            fontSize: 12,
            color: "var(--ant-color-warning)",
            borderBottom: "1px solid var(--ant-color-border-secondary)",
          }}
        >
          {notice}
        </div>
      )}

      {/* 画面区 + 文件传输侧栏 */}
      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <div
          ref={wrapRef}
          tabIndex={0}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onFocus={() => setKbFocus(true)}
          onBlur={onBlur}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            position: "relative",
            background: "#0b0b0c",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            outline: "none",
            overflow: "hidden",
            cursor: hasFrame ? "default" : "wait",
          }}
        >
          <canvas
            ref={canvasRef}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerMove={onPointerMove}
            onContextMenu={(e) => e.preventDefault()}
            onWheel={onWheel}
            tabIndex={-1}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              width: "auto",
              height: "auto",
              display: hasFrame ? "block" : "none",
              touchAction: "none",
            }}
          />
          {!hasFrame && !sessionPending && (
            <div style={{ color: "#9aa0a6", fontSize: 13 }}>等待远端画面…（若长时间无画面，请确认对方已开启「允许被控」且网络畅通）</div>
          )}
          {paused && hasFrame && (
            <div
              style={{
                position: "absolute",
                left: "50%",
                top: 12,
                transform: "translateX(-50%)",
                background: "rgba(0,0,0,0.65)",
                color: "#fff",
                fontSize: 12,
                padding: "2px 10px",
                borderRadius: 10,
              }}
            >
              画面已暂停（连接保持中）
            </div>
          )}
          {stats.inputs > 0 && (
            <div style={{ position: "absolute", right: 8, bottom: 6, fontSize: 11, color: "rgba(255,255,255,0.45)" }}>
              输入事件 {stats.inputs}
            </div>
          )}
          {sessionPending && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: "rgba(0,0,0,0.72)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 12,
                color: "#fff",
                fontSize: 13,
              }}
            >
              <SafetyCertificateOutlined style={{ fontSize: 28 }} />
              <div>等待对方在本机点击「同意」…</div>
              <div style={{ fontSize: 12, color: "rgba(255,255,255,0.65)" }}>
                对方：{session?.peer.name || session?.peer.id || "未知设备"}
              </div>
              <Button size="small" danger onClick={() => remoteLink.endSession("已取消连接")}>
                取消
              </Button>
            </div>
          )}
          {!sessionPending && !peerPermissions.input && (
            <div
              style={{
                position: "absolute",
                left: "50%",
                bottom: 12,
                transform: "translateX(-50%)",
                background: "rgba(0,0,0,0.72)",
                color: "#fff",
                fontSize: 12,
                padding: "3px 12px",
                borderRadius: 12,
              }}
            >
              对方已关闭键鼠输入（只能观看画面）
            </div>
          )}
        </div>
        {fsOpen && <FileTransferPanel onClose={() => setFsOpen(false)} />}
      </div>
    </div>
  );
}

/** base64 → ArrayBuffer（避免 Uint8Array<ArrayBufferLike> 的 Blob 泛型不兼容） */
function atobBytes(b64: string): ArrayBuffer {
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) view[i] = raw.charCodeAt(i);
  return buf;
}
