import { describe, expect, it } from "vitest";
import { buildBreadcrumbs } from "../src/utils/breadcrumbs";

describe("路径栏面包屑拆段（Unix + Windows）", () => {
  it("Unix 路径按 / 逐级", () => {
    const m = buildBreadcrumbs("/Users/zifang/docs");
    expect(m.sep).toBe("/");
    expect(m.rootDrive).toBeNull();
    expect(m.crumbs.map((c) => c.name)).toEqual(["Users", "zifang", "docs"]);
    expect(m.crumbs.map((c) => c.path)).toEqual(["/Users", "/Users/zifang", "/Users/zifang/docs"]);
  });

  it("Windows 反斜杠路径按盘符 + 逐级（之前整条被当成一段）", () => {
    const m = buildBreadcrumbs("C:\\Users\\张子房\\Desktop");
    expect(m.sep).toBe("\\");
    expect(m.rootDrive).toBe("C:");
    expect(m.crumbs.map((c) => c.name)).toEqual(["Users", "张子房", "Desktop"]);
    expect(m.crumbs.map((c) => c.path)).toEqual([
      "C:\\Users",
      "C:\\Users\\张子房",
      "C:\\Users\\张子房\\Desktop",
    ]);
  });

  it("Windows 盘符根（C:\\）没有子段", () => {
    const m = buildBreadcrumbs("C:\\");
    expect(m.rootDrive).toBe("C:");
    expect(m.crumbs).toEqual([]);
  });

  it("正反斜杠混写也认", () => {
    const m = buildBreadcrumbs("C:/Users\\zifang/App");
    expect(m.rootDrive).toBe("C:");
    expect(m.crumbs.map((c) => c.path)).toEqual([
      "C:\\Users",
      "C:\\Users\\zifang",
      "C:\\Users\\zifang\\App",
    ]);
  });

  it("尾部斜杠不产生空段", () => {
    const m = buildBreadcrumbs("/a/b/");
    expect(m.crumbs.map((c) => c.name)).toEqual(["a", "b"]);
  });

  it("空路径 / 根路径返回空列表", () => {
    expect(buildBreadcrumbs("").crumbs).toEqual([]);
    expect(buildBreadcrumbs("/").crumbs).toEqual([]);
  });
});
