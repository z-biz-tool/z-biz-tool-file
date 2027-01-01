/**
 * 远程控制板块的状态仓（zustand + persist）。
 *
 * 持久化（localStorage `z-tool-remote-store`）：本机 ID / 名称 / 中继地址 / 画质档位 /
 * 固定密码开关（固定密码开启时密码才随仓持久化，否则每次启动随机生成）。
 * 瞬态（不落盘）：连接阶段、当前会话、统计、显示器列表 —— 由常驻宿主 RemoteHost 写入。
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_RELAY_URL,
  QUALITY_PRESETS,
  type ActiveSession,
  type ConnectionPhase,
  type QualityPreset,
  type RemoteDisplay,
  type RemoteStats,
} from "./types";
import { generateDeviceId, generatePassword, normalizeRelayUrl } from "./protocol";

export const EMPTY_STATS: RemoteStats = {
  frames: 0,
  inputs: 0,
  fps: 0,
  kbps: 0,
  rttMs: null,
  frameWidth: 0,
  frameHeight: 0,
};

interface RemoteStore {
  // ---- 持久化 ----
  deviceId: string;
  name: string;
  /** 连接密码：允许被控时对端要输入的密码 */
  password: string;
  fixedPassword: boolean;
  /** 主开关：是否把自己注册到中继、允许他人凭密码控制 */
  allowControl: boolean;
  relayUrl: string;
  quality: QualityPreset;

  // ---- 瞬态 ----
  phase: ConnectionPhase;
  /** WS 是否已连上中继（与 phase === "online" 大致同义，供 UI 显示点） */
  relayConnected: boolean;
  /** 当前配对会话（被控或控制中），无则 null */
  session: ActiveSession | null;
  /** 最近一次连接/会话相关的提示（错误或状态说明） */
  notice: string | null;
  /** 被控端：本机显示器列表 */
  hostDisplays: RemoteDisplay[];
  /** 控制端：远端显示器列表与当前查看的那块 */
  peerDisplays: RemoteDisplay[];
  viewingDisplayId: number | null;
  /** 被控端：锁定输入（仍可看画面，不注入键鼠） */
  inputLocked: boolean;
  stats: RemoteStats;

  // ---- actions ----
  setDeviceId: (id: string) => void;
  setName: (name: string) => void;
  setPassword: (pw: string) => void;
  refreshPassword: () => void;
  setFixedPassword: (v: boolean) => void;
  setAllowControl: (v: boolean) => void;
  setRelayUrl: (url: string) => void;
  setQuality: (q: QualityPreset) => void;

  setPhase: (p: ConnectionPhase) => void;
  setRelayConnected: (v: boolean) => void;
  setSession: (s: ActiveSession | null) => void;
  setNotice: (n: string | null) => void;
  setHostDisplays: (d: RemoteDisplay[]) => void;
  setPeerDisplays: (d: RemoteDisplay[]) => void;
  setViewingDisplayId: (id: number | null) => void;
  setInputLocked: (v: boolean) => void;
  setStats: (patch: Partial<RemoteStats>) => void;
  resetStats: () => void;
}

function defaultDeviceName(): string {
  try {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const plat = nav.userAgentData?.platform || nav.platform || "";
    if (/win/i.test(plat)) return "Windows 电脑";
    if (/mac/i.test(plat)) return "Mac";
    if (/linux/i.test(plat)) return "Linux 电脑";
  } catch {
    // node 测试环境没有 navigator
  }
  return "我的电脑";
}

export const useRemoteStore = create<RemoteStore>()(
  persist(
    (set, get) => ({
      deviceId: generateDeviceId(),
      name: defaultDeviceName(),
      password: generatePassword(),
      fixedPassword: false,
      allowControl: false,
      relayUrl: DEFAULT_RELAY_URL,
      quality: "smooth",

      phase: "idle",
      relayConnected: false,
      session: null,
      notice: null,
      hostDisplays: [],
      peerDisplays: [],
      viewingDisplayId: null,
      inputLocked: false,
      stats: EMPTY_STATS,

      setDeviceId: (deviceId) => set({ deviceId: deviceId.trim() }),
      setName: (name) => set({ name: name.slice(0, 32) }),
      setPassword: (pw) => set({ password: pw.slice(0, 64) }),
      refreshPassword: () => set({ password: generatePassword() }),
      setFixedPassword: (fixedPassword) => set({ fixedPassword }),
      setAllowControl: (allowControl) => set({ allowControl }),
      setRelayUrl: (url) => set({ relayUrl: normalizeRelayUrl(url) || DEFAULT_RELAY_URL }),
      setQuality: (quality) => {
        if (!QUALITY_PRESETS[quality]) return;
        set({ quality });
      },

      setPhase: (phase) => set({ phase }),
      setRelayConnected: (relayConnected) => set({ relayConnected }),
      setSession: (session) =>
        set(
          session
            ? { session, inputLocked: false }
            : { session: null, peerDisplays: [], viewingDisplayId: null, inputLocked: false },
        ),
      setNotice: (notice) => set({ notice }),
      setHostDisplays: (hostDisplays) => set({ hostDisplays }),
      setPeerDisplays: (peerDisplays) => set({ peerDisplays }),
      setViewingDisplayId: (viewingDisplayId) => set({ viewingDisplayId }),
      setInputLocked: (inputLocked) => set({ inputLocked }),
      setStats: (patch) => set({ stats: { ...get().stats, ...patch } }),
      resetStats: () => set({ stats: EMPTY_STATS }),
    }),
    {
      name: "z-tool-remote-store",
      partialize: (s) => ({
        deviceId: s.deviceId,
        name: s.name,
        // 只有勾了「固定密码」才把密码写进 localStorage；临时密码每次启动重新生成
        password: s.fixedPassword ? s.password : "",
        fixedPassword: s.fixedPassword,
        allowControl: s.allowControl,
        relayUrl: s.relayUrl,
        quality: s.quality,
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<RemoteStore>;
        const merged: RemoteStore = {
          ...current,
          ...p,
          // 瞬态字段一律以当前（全新）值为准，避免上次崩溃留下的半截会话
          phase: "idle",
          relayConnected: false,
          session: null,
          notice: null,
          hostDisplays: [],
          peerDisplays: [],
          viewingDisplayId: null,
          inputLocked: false,
          stats: EMPTY_STATS,
        };
        if (!merged.deviceId || typeof merged.deviceId !== "string") merged.deviceId = generateDeviceId();
        if (!merged.password) merged.password = generatePassword();
        if (!merged.name) merged.name = defaultDeviceName();
        if (!normalizeRelayUrl(merged.relayUrl || "")) merged.relayUrl = DEFAULT_RELAY_URL;
        if (!QUALITY_PRESETS[merged.quality]) merged.quality = "smooth";
        merged.fixedPassword = Boolean(merged.fixedPassword);
        merged.allowControl = Boolean(merged.allowControl);
        return merged;
      },
    },
  ),
);
