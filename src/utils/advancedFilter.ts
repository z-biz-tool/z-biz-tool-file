/**
 * 快速过滤的高级语法（Everything / Files 式组合过滤）：
 *
 *   普通词       按文件名模糊匹配（原有 fuzzyFilter 语义，多词需全部命中）
 *   type:        按类型过滤 —— 分类名（image/video/audio/text/doc/pdf/...）或目录/文件
 *                或直接写扩展名（type:png）；逗号分隔取并集：type:image,video
 *   ext:         按扩展名过滤（不带点）：ext:png,jpg
 *   size:        按大小：size:>10mb / size:<1kb / size:1mb..10mb / size:0
 *                单位 b/kb/mb/gb/tb（1024 进制，大小写不敏感）
 *   date:        按修改时间：today / yesterday / week（近 7 天）/ month（近 30 天）/ year（近 365 天）
 *                或比较：date:>2026-01-01 / date:<2026-12-31 / date:>=...
 *                或年月：date:2026-01 / date:2026
 *
 * 未识别的 `xx:yy` 原样当普通词处理（文件名里本来就可能带冒号）。
 * 所有条件之间是「且」；`type:`/`ext:` 多个取值内部是「或」。
 */
import { getFileType, type FileEntry } from "../stores/fileStore";
import { fuzzyMatch } from "./fuzzyMatch";

export interface ParsedFilter {
  /** 普通词（去掉过滤条件后剩下的文本，空格拼接） */
  text: string;
  /** 允许的类型集合（getFileType 的分类名，或 "dir" / "file" / 扩展名）；空 = 不限 */
  types: string[];
  /** 允许的扩展名集合（小写、无点）；空 = 不限 */
  exts: string[];
  /** 大小下限（含） / 上限（含），字节 */
  sizeMin?: number;
  sizeMax?: number;
  /** 修改时间下限（含） / 上限（含），毫秒时间戳 */
  dateMin?: number;
  dateMax?: number;
}

const EMPTY_FILTER: ParsedFilter = { text: "", types: [], exts: [] };

const SIZE_UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
};

/** 解析 `10mb` / `1.5gb` / `0` 为字节数；非法返回 null */
export function parseSizeValue(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(raw.trim());
  if (!m) return null;
  const unit = SIZE_UNITS[m[2].toLowerCase()];
  if (unit === undefined) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * unit);
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 解析 `YYYY-MM-DD` / `YYYY-MM` / `YYYY` 为 [起, 止) 毫秒区间；非法返回 null */
export function parseDatePoint(raw: string): { start: number; end: number } | null {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const start = new Date(y, mo, d).getTime();
    if (Number.isNaN(start)) return null;
    const end = new Date(y, mo, d + 1).getTime();
    return { start, end };
  }
  m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const start = new Date(y, mo, 1).getTime();
    const end = new Date(y, mo + 1, 1).getTime();
    if (Number.isNaN(start)) return null;
    return { start, end };
  }
  m = /^(\d{4})$/.exec(s);
  if (m) {
    const y = Number(m[1]);
    return { start: new Date(y, 0, 1).getTime(), end: new Date(y + 1, 0, 1).getTime() };
  }
  return null;
}

interface DateCond {
  min?: number;
  max?: number;
}

/** 解析 date: 的取值（now 为「现在」毫秒，便于单测注时间） */
export function parseDateCond(raw: string, now: number): DateCond | null {
  const v = raw.trim().toLowerCase();
  if (v === "today") return { min: startOfDay(new Date(now)) };
  if (v === "yesterday") {
    const today = startOfDay(new Date(now));
    return { min: today - 86_400_000, max: today - 1 };
  }
  if (v === "week") return { min: now - 7 * 86_400_000 };
  if (v === "month") return { min: now - 30 * 86_400_000 };
  if (v === "year") return { min: now - 365 * 86_400_000 };

  const cmp = /^(>=|<=|>|<)(.+)$/.exec(v);
  if (cmp) {
    const range = parseDatePoint(cmp[2]);
    if (!range) return null;
    switch (cmp[1]) {
      case ">":
        return { min: range.end }; // 严格大于：从「下一天/月/年」开始
      case ">=":
        return { min: range.start };
      case "<":
        return { max: range.start - 1 };
      case "<=":
        return { max: range.end - 1 };
    }
  }
  // 裸写日期/年月：落在该日/月/年内
  const range = parseDatePoint(v);
  if (range) return { min: range.start, max: range.end - 1 };
  return null;
}

