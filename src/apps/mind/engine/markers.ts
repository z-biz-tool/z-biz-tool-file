/**
 * 主题标记（XMind 叫 icons、亿图叫图标：优先级旗、星标、对勾……）。
 *
 * 全部用**几何 path** 而不是 emoji 字形：矢量 PDF 的标准字体（STSong/Adobe-GB1）
 * 里没有 emoji，字形路线到了导出就缺字。几何在 16×16 的局部坐标里定义，
 * 画布 / SVG / PNG / 矢量 PDF 四条介质平移过去各画各的 —— 形状只定义这一次（P-2）。
 *
 * 白名单与上限在这里收口：extras.markers 是用户配置能碰到的字段（.emmx 的
 * 自造 <Markers> 节点），认不出的 id 整个丢，超上限截断 —— 与主题库/模板的
 * 入库校验同一口径。
 */
import type { Shape } from "../types/model.ts";

export interface MarkerItem {
  d: string;
  fill?: string;
  stroke?: string;
  lineWidth?: number;
}

export interface MarkerSpec {
  id: string;
  label: string;
  items: MarkerItem[];
  texts?: { x: number; y: number; t: string; size: number; fill: string }[];
}

/** 局部坐标 16×16 里的圆（两段半弧拼全圆，A 命令在小数坐标下足够圆）。 */
function circle(d = 14): string {
  const r = d / 2;
  return `M ${8 - r} 8 A ${r} ${r} 0 1 1 ${8 + r} 8 A ${r} ${r} 0 1 1 ${8 - r} 8 Z`;
}

/** 五角星：外接圆 7、内切圆 3，从顶点 (8,1) 顺时针。 */
function star(): string {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const ang = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? 7 : 3;
    const x = 8 + r * Math.cos(ang);
    const y = 8 + r * Math.sin(ang);
    pts.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return `M ${pts[0]} L ${pts.slice(1).join(" L ")} Z`;
}

export const MARKERS: MarkerSpec[] = [
  {
    id: "priority-1",
    label: "优先级 1",
    items: [{ d: circle(), fill: "#e64545" }],
    texts: [{ x: 8, y: 11.3, t: "1", size: 9, fill: "#ffffff" }],
  },
  {
    id: "priority-2",
    label: "优先级 2",
    items: [{ d: circle(), fill: "#e6a23c" }],
    texts: [{ x: 8, y: 11.3, t: "2", size: 9, fill: "#ffffff" }],
  },
  {
    id: "priority-3",
    label: "优先级 3",
    items: [{ d: circle(), fill: "#67c23a" }],
    texts: [{ x: 8, y: 11.3, t: "3", size: 9, fill: "#ffffff" }],
  },
  { id: "star", label: "星标", items: [{ d: star(), fill: "#f5a623" }] },
  {
    id: "flag",
    label: "旗帜",
    items: [{ d: "M 4 15 L 4 2 L 13 5.5 L 4 9 Z", fill: "#e64545" }],
  },
  {
    id: "check",
    label: "完成",
    items: [
      { d: circle(), fill: "#67c23a" },
      { d: "M 4.6 8.4 L 7 10.8 L 11.6 5.4", stroke: "#ffffff", lineWidth: 1.8 },
    ],
  },
  {
    id: "cross",
    label: "取消",
    items: [
      { d: circle(), fill: "#e64545" },
      { d: "M 5.2 5.2 L 10.8 10.8 M 10.8 5.2 L 5.2 10.8", stroke: "#ffffff", lineWidth: 1.8 },
    ],
  },
  {
    id: "question",
    label: "待定",
    items: [{ d: circle(), fill: "#4a7de6" }],
    texts: [{ x: 8, y: 11.3, t: "?", size: 9, fill: "#ffffff" }],
  },
  {
    id: "exclaim",
    label: "注意",
    items: [{ d: circle(), fill: "#e6a23c" }],
    texts: [{ x: 8, y: 11.3, t: "!", size: 9, fill: "#ffffff" }],
  },
  {
    id: "heart",
    label: "喜欢",
    items: [
      {
        d: "M 8 14 C 3 10.5 1.5 7.5 3 5.2 C 4.3 3.2 7 3.4 8 5.6 C 9 3.4 11.7 3.2 13 5.2 C 14.5 7.5 13 10.5 8 14 Z",
        fill: "#e6688a",
      },
    ],
  },
];

export const MARKER_BY_ID: ReadonlyMap<string, MarkerSpec> = new Map(
  MARKERS.map((m) => [m.id, m])
);

/** 一个主题最多同时挂几个标记：多了右上角那排会叠进文字里。 */
export const MARKER_MAX = 6;

/** 白名单过滤 + 上限截断 + 去重：extras.markers 的唯一入口校验。 */
export function sanitizeMarkers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id === "string" && MARKER_BY_ID.has(id) && !seen.has(id)) seen.add(id);
    if (seen.size >= MARKER_MAX) break;
  }
  return [...seen];
}

/** 挂/摘一个标记（主题信息面板点选）；已挂摘、没挂挂，超上限不挂并返回原数组。 */
export function toggleMarker(shape: Shape, id: string): string[] | undefined {
  const cur = sanitizeMarkers(shape.extras.markers);
  if (!MARKER_BY_ID.has(id)) return cur.length ? cur : undefined;
  const next = cur.includes(id) ? cur.filter((m) => m !== id) : [...cur, id];
  if (next.length > MARKER_MAX) return cur.length ? cur : undefined;
  return next.length ? next : undefined;
}

/**
 * XMind marker-id → 本目录 id。同名的直接过；其余按前缀落到目录里最接近的一枚：
 * task-* 里只有 done 是「完成」，其余是过程态统一落到旗标；priority-4..9 目录里没有
 * 对应档位，丢弃而不是硬造（画出来是问号不如不导）。
 */
export function markIdFromXmind(id: string): string | undefined {
  if (MARKER_BY_ID.has(id)) return id;
  if (id === "task-done") return "check";
  if (id.startsWith("task-")) return "flag";
  if (id.startsWith("flag-")) return "flag";
  if (id.startsWith("star-")) return "star";
  if (id === "symbol-question") return "question";
  if (id === "symbol-exclam") return "exclaim";
  if (id.startsWith("people") || id.startsWith("smiley")) return "heart";
  return undefined;
}

/**
 * 盒子右上角一排标记的落位：从右上角往左排，贴盒子内边距。
 * 返回每个标记的 translate 原点 —— 画布/SVG/PDF 共用同一份几何，谁都不许自己排。
 */
export function markerAnchors(
  box: { x: number; y: number; w: number },
  count: number
): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ x: box.x + box.w - 20 - i * 18, y: box.y + 4 });
  }
  return out;
}
