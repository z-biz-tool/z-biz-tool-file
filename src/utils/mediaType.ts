/**
 * 画廊（照片馆 / 视频馆 / 音乐馆）的条目归类。
 *
 * 单独成模块只为了能单测：这条归类之前写在 MediaGallery.tsx 里，而 vitest 只收
 * tests 目录下的 .ts，组件文件碰不到 —— 于是它写错了很久也没人发现（见 toMediaItem 注释）。
 */
import { getFileType, type FileEntry } from "../stores/fileStore";

export type MediaType = "image" | "video" | "audio";

export interface MediaItem {
  path: string;
  name: string;
  type: MediaType;
  thumbnail?: string;
  metadata?: {
    duration?: string;
    resolution?: string;
    size?: number;
    date?: string;
  };
}

/**
 * 画廊里的日期：固定成 YYYY/MM/DD。
 *
 * 原来用 `toLocaleDateString()`（不带 locale），同一批文件在中文系统上列成
 * "2023/11/15"、在英文系统上列成 "11/15/2023"，CI 的 ubuntu 跑手又是一种。
 * 日期字符串是要显示给用户看并被断言的，不能跟着宿主 locale 漂。
 */
export function mediaDate(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

/**
 * 目录条目 → 画廊条目；不属于这个画廊（或是个目录）就返回 null。
 *
 * getFileType 返回的是**类别**（"image" / "video" / "audio" / "text" …），不是扩展名。
 * 原先这里拿它去 includes(["jpg","png",…]) —— 两个集合永不相交，三个馆于是恒为
 * "该目录下没有图片文件"。改成直接比类别，顺带把口径和全站统一（.ico/.svg 也算图）。
 */
export function toMediaItem(file: FileEntry, type: MediaType): MediaItem | null {
  if (file.is_dir) return null;
  if (getFileType(file.name) !== type) return null;
  return {
    path: file.path,
    name: file.name,
    type,
    metadata: {
      size: file.size,
      date: mediaDate(file.modified),
    },
  };
}

export function toMediaItems(files: FileEntry[], type: MediaType): MediaItem[] {
  return files
    .map((f) => toMediaItem(f, type))
    .filter((f): f is MediaItem => f !== null);
}

/** 混合画廊：图片→视频→音频全收，分类条按这个次序展开 */
export function toMediaItemsAll(files: FileEntry[]): MediaItem[] {
  const out: MediaItem[] = [];
  for (const type of ["image", "video", "audio"] as const) {
    for (const f of files) {
      const one = toMediaItem(f, type);
      if (one) out.push(one);
    }
  }
  return out;
}
