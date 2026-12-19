import { describe, expect, it } from "vitest";
import { plainText } from "../src/apps/mind/types/model";
import { buildTemplateDoc } from "../src/apps/mind/engine/templates";
import { paintPage, buildSvg, pdfPagesOf } from "../src/apps/mind/engine/export";

/**
 * Zen 聚焦档的 paint 门禁：判定在 paintPage 一处（RenderOptions.focus → ShapePaint.dim），
 * 四条介质各自表达低强调 —— 谁自己算"哪些该暗"就是第二条判定路径（P-2）。
 */

function makeDoc() {
  const doc = buildTemplateDoc({
    id: "f",
    title: "聚焦",
    desc: "",
    layout: "logicRight",
    outline: ["枝一", "  叶一", "枝二", "  叶二", "枝三"].join("\n"),
  });
  return doc;
}

describe("聚焦压暗（paint 层）", () => {
  it("不传 focus：没有任何盒子带 dim", () => {
    const paint = paintPage(makeDoc().pages[0]);
    expect(paint.boxes.some((b) => b.dim)).toBe(false);
  });

  it("focus 指向枝一：它的子树全亮，其余（含根）压暗", () => {
    const page = makeDoc().pages[0];
    const root = page.shapes[page.rootId];
    const byText = (t: string): string => {
      const hit = Object.values(page.shapes).find((s) => plainText(s.text) === t);
      expect(hit, t).toBeDefined();
      return hit!.id;
    };
    const branch1 = byText("枝一");
    const leaf1 = byText("叶一");
    const branch2 = byText("枝二");
    const paint = paintPage(page, { focus: branch1 });
    const dimOf = (t: string): boolean | undefined => {
      const id = byText(t);
      return paint.boxes.find((b) => b.id === id)?.dim;
    };
    expect(dimOf("枝一")).toBeFalsy();
    expect(dimOf("叶一")).toBeFalsy();
    expect(dimOf("枝二")).toBe(true);
    expect(dimOf("叶二")).toBe(true);
    expect(dimOf("枝三")).toBe(true);
    // 根也在暗处：聚焦的是枝，不是从根开始的路径。
    expect(paint.boxes.find((b) => b.id === root.id)?.dim).toBe(true);
    expect(leaf1 && branch2).toBeTruthy();
  });

  it("focus 指向根：整页全亮（根的子树是全图）", () => {
    const page = makeDoc().pages[0];
    const paint = paintPage(page, { focus: page.rootId });
    expect(paint.boxes.some((b) => b.dim)).toBe(false);
  });

  it("focus 指向不存在的 id：等于没传，不压暗也不崩", () => {
    const page = makeDoc().pages[0];
    const paint = paintPage(page, { focus: "ghost" });
    expect(paint.boxes.some((b) => b.dim)).toBe(false);
  });

  it("SVG 介质：暗盒子在 opacity=0.15 的 <g> 里，亮盒子不在", () => {
    const page = makeDoc().pages[0];
    const branch1 = Object.values(page.shapes).find((s) => plainText(s.text) === "枝一")!;
    const svg = buildSvg(page, { focus: branch1.id });
    expect(svg).toContain('opacity="0.15"');
    // 开闭配对：每个暗盒子一组 <g>，不落的组数必然偶数
    const opens = svg.split("<g opacity=").length - 1;
    const closes = svg.split("</g>").length - 1;
    expect(closes).toBeGreaterThanOrEqual(opens);
  });

  it("矢量 PDF 介质：暗盒子的填充色往纸色洗，亮盒子原色", () => {
    const page = makeDoc().pages[0];
    const branch1 = Object.values(page.shapes).find((s) => plainText(s.text) === "枝一")!;
    const paint = paintPage(page, { focus: branch1.id });
    const dimBox = paint.boxes.find((b) => b.dim)!;
    const litBox = paint.boxes.find((b) => !b.dim)!;
    const pages = pdfPagesOf(page, { focus: branch1.id });
    const rects = pages[0].ops.filter((o) => o.k === "rect" && o.fill && o.fill !== "#ffffff");
    const fills = rects.map((o) => (o as { fill: string }).fill);
    expect(fills).toContain(washedLike(dimBox.fill));
    expect(fills).toContain(litBox.fill);
  });
});

/** 与 washToPaper 同公式的独立实现：洗过 = 每个通道都更接近 255 且不完全相同。 */
function washedLike(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (v: number) => Math.round(v + (255 - v) * 0.85);
  const r = ch((n >> 16) & 255);
  const g = ch((n >> 8) & 255);
  const b = ch(n & 255);
  const out = `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
  expect(out, "洗色必须真的变浅").not.toBe(hex.toLowerCase());
  return out;
}
