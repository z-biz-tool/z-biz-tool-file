/**
 * 「打开图片 → 全屏看图器」的公共入口。
 *
 * App 主列表、照片馆画廊、媒体库网格、图书馆四处都要这同一条路径，
 * 各自手写一遍过滤 + 定位下标迟早写岔（下标错了看图器会打开成另一张图）。
 */
import { getFileType } from "../stores/fileStore";
import { useViewerStore } from "../stores/viewerStore";

export interface ViewerOpenable {
  path: string;
  name: string;
  size?: number;
}

/** 文件目录列表（FileEntry 形状）→ 看图器条目，只留图片 */
export function imageEntriesFromFiles(
  files: { path: string; name: string; is_dir: boolean; size?: number }[],
): ViewerOpenable[] {
  return files
    .filter((f) => !f.is_dir && getFileType(f.name) === "image")
    .map((f) => ({ path: f.path, name: f.name, size: f.size }));
}

/**
 * 以 `path` 为当前图打开看图器；path 不在列表里时不开（调用方自己兜底），
 * 返回是否真的打开了，调用方据此决定要不要走旧的外部打开路径。
 */
export function openViewerWith(
  items: ViewerOpenable[],
  path: string,
  afterDelete?: () => void,
): boolean {
  const idx = items.findIndex((f) => f.path === path);
  if (idx < 0) return false;
  useViewerStore.getState().openViewer(items, idx, afterDelete);
  return true;
}
