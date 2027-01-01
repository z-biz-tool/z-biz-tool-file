import { describe, expect, it } from "vitest";
import { importXmind, pngSize } from "../src/apps/mind/engine/import";
import { markIdFromXmind } from "../src/apps/mind/engine/markers";
import { encodeText, writeZip } from "../src/apps/mind/engine/emmx/zip";
import { plainText, type Page } from "../src/apps/mind/types/model";

/**
 * .xmind 结构化导入：大纲文本管道只装文字，图片/备注/标签/链接/标记走结构化旁路直挂 extras；
 * 标记按 marker-id 映射进本仓 engine/markers.ts 的白名单目录（extras.markers）。
 */

/** 最小 PNG：8 字节签名 + IHDR 长度占位 + 大端宽高（pngSize 只看头 24 字节）。 */
const pngW = (w: number, h: number): Uint8Array => {
  const b = new Uint8Array(24);
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((v, i) => (b[i] = v));
  b[11] = 13;
  for (let i = 0; i < 4; i++) b[16 + i] = (w >> ((3 - i) * 8)) & 0xff;
  for (let i = 0; i < 4; i++) b[20 + i] = (h >> ((3 - i) * 8)) & 0xff;
  return b;
};

const byText = (page: Page, t: string) =>
  Object.values(page.shapes).find((s) => plainText(s.text) === t);

const textsOf = (page: Page) => {
  const out: string[] = [];
  const walk = (id: string, depth: number) => {
    out.push("\t".repeat(depth) + plainText(page.shapes[id].text));
    for (const c of page.shapes[id].childIds) walk(c, depth + 1);
  };
  walk(page.rootId, 0);
  return out.join("\n");
};

describe("xmind marker-id 映射到本仓标记目录", () => {
  it("同名直过、各族按前缀兜底、目录外丢弃", () => {
    expect(markIdFromXmind("priority-1")).toBe("priority-1");
    expect(markIdFromXmind("task-done")).toBe("check");
    expect(markIdFromXmind("task-start")).toBe("flag");
    expect(markIdFromXmind("flag-purple")).toBe("flag");
    expect(markIdFromXmind("star-blue")).toBe("star");
    expect(markIdFromXmind("smiley-smile")).toBe("heart");
    expect(markIdFromXmind("priority-10")).toBeUndefined();
    expect(markIdFromXmind("crying-face")).toBeUndefined();
  });
});

describe("pngSize", () => {
  it("读 IHDR 宽高；非 PNG 字节给 undefined", () => {
    expect(pngSize(pngW(320, 200))).toEqual({ w: 320, h: 200 });
    expect(pngSize(encodeText("hello world big data"))).toBeUndefined();
  });
});

describe("xmind 结构化导入（content.json）", () => {
  const sheets = [
    {
      title: "富页",
      rootTopic: {
        title: "根",
        notes: { plain: { content: "根备注" } },
        image: { src: "resources/pic.png", width: 100, height: 40 },
        markers: [{ markerId: "priority-1" }, { markerId: "task-done" }, { markerId: "flag-purple" }],
        labels: ["重要", "待评审"],
        href: "https://example.com/a",
        children: {
          attached: [
            {
              title: "带备注的子",
              notes: { rich: { content: "<p>富文本<b>备注</b></p>" } },
              href: "file://D:/docs/x.pdf",
              markers: [{ markerId: "star-blue" }, { markerId: "priority-9" }],
            },
          ],
        },
      },
    },
  ];

  it("备注 / 标签 / 链接 / 图片 / 标记全部挂上，正文树不变", async () => {
    const zip = await writeZip([
      { name: "content.json", data: encodeText(JSON.stringify(sheets)) },
      { name: "resources/pic.png", data: pngW(64, 32) },
    ]);
    const doc = await importXmind(zip, "D:/x/rich.xmind");
    const page = doc.pages[0];
    const root = byText(page, "根")!;
    const child = byText(page, "带备注的子")!;
    expect(root.extras.note).toBe("根备注");
    expect(child.extras.note).toBe("富文本备注");
    expect(root.extras.labels).toEqual(["重要", "待评审"]);
    expect(root.extras.hyperlink?.kind).toBe("web");
    expect(child.extras.hyperlink?.kind).toBe("file");
    // JSON 里写了宽高就用它（64x32 的 PNG 头只是字节内容）
    expect(root.extras.image).toEqual({ relId: "resources/pic.png", width: 100, height: 40 });
    expect([...(doc.media["resources/pic.png"] ?? [])]).toEqual([...pngW(64, 32)]);
    // 标记映射进本仓目录：未知旗标兜底旗、目录外优先级丢弃、未知 id 不硬造
    expect(root.extras.markers).toEqual(["priority-1", "check", "flag"]);
    expect(child.extras.markers).toEqual(["star"]);
    expect(textsOf(page)).toBe("根\n\t带备注的子");
    expect(page.name).toBe("富页");
  });

  it("JSON 没写宽高时从 PNG 头取", async () => {
    const noDims = [
      { title: "无尺寸", rootTopic: { title: "根", image: { src: "resources/pic.png" } } },
    ];
    const zip = await writeZip([
      { name: "content.json", data: encodeText(JSON.stringify(noDims)) },
      { name: "resources/pic.png", data: pngW(64, 32) },
    ]);
    const doc = await importXmind(zip, "D:/x/nodims.xmind");
    const root = byText(doc.pages[0], "根")!;
    expect(root.extras.image).toEqual({ relId: "resources/pic.png", width: 64, height: 32 });
  });
});

describe("xmind 结构化导入（老版 content.xml）", () => {
  it("备注 / 标签 / 标记 / 图片同样带结构", async () => {
    const xml =
      `<?xml version="1.0"?><xmap-content><sheet><topic id="1"><title>老根</title>` +
      `<notes><plain content="老备注"/></notes><labels><label text="老标签"/></labels>` +
      `<marker-refs><marker-ref marker-id="priority-2"/><marker-ref marker-id="task-start"/></marker-refs>` +
      `<image xlink:href="resources/old.png"/>` +
      `<children><topics type="attached"><topic id="2"><title>老子</title></topic></topics></children>` +
      `</topic></sheet></xmap-content>`;
    const zip = await writeZip([
      { name: "content.xml", data: encodeText(xml) },
      { name: "resources/old.png", data: pngW(10, 20) },
    ]);
    const doc = await importXmind(zip, "D:/x/old.xmind");
    const root = byText(doc.pages[0], "老根")!;
    expect(root.extras.note).toBe("老备注");
    expect(root.extras.labels).toEqual(["老标签"]);
    expect(root.extras.markers).toEqual(["priority-2", "flag"]);
    expect(root.extras.image).toEqual({ relId: "resources/old.png", width: 10, height: 20 });
    expect(textsOf(doc.pages[0])).toBe("老根\n\t老子");
  });
});
