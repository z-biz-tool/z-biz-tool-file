/**
 * 标签色板 —— 单独成文件，不与 TagEditModal 放一起。
 *
 * 2026-11-06 性能优化：TagEditModal 整个拆出启动包（只有点开标签编辑才需要），
 * 但 App.tsx 还有一处要**同步**读标签颜色（列表里渲染彩色 Tag）。
 * 如果 `getTagColor` 继续留在 TagEditModal.tsx 里，App.tsx 就得静态 import
 * 那个文件 —— 于是整个弹窗（连它拖进来的 antd Form / Select）又回到首屏包里，
 * 拆包等于白做。
 *
 * 所以把纯函数挪到这儿：它不带任何 React / antd 依赖，
 * 静态 import 的代价只有几百字节。
 */

/** 标签可选的颜色名（与 TagEditModal 里的选择项保持一致） */
export const TAG_COLORS = [
  { value: "", label: "无" },
  { value: "red", label: "红", color: "#f5222d" },
  { value: "orange", label: "橙", color: "#fa8c16" },
  { value: "yellow", label: "黄", color: "#fadb14" },
  { value: "green", label: "绿", color: "#52c41a" },
  // 蓝这一档跟全站主色走「墨青」（designTokens 的 #0f766e），不再用 antd 默认蓝 #1677ff
  { value: "blue", label: "青", color: "#0f766e" },
  { value: "purple", label: "紫", color: "#722ed1" },
  { value: "gray", label: "灰", color: "#8c8c8c" },
] as const;

const COLOR_HEX: Record<string, string> = {
  red: "#f5222d",
  orange: "#fa8c16",
  yellow: "#fadb14",
  green: "#52c41a",
  blue: "#0f766e",
  purple: "#722ed1",
  gray: "#8c8c8c",
};

/** 取标签颜色的十六进制值；未知颜色名返回 undefined（交给 antd Tag 用默认色） */
export function getTagColor(name: string): string | undefined {
  return COLOR_HEX[name];
}

/**
 * 标签 chip 上的字色：按底色亮度选黑或白。
 *
 * 原来一律写 `color: "#fff"`，于是黄底（#fadb14）配白字 ≈ 1.4:1 —— 契约八.3
 * 「文字与背景对比度可读」，而这个 chip 恰好是最常被扫到的那一行。
 */
export function getTagTextColor(bg: string | undefined): string {
  if (!bg) return "#fff";
  const m = /^#?([0-9a-f]{6})$/i.exec(bg.trim());
  if (!m) return "#fff";
  const hex = m[1];
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  // 亮度 > 0.36 时白字就过不了 4.5:1，换深色字
  return luminance > 0.36 ? "rgba(0,0,0,0.88)" : "#fff";
}
