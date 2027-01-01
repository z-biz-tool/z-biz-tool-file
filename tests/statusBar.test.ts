import { describe, expect, it } from "vitest";
import { countLabel, formatSize, pathLabel, type StatusBarInput } from "../src/utils/statusBar";

const base: StatusBarInput = {
  visibleCount: 12,
  totalCount: 12,
  filtered: false,
  selectedCount: 0,
  selectedBytes: 0,
  currentPath: "/a/b",
  loading: false,
};

describe("状态栏文案（Files 风格）", () => {
  it("未过滤无选中：共 N 项", () => {
    expect(countLabel(base)).toBe("共 12 项");
  });

  it("过滤中显示 可见/总数（已过滤）", () => {
    expect(countLabel({ ...base, visibleCount: 3, filtered: true })).toBe("显示 3 / 12 项（已过滤）");
  });

  it("有选中项时拼选中数与大小", () => {
    expect(
      countLabel({ ...base, selectedCount: 2, selectedBytes: 2048 }),
    ).toBe("共 12 项 · 已选 2 项 · 2.0 KB");
  });

  it("选中项大小未知（目录）时不显示大小尾巴", () => {
    expect(countLabel({ ...base, selectedCount: 1, selectedBytes: 0 })).toBe("共 12 项 · 已选 1 项");
  });

  it("加载中优先报读取中", () => {
    expect(countLabel({ ...base, loading: true })).toBe("正在读取…");
  });

  it("大小格式化四个量级", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatSize(2 * 1024 * 1024 * 1024)).toBe("2.00 GB");
  });

  it("路径原样返回", () => {
    expect(pathLabel({ currentPath: "C:\\Users\\x" })).toBe("C:\\Users\\x");
    expect(pathLabel({ currentPath: "" })).toBe("");
  });
});
