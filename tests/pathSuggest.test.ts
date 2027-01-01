import { describe, expect, it } from "vitest";
import {
  RECENT_KEY,
  RECENT_LIMIT,
  loadRecentPaths,
  normalizePath,
  recordRecentPath,
  saveRecentPaths,
  suggestPaths,
} from "../src/utils/pathSuggest";

describe("pathSuggest 纯模型", () => {
  it("normalizePath 去尾部分隔符但保留根目录", () => {
    expect(normalizePath("D:\\work\\")).toBe("D:\\work");
    expect(normalizePath("/home/user/")).toBe("/home/user");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("C:\\")).toBe("C:\\");
    expect(normalizePath("  ")).toBe("");
  });

  it("recordRecentPath 置顶去重（大小写不敏感）并截断到上限", () => {
    let list: string[] = [];
    list = recordRecentPath(list, "D:\\a");
    list = recordRecentPath(list, "D:\\b");
    expect(list).toEqual(["D:\\b", "D:\\a"]);
    // 再去 D:\a（大小写不同）→ 置顶，不重复
    list = recordRecentPath(list, "d:\\A");
    expect(list).toEqual(["d:\\A", "D:\\b"]);

    // 上限截断
    list = [];
    for (let i = 0; i < RECENT_LIMIT + 3; i++) list = recordRecentPath(list, `D:\\dir${i}`);
    expect(list).toHaveLength(RECENT_LIMIT);
    expect(list[0]).toBe(`D:\\dir${RECENT_LIMIT + 2}`);
  });

  it("空路径不入列表", () => {
    expect(recordRecentPath(["D:\\a"], "   ")).toEqual(["D:\\a"]);
  });

  it("suggestPaths：空输入给最近几条；前缀命中排前、包含命中排后", () => {
    const recent = ["D:\\work\\docs", "D:\\work", "C:\\Users\\me", "E:\\work\\backup", "D:\\music"];
    expect(suggestPaths("", recent, 3)).toEqual(recent.slice(0, 3));
    // "d:\work" 命中前缀两条（docs、work）；E:\work\backup 不含 "d:\work" 不命中
    const got = suggestPaths("d:\\work", recent);
    expect(got).toEqual(["D:\\work\\docs", "D:\\work"]);
    // 包含命中：只写 "backup" 也能找到
    expect(suggestPaths("backup", recent)).toEqual(["E:\\work\\backup"]);
    // 前缀命中优先于包含命中
    expect(suggestPaths("D:\\work\\docs", recent)[0]).toBe("D:\\work\\docs");
    // 大小写不敏感
    expect(suggestPaths("D:\\WORK\\DOCS", recent)[0]).toBe("D:\\work\\docs");
    // 没有命中返回空
    expect(suggestPaths("z:\\nothing", recent)).toEqual([]);
  });

  it("load/save 往返；坏 JSON 回退空数组", () => {
    const mem: Record<string, string> = {};
    const storage = {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => {
        mem[k] = v;
      },
    };
    saveRecentPaths(["D:\\a", "D:\\b"], storage);
    expect(mem[RECENT_KEY]).toBe(JSON.stringify(["D:\\a", "D:\\b"]));
    expect(loadRecentPaths(storage)).toEqual(["D:\\a", "D:\\b"]);

    const bad = { getItem: () => "not json{{" };
    expect(loadRecentPaths(bad)).toEqual([]);
    // 非字符串元素被过滤
    expect(loadRecentPaths({ getItem: () => JSON.stringify(["ok", 42, null, "yes"]) })).toEqual(["ok", "yes"]);
    expect(loadRecentPaths(null)).toEqual([]);
  });
});
