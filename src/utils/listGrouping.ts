/**
 * 文件列表的「分组」与「列选择器」（Files 式交互补齐）。
 *
 * 分组：按 类型 / 大小 / 修改时间 的粗分类把当前列表切成若干组，
 * 组内保持排序（与原列表过滤结果一致）；分组只影响展示（表格 viewMode），
 * 不动 fileList 本身 —— 选择/右键/拖拽仍按 entry 走。
 *
 * 列选择器：表格可以隐藏「大小 / 修改时间」两列（名称列不可隐藏），
 * 选择存 localStorage。
 *
 * 全部是纯函数，便于单测。
 */
import { getFileType, type FileEntry } from "../stores/fileStore";

export type GroupBy = "none" | "type" | "size" | "date";

export const GROUP_BY_STORAGE_KEY = "z-tool-group-by";
export const HIDDEN_COLS_STORAGE_KEY = "z-tool-hidden-columns";

export interface FileGroup<T> {
  key: string;
  label: string;
  items: T[];
}

/** 大小分档（字节） */
export function bucketSizeLabel(size: number, isDir: boolean): string {
  if (isDir) return "目录";
  if (size < 1024) return "小（< 1KB）";
  if (size < 1024 * 1024) return "中（1KB–1MB）";
  if (size < 100 * 1024 * 1024) return "大（1MB–100MB）";
  return "超大（≥ 100MB）";
}

/** 修改时间分档（modified 为秒） */
export function bucketDateLabel(modifiedSec: number, nowMs: number = Date.now()): string {
  if (!modifiedSec) return "时间未知";
  const ms = modifiedSec < 1e12 ? modifiedSec * 1000 : modifiedSec;
  const now = new Date(nowMs);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= todayStart) return "今天";
  if (ms >= todayStart - 86_400_000) return "昨天";
  if (ms >= todayStart - 7 * 86_400_000) return "近 7 天";
  if (ms >= todayStart - 30 * 86_400_000) return "近 30 天";
  return "更早";
}

/** 结构分类标签（getFileType 的分类） */
const TYPE_ORDER = ["dir", "image", "video", "audio", "pdf", "doc", "markdown", "epub", "mobi", "text", "other"] as const;
const TYPE_LABEL: Record<string, string> = {
  dir: "文件夹",
  image: "图片",
  video: "视频",
  audio: "音频",
  pdf: "PDF",
  doc: "文档",
  markdown: "Markdown",
  epub: "EPUB",
  mobi: "MOBI",
  text: "文本",
  other: "其他",
};

/** 单条目的分组 key + 用于组序号排序的 rank */
function bucketOf(entry: Pick<FileEntry, "name" | "is_dir" | "size" | "modified">, by: Exclude<GroupBy, "none">, nowMs: number): { key: string; rank: number } {
  if (by === "type") {
    const t = entry.is_dir ? "dir" : getFileType(entry.name);
    return { key: TYPE_LABEL[t] ?? "其他", rank: TYPE_ORDER.indexOf(t as (typeof TYPE_ORDER)[number]) };
  }
  if (by === "size") {
    const label = bucketSizeLabel(entry.size, entry.is_dir);
    const order = ["目录", "小（< 1KB）", "中（1KB–1MB）", "大（1MB–100MB）", "超大（≥ 100MB）"];
    return { key: label, rank: order.indexOf(label) };
  }
  const label = bucketDateLabel(entry.modified, nowMs);
  const order = ["今天", "昨天", "近 7 天", "近 30 天", "更早", "时间未知"];
  return { key: label, rank: order.indexOf(label) };
}

/**
 * 把列表按规则分组。组按语义顺序（类型/大小/时间档）排，组内保持原顺序。
 * 返回的组里始终只有非空组。
 */
export function groupFiles<T extends Pick<FileEntry, "name" | "is_dir" | "size" | "modified">>(
  items: T[],
  by: GroupBy,
  nowMs: number = Date.now(),
): FileGroup<T>[] {
  if (by === "none") return [{ key: "all", label: "", items }];
  const buckets = new Map<string, { rank: number; items: T[] }>();
  for (const it of items) {
    const { key, rank } = bucketOf(it, by, nowMs);
    const b = buckets.get(key);
    if (b) b.items.push(it);
    else buckets.set(key, { rank, items: [it] });
  }
  return [...buckets.entries()]
    .sort((a, b) => a[1].rank - b[1].rank)
    .map(([key, v]) => ({ key, label: key, items: v.items }));
}

/** 可隐藏的列（名称列不可隐藏） */
export const HIDEABLE_COLUMNS = ["size", "modified"] as const;
export type HideableColumn = (typeof HIDEABLE_COLUMNS)[number];

/** 读取分组方式（坏值回退 none） */
export function loadGroupBy(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): GroupBy {
  if (!storage) return "none";
  try {
    const v = storage.getItem(GROUP_BY_STORAGE_KEY);
    return v === "type" || v === "size" || v === "date" ? v : "none";
  } catch {
    return "none";
  }
}

export function saveGroupBy(
  by: GroupBy,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(GROUP_BY_STORAGE_KEY, by);
  } catch {
    /* 存不进就算了 */
  }
}

/** 读取隐藏列集合（只认白名单值） */
export function loadHiddenColumns(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): HideableColumn[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(HIDDEN_COLS_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is HideableColumn => x === "size" || x === "modified");
  } catch {
    return [];
  }
}

export function saveHiddenColumns(
  cols: HideableColumn[],
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(HIDDEN_COLS_STORAGE_KEY, JSON.stringify(cols));
  } catch {
    /* 存不进就算了 */
  }
}
