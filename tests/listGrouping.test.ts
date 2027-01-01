import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
});

const {
  bucketDateLabel,
  bucketSizeLabel,
  groupFiles,
  loadGroupBy,
  loadHiddenColumns,
  saveGroupBy,
  saveHiddenColumns,
} = await import("../src/utils/listGrouping");

const NOW = new Date(2026, 11, 31, 12, 0, 0).getTime();
const sec = (ms: number) => Math.floor(ms / 1000);

const f = (name: string, opts: Partial<{ is_dir: boolean; size: number; modified: number }> = {}) => ({
  name,
  is_dir: opts.is_dir ?? false,
  size: opts.size ?? 0,
  modified: opts.modified ?? sec(NOW),
});

describe("listGrouping：分组纯函数", () => {
  it("bucketSizeLabel：目录直标，按 1KB/1MB/100MB 分档", () => {
    expect(bucketSizeLabel(0, true)).toBe("目录");
    expect(bucketSizeLabel(512, false)).toBe("小（< 1KB）");
    expect(bucketSizeLabel(2048, false)).toBe("中（1KB–1MB）");
    expect(bucketSizeLabel(2 * 1024 * 1024, false)).toBe("大（1MB–100MB）");
    expect(bucketSizeLabel(200 * 1024 * 1024, false)).toBe("超大（≥ 100MB）");
  });

  it("bucketDateLabel：今天/昨天/近7天/近30天/更早/未知", () => {
    expect(bucketDateLabel(0, NOW)).toBe("时间未知");
    expect(bucketDateLabel(sec(NOW - 1000), NOW)).toBe("今天");
    expect(bucketDateLabel(sec(NOW - 26 * 3600_000), NOW)).toBe("昨天");
    expect(bucketDateLabel(sec(NOW - 3 * 86400_000), NOW)).toBe("近 7 天");
    expect(bucketDateLabel(sec(NOW - 20 * 86400_000), NOW)).toBe("近 30 天");
    expect(bucketDateLabel(sec(NOW - 100 * 86400_000), NOW)).toBe("更早");
  });

  it("groupFiles(none) 返回单个原样组", () => {
    const items = [f("a.txt"), f("b.txt")];
    const gs = groupFiles(items, "none", NOW);
    expect(gs).toHaveLength(1);
    expect(gs[0].items).toBe(items);
  });

  it("groupFiles(type)：类型组按语义顺序，组内保持原顺序", () => {
    const items = [
      f("readme.md"),
      f("photo.png"),
      f("folder", { is_dir: true }),
      f("clip.mp4"),
      f("notes.txt"),
      f("b.png"),
    ];
    const gs = groupFiles(items, "type", NOW);
    expect(gs.map((g) => g.key)).toEqual(["文件夹", "图片", "视频", "Markdown", "文本"]);
    expect(gs.find((g) => g.key === "图片")!.items.map((i) => i.name)).toEqual(["photo.png", "b.png"]);
  });

  it("groupFiles(size)：目录最先，再按档升序", () => {
    const items = [
      f("big.bin", { size: 200 * 1024 * 1024 }),
      f("small.txt", { size: 10 }),
      f("mid.dat", { size: 3 * 1024 * 1024 }),
      f("dir1", { is_dir: true }),
    ];
    const gs = groupFiles(items, "size", NOW);
    expect(gs.map((g) => g.key)).toEqual(["目录", "小（< 1KB）", "大（1MB–100MB）", "超大（≥ 100MB）"]);
  });

  it("groupFiles(date)：按时间档排序，未知在最后", () => {
    const items = [
      f("old.log", { modified: sec(NOW - 100 * 86400_000) }),
      f("today.txt", { modified: sec(NOW - 1000) }),
      f("unknown.dat", { modified: 0 }),
      f("yday.txt", { modified: sec(NOW - 26 * 3600_000) }),
    ];
    const gs = groupFiles(items, "date", NOW);
    expect(gs.map((g) => g.key)).toEqual(["今天", "昨天", "更早", "时间未知"]);
  });
});

describe("listGrouping：持久化清洗", () => {
  it("loadGroupBy 只认白名单值", () => {
    expect(loadGroupBy({ getItem: () => "type" })).toBe("type");
    expect(loadGroupBy({ getItem: () => "date" })).toBe("date");
    expect(loadGroupBy({ getItem: () => "weird" })).toBe("none");
    expect(loadGroupBy({ getItem: () => null })).toBe("none");
    expect(loadGroupBy(null)).toBe("none");
  });

  it("hidden columns 只保留白名单列", () => {
    expect(loadHiddenColumns({ getItem: () => JSON.stringify(["size", "name", "evil"]) })).toEqual(["size"]);
    expect(loadHiddenColumns({ getItem: () => "not json" })).toEqual([]);
    // save 往返
    const mem: Record<string, string> = {};
    const st = {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => {
        mem[k] = v;
      },
    };
    saveGroupBy("size", st);
    expect(loadGroupBy(st)).toBe("size");
    saveHiddenColumns(["modified"], st);
    expect(loadHiddenColumns(st)).toEqual(["modified"]);
  });
});
