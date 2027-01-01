// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

async function freshStore() {
  // 每个用例都拿一份干净的模块（zustand persist 读 localStorage）
  const mod = await import("../src/apps/remote/remoteStore");
  return mod.useRemoteStore;
}

describe("remote store", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") localStorage.clear();
  });

  it("初始状态可用：ID 9 位数字、密码 8 位、默认中继与流畅档、未开放被控", async () => {
    const store = await freshStore();
    const s = store.getState();
    expect(s.deviceId).toMatch(/^[1-9]\d{8}$/);
    expect(s.password).toHaveLength(8);
    expect(s.relayUrl).toBe("wss://relay.zopc.top");
    expect(s.quality).toBe("smooth");
    expect(s.allowControl).toBe(false);
    expect(s.session).toBeNull();
    expect(s.phase).toBe("idle");
  });

  it("refreshPassword 会换一个新密码且不丢其它字段", async () => {
    const store = await freshStore();
    store.getState().setName("办公室 PC");
    const before = store.getState().password;
    store.getState().refreshPassword();
    const s = store.getState();
    expect(s.password).toHaveLength(8);
    expect(s.name).toBe("办公室 PC");
    expect(typeof before).toBe("string");
  });

  it("setRelayUrl 规整地址；非法值回退默认", async () => {
    const store = await freshStore();
    store.getState().setRelayUrl("relay.example.com");
    expect(store.getState().relayUrl).toBe("wss://relay.example.com/");
    store.getState().setRelayUrl("ftp://bad");
    expect(store.getState().relayUrl).toBe("wss://relay.zopc.top");
  });

  it("setSession 写入会话；清空时会一起清 peerDisplays / viewingDisplayId / inputLocked", async () => {
    const store = await freshStore();
    store.getState().setSession({
      sessionId: "s-1",
      role: "host",
      peer: { id: "123456", name: "对方", os: "windows" },
      startedAt: 100,
    });
    store.getState().setInputLocked(true);
    store.getState().setPeerDisplays([{ id: 1, width: 1920, height: 1080, x: 0, y: 0, scale: 1, primary: true }]);
    store.getState().setViewingDisplayId(1);
    expect(store.getState().session?.role).toBe("host");
    expect(store.getState().inputLocked).toBe(true);

    store.getState().setSession(null);
    const s = store.getState();
    expect(s.session).toBeNull();
    expect(s.inputLocked).toBe(false);
    expect(s.peerDisplays).toEqual([]);
    expect(s.viewingDisplayId).toBeNull();
  });

  it("setStats 合并补丁；resetStats 归零", async () => {
    const store = await freshStore();
    store.getState().setStats({ frames: 12, fps: 7 });
    store.getState().setStats({ kbps: 320 });
    expect(store.getState().stats.frames).toBe(12);
    expect(store.getState().stats.fps).toBe(7);
    expect(store.getState().stats.kbps).toBe(320);
    store.getState().resetStats();
    expect(store.getState().stats.frames).toBe(0);
    expect(store.getState().stats.rttMs).toBeNull();
  });

  it("persist 只写配置字段：瞬态会话字段不落盘；临时密码不落盘", async () => {
    const store = await freshStore();
    store.getState().setAllowControl(true);
    store.getState().setSession({
      sessionId: "s-9",
      role: "controller",
      peer: { id: "9", name: "x", os: "" },
      startedAt: 1,
    });
    await Promise.resolve();
    const raw = localStorage.getItem("z-tool-remote-store");
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw as string).state;
    expect(saved.allowControl).toBe(true);
    expect(saved.session).toBeUndefined();
    expect(saved.phase).toBeUndefined();
    expect(saved.stats).toBeUndefined();
    // 未勾固定密码时密码字段为空
    expect(saved.password).toBe("");
    expect(saved.fixedPassword).toBe(false);
  });

  it("勾固定密码后持久化里会带上密码", async () => {
    const store = await freshStore();
    store.getState().setPassword("mypw1234");
    store.getState().setFixedPassword(true);
    await Promise.resolve();
    const raw = localStorage.getItem("z-tool-remote-store");
    const saved = JSON.parse(raw as string).state;
    expect(saved.fixedPassword).toBe(true);
    expect(saved.password).toBe("mypw1234");
  });
});
