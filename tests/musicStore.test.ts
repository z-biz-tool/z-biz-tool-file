/**
 * 在线音乐队列状态机（musicStore）：播放/切歌/删歌/清队列/模式循环。
 * 播放引擎已搬到常驻宿主，这里锁住遥控器与宿主共享的 store 语义。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useMusicStore } from "../src/apps/music/musicStore";
import type { MusicSong } from "../src/apps/music/model";

const song = (id: string, source: "wy" | "kw" = "wy"): MusicSong => ({
  source,
  id,
  name: `s${id}`,
  artist: "a",
  album: "",
  cover: "",
  duration_sec: 100,
});

describe("musicStore 队列状态机", () => {
  beforeEach(() => {
    useMusicStore.setState({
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
    });
  });

  it("playQueue 写队列并开播，索引越界会被夹紧", () => {
    const st = useMusicStore.getState();
    st.playQueue([song("1"), song("2")], 99);
    expect(useMusicStore.getState().currentIndex).toBe(1);
    expect(useMusicStore.getState().playing).toBe(true);
    st.playQueue([song("1")], -5);
    expect(useMusicStore.getState().currentIndex).toBe(0);
  });

  it("next/prev 顺序模式首尾环绕；shuffle 不原地重复", () => {
    useMusicStore.getState().playQueue([song("1"), song("2"), song("3")], 2);
    useMusicStore.getState().next();
    expect(useMusicStore.getState().currentIndex).toBe(0);
    useMusicStore.getState().prev();
    expect(useMusicStore.getState().currentIndex).toBe(2);

    useMusicStore.setState({ mode: "shuffle", currentIndex: 0 });
    for (let i = 0; i < 20; i += 1) {
      const before = useMusicStore.getState().currentIndex;
      useMusicStore.getState().next();
      expect(useMusicStore.getState().currentIndex).not.toBe(before);
    }
  });

  it("removeAt：删前面索引前移，删当前落到下一首，删光归零", () => {
    const st = useMusicStore.getState();
    st.playQueue([song("1"), song("2"), song("3")], 2);
    st.removeAt(0);
    expect(useMusicStore.getState().currentIndex).toBe(1); // 原 index 2 → 1
    useMusicStore.getState().removeAt(1);
    expect(useMusicStore.getState().queue.map((s) => s.id)).toEqual(["2"]);
    expect(useMusicStore.getState().currentIndex).toBe(0);
    useMusicStore.getState().removeAt(0);
    expect(useMusicStore.getState().currentIndex).toBe(-1);
    expect(useMusicStore.getState().playing).toBe(false);
  });

  it("appendToQueue 去重（同源同 id 不重复入队）", () => {
    const st = useMusicStore.getState();
    st.playQueue([song("1")], 0);
    st.appendToQueue([song("1"), song("2", "kw"), song("2", "kw")]);
    expect(useMusicStore.getState().queue).toHaveLength(2);
  });

  it("cycleMode 在 sequence → loop → shuffle 间循环", () => {
    const st = useMusicStore.getState();
    st.cycleMode();
    expect(useMusicStore.getState().mode).toBe("loop");
    useMusicStore.getState().cycleMode();
    expect(useMusicStore.getState().mode).toBe("shuffle");
    useMusicStore.getState().cycleMode();
    expect(useMusicStore.getState().mode).toBe("sequence");
  });

  it("toggleFavorite 幂等切换，跨源同 id 视为不同歌", () => {
    const st = useMusicStore.getState();
    st.toggleFavorite(song("1", "wy"));
    st.toggleFavorite(song("1", "kw"));
    expect(useMusicStore.getState().favorites).toHaveLength(2);
    expect(useMusicStore.getState().isFavorite(song("1", "wy"))).toBe(true);
    useMusicStore.getState().toggleFavorite(song("1", "wy"));
    expect(useMusicStore.getState().isFavorite(song("1", "wy"))).toBe(false);
  });
});
