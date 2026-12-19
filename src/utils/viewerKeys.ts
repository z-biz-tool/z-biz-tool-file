/**
 * 全屏看图器的键盘动作映射。
 *
 * 与 mediaKeys.ts 同一思路：映射抽成纯函数才能进 node 单测，
 * 组件里只消费动作不碰键位判断。口径对齐 360 看图：
 * ←/→ 切换、滚轮/+- 缩放、双击全屏、Esc 逐级退出。
 */

export type ViewerKeyAction =
  | "next"
  | "prev"
  | "first"
  | "last"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "orig"
  | "rotateCw"
  | "rotateCcw"
  | "info"
  | "strip"
  | "slideshow"
  | "delete"
  | "fullscreen"
  | "close"
  | null;

export interface ViewerKeyLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export function viewerKeyAction(e: ViewerKeyLike): ViewerKeyAction {
  // 输入法组字/复制粘贴等组合键一律不抢（Ctrl+C 在看图器里没有语义，放行给系统）
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  switch (e.key) {
    case "ArrowRight":
    case "PageDown":
      return "next";
    case "ArrowLeft":
    case "PageUp":
      return "prev";
    case "Home":
      return "first";
    case "End":
      return "last";
    case "=":
    case "+":
      return "zoomIn";
    case "-":
    case "_":
      return "zoomOut";
    case "0":
    case "f":
    case "F":
      return "fit";
    case "1":
      return "orig";
    case "r":
      return "rotateCw";
    case "R":
      return "rotateCcw";
    case "i":
    case "I":
      return "info";
    case "b":
    case "B":
      return "strip";
    case " ":
      return "slideshow";
    case "Delete":
    case "Del":
      return "delete";
    case "F11":
      return "fullscreen";
    case "Escape":
      return "close";
    default:
      return null;
  }
}

/**
 * Esc 的逐级退出顺序由组件根据当前状态决定，这里只表达
 * "有内层浮层先关内层，最后才关看图器" 的口径，供单测与组件共用。
 */
export function escExitOrder(
  state: { slideshow: boolean; fullscreen: boolean; info: boolean },
): ("slideshow" | "fullscreen" | "info" | "viewer")[] {
  const order: ("slideshow" | "fullscreen" | "info" | "viewer")[] = [];
  if (state.slideshow) order.push("slideshow");
  if (state.info) order.push("info");
  if (state.fullscreen) order.push("fullscreen");
  order.push("viewer");
  return order;
}

/**
 * 缩放倍率钳制。min 取"适应窗口"的倍率，max 32 倍（360 看图同量级，
 * 再大只有马赛克没有信息）。0 或负值视为非法，退回 [1,1]。
 */
export function clampScale(scale: number, min: number, max = 32): number {
  const lo = min > 0 ? min : 1;
  const hi = max >= lo ? max : lo;
  return Math.min(hi, Math.max(lo, scale));
}

/**
 * 平移钳制：图比视口大 → 允许在边缘内拖动；图比视口小 → 居中锁死（0）。
 * displayed 为按当前倍率与旋转换算后的显示宽/高。
 */
export function clampOffset(
  offset: number,
  displayed: number,
  viewport: number,
): number {
  if (displayed <= viewport) return 0;
  const limit = (displayed - viewport) / 2;
  return Math.min(limit, Math.max(-limit, offset));
}

/**
 * 光标处缩放后的位移。v 是"图像中心 → 光标"的屏幕向量，
 * 放大 k 倍要保持光标下的图像点不动，中心需反向移动 v*(1-k)。
 */
export function offsetAfterCursorZoom(
  offset: number,
  cursorToCenter: number,
  factor: number,
): number {
  return offset + cursorToCenter * (1 - factor);
}
