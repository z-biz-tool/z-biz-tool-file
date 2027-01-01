/**
 * 文件操作撤销栈（P1：最近 50 步撤销）。
 *
 * 设计：纯数据结构 + 明确的撤销动作描述。撤销由调用方（App.tsx）执行对应的
 * Tauri 命令，本模块只管「压栈 / 出栈 / 截断到 50」与对可撤销操作的类型收敛。
 *
 * 支持可撤销的操作：
 *   - delete    移到回收站（撤销 = restore_from_trash(trashPath) 回到原路径）
 *   - rename    重命名（撤销 = rename_file(新路径 → 旧名)）
 *   - create    新建文件/目录（撤销 = delete_file(path) 永久删掉新建的空白项）
 *
 * ⚠️ 只收「可逆」的；永久删除/覆盖/剪切移动等不可逆操作不压栈。
 */
export type UndoAction =
  | { kind: "delete"; label: string; originalPath: string; trashPath: string }
  | { kind: "rename"; label: string; oldPath: string; newPath: string }
  | { kind: "create"; label: string; path: string };

export const UNDO_LIMIT = 50;

/**
 * 把动作压栈：返回新栈（不可变，方便用于 React state）。
 * 超过上限时丢弃最旧的一条。同路径同类操作的合并留给调用方在 push 前判重。
 */
export function pushUndo(stack: UndoAction[], action: UndoAction, limit = UNDO_LIMIT): UndoAction[] {
  if (limit <= 0) return [];
  const next = [...stack, action];
  if (next.length > limit) next.splice(0, next.length - limit);
  return next;
}

/** 弹出栈顶（撤销一步）：返回剩余栈与弹出的动作（空栈返回 null） */
export function popUndo(stack: UndoAction[]): { rest: UndoAction[]; action: UndoAction | null } {
  if (stack.length === 0) return { rest: stack, action: null };
  const action = stack[stack.length - 1];
  return { rest: stack.slice(0, -1), action };
}

/** 把一条撤销动作翻译成给用户看的描述（toast / 面板用） */
export function describeUndo(action: UndoAction): string {
  switch (action.kind) {
    case "delete":
      return `恢复已删除的「${action.label}」`;
    case "rename":
      return `撤销重命名「${action.label}」`;
    case "create":
      return `撤销新建「${action.label}」`;
  }
}

/**
 * 撤销动作对应的 Tauri 调用计划（纯函数，便于单测；实际 invoke 由调用方执行）。
 * 返回 null 表示这条动作没有可自动执行的撤销方式。
 */
export function undoInvokePlan(
  action: UndoAction,
): { cmd: string; args: Record<string, unknown> } | null {
  switch (action.kind) {
    case "delete":
      // restore_from_trash 的 target 传原路径：挪回 stdout 记录的位置
      return {
        cmd: "restore_from_trash",
        args: { trashPath: action.trashPath, targetPath: action.originalPath },
      };
    case "rename": {
      // rename_file 只接受「父目录 + 新名」，从 newPath 里取回旧名
      const slash = Math.max(action.oldPath.lastIndexOf("\\"), action.oldPath.lastIndexOf("/"));
      const oldName = action.oldPath.slice(slash + 1);
      return { cmd: "rename_file", args: { oldPath: action.newPath, newName: oldName } };
    }
    case "create":
      return { cmd: "delete_file", args: { path: action.path } };
  }
}
