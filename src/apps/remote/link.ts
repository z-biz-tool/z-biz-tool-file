/**
 * 远程控制板块的「常驻引擎」—— 单例 WebSocket + 会话状态机 + 截屏循环 + 输入注入
 * + 端到端加密 + 文件传输 + 权限/同意握手。
 *
 * 不依赖 React 组件生命周期：只要 RemoteHost 被挂载（App 根部常驻，切换板块不卸载），
 * 本模块的 socket 与截屏循环就一直活着，被控中切去别的板块也不会断。
 *
 * 与中继（services/remote-relay）的约定：
 *   register {id,password,name,os}      → registered | error
 *   connect  {id,password}              → connect-result{ok,...} | 被控端收 paired
 *   disconnect {reason}                 → 对端收 peer-disconnected
 *   ping                                → pong（中继直接回，不转发）
 *   其余消息 = 对端层，配对后原样转发给对端。配对成功后先交换 e2e-hello 协商会话密钥，
 *   此后对端层消息一律包成 {type:"enc", iv, ct}（AES-256-GCM）—— 中继只看得到密文。
 *   对端层明文语义消息：session-accepted / session-rejected / permissions / frame /
 *   screen-info / set-display / quality / input / clipboard-get / clipboard-data /
 *   input-locked / set-pause / fs-*（文件传输）。
 */
import { invoke } from "@tauri-apps/api/core";
import { useRemoteStore } from "./remoteStore";
import { FS_CHUNK_BYTES, joinRemotePath, normalizeRelayUrl } from "./protocol";
import { createKeyPair, decryptJson, deriveSession, encryptJson, type E2EKeyPair } from "./e2e";
import {
  QUALITY_PRESETS,
  type HostPermissions,
  type PeerInfo,
  type RemoteDisplay,
  type RemoteFrame,
  type RemoteFsChunk,
  type RemoteFsListing,
  type RemoteFsRoot,
  type RemoteFsStat,
  type RemoteInputEvent,
} from "./types";

type FrameListener = (frame: RemoteFrame) => void;

interface CaptureParams {
  maxWidth: number;
  quality: number;
  fps: number;
}

interface PendingReq {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DownloadState {
  localPath: string;
  total: number;
  received: number;
  onProgress?: (done: number, total: number) => void;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HostDownload {
  path: string;
  offset: number;
  sentEof: boolean;
}

interface HostUpload {
  path: string;
}

const PING_INTERVAL_MS = 15_000;
const KEEPALIVE_FRAME_MS = 3000;
const BACKPRESSURE_BYTES = 3 * 1024 * 1024;
const E2E_HELLO_TIMEOUT_MS = 4000;
const APPROVAL_TIMEOUT_MS = 60_000;
const FS_REQ_TIMEOUT_MS = 20_000;
const FS_XFER_TIMEOUT_MS = 30_000;

function normalizePermissions(raw: unknown): HostPermissions {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<HostPermissions>;
  return {
    input: r.input !== false,
    clipboard: r.clipboard !== false,
    fileTransfer: r.fileTransfer !== false,
  };
}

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

  // ---- 入站消息串行队列：解密是异步的，必须保序（键鼠按下/抬起乱序会卡键） ----
  private inQueue: Promise<void> = Promise.resolve();
  // ---- 出站加密串行队列：同样保序 ----
  private outQueue: Promise<void> = Promise.resolve();

  // ---- E2E 协商状态 ----
  private e2eKeyPair: E2EKeyPair | null = null;
  private e2eKeyReady: Promise<void> = Promise.resolve();
  private e2ePeerPub: string | null = null;
  private e2eKey: CryptoKey | null = null;
  private e2eFallback = false;
  private e2eTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingOut: Record<string, unknown>[] = [];

  // ---- 被控端确认 ----
  private approvalTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- 截屏循环（被控端） ----
  private captureTimer: ReturnType<typeof setTimeout> | null = null;
  private capturing = false;
  private capturePaused = false;
  private captureDisplayId: number | null = null;
  private captureParams: CaptureParams = {
    maxWidth: QUALITY_PRESETS.smooth.maxWidth,
    quality: QUALITY_PRESETS.smooth.quality,
    fps: QUALITY_PRESETS.smooth.fps,
  };
  private lastFrameB64 = "";
  private lastFrameSentAt = 0;
  private lastCaptureErrorAt = 0;

