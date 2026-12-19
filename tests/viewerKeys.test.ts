import { describe, expect, it } from "vitest";
import {
  clampOffset,
  clampScale,
  escExitOrder,
  offsetAfterCursorZoom,
  viewerKeyAction,
} from "../src/utils/viewerKeys";

describe("viewerKeyAction", () => {
  it("方向键与翻页键映射切换", () => {
    expect(viewerKeyAction({ key: "ArrowRight" })).toBe("next");
    expect(viewerKeyAction({ key: "PageDown" })).toBe("next");
    expect(viewerKeyAction({ key: "ArrowLeft" })).toBe("prev");
    expect(viewerKeyAction({ key: "PageUp" })).toBe("prev");
  });

  it("Home/End 映射首尾", () => {
    expect(viewerKeyAction({ key: "Home" })).toBe("first");
    expect(viewerKeyAction({ key: "End" })).toBe("last");
  });

  it("缩放与贴合", () => {
    expect(viewerKeyAction({ key: "=" })).toBe("zoomIn");
    expect(viewerKeyAction({ key: "+" })).toBe("zoomIn");
    expect(viewerKeyAction({ key: "-" })).toBe("zoomOut");
    expect(viewerKeyAction({ key: "0" })).toBe("fit");
    expect(viewerKeyAction({ key: "f" })).toBe("fit");
    expect(viewerKeyAction({ key: "1" })).toBe("orig");
  });

  it("旋转/信息/胶片条/幻灯片/删除/全屏", () => {
    expect(viewerKeyAction({ key: "r" })).toBe("rotateCw");
    expect(viewerKeyAction({ key: "R" })).toBe("rotateCcw");
    expect(viewerKeyAction({ key: "i" })).toBe("info");
    expect(viewerKeyAction({ key: "b" })).toBe("strip");
    expect(viewerKeyAction({ key: " " })).toBe("slideshow");
    expect(viewerKeyAction({ key: "Delete" })).toBe("delete");
    expect(viewerKeyAction({ key: "F11" })).toBe("fullscreen");
    expect(viewerKeyAction({ key: "Escape" })).toBe("close");
  });

  it("带修饰键的组合不抢（放行系统/浏览器语义）", () => {
    expect(viewerKeyAction({ key: "ArrowRight", ctrlKey: true })).toBeNull();
    expect(viewerKeyAction({ key: "r", metaKey: true })).toBeNull();
    expect(viewerKeyAction({ key: "i", altKey: true })).toBeNull();
    expect(viewerKeyAction({ key: "Delete", ctrlKey: true })).toBeNull();
  });

  it("无语义键返回 null", () => {
    expect(viewerKeyAction({ key: "a" })).toBeNull();
    expect(viewerKeyAction({ key: "Enter" })).toBeNull();
  });
});

describe("escExitOrder", () => {
  it("逐级退出：幻灯片 → 信息 → 全屏 → 关闭", () => {
    expect(
      escExitOrder({ slideshow: true, fullscreen: true, info: true }),
    ).toEqual(["slideshow", "info", "fullscreen", "viewer"]);
  });

  it("只有全屏时 Esc 先退全屏，再按一次才关看图器", () => {
    expect(escExitOrder({ slideshow: false, fullscreen: true, info: false })).toEqual([
      "fullscreen",
      "viewer",
    ]);
  });

  it("裸态 Esc 直接关闭", () => {
    expect(escExitOrder({ slideshow: false, fullscreen: false, info: false })).toEqual([
      "viewer",
    ]);
  });
});

describe("clampScale", () => {
  it("下限是 fitScale，上限 32 倍", () => {
    expect(clampScale(0.05, 0.4)).toBe(0.4);
    expect(clampScale(64, 0.4)).toBe(32);
    expect(clampScale(1.2, 0.4)).toBe(1.2);
  });

  it("非法 fitScale 把下限抬到 1 倍档（0.5 抬到 1，2 保持合法）", () => {
    expect(clampScale(0.5, 0)).toBe(1);
    expect(clampScale(0.5, -1)).toBe(1);
    expect(clampScale(2, 0)).toBe(2);
  });
});

describe("clampOffset", () => {
  it("图小于视口：锁中", () => {
    expect(clampOffset(120, 400, 800)).toBe(0);
    expect(clampOffset(-50, 800, 800)).toBe(0);
  });

  it("图大于视口：钳在边缘内", () => {
    // 1200 宽图在 800 视口里最多拖 ±200
    expect(clampOffset(500, 1200, 800)).toBe(200);
    expect(clampOffset(-500, 1200, 800)).toBe(-200);
    expect(clampOffset(100, 1200, 800)).toBe(100);
  });
});

describe("offsetAfterCursorZoom", () => {
  it("光标在图像中心时中心不动", () => {
    expect(offsetAfterCursorZoom(30, 0, 2)).toBe(30);
  });

  it("放大时反向位移，光标下的点保持不动", () => {
    // 光标在中心右侧 200px，放大 2 倍 → 中心向左移动 200
    expect(offsetAfterCursorZoom(0, 200, 2)).toBe(-200);
    // 缩小 1/2 → 中心向右移 100
    expect(offsetAfterCursorZoom(0, 200, 0.5)).toBe(100);
  });
});
