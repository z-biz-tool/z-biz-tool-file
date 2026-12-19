import { describe, expect, it } from "vitest";
import { createDocument, createPage } from "../src/apps/mind/model/factory";
import { insertOutline } from "../src/apps/mind/engine/outline";
import { attachImageToShape, imageMediaName } from "../src/apps/mind/engine/diagram";
import { parseEmmx, writeEmmx } from "../src/apps/mind/engine/emmx/codec";

/**
 * AI 图 .emmx 往返：字节进 doc.media（zip 的 media/ 容器），引用进 extras.image
 * （自造 <ImageRef> 节点）。此前只做了写侧（落图），存盘再开引用会丢 —— 这里把
 * "存 → 开"两个方向都钉住，谁再动 codec 的媒体通路先红这里。
 */

function makeDocWithImage() {
  const page0 = createPage("中心主题");
  const r = insertOutline(
    page0,
    page0.rootId,
    ["分支一", "  孙主题"].join("\n"),
    "appendChildren",
    true
  );
  const page = attachImageToShape(r.page, r.ids[1], 320, 240);
  const relId = imageMediaName(r.ids[1]);
  // 8 字节假 PNG：codec 不解图片，只搬字节；内容是什么无所谓，回得来一样就行。
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const base = createDocument("中心主题");
  const doc = { ...base, pages: [page], activePageId: page.id, media: { [relId]: bytes } };
  return { doc, relId, shapeId: r.ids[1], bytes };
}

describe("AI 图 .emmx 往返", () => {
  it("存盘：裸键归一到 media/ 容器，zip 里找得到 media/<relId>", async () => {
    const { doc, relId } = makeDocWithImage();
    const bytes = await writeEmmx(doc);
    expect(bytes.length).toBeGreaterThan(0);
    const name = `media/${relId}`;
    const needle = [...name].map((c) => c.charCodeAt(0));
    let hit = -1;
    outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
      hit = i;
      break;
    }
    expect(hit, `zip 里没找到 ${name}`).toBeGreaterThanOrEqual(0);
  });

  it("回读：extras.image 引用接回，media 键归一回裸名", async () => {
    const { doc, relId, shapeId, bytes: png } = makeDocWithImage();
    const zip = await writeEmmx(doc);
    const { doc: back, warnings } = await parseEmmx(zip);
    expect(warnings).toEqual([]);
    const page = back.pages[0];
    const img = page.shapes[shapeId].extras.image;
    expect(img).toBeDefined();
    expect(img!.relId).toBe(relId);
    expect(img!.width).toBe(320);
    expect(img!.height).toBe(240);
    // 键归一：裸键直接对上 relId，字节逐个一致。
    expect(back.media[relId]).toBeDefined();
    expect([...back.media[relId]]).toEqual([...png]);
  });
});
