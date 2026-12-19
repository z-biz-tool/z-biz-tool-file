import { describe, expect, it } from "vitest";
import { plainText } from "../src/apps/mind/types/model";
import {
  TEMPLATES,
  buildTemplateDoc,
  templatePreviewSvg,
} from "../src/apps/mind/engine/templates";

describe("模板库", () => {
  it("模板清单非空，id 唯一，字段齐全", () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(6);
    const ids = TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of TEMPLATES) {
      expect(t.title.trim()).not.toBe("");
      expect(t.desc.trim()).not.toBe("");
      expect(t.outline.trim()).not.toBe("");
    }
  });

  it("buildTemplateDoc：根主题文字 = 模板标题，大纲按层级挂进树", () => {
    const t = TEMPLATES.find((x) => x.id === "swot")!;
    const doc = buildTemplateDoc(t);
    expect(doc.pages).toHaveLength(1);
    const page = doc.pages[0];
    const root = page.shapes[page.rootId];
    // 根的文字是模板标题（createPage(title)），大纲从一级分支写起。
    expect(root.childIds.length).toBe(4);
    const labels = root.childIds.map((id) => plainText(page.shapes[id].text));
    expect(labels.join("|")).toMatch(/优势/);
    expect(labels.join("|")).toMatch(/劣势/);
    expect(labels.join("|")).toMatch(/机会/);
    expect(labels.join("|")).toMatch(/威胁/);
    // 二级：每个象限下有一条占位提示行。
    const firstChild = page.shapes[root.childIds[0]];
    expect(firstChild.childIds.length).toBe(1);
  });

  it("每个模板都能建出合法文档（大纲没有跳层、没有空主题）", () => {
    for (const t of TEMPLATES) {
      const doc = buildTemplateDoc(t);
      const page = doc.pages[0];
      const root = page.shapes[page.rootId];
      expect(root.childIds.length, t.id).toBeGreaterThan(0);
      for (const s of Object.values(page.shapes)) {
        expect(plainText(s.text).trim(), t.id).not.toBe("");
      }
    }
  });

  it("templatePreviewSvg：是内联 SVG，主题文字被转义，不引外部资源", () => {
    for (const t of TEMPLATES) {
      const svg = templatePreviewSvg(t);
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg.endsWith("</svg>")).toBe(true);
      expect(svg).not.toMatch(/<script|<image|href=/i);
    }
    // 带特殊字符的行要被转义，不能把 < 顶进 markup。
    const evil = templatePreviewSvg({
      id: "x",
      title: "x",
      desc: "",
      layout: "balanced",
      outline: "<b>粗体</b>",
    });
    expect(evil).toContain("&lt;b&gt;");
    expect(evil).not.toContain("<b>");
  });
});
