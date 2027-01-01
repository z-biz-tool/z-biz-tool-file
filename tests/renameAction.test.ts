import { describe, expect, it } from "vitest";
import { resolveRenameAction } from "../src/utils/renameAction";

describe("F2 重命名分支", () => {
  it("单选 → 行内编辑（带路径与原名）", () => {
    const action = resolveRenameAction([{ path: "C:\\a\\b.txt", name: "b.txt" }]);
    expect(action).toEqual({ kind: "inline", path: "C:\\a\\b.txt", name: "b.txt" });
  });

  it("多选 → 批量重命名弹窗（行内编辑没地方放）", () => {
    const action = resolveRenameAction([
      { path: "C:\\a\\1.txt", name: "1.txt" },
      { path: "C:\\a\\2.txt", name: "2.txt" },
    ]);
    expect(action).toEqual({ kind: "batch" });
  });

  it("没选 → 提示（none）", () => {
    expect(resolveRenameAction([])).toEqual({ kind: "none" });
  });

  it("三选也是批量（不是 inline）", () => {
    const action = resolveRenameAction([
      { path: "a", name: "a" },
      { path: "b", name: "b" },
      { path: "c", name: "c" },
    ]);
    expect(action.kind).toBe("batch");
  });
});
