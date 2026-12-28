/**
 * 顶栏（TabsBar）布局契约：
 * 1) 整条可拖 —— Tauri 2.12 的 drag.js 对裸 data-tauri-drag-region 只认「直接点在自己身上」，
 *    顶栏被子元素铺满后哪里都拖不动，必须用 "deep" 才认子树里的非交互元素。
 * 2) 路径栏有 maxWidth 上限，超宽窗口剩下的空间要由动作区 marginLeft:auto 吃掉，
 *    否则动作区与窗口三键挂在路径栏后面停在半空，而不是贴窗口最右。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const TABS_BAR = readFileSync(new URL("../src/components/TabsBar.tsx", import.meta.url), "utf8");

describe("标题栏拖拽契约", () => {
  it("拖拽区用 deep，子元素上的点击也能拖窗口", () => {
    expect(TABS_BAR).toContain('data-tauri-drag-region="deep"');
  });

  it("不存在只写裸属性的 drag-region（会退化成只有元素本身可拖）", () => {
    expect(TABS_BAR).not.toMatch(/data-tauri-drag-region(?![=])/);
  });
});

describe("标题栏右对齐契约", () => {
  it("有 trailing 时动作区 marginLeft:auto，右侧动作贴窗口最右", () => {
    expect(TABS_BAR).toContain('marginLeft: trailing ? "auto"');
  });

  it("路径栏插槽不再用 margin auto 居中（会被右侧 auto 中和）", () => {
    expect(TABS_BAR).not.toContain('margin: tabs.length > 0 ? "0 8px" : "0 auto"');
  });
});
