/**
 * PDF 阅读器的数据面：全局阅读设置 + 每份文件的书签与阅读位置。
 *
 * 与 EPUB 阅读器（components/epub/readerModel.ts）同一套约定：
 * - 设置是**全局一份**（字号/主题这些偏好不该跟着文件走），localStorage 单键；
 * - 位置与书签是**每份文件一份**（键里带路径），structuredClone 友好的纯 JSON；
 * - localStorage 可能被禁/满：所有读写都吞异常，读不到就回落默认 —— 阅读器不能
 *   因为持久化挂了而打不开书。
 *
 * 进度口径与图书馆一致：progress = (当前页) / (总页数)，第 1 页打开是 0 不是
 * 1/total —— 一页没读的书不该显示「在读」。
 */

export type PdfThemeKey = "auto" | "paper" | "sepia" | "green" | "night";

export interface PdfSettings {
  /** fit = 按容器宽度缩放（zoom 值被忽略）；false 时用 zoom 百分比。 */
  fit: boolean;
  zoom: number;
  rotation: 0 | 90 | 180 | 270;
  theme: PdfThemeKey;
  /** 目录抽屉是否默认展开。 */
  tocOpen: boolean;
}

export interface PdfBookmark {
  page: number;
  /** 用户备注（可空）。 */
  label: string;
  createdAt: number;
}

export interface PdfSpot {
  page: number;
  /** 页内滚动比例 0..1：翻页坐标之外再记一层，恢复时先跳页再滚比例。 */
  ratio: number;
  updatedAt: number;
  bookmarks: PdfBookmark[];
}

export const PDF_SETTINGS_KEY = "zbt-pdf-settings";
export const PDF_SPOT_PREFIX = "zbt-pdf-spot:";

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 300;
export const ZOOM_STEP = 10;

export const DEFAULT_PDF_SETTINGS: PdfSettings = {
  fit: true,
  zoom: 100,
  rotation: 0,
  theme: "auto",
  tocOpen: false,
};

/** 设置的合法域：越界的值直接回落默认，不猜（手改过 localStorage 的存量）。 */
const THEME_KEYS: PdfThemeKey[] = ["auto", "paper", "sepia", "green", "night"];

export function normalizeSettings(raw: unknown): PdfSettings {
  const d = DEFAULT_PDF_SETTINGS;
  if (!raw || typeof raw !== "object") return { ...d };
  const r = raw as Record<string, unknown>;
  return {
    fit: typeof r.fit === "boolean" ? r.fit : d.fit,
    zoom:
      typeof r.zoom === "number" && Number.isFinite(r.zoom)
        ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(r.zoom)))
        : d.zoom,
    rotation:
      r.rotation === 0 || r.rotation === 90 || r.rotation === 180 || r.rotation === 270
        ? r.rotation
        : d.rotation,
    theme: THEME_KEYS.includes(r.theme as PdfThemeKey) ? (r.theme as PdfThemeKey) : d.theme,
    tocOpen: typeof r.tocOpen === "boolean" ? r.tocOpen : d.tocOpen,
  };
}

export function loadSettings(): PdfSettings {
  try {
    const raw = localStorage.getItem(PDF_SETTINGS_KEY);
    return normalizeSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_PDF_SETTINGS };
  }
}

export function saveSettings(s: PdfSettings): void {
  try {
    localStorage.setItem(PDF_SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // 禁存储/写满：阅读照常，设置不落盘而已
  }
}

export function clampPage(page: number, total: number): number {
  if (!Number.isFinite(page) || total <= 0) return 1;
  return Math.min(total, Math.max(1, Math.round(page)));
}

export function progressOf(page: number, total: number): number {
  if (total <= 0) return 0;
  // 第 1 页 = 0：图书馆的「在读」判定（progress>0）不该被"只是打开过"触发。
  return page <= 1 ? 0 : page / total;
}

/** 进度 → 页码（恢复用）：0.5 的书从中间那页开始。 */
export function locatePage(progress: number, total: number): number {
  if (!Number.isFinite(progress) || progress <= 0 || total <= 0) return 1;
  return clampPage(Math.ceil(progress * total), total);
}

export function normalizeSpot(raw: unknown, total: number): PdfSpot {
  const r = (raw ?? {}) as Record<string, unknown>;
  // 非法页码（负数/非数）丢弃而不是 clamp 到第 1 页 —— clamp 会造出一条假书签
  const bookmarks = Array.isArray(r.bookmarks)
    ? (r.bookmarks as Record<string, unknown>[])
        .map((b) => ({
          page: Number(b.page),
          label: typeof b.label === "string" ? b.label : "",
          createdAt: typeof b.createdAt === "number" ? b.createdAt : 0,
        }))
        .filter((b) => Number.isFinite(b.page) && b.page >= 1)
        .map((b) => ({ ...b, page: clampPage(b.page, total) }))
        .sort((a, b) => a.page - b.page)
    : [];
  const ratio = typeof r.ratio === "number" && Number.isFinite(r.ratio) ? Math.min(1, Math.max(0, r.ratio)) : 0;
  return {
    page: clampPage(Number(r.page), total),
    ratio,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    bookmarks,
  };
}

function spotKey(path: string): string {
  return PDF_SPOT_PREFIX + path;
}

export function loadSpot(path: string, total: number): PdfSpot | null {
  try {
    const raw = localStorage.getItem(spotKey(path));
    if (!raw) return null;
    return normalizeSpot(JSON.parse(raw), total);
  } catch {
    return null;
  }
}

export function saveSpot(path: string, spot: PdfSpot): void {
  try {
    localStorage.setItem(spotKey(path), JSON.stringify(spot));
  } catch {
    // 同上：读得到读不到都不影响这一轮阅读
  }
}

export function forgetSpot(path: string): void {
  try {
    localStorage.removeItem(spotKey(path));
  } catch {
    // 忽略
  }
}

/**
 * 搜索摘要：命中词前后各留 ~40 字，命中词用【】包起来（等宽环境下够醒目，
 * 又不用为此引入富文本渲染）。
 */
export function snippetAround(text: string, term: string, hitIndex: number): string {
  const start = Math.max(0, hitIndex - 40);
  const end = Math.min(text.length, hitIndex + term.length + 40);
  const body = `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
  const at = body.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return body;
  return `${body.slice(0, at)}【${body.slice(at, at + term.length)}】${body.slice(at + term.length)}`;
}

/** 文本搜索的一组命中。 */
export interface SearchHit {
  page: number;
  snippet: string;
}

/** 在逐页文本里找命中；大小写不敏感，**一页只记第一条**（列表是拿来跳页的，
 *  同页多条只会刷屏），全本封顶 200 条 —— 上限在 push 前判，push 后判会溢出。 */
export function searchPages(pages: readonly string[], term: string): SearchHit[] {
  const t = term.trim().toLowerCase();
  if (!t) return [];
  const out: SearchHit[] = [];
  pages.forEach((text, i) => {
    if (out.length >= 200) return;
    const at = text.toLowerCase().indexOf(t);
    if (at >= 0) out.push({ page: i + 1, snippet: snippetAround(text, term, at) });
  });
  return out;
}
