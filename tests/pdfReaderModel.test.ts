/**
 * PDF 阅读器的纯逻辑测试（pdfModel.ts）。
 *
 * 这些函数出错同样"只怪不报"：进度口径错了书架会显示错状态，位置反推错了
 * 恢复时跳错页，书签没排序/没去重列表就会跳动。每条都按"会怎么错"写。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PDF_SETTINGS,
  PDF_SPOT_PREFIX,
  clampPage,
  locatePage,
  normalizeSettings,
  normalizeSpot,
  progressOf,
  searchPages,
  snippetAround,
} from "../src/components/pdf/pdfModel";

describe("进度口径（与图书馆一致）", () => {
  it("第 1 页 = 0：打开≠在读", () => {
    expect(progressOf(1, 100)).toBe(0);
  });
  it("page/total", () => {
    expect(progressOf(50, 100)).toBe(0.5);
  });
  it("总页数 0 不炸", () => {
    expect(progressOf(1, 0)).toBe(0);
  });
  it("locatePage 0.5 → 中间页（向上取整）", () => {
    expect(locatePage(0.5, 100)).toBe(50);
    expect(locatePage(0.501, 100)).toBe(51);
  });
  it("locatePage 0 → 第 1 页", () => {
    expect(locatePage(0, 100)).toBe(1);
  });
  it("locatePage 越界收敛", () => {
    expect(locatePage(1.5, 100)).toBe(100);
  });
  it("clampPage 收敛到域内并取整", () => {
    expect([clampPage(0, 10), clampPage(99, 10), clampPage(5.6, 10)]).toEqual([1, 10, 6]);
  });
});

describe("设置收敛", () => {
  it("空值回落默认", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_PDF_SETTINGS);
  });
  it("zoom 越界收敛到上限", () => {
    expect(normalizeSettings({ zoom: 9999 }).zoom).toBe(300);
  });
  it("zoom 非数回落", () => {
    expect(normalizeSettings({ zoom: "abc" }).zoom).toBe(DEFAULT_PDF_SETTINGS.zoom);
  });
  it("rotation 非法值回落", () => {
    expect(normalizeSettings({ rotation: 45 }).rotation).toBe(0);
  });
  it("theme 非法值回落", () => {
    expect(normalizeSettings({ theme: "matrix" }).theme).toBe("auto");
  });
  it("合法设置原样保留", () => {
    expect(
      normalizeSettings({ fit: false, zoom: 150, rotation: 90, theme: "night", tocOpen: true })
    ).toEqual({ fit: false, zoom: 150, rotation: 90, theme: "night", tocOpen: true });
  });
});

describe("位置与书签收敛", () => {
  it("页码取整、ratio 收敛到 0..1", () => {
    const spot = normalizeSpot({ page: 12.7, ratio: 1.5, updatedAt: 100, bookmarks: [] }, 100);
    expect(spot.page).toBe(13);
    expect(spot.ratio).toBe(1);
  });
  it("书签丢弃越界页、按页排序、label 保留", () => {
    const spot = normalizeSpot(
      {
        page: 1,
        ratio: 0,
        updatedAt: 0,
        bookmarks: [
          { page: 3, label: "重点", createdAt: 2 },
          { page: 1, label: "", createdAt: 1 },
          { page: -5, label: "坏", createdAt: 3 },
          { page: 2, label: "乱序", createdAt: 4 },
        ],
      },
      100
    );
    expect(spot.bookmarks.map((b) => b.page)).toEqual([1, 2, 3]);
    expect(spot.bookmarks.find((b) => b.page === 3)?.label).toBe("重点");
  });
  it("空位置回落第 1 页与空书签", () => {
    const empty = normalizeSpot(null, 100);
    expect(empty.page).toBe(1);
    expect(empty.bookmarks).toEqual([]);
  });
  it("spot 键带路径前缀（多文件互不串台）", () => {
    expect(PDF_SPOT_PREFIX.endsWith(":")).toBe(true);
  });
});

describe("全文搜索", () => {
  const pages = ["Alpha beta", "第二页有 Beta 词", "没有这个词", "beta 又出现了 beta"];
  it("大小写不敏感、逐页命中", () => {
    expect(searchPages(pages, "beta").map((h) => h.page)).toEqual([1, 2, 4]);
  });
  it("摘要用【】包住命中词", () => {
    const hit = searchPages(pages, "第二页")[0];
    expect(hit.snippet).toContain("【第二页】");
  });
  it("snippetAround 前后文与省略号", () => {
    const s = snippetAround("前文 FIND 后文", "find", 3);
    expect(s).toContain("【FIND】");
  });
  it("空关键词无命中", () => {
    expect(searchPages(pages, "  ")).toEqual([]);
  });
  it("命中总数封顶 200", () => {
    const many = Array.from({ length: 300 }, () => "beta beta beta");
    expect(searchPages(many, "beta").length).toBe(200);
  });
});
