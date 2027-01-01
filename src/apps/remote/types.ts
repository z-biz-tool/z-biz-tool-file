/**
 * 远程控制板块的类型与常量（纯数据，无 React/DOM 依赖，可被单测直接引用）。
 *
 * 中继协议分两层：
 *  - 集合点层（Relay*）：register / unregister / connect / disconnect —— 由中继服务处理；
 *  - 对端层（Peer*）：配对成功后双方直接互发的业务消息 —— 中继只原样转发，不理解内容。
 */

/** 中继协议版本（hello 里带上，服务端可据此做兼容分支） */
export const REMOTE_APP_LABEL = "远程控制";
export const DEFAULT_RELAY_URL = "wss://relay.zopc.top";

/** 帧率/画质档位。code 即被控端截屏时传给 Rust 的参数。 */
export type QualityPreset = "smooth" | "balanced" | "clear";
export interface QualityConfig {
  label: string;
  /** JPEG 最大宽度（0 = 不缩放） */
  maxWidth: number;
  /** JPEG 质量 10-100 */
  quality: number;
  /** 目标帧率 */
  fps: number;
}

export const QUALITY_PRESETS: Record<QualityPreset, QualityConfig> = {
  smooth: { label: "流畅", maxWidth: 1024, quality: 50, fps: 10 },
  balanced: { label: "均衡", maxWidth: 1440, quality: 62, fps: 8 },
  clear: { label: "清晰", maxWidth: 1920, quality: 78, fps: 5 },
};

export const QUALITY_ORDER: QualityPreset[] = ["smooth", "balanced", "clear"];

export interface RemoteDisplay {
  id: number;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
  primary: boolean;
}

export interface RemoteFrame {
  b64: string;
  width: number;
  height: number;
  displayId: number;
  ts: number;
}

export interface PeerInfo {
  id: string;
  name: string;
  os: string;
}

export type RemoteRole = "host" | "controller";

export interface ActiveSession {
  sessionId: string;
  role: RemoteRole;
  peer: PeerInfo;
  startedAt: number;
}

/** 控制端发给被控端的输入事件（字段名与 Rust RemoteInput 的 camelCase 序列化一致）。 */
export type RemoteInputEvent =
  | { kind: "mouseMove"; x: number; y: number; displayId?: number }
  | { kind: "mouseButton"; button: string; down: boolean; x: number; y: number; displayId?: number }
  | { kind: "wheel"; deltaX: number; deltaY: number; x: number; y: number; displayId?: number }
  | { kind: "key"; code: string; key: string; down: boolean }
  | { kind: "text"; text: string };

export type ConnectionPhase = "idle" | "connecting" | "online" | "reconnecting";

export interface RemoteStats {
  frames: number;
  inputs: number;
  fps: number;
  kbps: number;
  rttMs: number | null;
  frameWidth: number;
  frameHeight: number;
}