  // ---- 文件传输 ----
  private reqSeq = 0;
  private reqs = new Map<string, PendingReq>();
  private uploadWaiters = new Map<string, PendingReq>();
  private downloads = new Map<string, DownloadState>();
  private hostDownloads = new Map<string, HostDownload>();
  private hostUploads = new Map<string, HostUpload>();

  // ---- 统计 ----
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private framesSinceTick = 0;
  private bytesSinceTick = 0;
  private inputsSinceTick = 0;

  // ---- 帧分发（控制端 UI 订阅） ----
  private frameListeners = new Set<FrameListener>();
  private latestFrame: RemoteFrame | null = null;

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

  private wantOnline(): boolean {
    const s = this.state();
    return s.allowControl || !!s.session || !!this.pendingConnect;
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
    const url = normalizeRelayUrl(s.relayUrl);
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
      const data = ev.data;
      this.inQueue = this.inQueue.then(() => this.handleMessage(data)).catch(() => {});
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

  /** 被控端：同意控制端发来的连接请求（未开启「连接前确认」时也会自动调用一次） */
  acceptSession(): void {
    const s = this.state();
    const session = s.session;
    if (!session || session.role !== "host" || this.capturing) return;
    this.clearApprovalTimer();
    if (session.pending) s.patchSession({ pending: false });
    this.sendPeer({ type: "session-accepted", permissions: this.hostPermissions() });
    this.capturePaused = false;
    this.lastFrameB64 = "";
    void this.sendScreenInfo();
    this.startCaptureLoop();
  }

  /** 被控端：拒绝连接请求 */
  rejectSession(controllerReason = "对方拒绝了连接请求"): void {
    const s = this.state();
    const session = s.session;
    if (!session || session.role !== "host") return;
    this.clearApprovalTimer();
    const wasPending = session.pending === true;
    if (wasPending) {
      this.sendPeer({ type: "session-rejected", reason: controllerReason });
    }
    // 等加密队列把 session-rejected 真正发出去，再让中继拆会话（否则 disconnect 会抢跑把拒绝原因冲掉）
    this.outQueue
      .then(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.sendRaw({ type: "disconnect", reason: "已拒绝连接" });
        }
        this.endLocalSession(wasPending ? "已拒绝对方的连接请求" : "已结束远程会话");
        this.maybeCloseSocket();
      })
      .catch(() => {});
  }

  /** 控制端发一个输入事件（等待同意 / 对方关闭输入权限时丢弃） */
  sendInput(event: RemoteInputEvent): void {
    const s = this.state();
    const session = s.session;
    if (session?.role !== "controller" || session.pending) return;
    if (!s.peerPermissions.input) return;
    this.sendPeer({ type: "input", event });
    this.inputsSinceTick += 1;
  }

  /** 控制端切换正在看的显示器 */
  requestDisplay(displayId: number): void {
    const session = this.state().session;
    if (session?.role !== "controller" || session.pending) return;
    this.state().setViewingDisplayId(displayId);
    this.sendPeer({ type: "set-display", displayId });
  }

  /** 控制端切换画质档位（下发到被控端，影响其截屏参数） */
  applyQuality(maxWidth: number, quality: number, fps: number): void {
    this.captureParams = { maxWidth, quality, fps };
    if (this.state().session) {
      this.sendPeer({ type: "quality", maxWidth, quality, fps });
    }
  }

  /** 控制端暂停/恢复画面刷新（仍保持连接，被控端停止抓屏） */
  setPeerPaused(paused: boolean): void {
    const session = this.state().session;
    if (session?.role !== "controller" || session.pending) return;
    this.sendPeer({ type: "set-pause", paused });
  }

  /** 控制端请求远端剪贴板内容 */
  requestClipboard(): void {
    const s = this.state();
    const session = s.session;
    if (session?.role !== "controller" || session.pending) return;
    if (!s.peerPermissions.clipboard) {
      s.setNotice("对方已关闭剪贴板共享");
      return;
    }
    this.sendPeer({ type: "clipboard-get" });
  }

