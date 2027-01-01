import { describe, expect, it, vi } from "vitest";

// advancedFilter 会引入 fileStore（getFileType），而 fileStore 顶层读 localStorage
vi.stubGlobal("localStorage", {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
});

const {
  applyAdvancedFilter,
  matchesFilter,
  parseDatePoint,
  parseFilterQuery,
  parseSizeValue,
} = await import("../src/utils/advancedFilter");

// 固定的「现在」：2026-12-31 12:00:00
const NOW = new Date(2026, 11, 31, 12, 0, 0).getTime();

function entry(
  name: string,
  opts: Partial<{ is_dir: boolean; size: number; modified: number }> = {},
) {
  return {
    name,
    is_dir: opts.is_dir ?? false,
    size: opts.size ?? 0,
    // 后端 modified 为秒；这里按秒构造保持真实
    modified: Math.floor((opts.modified ?? NOW) / 1000),
  };
}

describe("高级过滤语法解析", () => {
  it("纯文本原样进 text，不误伤含冒号的文件名", () => {
    expect(parseFilterQuery("report", NOW)).toEqual({ text: "report", types: [], exts: [] });
    const f = parseFilterQuery("a:b c:d", NOW);
    // 未知键原样当普通词
    expect(f.text).toBe("a:b c:d");
    expect(f.types).toEqual([]);
  });

  it("type: 支持分类名、dir/file、逗号并集、扩展名直写", () => {
    expect(parseFilterQuery("type:image", NOW).types).toEqual(["image"]);
    expect(parseFilterQuery("type:image,video", NOW).types).toEqual(["image", "video"]);
    const f = parseFilterQuery("type:png 报告", NOW);
    expect(f.types).toEqual(["png"]);
    expect(f.text).toBe("报告");
  });

  it("ext: 去掉点并收小写", () => {
    expect(parseFilterQuery("ext:.PNG,jpg", NOW).exts).toEqual(["png", "jpg"]);
  });

  it("size: 支持 > >= < <= .. 与单位和裸数字", () => {
    const f = parseFilterQuery("size:>10mb size:<1kb", NOW);
    expect(f.sizeMin).toBe(10 * 1024 * 1024 + 1);
    expect(f.sizeMax).toBe(1024 - 1);

    const ranged = parseFilterQuery("size:1kb..2kb", NOW);
    expect(ranged.sizeMin).toBe(1024);
    expect(ranged.sizeMax).toBe(2048);

    expect(parseFilterQuery("size:=0", NOW)).toMatchObject({ sizeMin: 0, sizeMax: 0 });
    expect(parseFilterQuery("size:0", NOW)).toMatchObject({ sizeMin: 0, sizeMax: 0 });
    expect(parseSizeValue("1.5gb")).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseSizeValue("10mb")).toBe(10 * 1048576);
    expect(parseSizeValue("abc")).toBeNull();
  });

  it("date: 支持 today/week/month/比较/年月", () => {
    const today = parseFilterQuery("date:today", NOW);
    const dayStart = new Date(2026, 11, 31).getTime();
    expect(today.dateMin).toBe(dayStart);
    expect(today.dateMax).toBeUndefined();

    const week = parseFilterQuery("date:week", NOW);
    expect(week.dateMin).toBe(NOW - 7 * 86400000);

    const after = parseFilterQuery("date:>2026-01-01", NOW);
    expect(after.dateMin).toBe(new Date(2026, 0, 2).getTime());

    const before = parseFilterQuery("date:<=2026-01-01", NOW);
    expect(before.dateMax).toBe(new Date(2026, 0, 2).getTime() - 1);

    const month = parseFilterQuery("date:2026-01", NOW);
    expect(month.dateMin).toBe(new Date(2026, 0, 1).getTime());
    expect(month.dateMax).toBe(new Date(2026, 1, 1).getTime() - 1);

    const year = parseFilterQuery("date:2026", NOW);
    expect(year.dateMin).toBe(new Date(2026, 0, 1).getTime());
    expect(year.dateMax).toBe(new Date(2027, 0, 1).getTime() - 1);

    expect(parseDatePoint("2026-13-40")).not.toBeUndefined();
    expect(parseDatePoint("not-a-date")).toBeNull();
  });

  it("非法 size/date 值退回普通词", () => {
    const f = parseFilterQuery("size:huge date:yesterday2", NOW);
    expect(f.text).toBe("size:huge date:yesterday2");
    expect(f.sizeMin).toBeUndefined();
    expect(f.dateMin).toBeUndefined();
  });
});

describe("高级过滤匹配", () => {
  const img = entry("photo.PNG", { size: 5 * 1024 * 1024, modified: NOW - 3600_000 });
  const doc = entry("notes.txt", { size: 200, modified: NOW - 20 * 3600_000 });
  const dir = entry("photos", { is_dir: true, size: 0 });
  const old = entry("old.mp4", { size: 300 * 1024 * 1024, modified: new Date(2025, 5, 1).getTime() });

  it("组合条件取且：type + size + 普通词", () => {
    const f = parseFilterQuery("type:image size:>1mb pho", NOW);
    expect(matchesFilter(img, f)).toBe(true);
    expect(matchesFilter(doc, f)).toBe(false);
    expect(matchesFilter(dir, f)).toBe(false);
  });

  it("dir/file 与 type:archive", () => {
    expect(matchesFilter(dir, parseFilterQuery("type:dir", NOW))).toBe(true);
    expect(matchesFilter(img, parseFilterQuery("type:dir", NOW))).toBe(false);
    expect(matchesFilter(img, parseFilterQuery("type:file", NOW))).toBe(true);
    const zip = entry("a.zip", { size: 1 });
    expect(matchesFilter(zip, parseFilterQuery("type:archive", NOW))).toBe(true);
  });

  it("date:today / date:2025 命中正确", () => {
    expect(matchesFilter(img, parseFilterQuery("date:today", NOW))).toBe(true);
    expect(matchesFilter(doc, parseFilterQuery("date:today", NOW))).toBe(false);
    expect(matchesFilter(old, parseFilterQuery("date:2025", NOW))).toBe(true);
    expect(matchesFilter(img, parseFilterQuery("date:2025", NOW))).toBe(false);
  });

  it("ext: 目录永不命中", () => {
    expect(matchesFilter(dir, parseFilterQuery("ext:png", NOW))).toBe(false);
  });

  it("applyAdvancedFilter：结构化过滤 + 模糊排序 + 多词全命中", () => {
    const items = [img, doc, dir, old, entry("my report 2026.txt", { size: 10 })];
    const onlyImages = applyAdvancedFilter("type:image", items, NOW);
    expect(onlyImages.map((i) => i.name)).toEqual(["photo.PNG"]);

    const multi = applyAdvancedFilter("report 2026", items, NOW);
    expect(multi.map((i) => i.name)).toEqual(["my report 2026.txt"]);

    const bigVideo = applyAdvancedFilter("type:video size:>100mb", items, NOW);
    expect(bigVideo.map((i) => i.name)).toEqual(["old.mp4"]);

    // 空查询原样返回
    expect(applyAdvancedFilter("   ", items, NOW)).toBe(items);
  });
});
