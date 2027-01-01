import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatDuration,
  formatRate,
  generateDeviceId,
  generatePassword,
  isValidDeviceId,
  isValidPassword,
  joinRemotePath,
  normalizeRelayUrl,
  osLabel,
  pathBasename,
  ratioToPoint,
  relayHostOf,
  wheelDeltaToNotches,
} from "../src/apps/remote/protocol";

describe("remote protocol 纯函数", () => {
  it("generateDeviceId 生成 9 位数字且首位非 0", () => {
    for (let i = 0; i < 50; i += 1) {
      const id = generateDeviceId();
      expect(id).toMatch(/^[1-9]\d{8}$/);
    }
    // 注入随机源可复现：恒返 0 ⇒ 首位 1、其余全 0
    expect(generateDeviceId(() => 0)).toBe("100000000");
    expect(generateDeviceId(() => 4)).toBe("544444444");
  });

  it("generatePassword 生成 8 位且不含易混字符", () => {
    for (let i = 0; i < 50; i += 1) {
      const pw = generatePassword();
      expect(pw).toHaveLength(8);
      expect(pw).toMatch(/^[abcdefghjkmnpqrstuvwxyz23456789]+$/);
    }
  });

  it("isValidDeviceId / isValidPassword 与服务端规则一致", () => {
    expect(isValidDeviceId("123456789")).toBe(true);
    expect(isValidDeviceId("abc-DEF_12")).toBe(true);
    expect(isValidDeviceId("12345")).toBe(false); // 太短
    expect(isValidDeviceId("-abc123")).toBe(false); // 首位不能是符号
    expect(isValidDeviceId("a".repeat(21))).toBe(false);
    expect(isValidPassword("abcd")).toBe(true);
    expect(isValidPassword("abc")).toBe(false);
    expect(isValidPassword("x".repeat(65))).toBe(false);
  });

  it("normalizeRelayUrl：裸域名补 wss；公网 ws 强制升 wss；本机允许 ws", () => {
    expect(normalizeRelayUrl("relay.zopc.top")).toBe("wss://relay.zopc.top/");
    expect(normalizeRelayUrl("wss://relay.zopc.top")).toBe("wss://relay.zopc.top/");
    expect(normalizeRelayUrl("ws://relay.zopc.top")).toBe("wss://relay.zopc.top/");
    expect(normalizeRelayUrl("http://relay.zopc.top/x")).toBe("wss://relay.zopc.top/x");
    expect(normalizeRelayUrl("https://relay.zopc.top")).toBe("wss://relay.zopc.top/");
    // 本机调试允许明文
    expect(normalizeRelayUrl("ws://127.0.0.1:8090")).toBe("ws://127.0.0.1:8090/");
    expect(normalizeRelayUrl("localhost:8090")).toBe("wss://localhost:8090/");
    expect(normalizeRelayUrl("ws://localhost:8090")).toBe("ws://localhost:8090/");
    expect(normalizeRelayUrl("")).toBe("");
    expect(normalizeRelayUrl("ftp://x")).toBe("");
  });

  it("ratioToPoint 与 Rust 端同式：夹住越界比例、含显示器原点", () => {
    const d = { x: 0, y: 0, width: 2560, height: 1440 };
    expect(ratioToPoint(d, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(ratioToPoint(d, 0.5, 0.5)).toEqual({ x: 1280, y: 720 });
    expect(ratioToPoint(d, 1, 1)).toEqual({ x: 2560, y: 1440 });
    expect(ratioToPoint(d, -1, 2)).toEqual({ x: 0, y: 1440 });
    const left = { x: -1920, y: 0, width: 1920, height: 1080 };
    expect(ratioToPoint(left, 0.25, 0.5)).toEqual({ x: -1440, y: 540 });
  });

  it("wheelDeltaToNotches 把浏览器像素折算成滚轮格数", () => {
    expect(wheelDeltaToNotches(0, 100)).toEqual({ dx: 0, dy: 1 });
    expect(wheelDeltaToNotches(0, -100)).toEqual({ dx: 0, dy: -1 });
    expect(wheelDeltaToNotches(0, 240)).toEqual({ dx: 0, dy: 2 });
    expect(wheelDeltaToNotches(0, 30)).toEqual({ dx: 0, dy: 1 }); // 小于一格也至少滚一格
    expect(wheelDeltaToNotches(0, 0)).toEqual({ dx: 0, dy: 0 });
    expect(wheelDeltaToNotches(-120, 120)).toEqual({ dx: -1, dy: 1 });
  });

  it("展示辅助：host 短名 / 速率 / 时长 / 系统名", () => {
    expect(relayHostOf("wss://relay.zopc.top/")).toBe("relay.zopc.top");
    expect(relayHostOf("wss://relay.zopc.top:8443/x")).toBe("relay.zopc.top:8443");
    expect(formatRate(512)).toBe("512 KB/s");
    expect(formatRate(2048)).toBe("2.0 MB/s");
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(65_000)).toBe("01:05");
    expect(osLabel("windows")).toBe("Windows");
    expect(osLabel("macos")).toBe("macOS");
    expect(osLabel("linux")).toBe("Linux");
    expect(osLabel("")).toBe("未知系统");
  });

  it("文件传输辅助：joinRemotePath 按路径风格拼分隔符，pathBasename 取末段", () => {
    expect(joinRemotePath("C:\\Users\\a", "b.txt")).toBe("C:\\Users\\a\\b.txt");
    expect(joinRemotePath("C:\\", "x")).toBe("C:\\x");
    expect(joinRemotePath("C:\\Users\\a\\", "x")).toBe("C:\\Users\\a\\x");
    expect(joinRemotePath("/home/u", "f")).toBe("/home/u/f");
    expect(joinRemotePath("/home/u/", "f")).toBe("/home/u/f");
    expect(joinRemotePath("/", "f")).toBe("/f");

    expect(pathBasename("C:\\a\\b.txt")).toBe("b.txt");
    expect(pathBasename("/a/b")).toBe("b");
    expect(pathBasename("onlyname")).toBe("onlyname");
  });

  it("formatBytes 各量级可读且边界稳定", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-1)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024)).toBe("10 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(12.5 * 1024 * 1024)).toBe("13 MB");
  });
});
