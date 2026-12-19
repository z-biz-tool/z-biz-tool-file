import { describe, expect, it } from "vitest";
import { createPage } from "../src/apps/mind/model/factory";
import { insertOutline } from "../src/apps/mind/engine/outline";
import {
  FORMATS,
  SAVE_AS_FORMATS,
  exportArtifact,
  formatOf,
  type ExportFormat,
} from "../src/apps/mind/engine/export/index";

/**
 * 导出格式表（FORMATS）的门禁 —— engine/export/index.ts 的注释点名要这一份：
 * "表里有一项、switch 里没有分支"只有运行时才炸，这里把那张表钉住。
 */

function makePage() {
  const page = createPage("中心主题");
  const r = insertOutline(
    page,
    page.rootId,
    ["分支一", "  孙主题", "分支二"].join("\n"),
    "appendChildren",
    true
  );
  return r.page;
}

describe("FORMATS 表完整性", () => {
  it("ExportFormat 联合类型的每个成员都在表里（加格式漏登记时这里先红）", () => {
    // Record 全键覆盖：联合类型新增成员而这张表没补时，TS 编译直接报缺键。
    const unionMembers: Record<ExportFormat, true> = {
      emmx: true,
      svg: true,
      png: true,
      jpg: true,
      pdf: true,
      "pdf-vector": true,
      md: true,
      txt: true,
      csv: true,
      opml: true,
      html: true,
      json: true,
      "slides-md": true,
    };
    expect(new Set(FORMATS.map((f) => f.id))).toEqual(new Set(Object.keys(unionMembers)));
  });

  it("表内没有重复 id，且每项的 label/ext/mime 都非空", () => {
    const ids = FORMATS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of FORMATS) {
      expect(f.label.trim(), f.id).not.toBe("");
      expect(f.ext.trim(), f.id).not.toBe("");
      expect(f.mime.trim(), f.id).not.toBe("");
    }
  });

  it("needsCanvas 只标在 png/jpg/pdf（位图）三项上，其余都能在 node 里测", () => {
    expect(FORMATS.filter((f) => f.needsCanvas).map((f) => f.id).sort()).toEqual([
      "jpg",
      "pdf",
      "png",
    ]);
  });

  it("formatOf：认识的 id 原样返回，不认识的回落到第一项而不是抛错", () => {
    expect(formatOf("md").ext).toBe("md");
    expect(formatOf("nope" as ExportFormat)).toBe(FORMATS[0]);
  });
});

describe("SAVE_AS_FORMATS 与导出引擎的边界", () => {
  it("另存为格式必须出现在 FORMATS 里（导出对话框按组渲染这张表）", () => {
    for (const id of SAVE_AS_FORMATS) {
      expect(FORMATS.some((f) => f.id === id)).toBe(true);
    }
  });

  it("emmx 走导出引擎会被明确拒绝，指向「另存为」那条路", async () => {
    await expect(exportArtifact(makePage(), "emmx")).rejects.toThrow(/另存为/);
  });
});

describe("纯函数格式：node 里直接出产物", () => {
  const CASES: Array<{ id: ExportFormat; probe: RegExp }> = [
    { id: "svg", probe: /<svg/ },
    { id: "md", probe: /^#/ },
    { id: "slides-md", probe: /^## /m },
    { id: "txt", probe: /分支一/ },
    { id: "csv", probe: /分支一/ },
    { id: "opml", probe: /<opml/i },
    { id: "html", probe: /<html/i },
    { id: "json", probe: /\{/ },
    { id: "pdf-vector", probe: /^%PDF-/ },
  ];

  for (const { id, probe } of CASES) {
    it(`${id}：产物非空、扩展名与 mime 同表、内容可辨识`, async () => {
      const page = makePage();
      const spec = FORMATS.find((f) => f.id === id)!;
      const a = await exportArtifact(page, id);
      expect(a.bytes.length).toBeGreaterThan(0);
      expect(a.name.endsWith(`.${spec.ext}`)).toBe(true);
      expect(a.mime).toBe(spec.mime);
      expect(a.format).toBe(id);
      const text = new TextDecoder().decode(a.bytes);
      expect(probe.test(text), `${id} 的内容探针没命中`).toBe(true);
    });
  }

  it("csv 带 BOM：Excel 打开中文列不乱码", async () => {
    const a = await exportArtifact(makePage(), "csv");
    expect(a.bytes[0]).toBe(0xef);
    expect(a.bytes[1]).toBe(0xbb);
    expect(a.bytes[2]).toBe(0xbf);
  });
});

describe("画布格式：node 里必须给出明确失败，不静默出空图", () => {
  for (const id of ["png", "jpg", "pdf"] as ExportFormat[]) {
    it(`${id} 在无 WebView 环境下 rejects`, async () => {
      await expect(exportArtifact(makePage(), id)).rejects.toThrow();
    });
  }
});
