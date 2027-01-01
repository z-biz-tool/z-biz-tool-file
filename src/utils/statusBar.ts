/**
 * 文件列表底部状态栏的文案（Files 风格：项目数 · 选中数/大小 · 当前路径）。
 *
 * 纯函数，可单测：之前全站没有一处告诉用户「这个目录有多少项、选中了多大」，
 * 只有多选右键菜单的头部顺带显示过一次总大小。
 */
export interface StatusBarInput {
  /** 当前过滤后可见的条目数 */
  visibleCount: number;
  /** 目录原始条目数（未过滤时等于 visibleCount） */
  totalCount: number;
  /** 是否处于过滤态（visibleCount < totalCount 或正在过滤） */
  filtered: boolean;
  /** 选中条目数 */
  selectedCount: number;
  /** 选中项字节数合计 */
  selectedBytes: number;
  /** 当前目录 */
  currentPath: string;
  /** 正在加载 */
  loading: boolean;
}

export function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 左侧：条目计数文案。 */
export function countLabel(input: StatusBarInput): string {
  if (input.loading) return "正在读取…";
  const n = input.visibleCount;
  const base = input.filtered
    ? `显示 ${n} / ${input.totalCount} 项（已过滤）`
    : `共 ${n} 项`;
  if (input.selectedCount > 0) {
    const size = input.selectedBytes > 0 ? ` · ${formatSize(input.selectedBytes)}` : "";
    return `${base} · 已选 ${input.selectedCount} 项${size}`;
  }
  return base;
}

/** 右侧：路径（过长时由 CSS 省略，不在这里截）。 */
export function pathLabel(input: { currentPath: string }): string {
  return input.currentPath || "";
}
