import { describe, expect, it } from "vitest";
import {
  BUILTIN_DEFAULT,
  BUILTIN_DEFAULT_ID,
  BUILTIN_THEMES,
  findTheme,
  sanitizeTheme,
} from "../src/apps/mind/engine/themelib";

/**
 * 内置主题族：默认 + 8 套原创配色。钉住 id 唯一、默认排第一、能被 findTheme 查到
 * （新文档按 defaultThemeId=b-lake 起手时靠这条），且每套都是合法色板。
 */
describe("内置主题族", () => {
  it("默认那套排第一，共 9 套，id 全部唯一且带 b- 前缀（不与用户主题 t1/t2 撞号）", () => {
    expect(BUILTIN_THEMES[0]).toBe(BUILTIN_DEFAULT);
    expect(BUILTIN_THEMES).toHaveLength(9);
    const ids = BUILTIN_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of BUILTIN_THEMES) {
      if (t.id === BUILTIN_DEFAULT_ID) continue;
      expect(t.id.startsWith("b-"), t.id).toBe(true);
      expect(t.name.trim(), t.id).not.toBe("");
    }
  });

  it("每套色板都过得了 sanitizeTheme（色值/字号档合法）", () => {
    for (const t of BUILTIN_THEMES) {
      const back = sanitizeTheme(t, "fallback");
      expect(back, t.id).not.toBeNull();
      expect(back!.accents.length, t.id).toBe(t.accents.length);
      expect(back!.fontSizes.length, t.id).toBe(t.fontSizes.length);
      expect(back!.fontFamily, t.id).toBe(t.fontFamily);
    }
  });

  it("findTheme：用户库里没有时回落到内置族；默认套仍返回 undefined", () => {
    expect(findTheme([], "b-lake")?.name).toBe("湖光");
    expect(findTheme([], BUILTIN_DEFAULT_ID)).toBeUndefined();
    expect(findTheme([], undefined)).toBeUndefined();
    expect(findTheme([], "ghost")).toBeUndefined();
  });
});
