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

/**
 * 关联打开（资源管理器双击图片 / 命令行参数）用：以"图片所在目录的同类图片"
 * 为翻页集合打开看图器。目录列表现取现用，不动主列表的当前目录——
 * 用户可能正在别的目录里干活，双击一张图不该把他的文件列表拽走。
 */
export async function openViewerAtPath(path: string): Promise<boolean> {
  const invoke = (await import("@tauri-apps/api/core")).invoke;
  const norm = path.replace(/\\/g, "/");
  const cut = norm.lastIndexOf("/");
  if (cut <= 0) return false;
  const parent = norm.slice(0, cut);
  const base = norm.slice(cut + 1);
  const files = await invoke<{ path: string; name: string; is_dir: boolean; size?: number }[]>(
    "list_directory",
    { path: parent }
  );
  // 用列表里那条目自己的 path 开（大小写/分隔符以文件系统返回为准，别拿拼接串去碰运气）
  const target = files.find((f) => !f.is_dir && f.name.toLowerCase() === base.toLowerCase());
  if (!target) return false;
  return openViewerWith(imageEntriesFromFiles(files), target.path);
}
