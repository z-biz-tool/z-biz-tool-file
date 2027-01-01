import { describe, expect, it } from "vitest";
import {
  UNDO_LIMIT,
  describeUndo,
  popUndo,
  pushUndo,
  undoInvokePlan,
  type UndoAction,
} from "../src/utils/undoStack";

const del = (label: string): UndoAction => ({
  kind: "delete",
  label,
  originalPath: `D:\\work\\${label}`,
  trashPath: `C:\\trash\\2027-01-01\\uuid\\${label}`,
});

describe("undoStack 纯模型", () => {
  it("push 后 pop 拿到同一条；空栈 pop 返回 null", () => {
    const a = del("a.txt");
    const stack = pushUndo([], a);
    expect(stack).toEqual([a]);
    const { rest, action } = popUndo(stack);
    expect(action).toBe(a);
    expect(rest).toEqual([]);
    expect(popUndo([]).action).toBeNull();
  });

  it("超过 50 条时丢最旧的（LIFO 只保留最近 50 步）", () => {
    let stack: UndoAction[] = [];
    for (let i = 0; i < UNDO_LIMIT + 5; i++) stack = pushUndo(stack, del(`f${i}.txt`));
    expect(stack).toHaveLength(UNDO_LIMIT);
    // 最旧的 5 条被丢掉，栈顶是最新那条
    expect(stack[0].label).toBe("f5.txt");
    expect(stack[stack.length - 1].label).toBe(`f${UNDO_LIMIT + 4}.txt`);
  });

  it("自定义 limit=0 直接返回空栈", () => {
    expect(pushUndo([del("a")], del("b"), 0)).toEqual([]);
  });

  it("describeUndo 三种类型的描述", () => {
    expect(describeUndo(del("a.txt"))).toBe("恢复已删除的「a.txt」");
    expect(
      describeUndo({ kind: "rename", label: "old", oldPath: "D:\\od", newPath: "D:\\nd" }),
    ).toBe("撤销重命名「old」");
    expect(describeUndo({ kind: "create", label: "new.txt", path: "D:\\n" })).toBe(
      "撤销新建「new.txt」",
    );
  });

  it("undoInvokePlan：delete → restore_from_trash 回原路径", () => {
    const plan = undoInvokePlan(del("a.txt"));
    expect(plan).toEqual({
      cmd: "restore_from_trash",
      args: { trashPath: "C:\\trash\\2027-01-01\\uuid\\a.txt", targetPath: "D:\\work\\a.txt" },
    });
  });

  it("undoInvokePlan：rename → rename_file(新路径, 旧名)", () => {
    const plan = undoInvokePlan({
      kind: "rename",
      label: "old.txt",
      oldPath: "D:\\work\\old.txt",
      newPath: "D:\\work\\new.txt",
    });
    expect(plan).toEqual({ cmd: "rename_file", args: { oldPath: "D:\\work\\new.txt", newName: "old.txt" } });
  });

  it("undoInvokePlan：create → delete_file(path)", () => {
    const plan = undoInvokePlan({ kind: "create", label: "new.txt", path: "D:\\work\\new.txt" });
    expect(plan).toEqual({ cmd: "delete_file", args: { path: "D:\\work\\new.txt" } });
  });
});
