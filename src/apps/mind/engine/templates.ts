/**
 * 模板库：预置结构模板（对标 XMind / MindMaster 的模板画廊起步能力）。
 *
 * 模板只有三样东西：标题、布局码、一段缩进大纲。建文档走的是
 * createDocument + insertOutline —— 与「从 Markdown 导入」完全同一条解析路，
 * 不另发明树构造器：模板坏了大纲，坏的是导入也会坏的那一处，修一处两头都好。
 * 缩略图是 layout 引擎外的简笔 SVG（templatePreviewSvg），纯字符串，
 * 不引布局引擎 —— 开始页挂十张卡不该把布局计算跑一遍。
 */
import type { DocumentModel, LayoutCode, Page } from "../types/model.ts";
import { plainText } from "../types/model.ts";
import { createDocument } from "../model/factory.ts";
import { insertOutline, parseOutline } from "./outline.ts";
import { updateText } from "./tree.ts";

export interface MindTemplate {
  /** 稳定 id，卡片 key 与测试锚点用。 */
  id: string;
  /** 中心主题文字，也是文档标题。 */
  title: string;
  desc: string;
  layout: LayoutCode;
  /** 缩进大纲（两空格一层，markdown=true 语义）：根主题的文字走 title，大纲从一级分支写起。 */
  outline: string;
}

export const TEMPLATES: MindTemplate[] = [
  {
    id: "swot",
    title: "SWOT 分析",
    desc: "优势 / 劣势 / 机会 / 威胁四象限",
    layout: "balanced",
    outline: [
      "优势 Strengths",
      "  想一条写一条",
      "劣势 Weaknesses",
      "  想一条写一条",
      "机会 Opportunities",
      "  想一条写一条",
      "威胁 Threats",
      "  想一条写一条",
    ].join("\n"),
  },
  {
    id: "project-plan",
    title: "项目计划",
    desc: "目标拆解到里程碑与分工",
    layout: "balancedDown",
    outline: [
      "项目目标",
      "  交付物清单",
      "  验收标准",
      "里程碑",
      "  立项（第 1 周）",
      "  中期评审（第 4 周）",
      "  交付验收（第 8 周）",
      "分工",
      "  负责人 A：需求与验收",
      "  负责人 B：开发",
      "风险与对策",
      "  进度延期 → 缩减范围",
    ].join("\n"),
  },
  {
    id: "meeting-notes",
    title: "会议纪要",
    desc: "议题、结论、行动项一页收拢",
    layout: "logicRight",
    outline: [
      "参会人",
      "议题一：进度同步",
      "  结论：……",
      "议题二：问题决策",
      "  结论：……",
      "行动项",
      "  事项 / 负责人 / 截止日",
      "下次会议时间",
    ].join("\n"),
  },
  {
    id: "brainstorm",
    title: "头脑风暴",
    desc: "先发散后收敛，不判对的自由联想",
    layout: "balanced",
    outline: [
      "想法方向 A",
      "  点子 1",
      "  点子 2",
      "想法方向 B",
      "  点子 1",
      "  点子 2",
      "想法方向 C",
      "  点子 1",
      "收敛：值得往下走的 3 条",
    ].join("\n"),
  },
  {
    id: "book-notes",
    title: "读书笔记",
    desc: "章节骨架 + 摘录 + 自己的话",
    layout: "treeRight",
    outline: [
      "全书一句话",
      "第 1 章",
      "  摘录：……",
      "  我的理解：……",
      "第 2 章",
      "  摘录：……",
      "  我的理解：……",
      "读完的行动清单",
    ].join("\n"),
  },
  {
    id: "study-plan",
    title: "学习计划",
    desc: "科目 × 周次的两层展开",
    layout: "treeDownSym",
    outline: [
      "目标：……",
      "第 1 周",
      "  内容",
      "  练习",
      "第 2 周",
      "  内容",
      "  练习",
      "检验方式",
      "  自测 / 输出一篇笔记",
    ].join("\n"),
  },
  {
    id: "travel",
    title: "旅行攻略",
    desc: "行程、预算、装备清单",
    layout: "logicClockwise",
    outline: [
      "行程",
      "  第 1 天：……",
      "  第 2 天：……",
      "预算",
      "  交通 / 住宿 / 餐饮 / 门票",
      "装备清单",
      "  证件",
      "  衣物",
      "备注：当地紧急联系方式",
    ].join("\n"),
  },
  {
    id: "product-req",
    title: "产品需求梳理",
    desc: "用户故事 → 功能 → 优先级",
    layout: "rightOnly",
    outline: [
      "目标用户",
      "  用户故事：作为……我想要……",
      "功能清单",
      "  必做（P0）",
      "  应做（P1）",
      "  可缓（P2）",
      "不做清单",
      "  明确写下来防止范围膨胀",
    ].join("\n"),
  },
  {
    id: "year-review",
    title: "年度总结",
    desc: "成果、不足、明年三件事",
    layout: "treeRight",
    outline: [
      "今年做成了什么",
      "  一条一项，带数字",
      "没做成的与原因",
      "学到的东西",
      "明年的三件事",
      "  事项 / 衡量标准",
    ].join("\n"),
  },
  {
    id: "weekly-report",
    title: "周报",
    desc: "本周产出 / 下周计划 / 需要的支持",
    layout: "logicRight",
    outline: [
      "本周产出",
      "  事项 / 结果 / 数据",
      "下周计划",
      "  事项 / 目标",
      "风险与需要的支持",
      "  找谁 / 要什么",
    ].join("\n"),
  },
];

