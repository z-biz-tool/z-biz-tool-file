import { pickByteUnit, usageLevel } from "./metrics_math.ts";

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export const USAGE_LEVEL_COLOR = {
  ok: "#52c41a",
  warn: "#faad14",
  danger: "#ff4d4f",
} as const;

export function formatBytes(bytes: number, digits = 2): string {
  // "没有数据"要说 0 B，不是 "0.00 B"：界面上一排 0.00 会被读成"量不出来"而不是"确实是零"
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const { value, unit } = pickByteUnit(bytes, UNITS);
  return `${value.toFixed(digits)} ${unit}`;
}

export function formatRate(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined) return "—";
  return `${formatBytes(bytesPerSec, 1)}/s`;
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(digits)}%`;
}

export function formatGb(bytes: number, digits = 1): string {
  return `${(bytes / 1024 ** 3).toFixed(digits)} GB`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return days > 0 ? `${days}天 ${hours}小时 ${minutes}分钟` : `${hours}小时 ${minutes}分钟`;
}

/** 状态色：阈值以下绿色，接近阈值黄色，超过红色。 */
export function usageColor(value: number, threshold: number): string {
  const level = usageLevel(value, threshold);
  // 阈值本身不可用（0 / NaN / 被关掉的档位）时不猜颜色，给中性灰
  if (level === null) return "#8c8c8c";
  return USAGE_LEVEL_COLOR[level];
}

/**
 * 操作系统名与版本合并成一句给顶栏/系统信息页用。
 * Windows 上 sysinfo 的 name 是 "Windows"、long_os_version 是 "Windows 10 Home"，
 * 直接拼接会得到 "Windows Windows 10 Home" —— 版本串已经以系统名开头时只留版本串。
 * 两个值都拿不到（"unknown" / 空）时如实返回 unknown，不猜一个。
 */
export function osLabel(name: string, version: string): string {
  const n = (name || "").trim();
  const v = (version || "").trim();
  if (!v || v.toLowerCase() === "unknown") return n || "unknown";
  if (!n || n.toLowerCase() === "unknown") return v;
  if (v.toLowerCase().startsWith(n.toLowerCase())) return v;
  return `${n} ${v}`;
}
