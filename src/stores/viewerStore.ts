import { create } from "zustand";

/**
 * 全屏看图器的全局状态。
 *
 * 照片馆、文件网格、媒体库网格、图书馆都要能"双击图片 → 全屏看图"，
 * 把打开状态放进 zustand 而不是某个组件的 useState：
 * 打开方只需要拿到**一份图片列表 + 起始下标**，不需要知道看图器挂在哪。
 */

export interface ViewerEntry {
  path: string;
  name: string;
  /** 字节；仅用于顶栏徽章展示，缺省时不显示该徽章 */
  size?: number;
}

interface ViewerStore {
  open: boolean;
  items: ViewerEntry[];
  index: number;
  /** 删除后由宿主刷新自己的列表（主目录刷新 / 画廊摘除） */
  afterDelete?: () => void;
  openViewer: (items: ViewerEntry[], index: number, afterDelete?: () => void) => void;
  close: () => void;
  next: () => void;
  prev: () => void;
  goTo: (index: number) => void;
  /** 看图器内删除成功后调用：摘掉该项并停在原下标的图片上 */
  removeCurrent: () => void;
}

export const useViewerStore = create<ViewerStore>((set) => ({
  open: false,
  items: [],
  index: 0,
  openViewer: (items, index, afterDelete) => {
    if (items.length === 0) return;
    set({
      open: true,
      items,
      index: Math.min(Math.max(0, index), items.length - 1),
      afterDelete,
    });
  },
  close: () => set({ open: false, items: [], index: 0, afterDelete: undefined }),
  next: () =>
    set((s) => ({ index: s.items.length ? Math.min(s.items.length - 1, s.index + 1) : 0 })),
  prev: () => set((s) => ({ index: s.items.length ? Math.max(0, s.index - 1) : 0 })),
  goTo: (index) =>
    set((s) => ({ index: Math.min(Math.max(0, index), s.items.length - 1) })),
  removeCurrent: () =>
    set((s) => {
      const items = s.items.filter((_, i) => i !== s.index);
      if (items.length === 0) {
        return { open: false, items: [], index: 0, afterDelete: undefined };
      }
      return { items, index: Math.min(s.index, items.length - 1) };
    }),
}));

/** FileEntry / MediaItem 一类「path+name(+size)」形状到看图器条目的适配 */
export function toViewerEntries(files: { path: string; name: string; size?: number }[]): ViewerEntry[] {
  return files.map((f) => ({ path: f.path, name: f.name, size: f.size }));
}
