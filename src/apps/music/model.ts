/**
 * 在线音乐板块的数据模型与 IPC 契约。
 *
 * 与后端 src-tauri/src/music_online.rs 的 serde 结构一一对应（camelCase 由
 * 命令层手动映射，前端字段用 snake_case 对齐 serde 默认）。
 */

export type MusicSource = "wy" | "kw";

export interface MusicSong {
  source: MusicSource;
  id: string;
  name: string;
  artist: string;
  album: string;
  cover: string;
  duration_sec: number;
}

export interface MusicSearchResult {
  songs: MusicSong[];
  total: number;
  page: number;
  has_more: boolean;
}

export interface MusicLyric {
  lyric: string;
  tlyric: string;
}

export interface MusicBoard {
  source: MusicSource;
  id: string;
  name: string;
  cover: string;
  description: string;
}

export interface MusicBoardDetail {
  name: string;
  cover: string;
  description: string;
  songs: MusicSong[];
}

export const SOURCE_LABEL: Record<MusicSource, string> = {
  wy: "网易云",
  kw: "酷我",
};

/** LRC 文本 → 按行解析为 {t(秒), text}；同时返回标签行（[ti:…] 等） */
export function parseLrc(text: string): { lines: { t: number; text: string }[]; tags: string[] } {
  const lines: { t: number; text: string }[] = [];
  const tags: string[] = [];
  const re = /^\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = re.exec(line);
    if (!m) {
      if (line.startsWith("[") && line.endsWith("]") && line.includes(":")) tags.push(line);
      continue;
    }
    const mnt = Number(m[1]);
    const sec = Number(m[2]);
    const fracRaw = m[3] ?? "";
    const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : fracRaw.length === 2 ? Number(fracRaw) / 100 : fracRaw.length === 1 ? Number(fracRaw) / 10 : 0;
    lines.push({ t: mnt * 60 + sec + frac, text: m[4] });
  }
  return { lines: lines.sort((a, b) => a.t - b.t), tags };
}

/** 当前播放位置对应的歌词行号（-1 = 尚未开始） */
export function activeLyricIndex(lines: { t: number }[], time: number): number {
  let idx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].t <= time + 0.05) idx = i;
    else break;
  }
  return idx;
}

export const formatSec = (s: number): string => {
  if (!Number.isFinite(s) || s <= 0) return "00:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
};
