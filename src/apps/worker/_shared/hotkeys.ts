/**
 * 快捷键**文案**的平台感知（worker 板块自己一份，不跨目录 import aigen）。
 *
 * 为什么要它：TopBar 原来把 `⌘1` / `⌘F` / `⌘8` 写死成字面量，
 * 而 WorkerApp 的监听是 `e.metaKey || e.ctrlKey` —— 在 Windows/Linux 上
 * 实际按的是 Ctrl，提示却在教用户按一个键盘上没有的键。
 *
 * 只管文案：键位判定仍在 WorkerApp 的 keydown 里（那里已经两个修饰键都收）。
 */

/** mac（含 iOS）用 ⌘，其余平台用 Ctrl。 */
export function isMacPlatform(): boolean {
  const p = (
    globalThis.navigator?.platform ??
    globalThis.navigator?.userAgent ??
    ""
  ).toLowerCase();
  return /mac|iphone|ipad/.test(p);
}

/** `modLabel("F")` → mac `⌘F` / 其它 `Ctrl+F`；`modLabel("1")` → `⌘1` / `Ctrl+1`。 */
export function modLabel(key: string, isMac = isMacPlatform()): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}
