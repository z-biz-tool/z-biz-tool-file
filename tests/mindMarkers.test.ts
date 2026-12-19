import { describe, expect, it } from "vitest";
import { plainText } from "../src/apps/mind/types/model";
import { buildTemplateDoc, pageToTemplate } from "../src/apps/mind/engine/templates";
import {
  MARKERS,
  MARKER_BY_ID,
  MARKER_MAX,
  markerAnchors,
  sanitizeMarkers,
  toggleMarker,
} from "../src/apps/mind/engine/markers";
import { paintPage } from "../src/apps/mind/engine/export";
import { parseEmmx, writeEmmx } from "../src/apps/mind/engine/emmx/codec";
import { readZip, decodeBytes } from "../src/apps/mind/engine/emmx/zip";

/**
 * 主题标记（markers）：几何白名单、paint 映射、.emmx 自造 <Markers> 节点往返，
 * 外加一条 ImageRef 重复回归（SHAPE_OWN_TAGS 漏登记会让改过的主题越攒越多节点）。
 */

function docWithMarkers() {
  const doc = buildTemplateDoc({
    id: "m",
    title: "标记",
    desc: "",
    layout: "logicRight",
    outline: ["枝一", "枝二"].join("\n"),
  });
  const page = doc.pages[0];
  const root = page.shapes[page.rootId];
  const b1 = root.childIds[0];
  const shaped = {
    ...doc,
    pages: [
      {
        ...page,
        shapes: {
          ...page.shapes,
          [b1]: { ...page.shapes[b1], extras: { ...page.shapes[b1].extras, markers: ["priority-1", "star"] } },
        },
      },
    ],
  };
  return { doc: shaped, b1 };
}

describe("标记注册表与校验", () => {
  it("id 唯一、每个标记都有几何，优先级类带数字文本", () => {
    const ids = MARKERS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of MARKERS) {
      expect(m.items.length, m.id).toBeGreaterThan(0);
      expect(m.label.trim(), m.id).not.toBe("");
    }
    for (const id of ["priority-1", "priority-2", "priority-3", "question", "exclaim"]) {
      expect(MARKER_BY_ID.get(id)?.texts?.length, id).toBeGreaterThan(0);
    }
  });

  it("sanitizeMarkers：白名单过滤、去重、截断、非数组给空", () => {
    expect(sanitizeMarkers(["priority-1", "star", "ghost", "priority-1"])).toEqual([
      "priority-1",
      "star",
    ]);
    expect(sanitizeMarkers(["a", "b"]).length).toBeLessThanOrEqual(MARKER_MAX);
    expect(sanitizeMarkers("junk")).toEqual([]);
    expect(sanitizeMarkers(undefined)).toEqual([]);
  });

  it("toggleMarker：挂/摘/超上限不挂/未知 id 不动", () => {
    const shape = { extras: { markers: ["star"] } } as never;
    expect(toggleMarker(shape as never, "priority-1")).toEqual(["star", "priority-1"]);
    expect(toggleMarker({ extras: { markers: ["star", "priority-1"] } } as never, "priority-1")).toEqual([
      "star",
    ]);
    const full = { extras: { markers: sanitizeMarkers(MARKERS.map((m) => m.id)) } };
    // full 的前 6 枚不含 cross：挂第 7 枚被上限挡住，原样返回
    expect(toggleMarker(full as never, "cross")).toEqual(full.extras.markers);
    // 已在列表里的枚数再点 = 摘，哪怕列表是满的也允许
    expect(toggleMarker(full as never, "priority-1")).toEqual(full.extras.markers.filter((m) => m !== "priority-1"));
    expect(toggleMarker({ extras: {} } as never, "ghost")).toBeUndefined();
  });

  it("markerAnchors 从右上角往左排，互不重叠", () => {
    const a = markerAnchors({ x: 100, y: 50, w: 200 }, 3);
    expect(a[0]).toEqual({ x: 280, y: 54 });
    expect(a[1].x).toBe(a[0].x - 18);
    expect(a[2].x).toBe(a[1].x - 18);
  });
});

describe("标记的 paint 与 .emmx 往返", () => {
  it("paintPage：extras.markers 进 ShapePaint（白名单已滤，未知 id 不进）", () => {
    const { doc, b1 } = docWithMarkers();
    const paint = paintPage(doc.pages[0]);
    const box = paint.boxes.find((b) => b.id === b1)!;
    expect(box.markers).toEqual(["priority-1", "star"]);
  });

  it("存盘再开：标记原样回来", async () => {
    const { doc, b1 } = docWithMarkers();
    const zip = await writeEmmx(doc);
    const { doc: back, warnings } = await parseEmmx(zip);
    expect(warnings).toEqual([]);
    expect(back.pages[0].shapes[b1].extras.markers).toEqual(["priority-1", "star"]);
  });

  it("回归：改过一次的主题不产生重复的 ImageRef/Markers 节点（SHAPE_OWN_TAGS）", async () => {
    const { doc, b1 } = docWithMarkers();
    const first = await writeEmmx(doc);
    const { doc: back } = await parseEmmx(first);
    // 给已有 ImageRef 的主题再加一个标记 → 签名变 → buildShape 重建 → 原样带回与重建不能同时发生
    const page = back.pages[0];
    const withImage = {
      ...page,
      shapes: {
        ...page.shapes,
        [b1]: {
          ...page.shapes[b1],
          extras: { ...page.shapes[b1].extras, image: { relId: "ai-x.png", width: 10, height: 10 } },
          media: undefined,
        },
      },
    };
    const doc2 = { ...back, media: { "ai-x.png": new Uint8Array([1, 2, 3]) }, pages: [withImage] };
    const second = await writeEmmx(doc2);
    const entries = await readZip(second);
    const pageEntry = entries.find((e) => /page\/.*\.xml$/i.test(e.name))!;
    const xml = decodeBytes(pageEntry.data);
    expect(xml.match(/<ImageRef/g)?.length ?? 0, "ImageRef 只许出现一次").toBe(1);
    expect(xml.match(/<Markers/g)?.length ?? 0, "Markers 只许出现一次").toBe(1);
  });
});
