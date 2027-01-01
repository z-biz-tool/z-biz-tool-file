/**
 * F2 重命名该做什么（Files/Explorer 口径）：
 * 单选 → 行内编辑；多选 → 批量重命名弹窗；没选 → 提示。
 *
 * 抽成纯函数是为了能单测：这三条分支写在组件里就只能靠手按键盘验，
 * 而「多选时 F2 会不会误开行内编辑」正是最容易写错的地方 ——
 * 行内编辑只有一格，多选时没有承载的位置。
 */
export interface RenameTarget {
  path: string;
  name: string;
}

export type RenameAction =
  | { kind: "inline"; path: string; name: string }
  | { kind: "batch" }
  | { kind: "none" };

export function resolveRenameAction(selected: RenameTarget[]): RenameAction {
  if (selected.length === 0) return { kind: "none" };
  if (selected.length === 1) {
    return { kind: "inline", path: selected[0].path, name: selected[0].name };
  }
  return { kind: "batch" };
}
