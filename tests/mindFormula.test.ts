import { describe, expect, it } from "vitest";
import { createDocument } from "../src/apps/mind/model/factory";
import { insertChild, updateExtras } from "../src/apps/mind/engine/tree";
import { measureShape } from "../src/apps/mind/engine/layout";
import { paintPage } from "../src/apps/mind/engine/export";
import { formulaChip, renderSvg } from "../src/apps/mind/engine/export/svg";
import { parseEmmx, writeEmmx } from "../src/apps/mind/engine/emmx/codec";
import { decodeBytes, readZip } from "../src/apps/mind/engine/emmx/zip";

/**
 * 公式（extras.formula）：LaTeX 源码存 .emmx 的 FormulaData（我们的扩展键）、
 * 布局留章高、画布/SVG 画等宽章 —— 从存盘往返到绘制数据钉成一条线。
 */

const LATEX = "\\int_0^1 x^2\\,dx = \\frac{1}{3}";

function docWithFormula() {
  const doc = createDocument("公式往返");
  const page = doc.pages[0];
  const r = insertChild(page, page.rootId, "带公式");
  const shaped = updateExtras(r.page, r.id, { formula: { latex: LATEX } });
  return { doc: { ...doc, pages: [shaped], activePageId: shaped.id }, id: r.id };
}

describe("公式 .emmx 往返", () => {
  it("存盘再开：LaTeX 原样回来，无告警", async () => {
    const { doc, id } = docWithFormula();
    const { doc: back, warnings } = await parseEmmx(await writeEmmx(doc));
    expect(warnings).toEqual([]);
    expect(back.pages[0].shapes[id].extras.formula?.latex).toBe(LATEX);
  });

  it("往返幂等：再存一次 XML 里只有一份 FormulaData", async () => {
    const { doc } = docWithFormula();
    const first = await parseEmmx(await writeEmmx(doc));
    const second = await parseEmmx(await writeEmmx(first.doc));
    expect(second.doc.pages[0].shapes).toEqual(first.doc.pages[0].shapes);
    const entries = await readZip(await writeEmmx(first.doc));
    const xml = decodeBytes(entries.find((e) => /page\/.*\.xml$/i.test(e.name))!.data);
    expect(xml.match(/<FormulaData/g)?.length ?? 0).toBe(1);
  });

  it("没写公式的文档不凭空长出 FormulaData", async () => {
    const zip = await writeEmmx(createDocument("没公式"));
    const entries = await readZip(zip);
    const xml = entries.map((e) => decodeBytes(e.data)).join("\n");
    expect(xml).not.toContain("FormulaData");
  });
});

describe("公式的布局与绘制", () => {
  it("measureShape：公式抬高盒高并给出 formulaH", () => {
    const doc = createDocument("量高");
    const page = doc.pages[0];
    const r = insertChild(page, page.rootId, "带公式");
    const plain = measureShape(r.page.shapes[r.id]);
    const withFormula = updateExtras(r.page, r.id, { formula: { latex: LATEX } });
    const measured = measureShape(withFormula.shapes[r.id]);
    expect(measured.h).toBeGreaterThan(plain.h);
    expect(measured.formulaH).toBeGreaterThan(0);
    expect(plain.formulaH).toBe(0);
  });

  it("paintPage → formulaChip：源码进公式章，renderSvg 画出来", () => {
    const { doc, id } = docWithFormula();
    const paint = paintPage(doc.pages[0]);
    const box = paint.boxes.find((b) => b.id === id)!;
    expect(box.formula?.latex).toBe(LATEX);
    expect(box.formula?.h).toBeGreaterThan(0);
    const fc = formulaChip(box);
    expect(fc).not.toBeNull();
    expect(fc!.lines.join("")).toBe(LATEX);
    const svg = renderSvg(paint);
    expect(svg).toContain("stroke-dasharray=\"3 2\"");
    expect(svg).toContain("Consolas");
  });
});
