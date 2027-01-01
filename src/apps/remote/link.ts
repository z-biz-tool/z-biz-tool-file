/**
 * 远程控制板块的「常驻引擎」—— 单例 WebSocket + 会话状态机 + 截屏循环 + 输入注入。
 *
 * 不依赖 React 组件生命周期：只要 RemoteHost 被挂载（App 根部常驻，切换板块不卸载），
 * 本模块的 socket 与截屏循环就一直活着，被控中切去别的板块也不会断。
 *
 * 与中继（services/remote-relay）的约定：
 *   register {id,password,name,os}      → registered | error
 *   connect  {id,password}              → connect-result{ok,...} | 被控端收 paired
 *   disconnect {reason}                 → 对端收 peer-disconnected
 *   ping                                → pong（中继直接回，不转发）
 *   其余消息 = 对端层，配对后原样转发给对端：frame / input / screen-info / set-display /
 *   quality / clipboard-get / clipboard-data / input-locked / disconnect-request
 */
import { invoke } from "@tauri-apps/api/core";
import { useRemoteStore } from "./remoteStore";
import { normalizeRelayUrl } from "./protocol";
import {
  QUALITY_PRESETS,
  type PeerInfo,
  type RemoteDisplay,
  type RemoteFrame,
  type RemoteInputEvent,
} from "./types";

type FrameListener = (frame: RemoteFrame) => void;

interface CaptureParams {
  maxWidth: number;
  quality: number;
  fps: number;
}

const PING_INTERVAL_MS = 15_000;
const KEEPALIVE_FRAME_MS = 3000;
const BACKPRESSURE_BYTES = 3 * 1024 * 1024;

function nowMs(): number {
  return typeof performance !== "undefined" ? Math.round(performance.now()) : Date.now();
}

function detectOs(): string {
  try {
    const ua = navigator.userAgent || "";
    if (/Windows/i.test(ua)) return "windows";
    if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
    if (/Linux/i.test(ua)) return "linux";
  } catch {
    // ignore
  }
  return "";
}

class RemoteLink {
  private ws: WebSocket | null = null;
  private wsUrl: string | null = null;
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingSentAt = 0;
  private registeredKey: string | null = null;
  private pendingConnect: { id: string; password: string } | null = null;

  // ---- 截屏循环（被控端） ----
  private captureTimer: ReturnType<typeof setTimeout> | null = null;
  private capturing = false;
  private captureDisplayId: number | null = null;
  private captureParams: CaptureParams = {
    maxWidth: QUALITY_PRESETS.smooth.maxWidth,
    quality: QUALITY_PRESETS.smooth.quality,
    fps: QUALITY_PRESETS.smooth.fps,
  };
  private lastFrameB64 = "";
  private lastFrameSentAt = 0;
  private lastCaptureErrorAt = 0;

  // ---- 统计 ----
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private framesSinceTick = 0;
  private bytesSinceTick = 0;
  private inputsSinceTick = 0;

  // ---- 帧分发（控制端 UI 订阅） ----
  private frameListeners = new Set<FrameListener>();
  private latestFrame: RemoteFrame | null = null;

  /** 某次启动内已经成功注册过的参数指纹，避免重复注册 */
  private wantOnline(): boolean {
    const s = useRemoteStore.getState();
    return s.allowControl || !!s.session || !!this.pendingConnect;
  }

  /** 供 UI 读取：最近一帧（新订阅者立刻拿到，不用等下一帧） */
  getLatestFrame(): RemoteFrame | null {
    return this.latestFrame;
  }