/** 由模板建文档：与「Markdown 导入」同一条 insertOutline 解析路，见文件头注释。 */
export function buildTemplateDoc(t: MindTemplate): DocumentModel {
  const doc = createDocument(t.title, t.layout);
  let page = doc.pages[0];
  // createDocument 只把标题落在 Page.name 上，根主题文字是 factory 默认值——
  // 「SWOT 分析」模板开出来根节点却写着"中心主题"，模板名就成了摆设。
  // 模板标题既当页名也当根文字，pageToTemplate 读根文字往返才对得上。
  page = updateText(page, page.rootId, t.title);
  const r = insertOutline(page, page.rootId, t.outline, "appendChildren", true);
  return { ...doc, pages: [r.page] };
}

/** 用户自己存的模板（"我的模板"）：形状与内置一致，多一个落库时间供排序与展示。 */
export interface UserTemplate extends MindTemplate {
  createdAt: number;
}

/**
 * 当前页 → 模板（「存为模板」那条路）。
 *
 * 大纲用整树直走而不是 outlineRows / toMarkdown：那两个走"大纲行"，折叠的分支不出行，
 * 存模板时折叠内容会被静默丢掉 —— 用户存的是"这份文档长什么样"，不该受当下视图影响。
 * 浮动主题不入模板：模板是结构起步，浮动件（AI 图、便签这类）跟着文档走才有意义。
 */
export function pageToTemplate(page: Page): MindTemplate {
  const root = page.shapes[page.rootId];
  const lines: string[] = [];
  const walk = (id: string, level: number): void => {
    const s = page.shapes[id];
    if (!s || s.floating) return;
    if (level > 0) lines.push(`${"  ".repeat(level - 1)}${plainText(s.text).replace(/\n+/g, " ")}`);
    for (const c of s.childIds) walk(c, level + 1);
  };
  walk(page.rootId, 0);
  return {
    id: "",
    title: plainText(root.text).replace(/\n+/g, " ").trim() || "我的模板",
    desc: "",
    layout: page.layout.code,
    outline: lines.join("\n"),
  };
}

const LAYOUT_CODES: readonly LayoutCode[] = [
  "balanced",
  "logicRight",
  "logicLeft",
  "rightOnly",
  "logicClockwise",
  "logicCounterclockwise",
  "balancedDown",
  "treeRight",
  "treeLeft",
  "treeUpRight",
  "treeUpLeft",
  "treeDownSym",
];

/**
 * 用户模板入库前的校验（同 themes.custom 的口径：认不出的整条丢）。
 * 配置文件是用户（或老版本、或手改）能碰的地方，一条坏大纲进来就是
 * 开始页上一张点不开的卡片 —— 与其渲染时各处防，不如入口一次滤干净。
 */
export function sanitizeUserTemplates(raw: unknown): UserTemplate[] {
  if (!Array.isArray(raw)) return [];
  const out: UserTemplate[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const t = item as Partial<UserTemplate>;
    if (typeof t.id !== "string" || !t.id) continue;
    if (typeof t.title !== "string" || !t.title.trim()) continue;
    if (typeof t.outline !== "string") continue;
    if (!LAYOUT_CODES.includes(t.layout as LayoutCode)) continue;
    const parsed = parseOutline(t.outline, true);
    if (!parsed.length) continue;
    out.push({
      id: t.id,
      title: t.title.trim(),
      desc: typeof t.desc === "string" ? t.desc : "",
      layout: t.layout as LayoutCode,
      outline: t.outline,
      createdAt: typeof t.createdAt === "number" && Number.isFinite(t.createdAt) ? t.createdAt : 0,
    });
  }
  return out;
}

const PREVIEW_W = 220;
const PREVIEW_H = 128;

/**
 * 模板卡的简笔缩略图：中心主题在左，一级分支向右排开（最多画 6 条），
 * 每条一级后面缀着它的二级数量的小圆点。装饰画而已 —— 布局引擎的真值
 * 只有打开文档才能给，卡片上要的是"这份模板长什么形状"。
 */
export function templatePreviewSvg(t: MindTemplate): string {
  const lines = parseOutline(t.outline, true);
  // 每个 level-0 条目带上它在原数组里的下标，二级计数就是"到下一个 level-0 之间"的段内数。
  const l1 = lines.map((l, i) => ({ l, i })).filter((x) => x.l.level === 0).slice(0, 6);
  const rowH = PREVIEW_H / Math.max(l1.length, 1);
  const esc2 = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PREVIEW_W} ${PREVIEW_H}" role="img" aria-hidden="true">`,
    `<rect x="8" y="${PREVIEW_H / 2 - 13}" width="52" height="26" rx="13" fill="var(--zm-accent)" opacity="0.9"/>`,
  ];
  l1.forEach((cur, k) => {
    const next = l1[k + 1];
    const n2 = lines
      .slice(cur.i + 1, next ? next.i : lines.length)
      .filter((x) => x.level === 1).length;
    const y = rowH * k + rowH / 2;
    const label = esc2(cur.l.text.length > 6 ? `${cur.l.text.slice(0, 6)}…` : cur.l.text);
    parts.push(
      `<path d="M 60 ${PREVIEW_H / 2} C 84 ${PREVIEW_H / 2}, 84 ${y}, 96 ${y}" fill="none" stroke="var(--zm-border)" stroke-width="1.4"/>`,
      `<rect x="96" y="${y - 9}" width="104" height="18" rx="9" fill="var(--zm-panel)" stroke="var(--zm-border)" stroke-width="1"/>`,
      `<text x="104" y="${y + 4}" font-size="9" fill="var(--zm-text-2)">${label}</text>`
    );
    for (let d = 0; d < Math.min(n2, 3); d++) {
      parts.push(`<circle cx="${112 + d * 12}" cy="${y + 13}" r="2.4" fill="var(--zm-border)"/>`);
    }
  });
  parts.push("</svg>");
  return parts.join("");
}