  /** 被控端切换「锁定输入」并告知对端 */
  setInputLocked(locked: boolean): void {
    this.state().setInputLocked(locked);
    this.syncPermissions();
    const session = this.state().session;
    if (session?.role === "host" && !session.pending) {
      this.sendPeer({ type: "input-locked", locked });
    }
  }

  /** 被控端把当前权限（输入/剪贴板/文件传输）广播给控制端 */
  syncPermissions(): void {
    const s = this.state();
    if (s.session?.role === "host" && !s.session.pending) {
      this.sendPeer({ type: "permissions", permissions: this.hostPermissions() });
    }
  }

  private hostPermissions(): HostPermissions {
    const s = this.state();
    return { input: !s.inputLocked, clipboard: s.allowClipboard, fileTransfer: s.allowFileTransfer };
  }

  // ---------- 文件传输（控制端 API） ----------

  async fsRoots(): Promise<RemoteFsRoot[]> {
    this.assertControllerFs();
    const msg = await this.request({ type: "fs-roots-req" });
    return Array.isArray(msg.roots) ? (msg.roots as RemoteFsRoot[]) : [];
  }

  async fsList(path: string): Promise<RemoteFsListing> {
    this.assertControllerFs();
    const msg = await this.request({ type: "fs-list-req", path });
    const listing = msg.listing as RemoteFsListing | undefined;
    if (!listing || !Array.isArray(listing.entries)) throw new Error("远端目录列表格式不正确");
    return listing;
  }

  async fsMkdir(path: string): Promise<void> {
    this.assertControllerFs();
    await this.request({ type: "fs-mkdir-req", path });
  }