  onFrame(cb: FrameListener): () => void {
    this.frameListeners.add(cb);
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  // ---------- 连接管理 ----------

  private state() {
    return useRemoteStore.getState();
  }

  /** 主开关/ID/密码等变化时调用：同步注册状态与连接 */
  syncPresence(): void {
    const s = this.state();
    if (s.allowControl) {
      this.ensureSocket();
      this.sendRegisterIfReady();
    } else if (this.registeredKey) {
      // 关闭「允许被控」：从集合点下线（会话仍可保留，比如正在控制别人）
      this.sendRaw({ type: "unregister" });
      this.registeredKey = null;
      this.maybeCloseSocket();
    }
  }

  private maybeCloseSocket(): void {
    const s = this.state();
    if (!s.allowControl && !s.session && !this.pendingConnect) {
      this.intentionalClose = true;
      this.clearReconnect();
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.wsUrl = null;
      s.setPhase("idle");
      s.setRelayConnected(false);
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private ensureSocket(): void {
    const s = this.state();
    const url = normalizeRelayUrl(s.relayUrl) || normalizeRelayUrl(s.relayUrl);
    if (!url) {
      s.setNotice("中继地址不合法，请检查设置");
      return;
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) && this.wsUrl === url) {
      return;
    }
    if (this.ws) {
      this.intentionalClose = true;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.clearReconnect();
    this.intentionalClose = false;
    this.wsUrl = url;
    s.setPhase(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      s.setPhase("reconnecting");
      s.setNotice(`连接中继失败: ${String(e)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.state().setRelayConnected(true);
      this.state().setPhase("online");
      this.startPing();
      this.sendRegisterIfReady();
      this.flushPendingConnect();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.handleMessage(ev.data);
    };
    ws.onerror = () => {
      // onclose 会跟着来，错误提示在 onclose 里统一给
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      const st = this.state();
      st.setRelayConnected(false);
      this.registeredKey = null;
      if (this.intentionalClose) {
        return;
      }
      // 会话随连接一起没了（中继会在断线时通知对端）
      if (st.session) {
        this.endLocalSession("网络连接已断开");
      }
      if (this.wantOnline()) {
        st.setPhase("reconnecting");
        if (ev.code !== 1000) {
          st.setNotice(this.reconnectAttempt === 0 ? "与中继的连接中断，正在重连…" : null);
        }
        this.scheduleReconnect();
      } else {
        st.setPhase("idle");
      }
    };
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    const delay = Math.min(15_000, 800 * Math.pow(2, Math.min(5, this.reconnectAttempt)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.wantOnline()) this.ensureSocket();
    }, delay);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.pingSentAt = Date.now();
      this.sendRaw({ type: "ping", t: this.pingSentAt });
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendRegisterIfReady(): void {
    const s = this.state();
    if (!s.allowControl) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const key = `${s.deviceId}|${s.password}|${s.name}`;
    if (this.registeredKey === key) return;
    this.registeredKey = key;
    this.sendRaw({
      type: "register",
      id: s.deviceId,
      password: s.password,
      name: s.name,
      os: detectOs(),
    });
  }

  private flushPendingConnect(): void {
    if (!this.pendingConnect) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const { id, password } = this.pendingConnect;
    this.pendingConnect = null;
    this.sendRaw({ type: "connect", id, password });
  }

  // ---------- 对外动作 ----------

  /** 控制端发起连接 */
  connectTo(id: string, password: string): void {
    const s = this.state();
    if (s.session) {
      s.setNotice("已有进行中的会话，请先断开");
      return;
    }
    s.setNotice(null);
    this.pendingConnect = { id: id.trim(), password };
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      this.flushPendingConnect();
    } else {
      this.ensureSocket();
    }
  }

  /** 主动结束当前会话（任一方） */
  endSession(reason: string): void {
    const s = this.state();
    if (!s.session) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: "disconnect", reason });
    }
    this.endLocalSession(reason);
    this.maybeCloseSocket();
  }

  /** 控制端发一个输入事件 */
  sendInput(event: RemoteInputEvent): void {
    if (this.state().session?.role !== "controller") return;
    if (this.sendRaw({ type: "input", event })) {
      this.inputsSinceTick += 1;
    }
  }

  /** 控制端切换正在看的显示器 */
  requestDisplay(displayId: number): void {
    if (this.state().session?.role !== "controller") return;
    this.state().setViewingDisplayId(displayId);
    this.sendRaw({ type: "set-display", displayId });
  }

  /** 控制端切换画质档位（下发到被控端，影响其截屏参数） */
  applyQuality(maxWidth: number, quality: number, fps: number): void {
    this.captureParams = { maxWidth, quality, fps };
    if (this.state().session) {
      this.sendRaw({ type: "quality", maxWidth, quality, fps });
    }
  }

  /** 控制端请求远端剪贴板内容 */
  requestClipboard(): void {
    this.sendRaw({ type: "clipboard-get" });
  }

  /** 被控端切换「锁定输入」并告知对端 */
  setInputLocked(locked: boolean): void {
    this.state().setInputLocked(locked);
    this.sendRaw({ type: "input-locked", locked });
  }

  // ---------- 消息分发 ----------

  private handleMessage(raw: unknown): void {
    if (typeof raw !== "string") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    const s = this.state();
    switch (msg.type) {
      case "registered": {
        this.registeredKey = `${s.deviceId}|${s.password}|${s.name}`;
        s.setNotice(null);
        void this.refreshHostDisplays();
        return;
      }
      case "error": {
        const text = typeof msg.message === "string" ? msg.message : String(msg.code ?? "中继返回错误");
        s.setNotice(text);
        // 注册失败（ID 被占用等）时清掉指纹，下次改配置可重试
        if (msg.code === "ID_TAKEN" || msg.code === "BAD_ID" || msg.code === "BAD_PASSWORD") {
          this.registeredKey = null;
        }
        return;
      }
      case "pong": {
        if (this.pingSentAt) {
          s.setStats({ rttMs: Date.now() - this.pingSentAt });
        }
        return;
      }
      case "connect-result": {
        if (msg.ok === true) {
          const sid = String(msg.sessionId ?? "");
          const peer = (msg.peer ?? {}) as PeerInfo;
          s.setNotice(null);
          s.resetStats();
          s.setSession({ sessionId: sid, role: "controller", peer, startedAt: Date.now() });
          this.startStatsTicker();
          // 下发当前画质档位（等对端 screen-info 回来后再切显示器）
          const q = QUALITY_PRESETS[s.quality];
          this.applyQuality(q.maxWidth, q.quality, q.fps);
        } else {
          s.setNotice(typeof msg.message === "string" ? msg.message : "连接失败");
        }
        return;
      }
      case "paired": {
        const sid = String(msg.sessionId ?? "");
        const peer = (msg.peer ?? {}) as PeerInfo;
        s.resetStats();
        s.setSession({ sessionId: sid, role: "host", peer, startedAt: Date.now() });
        s.setInputLocked(false);
        this.startStatsTicker();
        // 被控端先把自己的显示器清单发过去
        void this.sendScreenInfo();
        // 用本机默认画质档位的参数先开抓（等控制端下发 quality 再覆盖）
        const q = QUALITY_PRESETS[s.quality];
        this.captureParams = { maxWidth: q.maxWidth, quality: q.quality, fps: q.fps };
        this.captureDisplayId = null;
        this.lastFrameB64 = "";
        this.startCaptureLoop();
        return;
      }
      case "peer-disconnected": {
        const reason = typeof msg.reason === "string" && msg.reason ? msg.reason : "对端已断开";
        this.endLocalSession(reason);
        this.maybeCloseSocket();
        return;
      }
      case "disconnected-ack": {
        return;
      }
      // ---------- 以下为对端层消息（任一方向） ----------
      case "frame": {
        if (s.session?.role !== "controller") return;
        const f: RemoteFrame = {
          b64: String(msg.b64 ?? ""),
          width: Number(msg.width ?? 0),
          height: Number(msg.height ?? 0),
          displayId: Number(msg.displayId ?? 0),
          ts: Number(msg.ts ?? 0),
        };
        if (!f.b64) return;
        this.latestFrame = f;
        this.framesSinceTick += 1;
        this.bytesSinceTick += Math.round((f.b64.length * 3) / 4);
        for (const cb of this.frameListeners) cb(f);
        return;
      }
      case "screen-info": {
        if (s.session?.role !== "controller") return;
        const list = Array.isArray(msg.displays) ? (msg.displays as RemoteDisplay[]) : [];
        s.setPeerDisplays(list);
        if (list.length && s.viewingDisplayId == null) {
          const primary = list.find((d) => d.primary) ?? list[0];
          s.setViewingDisplayId(primary.id);
        }
        return;
      }
      case "set-display": {
        if (s.session?.role !== "host") return;
        const id = Number(msg.displayId);
        if (Number.isFinite(id)) {
          this.captureDisplayId = id;
          this.lastFrameB64 = "";
        }
        return;
      }
      case "quality": {
        if (s.session?.role !== "host") return;
        this.captureParams = {
          maxWidth: Math.max(0, Math.min(4096, Number(msg.maxWidth) || 0)),
          quality: Math.max(10, Math.min(100, Number(msg.quality) || 60)),
          fps: Math.max(1, Math.min(30, Number(msg.fps) || 8)),
        };
        return;
      }
      case "input": {
        if (s.session?.role !== "host") return;
        if (s.inputLocked) return;
        const event = msg.event as RemoteInputEvent | undefined;
        if (!event) return;
        this.inputsSinceTick += 1;
        invoke("remote_input", { event }).catch(() => {
          // 单条注入失败（窗口失焦、权限）不弹窗刷屏；计数照记
        });
        return;
      }
      case "clipboard-get": {
        if (s.session?.role !== "host") return;
        invoke<string>("remote_clipboard_get")
          .then((text) => this.sendRaw({ type: "clipboard-data", text }))
          .catch(() => this.sendRaw({ type: "clipboard-data", text: "" }));
        return;
      }
      case "clipboard-data": {
        if (s.session?.role !== "controller") return;
        const text = typeof msg.text === "string" ? msg.text : "";
        if (!text) {
          s.setNotice("远端剪贴板为空");
          return;
        }
        invoke("remote_clipboard_set", { text })
          .then(() => s.setNotice("已把远端剪贴板内容复制到本机"))
          .catch((e) => s.setNotice(`写本机剪贴板失败: ${String(e)}`));
        return;
      }
      case "input-locked": {
        if (s.session?.role !== "controller") return;
        s.setNotice(msg.locked === true ? "对方已锁定输入（只能观看画面）" : null);
        return;
      }
      default:
        return;
    }
  }

  // ---------- 会话收尾 ----------

  private endLocalSession(reason: string): void {
    const s = this.state();
    this.stopCaptureLoop();
    this.stopStatsTicker();
    this.latestFrame = null;
    const had = s.session;
    s.setSession(null);
    s.resetStats();
    if (had) s.setNotice(reason);
  }

  private sendRaw(obj: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  // ---------- 被控端：显示器 & 截屏循环 ----------

  private async refreshHostDisplays(): Promise<void> {
    try {
      const list = await invoke<RemoteDisplay[]>("remote_display_list");
      this.state().setHostDisplays(list);
    } catch {
      // 无显示器枚举权限时保持旧列表
    }
  }

  private async sendScreenInfo(): Promise<void> {
    try {
      const list = await invoke<RemoteDisplay[]>("remote_display_list");
      this.state().setHostDisplays(list);
      this.sendRaw({ type: "screen-info", displays: list });
    } catch (e) {
      this.sendRaw({ type: "screen-info", displays: [] });
      this.state().setNotice(`枚举显示器失败: ${String(e)}`);
    }
  }

  private startCaptureLoop(): void {
    this.stopCaptureLoop();
    this.capturing = true;
    this.lastFrameB64 = "";
    this.lastFrameSentAt = 0;
    this.scheduleCapture(0);
  }

  private stopCaptureLoop(): void {
    this.capturing = false;
    if (this.captureTimer) {
      clearTimeout(this.captureTimer);
      this.captureTimer = null;
    }
  }

  private scheduleCapture(delayMs: number): void {
    if (!this.capturing) return;
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null;
      void this.captureTick();
    }, Math.max(0, delayMs));
  }

  private async captureTick(): Promise<void> {
    if (!this.capturing) return;
    const started = nowMs();
    const s = this.state();
    if (s.session?.role !== "host") {
      this.stopCaptureLoop();
      return;
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // 连接没了：等 peer-disconnected / onclose 收尾
      this.scheduleCapture(400);
      return;
    }
    // 背压：发送队列积压时跳过本帧（宁可掉帧也不要越积越多）
    if (ws.bufferedAmount > BACKPRESSURE_BYTES) {
      this.scheduleCapture(this.frameIntervalMs());
      return;
    }
    const params = this.captureParams;
    try {
      const frame = await invoke<RemoteFrame>("remote_capture_frame", {
        displayId: this.captureDisplayId,
        quality: params.quality,
        maxWidth: params.maxWidth,
      });
      if (!this.capturing) return;
      const now = Date.now();
      const changed = frame.b64 !== this.lastFrameB64;
      if (changed || now - this.lastFrameSentAt >= KEEPALIVE_FRAME_MS) {
        this.lastFrameB64 = frame.b64;
        this.lastFrameSentAt = now;
        if (this.sendRaw({ type: "frame", ...frame })) {
          this.framesSinceTick += 1;
          this.bytesSinceTick += Math.round((frame.b64.length * 3) / 4);
        }
      }
    } catch (e) {
      // 抓屏偶发失败（锁屏/切用户）：每 5 秒最多提示一次，不刷屏
      if (Date.now() - this.lastCaptureErrorAt > 5000) {
        this.lastCaptureErrorAt = Date.now();
        console.warn("remote capture failed", e);
      }
    } finally {
      if (this.capturing) {
        const elapsed = nowMs() - started;
        this.scheduleCapture(this.frameIntervalMs() - elapsed);
      }
    }
  }

  private frameIntervalMs(): number {
    return Math.max(33, Math.floor(1000 / Math.max(1, this.captureParams.fps)));
  }

  // ---------- 统计 ----------

  private startStatsTicker(): void {
    this.stopStatsTicker();
    this.framesSinceTick = 0;
    this.bytesSinceTick = 0;
    this.inputsSinceTick = 0;
    this.statsTimer = setInterval(() => {
      const s = this.state();
      if (!s.session) return;
      const fpsSmooth = Math.round(this.framesSinceTick);
      const kbps = Math.round(this.bytesSinceTick / 1024);
      const inputs = this.inputsSinceTick;
      this.framesSinceTick = 0;
      this.bytesSinceTick = 0;
      this.inputsSinceTick = 0;
      const cur = s.stats;
      s.setStats({
        fps: fpsSmooth,
        kbps,
        inputs: cur.inputs + inputs,
        frameWidth: this.latestFrame?.width ?? cur.frameWidth,
        frameHeight: this.latestFrame?.height ?? cur.frameHeight,
      });
    }, 1000);
  }

  private stopStatsTicker(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }
}

export const remoteLink = new RemoteLink();

// 主开关 / 中继地址 / ID / 密码 / 名称 变化 → 同步集合点注册状态
useRemoteStore.subscribe((s, prev) => {
  if (
    s.allowControl !== prev.allowControl ||
    s.relayUrl !== prev.relayUrl ||
    s.deviceId !== prev.deviceId ||
    s.password !== prev.password ||
    s.name !== prev.name
  ) {
    remoteLink.syncPresence();
  }
});
