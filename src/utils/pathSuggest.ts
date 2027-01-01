/**
 * 路径自动补全与最近访问历史（Omnibar 路径编辑用）。
 *
 * 设计取舍：不做磁盘级"前缀列目录"补全 —— 那要在每次敲字时 invoke 后端列目录，
 * 打字一快就是几十次 IPC + 目录 IO。这里补全的是**用户最近去过的目录**
 * （本地 localStorage 记录，最多 40 条），命中率足够高、零网络/零磁盘。
 *
 * 两部分都是纯函数，便于单测：
 *   - recordRecentPath：把一条路径并入最近列表（去重、置顶、截断）
 *   - suggestPaths：按输入前缀/包含关系过滤最近列表（大小写不敏感）
 */

export const RECENT_LIMIT = 40;
export const RECENT_KEY = "z-tool-recent-paths";

/** 归一路径末尾的分隔符（Windows 反斜杠与 Unix 斜杠都保留原样，只去尾部分隔符） */
export function normalizePath(p: string): string {
  const t = p.trim();
  if (!t) return t;
  if (t === "/" || /^[A-Za-z]:[\\/]$/.test(t)) return t; // 根目录保留
  return t.replace(/[\\/]+$/, "");
}

/**
 * 把路径并入最近访问列表（返回新列表，长度 ≤ limit）。
 * - 已存在（大小写不敏感）→ 置顶（不产生重复）
 * - 硬上限截断（丢最旧）
 */
export function recordRecentPath(list: string[], path: string, limit = RECENT_LIMIT): string[] {
  const p = normalizePath(path);
  if (!p) return list;
  const key = (s: string) => normalizePath(s).toLowerCase();
  const filtered = list.filter((x) => key(x) !== key(p));
  return [p, ...filtered].slice(0, limit);
}

/** 从 localStorage 读最近列表（损坏静默回退空数组） */
export function loadRecentPaths(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

/** 存最近列表（配额/隐私模式失败静默） */
export function saveRecentPaths(
  list: string[],
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_LIMIT)));
  } catch {
    /* 存不进就算了 */
  }
}

/**
 * 按输入补全：返回命中的最近路径（前缀命中排前、包含命中排后），最多 `max` 条。
 * 空输入返回最近的 `max` 条（用户一进编辑态就能直接选历史）。
 */
export function suggestPaths(input: string, recent: string[], max = 6): string[] {
  const q = normalizePath(input).toLowerCase();
  if (!q) return recent.slice(0, max);
  const prefix: string[] = [];
  const contains: string[] = [];
  for (const p of recent) {
    const lp = normalizePath(p).toLowerCase();
    if (lp.startsWith(q)) prefix.push(p);
    else if (lp.includes(q)) contains.push(p);
  }
  return [...prefix, ...contains].slice(0, max);
}
