/**
 * 远程控制的纯函数：ID/密码生成与校验、中继 URL 规整、键位判断、数据格式化。
 * 放在这里是为了能进 vitest（无 DOM/Tauri 依赖）。
 */
import type { RemoteDisplay } from "./types";

const PW_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // 去掉了 0/o/1/l/i 等易混字符

/** 生成 9 位数字设备 ID（对标 RustDesk 的纯数字 ID；首位不为 0） */
export function generateDeviceId(rand: (n: number) => number = randomInt): string {
  let out = String(1 + rand(9));
  for (let i = 1; i < 9; i += 1) out += String(rand(10));
  return out;
}

/** 生成 8 位连接密码（每次启动随机；也可在 UI 里改成固定密码） */
export function generatePassword(rand: (n: number) => number = randomInt): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) out += PW_ALPHABET[rand(PW_ALPHABET.length)];
  return out;
}

function randomInt(n: number): number {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(0xffffffff / n) * n;
    let v = 0;
    do {
      crypto.getRandomValues(buf);
      v = buf[0];
    } while (v >= limit);
    return v % n;
  }
  return Math.floor(Math.random() * n);
}

/** 与中继服务端一致：6-20 位字母数字（首位必须是字母数字），允许 - _ */
export function isValidDeviceId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{5,19}$/.test(id.trim());
}

/** 与中继服务端一致：4-64 位 */
export function isValidPassword(pw: string): boolean {
  return pw.length >= 4 && pw.length <= 64;
}

/**
 * 把用户输入的服务器地址规整成 WebSocket URL。
 * - 允许裸域名（自动补 wss://）
 * - 明确写 ws:// 的只允许本机地址（localhost / 127.0.0.1 / ::1），
 *   其余一律强制 wss:// —— 明文 ws 会把密码与屏幕帧裸露在公网上。
 */
export function normalizeRelayUrl(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  let candidate = s;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (!hasScheme) candidate = `wss://${s}`;
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return "";
  }
  if (u.protocol === "ws:" || u.protocol === "http:") {
    const host = u.hostname.toLowerCase();
    const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (!local) {
      u.protocol = "wss:";
    } else {
      u.protocol = "ws:";
    }
    return u.toString();
  }
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol !== "wss:" && u.protocol !== "ws:") return "";
  return u.toString();
}

/** 把 wss://host/path 显示成 host（UI 用短名） */
export function relayHostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^wss?:\/\//, "");
  }
}

/**
 * 屏幕比例坐标 → 该显示器上的点。与 Rust `ratio_to_point` 同式（单测对齐）。
 * 控制端展示用的命中换算走这里；实际注入由宿主 Rust 再做一次。
 */
export function ratioToPoint(d: Pick<RemoteDisplay, "x" | "y" | "width" | "height">, x: number, y: number): { x: number; y: number } {
  const cx = Math.min(1, Math.max(0, x));
  const cy = Math.min(1, Math.max(0, y));
  return {
    x: Math.round(d.x + cx * d.width),
    y: Math.round(d.y + cy * d.height),
  };
}

/** 滚轮：浏览器 deltaY（约 ±100/格）→ Windows wheelData（±120/格）。纯函数便于测试。 */
export function wheelDeltaToNotches(deltaX: number, deltaY: number): { dx: number; dy: number } {
  const norm = (v: number) => {
    if (!v) return 0;
    const notches = Math.abs(v) >= 120 ? v / 120 : v / 100;
    const rounded = Math.round(notches);
    return rounded === 0 ? Math.sign(v) : rounded;
  };
  return { dx: norm(deltaX), dy: norm(deltaY) };
}

/** 字节 → 可读速率（KB/s 或 MB/s），测试用固定输入即可断言。 */
export function formatRate(kbps: number): string {
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  return `${Math.round(kbps)} KB/s`;
}

/** 会话时长 mm:ss */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** 粗略识别设备系统图标用 */
export function osLabel(os: string): string {
  const o = (os || "").toLowerCase();
  if (o.includes("win")) return "Windows";
  if (o.includes("mac") || o.includes("darwin")) return "macOS";
  if (o.includes("linux")) return "Linux";
  return os || "未知系统";
}

/** 文件传输单块上限（与 Rust remote_fs_read_chunk 的 FS_CHUNK_MAX 配套；JSON base64 后约 170KB） */
export const FS_CHUNK_BYTES = 128 * 1024;

/** 字节数 → 可读大小（文件传输面板用） */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 拼接远端目录与文件名（按目录的路径风格选分隔符；已生效于被控端上传落盘） */
export function joinRemotePath(dir: string, name: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(dir) || (dir.includes("\\") && !dir.includes("/"));
  if (windows) {
    const base = dir.replace(/[\\/]+$/, "");
    return base ? `${base}\\${name}` : `\\${name}`;
  }
  const base = dir.replace(/\/+$/, "");
  return base ? `${base}/${name}` : `/${name}`;
}

/** 取路径最后一段（兼容 / 与 \） */
export function pathBasename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}
