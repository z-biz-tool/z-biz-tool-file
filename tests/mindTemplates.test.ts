import { describe, expect, it } from "vitest";
import { plainText } from "../src/apps/mind/types/model";
import {
  TEMPLATES,
  buildTemplateDoc,
  pageToTemplate,
  sanitizeUserTemplates,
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

describe("存为模板（pageToTemplate）与入库校验（sanitizeUserTemplates）", () => {
  /** 整树标签（按 childIds 顺序），两份文档比对结构用。 */
  function labelTree(page: ReturnType<typeof buildTemplateDoc>["pages"][number], id: string): string {
    const s = page.shapes[id];
    return `${plainText(s.text)}{${s.childIds.map((c) => labelTree(page, c)).join(",")}}`;
  }

  it("pageToTemplate ↔ buildTemplateDoc 往返：标题、布局、整树结构都不丢", () => {
    const t0 = TEMPLATES.find((x) => x.id === "project-plan")!;
    const doc = buildTemplateDoc(t0);
    const t1 = { ...pageToTemplate(doc.pages[0]), id: "rt", createdAt: 1 };
    expect(t1.title).toBe(t0.title);
    expect(t1.layout).toBe(t0.layout);
    const doc2 = buildTemplateDoc(t1);
    const p1 = doc.pages[0];
    const p2 = doc2.pages[0];
    expect(labelTree(p2, p2.rootId)).toBe(labelTree(p1, p1.rootId));
  });

  it("浮动主题不入模板（连它的子树一起跳过）：模板是结构起步，浮动件跟文档走", () => {
    const doc = buildTemplateDoc(TEMPLATES[0]);
    const page = doc.pages[0];
    const root = page.shapes[page.rootId];
    const first = page.shapes[root.childIds[0]];
    const floated = { ...page, shapes: { ...page.shapes, [first.id]: { ...first, floating: true } } };
    const t = pageToTemplate(floated);
    const rebuilt = buildTemplateDoc({ ...t, id: "x", createdAt: 1 }).pages[0];
    expect(labelTree(rebuilt, rebuilt.rootId)).not.toContain(plainText(first.text));
  });

  it("sanitizeUserTemplates：认不出的整条丢，合法的保全（含缺省字段补默认）", () => {
    const good = {
      id: "u1",
      title: "周计划",
      layout: "balanced",
      outline: "周一\n  上午\n周二",
      createdAt: 1700000000000,
    };
    expect(
      sanitizeUserTemplates([
        good,
        { ...good, id: "" }, // 没 id
        { ...good, id: "u2", title: "  " }, // 空标题
        { ...good, id: "u3", layout: "diagonal" }, // 布局码不认得
        { ...good, id: "u4", outline: "   " }, // 大纲没内容
        { ...good, id: "u5", desc: 42 }, // desc 类型坏了 → 补 ""
        "not-an-object",
        null,
      ])
    ).toEqual([
      { ...good, desc: "", createdAt: 1700000000000 },
      { ...good, id: "u5", desc: "", createdAt: 1700000000000 },
    ]);
    expect(sanitizeUserTemplates("junk")).toEqual([]);
    expect(sanitizeUserTemplates(undefined)).toEqual([]);
  });
});
