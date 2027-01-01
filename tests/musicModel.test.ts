/**
 * 在线音乐板块的纯函数单测：LRC 解析、当前行定位、时间格式化。
 */
import { describe, expect, it } from "vitest";
import { activeLyricIndex, formatSec, parseLrc } from "../src/apps/music/model";

describe("parseLrc", () => {
  it("按时间排序并解析毫秒/两位/一位小数", () => {
    const { lines, tags } = parseLrc(
      "[ti:晴天]\n[ar:周杰伦]\n[00:02.250]第二行\n[00:00.5]第一行\n[00:01.10]一又十分之一\n",
    );
    expect(tags).toEqual(["[ti:晴天]", "[ar:周杰伦]"]);
    expect(lines.map((l) => l.text)).toEqual(["第一行", "一又十分之一", "第二行"]);
    expect(lines[0].t).toBeCloseTo(0.5, 3);
    expect(lines[1].t).toBeCloseTo(1.1, 3);
    expect(lines[2].t).toBeCloseTo(2.25, 3);
  });

  it("忽略空行与非时间行", () => {
    const { lines } = parseLrc("\n[00:01.00]a\n乱七八糟\n[00:02.00]b\n");
    expect(lines.map((l) => l.text)).toEqual(["a", "b"]);
  });
});

describe("activeLyricIndex", () => {
  const lines = [{ t: 1 }, { t: 5 }, { t: 9 }];
  it("播放到对应时间点返回该行", () => {
    expect(activeLyricIndex(lines, 0)).toBe(-1);
    expect(activeLyricIndex(lines, 1)).toBe(0);
    expect(activeLyricIndex(lines, 4.9)).toBe(0);
    expect(activeLyricIndex(lines, 5)).toBe(1);
    expect(activeLyricIndex(lines, 100)).toBe(2);
  });
});

describe("formatSec", () => {
  it("格式化为 mm:ss", () => {
    expect(formatSec(0)).toBe("00:00");
    expect(formatSec(65)).toBe("01:05");
    expect(formatSec(Number.NaN)).toBe("00:00");
  });
});
