import { describe, expect, it } from "vitest";
import {
  SHORTCUT_OVERRIDES_KEY,
  applyShortcutOverrides,
  comboFromEvent,
  combosEqual,
  findConflict,
  loadShortcutOverrides,
  saveShortcutOverrides,
  type KeyCombo,
} from "../src/utils/shortcutOverrides";

interface SpecLike {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  description?: string;
  handler?: () => void;
}

const specs = (): SpecLike[] => [
  { key: "l", meta: true, shift: true, description: "切换主题" },
  { key: "z", meta: true, description: "撤销最近一步（删除/重命名/新建）" },
  { key: "F1", description: "查看快捷键面板" },
  { key: "x", meta: true }, // 无 description：不受覆盖影响
];

describe("shortcutOverrides 纯模型", () => {
  it("applyShortcutOverrides 覆盖 key 与修饰键（整体替换，不残留旧 shift）", () => {
    const ov: Record<string, KeyCombo> = {
      切换主题: { key: "t", meta: true }, // 原来是 meta+shift+l → 改成 meta+t
    };
    const out = applyShortcutOverrides(specs(), ov);
    const theme = out.find((s) => s.description === "切换主题")!;
    expect(theme.key).toBe("t");
    expect(theme.meta).toBe(true);
    expect(theme.shift).toBeUndefined();

    // 没覆盖的保持原样
    expect(out.find((s) => s.description === "查看快捷键面板")!.key).toBe("F1");
    // 无 description 的不动
    expect(out.find((s) => !s.description)!.key).toBe("x");

    // 空覆盖表返回原数组引用（不复制）
    const same = specs();
    expect(applyShortcutOverrides(same, {})).toBe(same);
  });

  it("applyShortcutOverrides 覆盖成无修饰键时清掉 meta", () => {
    const out = applyShortcutOverrides(specs(), { 查看快捷键面板: { key: "F2" } });
    const help = out.find((s) => s.description === "查看快捷键面板")!;
    expect(help.key).toBe("F2");
    expect(help.meta).toBeUndefined();
  });

  it("load/save 往返 + 坏数据清洗", () => {
    const mem: Record<string, string> = {};
    const storage = {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => {
        mem[k] = v;
      },
    };
    saveShortcutOverrides({ 切换主题: { key: "t", meta: true, shift: true } }, storage);
    expect(mem[SHORTCUT_OVERRIDES_KEY]).toContain("切换主题");
    const back = loadShortcutOverrides(storage);
    expect(back).toEqual({ 切换主题: { key: "t", meta: true, shift: true } });

    // 坏 JSON / 缺 key 的条目被丢弃
    expect(loadShortcutOverrides({ getItem: () => "not json{" })).toEqual({});
    const cleaned = loadShortcutOverrides({
      getItem: () =>
        JSON.stringify({
          ok: { key: "k", meta: true },
          bad: { meta: true },
          bad2: "string",
        }),
    });
    expect(cleaned).toEqual({ ok: { key: "k", meta: true } });
    expect(loadShortcutOverrides(null)).toEqual({});
  });

  it("comboFromEvent：忽略纯修饰键，主修饰键统一存成 meta（Windows 上 ctrl→meta）", () => {
    // 模拟非 mac 平台的 Ctrl+Shift+T
    const orig = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { platform: "Win32" }, configurable: true });
    try {
      expect(comboFromEvent({ key: "Control", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBeNull();
      expect(comboFromEvent({ key: "T", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false })).toEqual({
        key: "t",
        meta: true,
        shift: true,
      });
      // 无修饰
      expect(comboFromEvent({ key: "F1", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })).toEqual({
        key: "F1",
      });
    } finally {
      if (orig) Object.defineProperty(globalThis, "navigator", orig);
    }
  });

  it("combosEqual / findConflict 按同一口径比较且排除自身", () => {
    expect(combosEqual({ key: "T", meta: true }, { key: "t", meta: true })).toBe(true);
    expect(combosEqual({ key: "t", meta: true }, { key: "t", meta: true, shift: true })).toBe(false);
    // 与「查看快捷键面板」F1 冲突
    expect(findConflict(specs(), { key: "F1" }, "其他")).toBe("查看快捷键面板");
    // 排除自身：给自己录回原键不算冲突
    expect(findConflict(specs(), { key: "F1" }, "查看快捷键面板")).toBeNull();
    // 没有冲突返回 null
    expect(findConflict(specs(), { key: "k", meta: true, alt: true }, "其他")).toBeNull();
  });
});