  async fsDownload(remotePath: string, localPath: string, onProgress?: (done: number, total: number) => void): Promise<void> {
    this.assertControllerFs();
    const reqId = this.nextReqId();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failDownload(reqId, "下载超时（远端无响应）"), FS_REQ_TIMEOUT_MS);
      this.downloads.set(reqId, { localPath, total: 0, received: 0, onProgress, resolve, reject, timer });
      this.sendPeer({ type: "fs-download-start", reqId, path: remotePath });
    });
  }

  async fsUpload(localPath: string, remoteDir: string, onProgress?: (done: number, total: number) => void): Promise<{ path: string; size: number }> {
    this.assertControllerFs();
    const stat = await invoke<RemoteFsStat>("remote_fs_stat", { path: localPath });
    if (stat.isDir) throw new Error("暂不支持上传文件夹");
    const reqId = this.nextReqId();
    const total = stat.size;
    try {
      const readyP = this.waitUpload(reqId);
      this.sendPeer({ type: "fs-upload-start", reqId, dir: remoteDir, name: stat.name, size: total });
      const ready = await readyP;
      if (ready.ok === false) {
        throw new Error(typeof ready.error === "string" && ready.error ? ready.error : "远端拒绝接收");
      }
      const remotePath = String(ready.path ?? joinRemotePath(remoteDir, stat.name));
      let offset = 0;
      onProgress?.(0, total);
      for (;;) {
        const chunk = await invoke<RemoteFsChunk>("remote_fs_read_chunk", { path: localPath, offset, maxBytes: FS_CHUNK_BYTES });
        const wait = this.waitUpload(reqId);
        this.sendPeer({ type: "fs-upload-chunk", reqId, offset: chunk.offset, data: chunk.data, eof: chunk.eof });
        const reply = await wait;
        if (reply.ok === false) {
          throw new Error(typeof reply.error === "string" && reply.error ? reply.error : "远端写入失败");
        }
        offset = Number(reply.offset ?? chunk.offset + chunk.bytes);
        onProgress?.(Math.min(offset, total || offset), total);
        if (reply.type === "fs-upload-done") {
          return { path: String(reply.path ?? remotePath), size: Number(reply.size ?? offset) };
        }
        if (chunk.eof) return { path: remotePath, size: offset };
      }
    } catch (e) {
      const w = this.uploadWaiters.get(reqId);
      if (w) {
        this.uploadWaiters.delete(reqId);
        clearTimeout(w.timer);
      }
      this.sendPeer({ type: "fs-cancel", reqId });
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  private assertControllerFs(): void {
    const s = this.state();
    if (s.session?.role !== "controller" || s.session.pending) throw new Error("当前不是已建立的控制端会话");
    if (!s.peerPermissions.fileTransfer) throw new Error("对方未开启文件传输");
  }

  private nextReqId(): string {
    this.reqSeq += 1;
    return `r${this.reqSeq.toString(36)}-${Date.now().toString(36)}`;
  }

  private request<T extends Record<string, unknown> = Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs = FS_REQ_TIMEOUT_MS,
  ): Promise<T> {
    const reqId = this.nextReqId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.reqs.delete(reqId);
        reject(new Error("远端响应超时"));
      }, timeoutMs);
      this.reqs.set(reqId, { resolve: (msg) => resolve(msg as T), reject, timer });
      this.sendPeer({ ...payload, reqId });
    });
  }

  private waitUpload(reqId: string, timeoutMs = FS_XFER_TIMEOUT_MS): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.uploadWaiters.delete(reqId);
        reject(new Error("远端传输超时"));
      }, timeoutMs);
      this.uploadWaiters.set(reqId, { resolve, reject, timer });
    });
  }

  private settleReq(msg: Record<string, unknown>): void {
    const reqId = String(msg.reqId ?? "");
    const p = this.reqs.get(reqId);
    if (!p) return;
    this.reqs.delete(reqId);
    clearTimeout(p.timer);
    if (msg.ok === false) p.reject(new Error(typeof msg.error === "string" && msg.error ? msg.error : "远端操作失败"));
    else p.resolve(msg);
  }

  private wakeUploadWaiter(msg: Record<string, unknown>): void {
    const reqId = String(msg.reqId ?? "");
    if (!reqId) return;
    const w = this.uploadWaiters.get(reqId);
    if (!w) return;
    this.uploadWaiters.delete(reqId);
    clearTimeout(w.timer);
    w.resolve(msg.type === "fs-upload-error" ? { ...msg, ok: false } : msg);
  }

  private refreshDownloadTimer(reqId: string): void {
    const dl = this.downloads.get(reqId);
    if (!dl) return;
    clearTimeout(dl.timer);
    dl.timer = setTimeout(() => this.failDownload(reqId, "下载超时（远端无响应）"), FS_REQ_TIMEOUT_MS);
  }

  private failDownload(reqId: string, reason: string): void {
    this.sendPeer({ type: "fs-cancel", reqId });
    const dl = this.downloads.get(reqId);
    if (!dl) return;
    clearTimeout(dl.timer);
    this.downloads.delete(reqId);
    dl.reject(new Error(reason));
  }

  private async pumpHostDownload(reqId: string): Promise<void> {
    const st = this.hostDownloads.get(reqId);
    if (!st || st.sentEof) return;
    const session = this.state().session;
    if (session?.role !== "host" || session.pending) {
      this.hostDownloads.delete(reqId);
      return;
    }
    try {
      const chunk = await invoke<RemoteFsChunk>("remote_fs_read_chunk", {
        path: st.path,
        offset: st.offset,
        maxBytes: FS_CHUNK_BYTES,
      });
      if (!this.hostDownloads.has(reqId)) return;
      st.offset = chunk.offset + chunk.bytes;
      st.sentEof = chunk.eof;
      this.sendPeer({ type: "fs-download-chunk", reqId, offset: chunk.offset, data: chunk.data, eof: chunk.eof });
      if (chunk.eof) this.hostDownloads.delete(reqId);
    } catch (e) {
      this.hostDownloads.delete(reqId);
      this.sendPeer({ type: "fs-download-error", reqId, error: String(e) });
    }
  }

  // ---------- E2E 加密 ----------

  private resetE2E(): void {
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer);
      this.e2eTimer = null;
    }
    this.e2eKeyPair = null;
    this.e2eKeyReady = Promise.resolve();
    this.e2ePeerPub = null;
    this.e2eKey = null;
    this.e2eFallback = false;
    this.pendingOut = [];
    this.state().setSecure(false);
    this.state().setSasCode(null);
  }

  private startE2E(): void {
    this.resetE2E();
    const session = this.state().session;
    if (!session) return;
    const sessionId = session.sessionId;
    this.e2eKeyReady = createKeyPair()
      .then((kp) => {
        if (this.state().session?.sessionId !== sessionId) return;
        this.e2eKeyPair = kp;
        this.sendRaw({ type: "e2e-hello", pub: kp.publicKeyB64 });
      })
      .catch(() => {
        if (this.state().session?.sessionId === sessionId) this.fallbackE2E("端到端加密初始化失败");
      });
    this.e2eTimer = setTimeout(() => {
      this.e2eTimer = null;
      if (!this.e2eKey) this.fallbackE2E("对端未启用端到端加密（可能是旧版本）");
    }, E2E_HELLO_TIMEOUT_MS);
  }

  private fallbackE2E(notice: string): void {
    if (this.e2eKey) return;
    this.e2eFallback = true;
    if (this.e2eTimer) {
      clearTimeout(this.e2eTimer);
      this.e2eTimer = null;
    }
    this.state().setNotice(notice);
    this.flushPendingOut();
  }

  private flushPendingOut(): void {
    if (!this.pendingOut.length) return;
    const queued = this.pendingOut;
    this.pendingOut = [];
    for (const msg of queued) this.sendPeer(msg);
  }

  /**
   * 发一条对端层消息：E2E 就绪后加密成 {type:"enc", iv, ct}（出站串行保序）；
   * 协商中先入队，协商完成（加密或降级明文）后按原顺序发出。
   */
  private sendPeer(obj: Record<string, unknown>): void {
    const session = this.state().session;
    if (!session) return;
    if (this.e2eKey) {
      const key = this.e2eKey;
      const sessionId = session.sessionId;
      this.outQueue = this.outQueue
        .then(async () => {
          if (this.e2eKey !== key || this.state().session?.sessionId !== sessionId) return;
          const env = await encryptJson(key, sessionId, obj);
          this.sendRaw({ type: "enc", iv: env.iv, ct: env.ct });
        })
        .catch(() => {});
      return;
    }
    if (this.e2eFallback) {
      this.sendRaw(obj);
      return;
    }
    if (this.pendingOut.length > 2000) this.pendingOut.shift();
    this.pendingOut.push(obj);
  }

  // ---------- 入站消息分发（在 inQueue 中串行执行） ----------

  private async handleMessage(raw: unknown): Promise<void> {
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
          s.setSession({ sessionId: sid, role: "controller", peer, startedAt: Date.now(), pending: true });
          this.startStatsTicker();
          this.startE2E();
          // 下发当前画质档位（与握手消息一起按序发出）
          const q = QUALITY_PRESETS[s.quality];
          this.applyQuality(q.maxWidth, q.quality, q.fps);
          if (peer.id) s.recordRecent(peer.id, peer.name || peer.id);
        } else {
          s.setNotice(typeof msg.message === "string" ? msg.message : "连接失败");
        }
        return;
      }
      case "paired": {
        const sid = String(msg.sessionId ?? "");
        const peer = (msg.peer ?? {}) as PeerInfo;
        s.resetStats();
        s.setSession({ sessionId: sid, role: "host", peer, startedAt: Date.now(), pending: s.requireApproval });
        s.setInputLocked(false);
        this.startStatsTicker();
        this.startE2E();
        // 用本机默认画质档位的参数先备好（等控制端下发 quality 再覆盖）
        const q = QUALITY_PRESETS[s.quality];
        this.captureParams = { maxWidth: q.maxWidth, quality: q.quality, fps: q.fps };
        this.captureDisplayId = null;
        this.lastFrameB64 = "";
        this.capturePaused = false;
        if (s.requireApproval) {
          this.clearApprovalTimer();
          this.approvalTimer = setTimeout(() => {
            this.approvalTimer = null;
            const cur = this.state();
            if (cur.session?.role === "host" && cur.session.pending) {
              this.rejectSession("等待确认超时，连接已被拒绝");
            }
          }, APPROVAL_TIMEOUT_MS);
        } else {
          this.acceptSession();
        }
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
      case "e2e-hello": {
        const pub = typeof msg.pub === "string" ? msg.pub.trim() : "";
        if (!pub || this.e2eKey || this.e2eFallback) return;
        this.e2ePeerPub = pub;
        // 自己的密钥对可能还在生成：等它就绪再导出会话密钥
        await this.e2eKeyReady;
        const cur = this.state().session;
        if (!cur || this.e2eKey || this.e2eFallback || !this.e2eKeyPair || !this.e2ePeerPub) return;
        try {
          const sess = await deriveSession(this.e2eKeyPair, this.e2ePeerPub, cur.sessionId);
          if (this.state().session?.sessionId !== cur.sessionId) return;
          this.e2eKey = sess.key;
          if (this.e2eTimer) {
            clearTimeout(this.e2eTimer);
            this.e2eTimer = null;
          }
          this.state().setSecure(true);
          this.state().setSasCode(sess.sas);
          this.flushPendingOut();
        } catch {
          this.fallbackE2E("端到端加密协商失败");
        }
        return;
      }
      case "enc": {
        if (!s.session || !this.e2eKey) return;
        try {
          const payload = await decryptJson<Record<string, unknown>>(
            this.e2eKey,
            s.session.sessionId,
            String(msg.iv ?? ""),
            String(msg.ct ?? ""),
          );
          await this.dispatchPeer(payload);
        } catch {
          // 解密失败（篡改 / 密钥不一致）：丢弃该消息
        }
        return;
      }
      default: {
        // 明文对端消息只在未建立 E2E 时兼容（旧版本对端）；建立后明文一律不认
        if (this.e2eKey) return;
        await this.dispatchPeer(msg);
        return;
      }
    }
  }

  // ---------- 对端层消息（明文语义，已过 E2E 解密） ----------

  private async dispatchPeer(msg: Record<string, unknown>): Promise<void> {
    const s = this.state();
    const session = s.session;
    if (!session) return;
    const hostReady = session.role === "host" && !session.pending;
    switch (msg.type) {
      case "session-accepted": {
        if (session.role !== "controller") return;
        s.patchSession({ pending: false });
        s.setPeerPermissions(normalizePermissions(msg.permissions));
        return;
      }
      case "session-rejected": {
        if (session.role !== "controller") return;
        this.endLocalSession(typeof msg.reason === "string" && msg.reason ? msg.reason : "对方拒绝了连接请求");
        this.maybeCloseSocket();
        return;
      }
      case "permissions": {
        if (session.role !== "controller") return;
        s.setPeerPermissions(normalizePermissions(msg.permissions));
        return;
      }
      case "frame": {
        if (session.role !== "controller") return;
        // 旧版被控端没有 session-accepted 握手：收到画面即视为已放行
        if (session.pending) s.patchSession({ pending: false });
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
        if (session.role !== "controller") return;
        if (session.pending) s.patchSession({ pending: false });
        const list = Array.isArray(msg.displays) ? (msg.displays as RemoteDisplay[]) : [];
        s.setPeerDisplays(list);
        if (list.length && s.viewingDisplayId == null) {
          const primary = list.find((d) => d.primary) ?? list[0];
          s.setViewingDisplayId(primary.id);
        }
        return;
      }
      case "set-display": {
        if (!hostReady) return;
        const id = Number(msg.displayId);
        if (Number.isFinite(id)) {
          this.captureDisplayId = id;
          this.lastFrameB64 = "";
        }
        return;
      }
      case "quality": {
        if (session.role !== "host") return;
        this.captureParams = {
          maxWidth: Math.max(0, Math.min(4096, Number(msg.maxWidth) || 0)),
          quality: Math.max(10, Math.min(100, Number(msg.quality) || 60)),
          fps: Math.max(1, Math.min(30, Number(msg.fps) || 8)),
        };
        return;
      }
      case "input": {
        if (!hostReady) return;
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
        if (!hostReady) return;
        if (!s.allowClipboard) {
          this.sendPeer({ type: "clipboard-data", text: "", denied: true });
          return;
        }
        invoke<string>("remote_clipboard_get")
          .then((text) => this.sendPeer({ type: "clipboard-data", text }))
          .catch(() => this.sendPeer({ type: "clipboard-data", text: "" }));
        return;
      }
      case "clipboard-data": {
        if (session.role !== "controller") return;
        if (msg.denied === true) {
          s.setNotice("对方已关闭剪贴板共享");
          return;
        }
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
        if (session.role !== "controller") return;
        s.setNotice(msg.locked === true ? "对方已锁定输入（只能观看画面）" : null);
        return;
      }
      case "set-pause": {
        if (!hostReady) return;
        this.capturePaused = msg.paused === true;
        if (!this.capturePaused && this.capturing) {
          this.lastFrameB64 = "";
          this.scheduleCapture(0);
        }
        return;
      }

      // ---------- 文件传输 ----------
      case "fs-roots-result":
      case "fs-list-result":
      case "fs-mkdir-result": {
        if (session.role !== "controller") return;
        this.settleReq(msg);
        return;
      }
      case "fs-download-meta": {
        if (session.role !== "controller") return;
        const reqId = String(msg.reqId ?? "");
        const dl = this.downloads.get(reqId);
        if (!dl) {
          this.sendPeer({ type: "fs-cancel", reqId });
          return;
        }
        if (msg.ok === false) {
          this.failDownload(reqId, typeof msg.error === "string" && msg.error ? msg.error : "远端无法读取文件");
          return;
        }
        dl.total = Math.max(0, Number(msg.size ?? 0));
        dl.received = 0;
        this.refreshDownloadTimer(reqId);
        dl.onProgress?.(0, dl.total);
        this.sendPeer({ type: "fs-ack", reqId });
        return;
      }
      case "fs-download-chunk": {
        if (session.role !== "controller") return;
        const reqId = String(msg.reqId ?? "");
        const dl = this.downloads.get(reqId);
        if (!dl) {
          this.sendPeer({ type: "fs-cancel", reqId });
          return;
        }
        const offset = Math.max(0, Number(msg.offset ?? 0));
        const data = String(msg.data ?? "");
        const eof = msg.eof === true;
        try {
          const next = await invoke<number>("remote_fs_write_chunk", { path: dl.localPath, offset, data });
          if (!this.downloads.has(reqId)) return;
          dl.received = Math.max(dl.received, next);
          dl.onProgress?.(Math.min(dl.received, dl.total || dl.received), dl.total);
          if (eof) {
            clearTimeout(dl.timer);
            this.downloads.delete(reqId);
            dl.resolve();
          } else {
            this.refreshDownloadTimer(reqId);
            this.sendPeer({ type: "fs-ack", reqId });
          }
        } catch (e) {
          this.failDownload(reqId, `写入本地文件失败: ${String(e)}`);
        }
        return;
      }
      case "fs-download-error": {
        if (session.role !== "controller") return;
        const reqId = String(msg.reqId ?? "");
        this.failDownload(reqId, typeof msg.error === "string" && msg.error ? msg.error : "远端读取失败");
        return;
      }
      case "fs-upload-ready":
      case "fs-upload-ack":
      case "fs-upload-done":
      case "fs-upload-error": {
        if (session.role !== "controller") return;
        this.wakeUploadWaiter(msg);
        return;
      }
      case "fs-roots-req": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        try {
          const roots = await invoke<RemoteFsRoot[]>("remote_fs_roots");
          this.sendPeer({ type: "fs-roots-result", reqId, ok: true, roots });
        } catch (e) {
          this.sendPeer({ type: "fs-roots-result", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-list-req": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        if (!s.allowFileTransfer) {
          this.sendPeer({ type: "fs-list-result", reqId, ok: false, error: "对方未开启文件传输" });
          return;
        }
        try {
          const listing = await invoke<RemoteFsListing>("remote_fs_list", { path: String(msg.path ?? "") });
          this.sendPeer({ type: "fs-list-result", reqId, ok: true, listing });
        } catch (e) {
          this.sendPeer({ type: "fs-list-result", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-mkdir-req": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        if (!s.allowFileTransfer) {
          this.sendPeer({ type: "fs-mkdir-result", reqId, ok: false, error: "对方未开启文件传输" });
          return;
        }
        try {
          await invoke("remote_fs_mkdir", { path: String(msg.path ?? "") });
          this.sendPeer({ type: "fs-mkdir-result", reqId, ok: true });
        } catch (e) {
          this.sendPeer({ type: "fs-mkdir-result", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-download-start": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        if (!s.allowFileTransfer) {
          this.sendPeer({ type: "fs-download-meta", reqId, ok: false, error: "对方未开启文件传输" });
          return;
        }
        try {
          const stat = await invoke<RemoteFsStat>("remote_fs_stat", { path: String(msg.path ?? "") });
          if (stat.isDir) throw new Error("不能下载目录");
          this.hostDownloads.set(reqId, { path: stat.path, offset: 0, sentEof: false });
          this.sendPeer({ type: "fs-download-meta", reqId, ok: true, name: stat.name, size: stat.size });
        } catch (e) {
          this.sendPeer({ type: "fs-download-meta", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-ack": {
        if (session.role !== "host") return;
        await this.pumpHostDownload(String(msg.reqId ?? ""));
        return;
      }
      case "fs-upload-start": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        if (!s.allowFileTransfer) {
          this.sendPeer({ type: "fs-upload-ready", reqId, ok: false, error: "对方未开启文件传输" });
          return;
        }
        try {
          const dir = String(msg.dir ?? "");
          const name = String(msg.name ?? "").replace(/[\\/]/g, "").trim();
          if (!name || name === "." || name === "..") throw new Error("文件名不合法");
          const target = joinRemotePath(dir, name);
          this.hostUploads.set(reqId, { path: target });
          this.sendPeer({ type: "fs-upload-ready", reqId, ok: true, path: target });
        } catch (e) {
          this.sendPeer({ type: "fs-upload-ready", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-upload-chunk": {
        if (!hostReady) return;
        const reqId = String(msg.reqId ?? "");
        const st = this.hostUploads.get(reqId);
        if (!st) {
          this.sendPeer({ type: "fs-upload-error", reqId, ok: false, error: "上传会话不存在" });
          return;
        }
        const offset = Math.max(0, Number(msg.offset ?? 0));
        const data = String(msg.data ?? "");
        const eof = msg.eof === true;
        try {
          const next = await invoke<number>("remote_fs_write_chunk", { path: st.path, offset, data });
          if (eof) {
            this.hostUploads.delete(reqId);
            this.sendPeer({ type: "fs-upload-done", reqId, ok: true, path: st.path, size: next });
          } else {
            this.sendPeer({ type: "fs-upload-ack", reqId, ok: true, offset: next });
          }
        } catch (e) {
          this.hostUploads.delete(reqId);
          this.sendPeer({ type: "fs-upload-error", reqId, ok: false, error: String(e) });
        }
        return;
      }
      case "fs-cancel": {
        const reqId = String(msg.reqId ?? "");
        if (!reqId) return;
        this.hostDownloads.delete(reqId);
        this.hostUploads.delete(reqId);
        const dl = this.downloads.get(reqId);
        if (dl) {
          clearTimeout(dl.timer);
          this.downloads.delete(reqId);
          dl.reject(new Error("传输已取消"));
        }
        const w = this.uploadWaiters.get(reqId);
        if (w) {
          this.uploadWaiters.delete(reqId);
          clearTimeout(w.timer);
          w.resolve({ type: "fs-upload-error", reqId, ok: false, error: "传输已取消" });
        }
        return;
      }
      default:
        return;
    }
  }

  // ---------- 会话收尾 ----------

  private clearApprovalTimer(): void {
    if (this.approvalTimer) {
      clearTimeout(this.approvalTimer);
      this.approvalTimer = null;
    }
  }

  private abortTransfers(reason: string): void {
    for (const p of this.reqs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.reqs.clear();
    for (const p of this.uploadWaiters.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.uploadWaiters.clear();
    for (const dl of this.downloads.values()) {
      clearTimeout(dl.timer);
      dl.reject(new Error(reason));
    }
    this.downloads.clear();
    this.hostDownloads.clear();
    this.hostUploads.clear();
  }

  private endLocalSession(reason: string): void {
    const s = this.state();
    this.stopCaptureLoop();
    this.stopStatsTicker();
    this.clearApprovalTimer();
    this.abortTransfers(reason);
    this.resetE2E();
    this.capturePaused = false;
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
      this.sendPeer({ type: "screen-info", displays: list });
    } catch (e) {
      this.sendPeer({ type: "screen-info", displays: [] });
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
    if (this.capturePaused) {
      this.scheduleCapture(200);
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
        this.sendPeer({ type: "frame", ...frame });
        this.framesSinceTick += 1;
        this.bytesSinceTick += Math.round((frame.b64.length * 3) / 4);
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
