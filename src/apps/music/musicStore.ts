/**
 * 在线音乐板块的状态仓：播放队列、收藏、播放模式（localStorage 持久化）。
 *
 * 网络请求（搜索/榜单/直链/歌词）不在 store 里做，由组件调 invoke 后写入；
 * store 只管「现场」：放什么歌、第几首、音量、模式。
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MusicSong } from "./model";

export type PlayMode = "sequence" | "loop" | "shuffle";

interface MusicStore {
  queue: MusicSong[];
  currentIndex: number;
  playing: boolean;
  mode: PlayMode;
  volume: number;
  muted: boolean;
  favorites: MusicSong[];
  /** 播放进度（秒）—— 由常驻播放器宿主写入；切板块不丢 */
  time: number;
  duration: number;
  urlLoading: boolean;

  /** 用一份歌单替换整个队列并开始播第 index 首（-1 表示不播） */
  playQueue: (songs: MusicSong[], index: number) => void;
  appendToQueue: (songs: MusicSong[]) => void;
  playAt: (index: number) => void;
  next: () => void;
  prev: () => void;
  removeAt: (index: number) => void;
  clearQueue: () => void;
  setPlaying: (v: boolean) => void;
  cycleMode: () => void;
  setVolume: (v: number) => void;
  setMuted: (v: boolean) => void;
  setTime: (t: number) => void;
  setDuration: (d: number) => void;
  setUrlLoading: (v: boolean) => void;
  toggleFavorite: (song: MusicSong) => void;
  isFavorite: (song: MusicSong) => boolean;
}

const sameSong = (a: MusicSong, b: MusicSong) => a.source === b.source && a.id === b.id;

export const useMusicStore = create<MusicStore>()(
  persist(
    (set, get) => ({
      queue: [],
      currentIndex: -1,
      playing: false,
      mode: "sequence",
      volume: 0.8,
      muted: false,
      favorites: [],
      time: 0,
      duration: 0,
      urlLoading: false,

      playQueue: (songs, index) => {
        if (songs.length === 0) return;
        const safe = Math.min(Math.max(index, 0), songs.length - 1);
        set({ queue: [...songs], currentIndex: safe, playing: true });
      },
      appendToQueue: (songs) => {
        const q = get().queue;
        const seen = new Set(q.map((x) => `${x.source}:${x.id}`));
        const fresh: MusicSong[] = [];
        for (const s of songs) {
          const key = `${s.source}:${s.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          fresh.push(s);
        }
        if (fresh.length === 0) return;
        set({ queue: [...q, ...fresh] });
      },
      playAt: (index) => {
        const { queue } = get();
        if (index < 0 || index >= queue.length) return;
        set({ currentIndex: index, playing: true });
      },
      next: () => {
        const { queue, currentIndex, mode } = get();
        if (queue.length === 0) return;
        if (mode === "shuffle" && queue.length > 1) {
          let n = currentIndex;
          while (n === currentIndex) n = Math.floor(Math.random() * queue.length);
          set({ currentIndex: n, playing: true });
          return;
        }
        const n = (currentIndex + 1) % queue.length;
        set({ currentIndex: n, playing: true });
      },
      prev: () => {
        const { queue, currentIndex } = get();
        if (queue.length === 0) return;
        const n = (currentIndex - 1 + queue.length) % queue.length;
        set({ currentIndex: n, playing: true });
      },
      removeAt: (index) => {
        const { queue, currentIndex } = get();
        if (index < 0 || index >= queue.length) return;
        const nq = queue.filter((_, i) => i !== index);
        let ni = currentIndex;
        if (index < currentIndex) ni = currentIndex - 1;
        else if (index === currentIndex) ni = Math.min(index, nq.length - 1);
        set({
          queue: nq,
          currentIndex: nq.length === 0 ? -1 : ni,
          playing: nq.length === 0 ? false : get().playing,
        });
      },
      clearQueue: () => set({ queue: [], currentIndex: -1, playing: false }),
      setPlaying: (v) => set({ playing: v }),
      cycleMode: () => {
        const order: PlayMode[] = ["sequence", "loop", "shuffle"];
        const cur = get().mode;
        set({ mode: order[(order.indexOf(cur) + 1) % order.length] });
      },
      setVolume: (v) => set({ volume: Math.min(1, Math.max(0, v)), muted: v <= 0 }),
      setMuted: (v) => set({ muted: v }),
      setTime: (t) => set({ time: t }),
      setDuration: (d) => set({ duration: d }),
      setUrlLoading: (v) => set({ urlLoading: v }),
      toggleFavorite: (song) => {
        const favs = get().favorites;
        if (favs.some((s) => sameSong(s, song))) {
          set({ favorites: favs.filter((s) => !sameSong(s, song)) });
        } else {
          set({ favorites: [song, ...favs] });
        }
      },
      isFavorite: (song) => get().favorites.some((s) => sameSong(s, song)),
    }),
    {
      name: "z-tool-music-store",
      partialize: (s) => ({
        queue: s.queue,
        currentIndex: s.currentIndex,
        mode: s.mode,
        volume: s.volume,
        muted: s.muted,
        favorites: s.favorites,
      }),
    },
  ),
);
