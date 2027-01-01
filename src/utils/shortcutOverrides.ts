/**
 * 快捷键自定义（P2）：把用户的键位覆盖存进 localStorage，并在构建 spec 时套用。
 *
 * 覆盖的粒度：以 `description`（功能名）为稳定 id —— 它在提示文本/面板里是唯一的
 * （shortcutHelp 门禁就要求 hint 引用唯一）。存的东西只有键位本身：
 * `{ key, meta?, ctrl?, shift?, alt? }`，其余字段（handler/description/group）不动。
 *
 * 纯数据 + 纯函数，可在 node 环境单测。
 */

export interface KeyCombo {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export const SHORTCUT_OVERRIDES_KEY = "z-tool-shortcut-overrides";

/** 从 localStorage 读取覆盖表；坏数据静默丢弃 */
export function loadShortcutOverrides(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): Record<string, KeyCombo> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(SHORTCUT_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, KeyCombo> = {};
    for (const [desc, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const c = v as Partial<KeyCombo>;
      if (typeof c.key !== "string" || !c.key) continue;
      out[desc] = {
        key: c.key,
        ...(c.meta ? { meta: true } : {}),
        ...(c.ctrl ? { ctrl: true } : {}),
        ...(c.shift ? { shift: true } : {}),
        ...(c.alt ? { alt: true } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 存覆盖表（失败静默） */
export function saveShortcutOverrides(
  map: Record<string, KeyCombo>,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(SHORTCUT_OVERRIDES_KEY, JSON.stringify(map));
  } catch {
    /* 存不进就算了 */
  }
}

/**
 * 把覆盖表套用到 spec 数组上（返回新数组；未覆盖的 spec 原样引用）。
 * 不做冲突检测 —— 由 UI 在录入时提示，这里只负责"改键生效"。
 */
export function applyShortcutOverrides<T extends { description?: string; key: string; meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }>(
  specs: T[],
  overrides: Record<string, KeyCombo>,
): T[] {
  if (Object.keys(overrides).length === 0) return specs;
  return specs.map((spec) => {
    const desc = spec.description?.trim();
    if (!desc) return spec;
    const ov = overrides[desc];
    if (!ov) return spec;
    const next = { ...spec, key: ov.key };
    // 修饰键整体替换（覆盖里有就开、没有就关）—— 否则用户改成 Ctrl+Z 后
    // 旧的 shift 还留在 spec 上，按 Ctrl+Shift+Z 才触发，改键看起来"没生效"
    delete (next as Record<string, unknown>).meta;
    delete (next as Record<string, unknown>).ctrl;
    delete (next as Record<string, unknown>).shift;
    delete (next as Record<string, unknown>).alt;
    if (ov.meta) (next as Record<string, unknown>).meta = true;
    if (ov.ctrl) (next as Record<string, unknown>).ctrl = true;
    if (ov.shift) (next as Record<string, unknown>).shift = true;
    if (ov.alt) (next as Record<string, unknown>).alt = true;
    return next;
  });
}

/** 从键盘事件里提取组合键（给「按下新键位」的录入框用）；纯修饰键按下返回 null */
export function comboFromEvent(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): KeyCombo | null {
  const k = e.key;
  if (["Control", "Meta", "Shift", "Alt", "AltGraph"].includes(k)) return null;
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
  // 主修饰键：mac 上是 meta（⌘），其他平台是 ctrl → 统一存成 meta
  const meta = isMac ? e.metaKey : e.ctrlKey;
  // 字面 ctrl：只在 mac 上有意义（⌃）
  const ctrl = isMac ? e.ctrlKey : false;
  const combo: KeyCombo = {
    key: k.length === 1 ? k.toLowerCase() : k,
  };
  if (meta) combo.meta = true;
  if (ctrl) combo.ctrl = true;
  if (e.shiftKey) combo.shift = true;
  if (e.altKey) combo.alt = true;
  return combo;
}

/** 两个组合键是否冲突（同一套匹配口径：key 大小写不敏感、修饰键逐个比） */
export function combosEqual(a: KeyCombo, b: KeyCombo): boolean {
  const norm = (k: string) => (k.length === 1 ? k.toLowerCase() : k);
  return (
    norm(a.key) === norm(b.key) &&
    !!a.meta === !!b.meta &&
    !!a.ctrl === !!b.ctrl &&
    !!a.shift === !!b.shift &&
    !!a.alt === !!b.alt
  );
}

/** 找出与 combo 冲突的那条 spec 的 description（排除自身）；没有返回 null */
export function findConflict<T extends { description?: string; key: string; meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }>(
  specs: T[],
  combo: KeyCombo,
  selfDescription: string,
): string | null {
  for (const spec of specs) {
    const desc = spec.description?.trim();
    if (!desc || desc === selfDescription) continue;
    if (combosEqual({ key: spec.key, meta: spec.meta, ctrl: spec.ctrl, shift: spec.shift, alt: spec.alt }, combo)) {
      return desc;
    }
  }
  return null;
}