function parseSizeCond(raw: string): { min?: number; max?: number } | null {
  const v = raw.trim().toLowerCase();
  const range = /^(.+?)\.\.(.+)$/.exec(v);
  if (range) {
    const a = parseSizeValue(range[1]);
    const b = parseSizeValue(range[2]);
    if (a === null || b === null) return null;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const cmp = /^(>=|<=|>|<|=)?(.+)$/.exec(v);
  if (!cmp) return null;
  const n = parseSizeValue(cmp[2]);
  if (n === null) return null;
  switch (cmp[1]) {
    case ">":
      return { min: n + 1 };
    case ">=":
      return { min: n };
    case "<":
      return { max: n - 1 };
    case "<=":
      return { max: n };
    default:
      return { min: n, max: n };
  }
}

/** 把过滤输入解析成条件结构。所有条件之间取「且」。 */
export function parseFilterQuery(query: string, now: number = Date.now()): ParsedFilter {
  const trimmed = query.trim();
  if (!trimmed) return EMPTY_FILTER;
  const tokens = trimmed.split(/\s+/);
  const words: string[] = [];
  const out: ParsedFilter = { text: "", types: [], exts: [] };

  const mergeRange = (
    curMin: number | undefined,
    curMax: number | undefined,
    add: { min?: number; max?: number },
  ): [number | undefined, number | undefined] => {
    const min = curMin === undefined ? add.min : add.min === undefined ? curMin : Math.max(curMin, add.min);
    const max = curMax === undefined ? add.max : add.max === undefined ? curMax : Math.min(curMax, add.max);
    return [min, max];
  };

  for (const tok of tokens) {
    const idx = tok.indexOf(":");
    if (idx <= 0 || idx === tok.length - 1) {
      words.push(tok);
      continue;
    }
    const key = tok.slice(0, idx).toLowerCase();
    const value = tok.slice(idx + 1);
    if (key === "type") {
      for (const part of value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        out.types.push(part);
      }
    } else if (key === "ext") {
      for (const part of value.split(",").map((s) => s.trim().toLowerCase().replace(/^\./, "")).filter(Boolean)) {
        out.exts.push(part);
      }
    } else if (key === "size") {
      const cond = parseSizeCond(value);
      if (cond) {
        [out.sizeMin, out.sizeMax] = mergeRange(out.sizeMin, out.sizeMax, cond);
      } else {
        words.push(tok);
      }
    } else if (key === "date" || key === "modified") {
      const cond = parseDateCond(value, now);
      if (cond) {
        [out.dateMin, out.dateMax] = mergeRange(out.dateMin, out.dateMax, cond);
      } else {
        words.push(tok);
      }
    } else {
      words.push(tok);
    }
  }
  out.text = words.join(" ");
  return out;
}

/** 是否有任何结构化条件（不含普通词） */
export function hasStructuredFilter(f: ParsedFilter): boolean {
  return (
    f.types.length > 0 ||
    f.exts.length > 0 ||
    f.sizeMin !== undefined ||
    f.sizeMax !== undefined ||
    f.dateMin !== undefined ||
    f.dateMax !== undefined
  );
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0 || i === name.length - 1) return "";
  return name.slice(i + 1).toLowerCase();
}

/** 判断一个条目是否满足解析后的条件（相对 date 条件在 parse 时已折算成绝对区间） */
export function matchesFilter(
  entry: Pick<FileEntry, "name" | "is_dir" | "size" | "modified">,
  f: ParsedFilter,
): boolean {
  if (f.types.length > 0) {
    const ext = extOf(entry.name);
    const type = entry.is_dir ? "dir" : getFileType(entry.name);
    const ok = f.types.some((t) => {
      if (t === "dir" || t === "folder") return entry.is_dir;
      if (t === "file") return !entry.is_dir;
      if (t === "archive") return ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "cab"].includes(ext);
      if (t === type) return true;
      // 直接写扩展名：type:png
      return !entry.is_dir && t === ext;
    });
    if (!ok) return false;
  }
  if (f.exts.length > 0) {
    if (entry.is_dir) return false;
    if (!f.exts.includes(extOf(entry.name))) return false;
  }
  if (f.sizeMin !== undefined && entry.size < f.sizeMin) return false;
  if (f.sizeMax !== undefined && entry.size > f.sizeMax) return false;
  // modified 是秒级时间戳（后端返回），统一成毫秒
  const msec = entry.modified < 1e12 ? entry.modified * 1000 : entry.modified;
  if (f.dateMin !== undefined && msec < f.dateMin) return false;
  if (f.dateMax !== undefined && msec > f.dateMax) return false;
  // 相对条件要在求值时以当前 now 重算（解析时已注入 then-now，这里针对 week/month 等再校一次太复杂；
  // 约定：调用方一次过滤内 now 不变，解析与匹配用同一个 now 即可）
  return true;
}

/**
 * 过滤入口：普通词走文件名模糊匹配（多词全部命中），结构化条件取「且」。
 * 有普通词时按相关度降序返回；纯结构化条件保持原顺序。
 */
export function applyAdvancedFilter<T extends { name: string; is_dir: boolean; size: number; modified: number }>(
  query: string,
  items: T[],
  now: number = Date.now(),
): T[] {
  const q = query.trim();
  if (!q) return items;
  const f = parseFilterQuery(q, now);
  if (!f.text && !hasStructuredFilter(f)) return items;
  const words = f.text ? f.text.split(/\s+/).filter(Boolean) : [];
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    if (!matchesFilter(item, f)) continue;
    let score = 0;
    let ok = true;
    for (const w of words) {
      const m = fuzzyMatch(w, item.name);
      if (!m) {
        ok = false;
        break;
      }
      score += m.score;
    }
    if (!ok) continue;
    scored.push({ item, score });
  }
  if (words.length > 0) scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}
