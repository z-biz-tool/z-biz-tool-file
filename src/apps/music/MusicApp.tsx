/**
 * 在线音乐板块（对标 lx-music-desktop 的多源在线播放）。
 *
 * 布局：顶栏（音源切换 + 搜索）→ 左栏榜单 + 主区（榜单/搜索/收藏/队列 四个 Tab
 * + 右侧歌词面板）→ 底部播放条。
 * 所有网络请求走 Rust 侧 `music_online_*` 命令（WebView fetch 有 CORS，且需要
 * 自定义 UA/Referer）；播放引擎（<audio> + 直链解析）住在常驻的 playerHost.tsx
 * 里（切板块不卸载、歌不断），本组件只是遥控器，进度从 musicStore 读快照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  App as AntdApp,
  Button,
  Empty,
  Input,
  Segmented,
  Skeleton,
  Slider,
  Space,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  theme,
} from "antd";
import {
  DeleteOutlined,
  HeartFilled,
  HeartOutlined,
  PauseCircleFilled,
  PlayCircleFilled,
  PlusOutlined,
  ReloadOutlined,
  RetweetOutlined,
  SoundOutlined,
  StepBackwardOutlined,
  StepForwardOutlined,
  SwapOutlined,
  FileTextOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../../utils/errorText";
import { getPlayerAudio } from "./playerHost";
import {
  SOURCE_LABEL,
  activeLyricIndex,
  formatSec,
  parseLrc,
  type MusicBoard,
  type MusicBoardDetail,
  type MusicLyric,
  type MusicSearchResult,
  type MusicSong,
  type MusicSource,
} from "./model";
import { useMusicStore } from "./musicStore";

const { Text } = Typography;

type ContentTab = "board" | "search" | "favorites" | "queue";

const SOURCE_OPTIONS = [
  { value: "wy" as MusicSource, label: "网易云" },
  { value: "kw" as MusicSource, label: "酷我" },
];

function Cover({ src, size = 40 }: { src: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const show = src && !failed;
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: 6,
        overflow: "hidden",
        flexShrink: 0,
        background: "var(--ant-color-fill-tertiary)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {show ? (
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          style={{ objectFit: "cover" }}
          onError={() => setFailed(true)}
        />
      ) : (
        <SoundOutlined style={{ color: "var(--ant-color-text-tertiary)" }} />
      )}
    </div>
  );
}

interface SongRowProps {
  song: MusicSong;
  index: number;
  active: boolean;
  playing: boolean;
  faved: boolean;
  onPlay: () => void;
  onQueue: () => void;
  onFav: () => void;
  onRemove?: () => void;
}

function SongRow({ song, index, active, playing, faved, onPlay, onQueue, onFav, onRemove }: SongRowProps) {
  return (
    <div
      onDoubleClick={onPlay}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "6px 10px",
        borderRadius: 6,
        cursor: "default",
        background: active ? "var(--ant-color-primary-bg)" : "transparent",
      }}
    >
      <span
        style={{
          width: 24,
          textAlign: "right",
          fontSize: 12,
          color: active ? "var(--ant-color-primary)" : "var(--ant-color-text-tertiary)",
          flexShrink: 0,
        }}
      >
        {active && playing ? "▶" : index + 1}
      </span>
      <Cover src={song.cover} size={36} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <Text
          ellipsis
          style={{
            display: "block",
            fontSize: 13,
            fontWeight: active ? 600 : 400,
            color: active ? "var(--ant-color-primary)" : undefined,
          }}
        >
          {song.name}
        </Text>
        <Text type="secondary" ellipsis style={{ fontSize: 11, display: "block" }}>
          {song.artist}
          {song.album ? ` · ${song.album}` : ""}
        </Text>
      </div>
      <Tag style={{ marginInlineEnd: 0 }}>{SOURCE_LABEL[song.source]}</Tag>
      <span style={{ fontSize: 12, color: "var(--ant-color-text-tertiary)", width: 44, textAlign: "right", flexShrink: 0 }}>
        {formatSec(song.duration_sec)}
      </span>
      <Space size={2} style={{ flexShrink: 0 }}>
        <Tooltip title="播放这首">
          <Button
            type="text"
            size="small"
            aria-label="播放这首"
            icon={<PlayCircleFilled />}
            onClick={onPlay}
          />
        </Tooltip>
        <Tooltip title="加入播放队列">
          <Button
            type="text"
            size="small"
            aria-label="加入播放队列"
            icon={<PlusOutlined />}
            onClick={onQueue}
          />
        </Tooltip>
        <Tooltip title={faved ? "取消收藏" : "收藏"}>
          <Button
            type="text"
            size="small"
            aria-label={faved ? "取消收藏" : "收藏"}
            icon={faved ? <HeartFilled style={{ color: "#eb2f96" }} /> : <HeartOutlined />}
            onClick={onFav}
          />
        </Tooltip>
        {onRemove && (
          <Tooltip title="从队列移除">
            <Button
              type="text"
              size="small"
              danger
              aria-label="从队列移除"
              icon={<DeleteOutlined />}
              onClick={onRemove}
            />
          </Tooltip>
        )}
      </Space>
    </div>
  );
}

export default function MusicApp() {
  const { message } = AntdApp.useApp();
  const { token } = theme.useToken();

  const queue = useMusicStore((s) => s.queue);
  const currentIndex = useMusicStore((s) => s.currentIndex);
  const playing = useMusicStore((s) => s.playing);
  const mode = useMusicStore((s) => s.mode);
  const volume = useMusicStore((s) => s.volume);
  const muted = useMusicStore((s) => s.muted);
  const favorites = useMusicStore((s) => s.favorites);
  const current = currentIndex >= 0 ? queue[currentIndex] ?? null : null;

  /* 播放引擎（<audio> / 直链解析 / 播完切歌）住在常驻的 MusicPlayerHost 里：
     板块切换会卸载本组件，播放不能跟着死 —— 这里只读 store 的进度快照 */
  const time = useMusicStore((s) => s.time);
  const duration = useMusicStore((s) => s.duration);
  const urlLoading = useMusicStore((s) => s.urlLoading);
  const [lyricOpen, setLyricOpen] = useState(false);
  const [lyric, setLyric] = useState<MusicLyric | null>(null);
  const [lyricLoading, setLyricLoading] = useState(false);
  const lyricBoxRef = useRef<HTMLDivElement>(null);

  const [source, setSource] = useState<MusicSource>("wy");
  const [keyword, setKeyword] = useState("");
  const [activeTab, setActiveTab] = useState<ContentTab>("board");

  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<MusicSearchResult | null>(null);

  const [boards, setBoards] = useState<MusicBoard[] | null>(null);
  const [boardsLoading, setBoardsLoading] = useState(false);
  const [activeBoard, setActiveBoard] = useState<MusicBoard | null>(null);
  const [boardDetail, setBoardDetail] = useState<MusicBoardDetail | null>(null);
  const [boardLoading, setBoardLoading] = useState(false);

  /* ─────────── 播放控制（引擎在常驻的 MusicPlayerHost） ─────────── */
  const seekTo = (v: number) => {
    const audio = getPlayerAudio();
    if (audio) audio.currentTime = v;
    useMusicStore.getState().setTime(v);
  };

  const togglePlay = () => {
    const st = useMusicStore.getState();
    if (!current) {
      message.info("先从榜单或搜索结果里选一首歌");
      return;
    }
    st.setPlaying(!st.playing);
  };

  /* ─────────── 歌词 ─────────── */
  useEffect(() => {
    if (!current) {
      setLyric(null);
      return;
    }
    let cancelled = false;
    setLyricLoading(true);
    invoke<MusicLyric>("music_online_lyric", { source: current.source, songId: current.id })
      .then((l) => {
        if (!cancelled) setLyric(l);
      })
      .catch(() => {
        if (!cancelled) setLyric({ lyric: "", tlyric: "" });
      })
      .finally(() => {
        if (!cancelled) setLyricLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.source, current?.id]);

  const parsedLyric = useMemo(() => (lyric ? parseLrc(lyric.lyric) : { lines: [], tags: [] }), [lyric]);
  const parsedTrans = useMemo(() => (lyric ? parseLrc(lyric.tlyric).lines : []), [lyric]);
  const activeLyric = activeLyricIndex(parsedLyric.lines, time);

  useEffect(() => {
    const box = lyricBoxRef.current;
    if (!box || activeLyric < 0) return;
    const el = box.querySelector<HTMLElement>(`[data-lyric-idx="${activeLyric}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeLyric]);

  /* ─────────── 榜单 ─────────── */
  const loadBoards = useCallback(
    async (src: MusicSource) => {
      setBoardsLoading(true);
      try {
        const list = await invoke<MusicBoard[]>("music_online_boards", { source: src });
        setBoards(list);
      } catch (e) {
        message.error(`加载榜单失败：${errorText(e)}`);
        setBoards([]);
      } finally {
        setBoardsLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    setBoards(null);
    setActiveBoard(null);
    setBoardDetail(null);
    loadBoards(source);
  }, [source, loadBoards]);

  const openBoard = async (b: MusicBoard) => {
    setActiveBoard(b);
    setActiveTab("board");
    setBoardLoading(true);
    try {
      const d = await invoke<MusicBoardDetail>("music_online_board_songs", {
        source: b.source,
        boardId: b.id,
        limit: 60,
      });
      setBoardDetail(d);
    } catch (e) {
      message.error(`加载榜单歌曲失败：${errorText(e)}`);
      setBoardDetail(null);
    } finally {
      setBoardLoading(false);
    }
  };

  /* ─────────── 搜索 ─────────── */
  const doSearch = async (page = 1) => {
    const kw = keyword.trim();
    if (!kw) {
      message.warning("请输入搜索关键词");
      return;
    }
    setSearching(true);
    try {
      const r = await invoke<MusicSearchResult>("music_online_search", {
        source,
        keyword: kw,
        page,
        limit: 30,
      });
      setSearchResult((prev) => {
        if (!prev || page <= 1) return r;
        const seen = new Set(prev.songs.map((s) => `${s.source}:${s.id}`));
        const merged = [...prev.songs, ...r.songs.filter((s) => !seen.has(`${s.source}:${s.id}`))];
        return { ...r, songs: merged };
      });
      setActiveTab("search");
    } catch (e) {
      message.error(`搜索失败：${errorText(e)}`);
    } finally {
      setSearching(false);
    }
  };

  /* ─────────── 歌曲操作 ─────────── */
  const st = useMusicStore;
  const isFav = (s: MusicSong) => favorites.some((f) => f.source === s.source && f.id === s.id);
  const playInList = (list: MusicSong[], idx: number) => st.getState().playQueue(list, idx);
  const addQueue = (s: MusicSong) => {
    st.getState().appendToQueue([s]);
    message.success(`已加入播放队列：${s.name}`);
  };

  const modeIcon =
    mode === "loop" ? <RetweetOutlined /> : mode === "shuffle" ? <SwapOutlined /> : <RetweetOutlined style={{ opacity: 0.45 }} />;
  const modeLabel = mode === "loop" ? "单曲循环" : mode === "shuffle" ? "随机播放" : "顺序播放";
  const currentFav = current ? favorites.some((f) => f.source === current.source && f.id === current.id) : false;

  const boardSongs = boardDetail?.songs ?? [];

  const tabsItems = [
    {
      key: "board",
      label: activeBoard ? `榜单：${activeBoard.name}` : "榜单",
      children: boardLoading ? (
        <Skeleton active paragraph={{ rows: 6 }} />
      ) : boardDetail && boardSongs.length > 0 ? (
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "4px 10px 10px" }}>
            <Cover src={boardDetail.cover} size={48} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <Text strong>{boardDetail.name}</Text>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {boardDetail.description || `${boardSongs.length} 首`}
                </Text>
              </div>
            </div>
            <Button type="primary" onClick={() => playInList(boardSongs, 0)}>
              播放全部
            </Button>
            <Button onClick={() => st.getState().appendToQueue(boardSongs)}>加入队列</Button>
          </div>
          {boardSongs.map((s, i) => (
            <SongRow
              key={`${s.source}:${s.id}`}
              song={s}
              index={i}
              active={current?.source === s.source && current?.id === s.id}
              playing={playing}
              faved={isFav(s)}
              onPlay={() => playInList(boardSongs, i)}
              onQueue={() => addQueue(s)}
              onFav={() => st.getState().toggleFavorite(s)}
            />
          ))}
        </div>
      ) : (
        <Empty description="从左侧选一个榜单" style={{ marginTop: 48 }} />
      ),
    },
    {
      key: "search",
      label: "搜索",
      children: searching && !searchResult ? (
        <Skeleton active paragraph={{ rows: 6 }} />
      ) : searchResult && searchResult.songs.length > 0 ? (
        <div>
          <div style={{ padding: "4px 10px 8px" }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              共 {searchResult.total} 条结果 · {SOURCE_LABEL[source]}
            </Text>
          </div>
          {searchResult.songs.map((s, i) => (
            <SongRow
              key={`${s.source}:${s.id}`}
              song={s}
              index={i}
              active={current?.source === s.source && current?.id === s.id}
              playing={playing}
              faved={isFav(s)}
              onPlay={() => playInList(searchResult.songs, i)}
              onQueue={() => addQueue(s)}
              onFav={() => st.getState().toggleFavorite(s)}
            />
          ))}
          {searchResult.has_more && (
            <div style={{ textAlign: "center", padding: 12 }}>
              <Button loading={searching} onClick={() => doSearch(searchResult.page + 1)}>
                加载更多
              </Button>
            </div>
          )}
        </div>
      ) : (
        <Empty description="在上方输入歌名或歌手搜索" style={{ marginTop: 48 }} />
      ),
    },
    {
      key: "favorites",
      label: `收藏 (${favorites.length})`,
      children:
        favorites.length > 0 ? (
          <div>
            <div style={{ padding: "4px 10px 8px" }}>
              <Button type="primary" size="small" onClick={() => playInList(favorites, 0)}>
                播放全部
              </Button>
            </div>
            {favorites.map((s, i) => (
              <SongRow
                key={`${s.source}:${s.id}`}
                song={s}
                index={i}
                active={current?.source === s.source && current?.id === s.id}
                playing={playing}
                faved
                onPlay={() => playInList(favorites, i)}
                onQueue={() => addQueue(s)}
                onFav={() => st.getState().toggleFavorite(s)}
              />
            ))}
          </div>
        ) : (
          <Empty description="还没有收藏，点歌曲行的 ♡ 收藏" style={{ marginTop: 48 }} />
        ),
    },
    {
      key: "queue",
      label: `播放队列 (${queue.length})`,
      children:
        queue.length > 0 ? (
          <div>
            <div style={{ padding: "4px 10px 8px", display: "flex", gap: 8 }}>
              <Text type="secondary" style={{ fontSize: 12, flex: 1 }}>
                双击或点 ▶ 播放，共 {queue.length} 首
              </Text>
              <Button size="small" danger onClick={() => st.getState().clearQueue()}>
                清空队列
              </Button>
            </div>
            {queue.map((s, i) => (
              <SongRow
                key={`${s.source}:${s.id}:${i}`}
                song={s}
                index={i}
                active={i === currentIndex}
                playing={playing}
                faved={isFav(s)}
                onPlay={() => st.getState().playAt(i)}
                onQueue={() => addQueue(s)}
                onFav={() => st.getState().toggleFavorite(s)}
                onRemove={() => st.getState().removeAt(i)}
              />
            ))}
          </div>
        ) : (
          <Empty description="队列是空的" style={{ marginTop: 48 }} />
        ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--ant-color-bg-container)" }}>
      {/* 顶栏：音源 + 搜索。窗口拖拽与三键由主壳在非文件板块顶部统一提供（topChrome） */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "10px 16px",
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          flexWrap: "wrap",
        }}
      >
        <SoundOutlined style={{ fontSize: 18, color: token.colorPrimary }} />
        <Segmented
          options={SOURCE_OPTIONS}
          value={source}
          onChange={(v) => {
            setSource(v as MusicSource);
            setSearchResult(null);
          }}
        />
        <Input.Search
          style={{ width: 340, maxWidth: "100%" }}
          placeholder="搜索歌名 / 歌手"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onSearch={() => doSearch(1)}
          loading={searching}
          enterButton="搜索"
          allowClear
        />
      </div>

      {/* 主体：左栏榜单 + 主区 + 歌词面板 */}
      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <aside
          style={{
            width: 220,
            flexShrink: 0,
            borderRight: `1px solid ${token.colorBorderSecondary}`,
            display: "flex",
            flexDirection: "column",
            minHeight: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "8px 12px",
            }}
          >
            <Text strong style={{ fontSize: 13 }}>
              排行榜 · {SOURCE_LABEL[source]}
            </Text>
            <Tooltip title="刷新榜单">
              <Button
                type="text"
                size="small"
                aria-label="刷新榜单"
                icon={<ReloadOutlined />}
                loading={boardsLoading}
                onClick={() => loadBoards(source)}
              />
            </Tooltip>
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 12px" }}>
            {boardsLoading && !boards ? (
              <Skeleton active paragraph={{ rows: 4 }} title={false} />
            ) : (
              (boards ?? []).map((b) => {
                const active = activeBoard?.id === b.id && activeBoard?.source === b.source;
                return (
                  <div
                    key={`${b.source}:${b.id}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`打开榜单 ${b.name}`}
                    onClick={() => openBoard(b)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") openBoard(b);
                    }}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "6px 8px",
                      borderRadius: 6,
                      cursor: "pointer",
                      background: active ? token.colorPrimaryBg : "transparent",
                      color: active ? token.colorPrimary : undefined,
                    }}
                  >
                    <Cover src={b.cover} size={30} />
                    <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {b.name}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
          <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "4px 8px" }}>
            <Tabs
              activeKey={activeTab}
              onChange={(k) => setActiveTab(k as ContentTab)}
              items={tabsItems}
              style={{ minHeight: 0 }}
            />
          </div>
        </main>

        {lyricOpen && (
          <aside
            style={{
              width: 320,
              flexShrink: 0,
              borderLeft: `1px solid ${token.colorBorderSecondary}`,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            <div style={{ padding: "10px 14px 4px" }}>
              <Text strong style={{ fontSize: 13 }}>
                歌词
              </Text>
            </div>
            <div ref={lyricBoxRef} style={{ flex: 1, overflowY: "auto", padding: "8px 16px 24px" }}>
              {lyricLoading ? (
                <Skeleton active paragraph={{ rows: 6 }} title={false} />
              ) : parsedLyric.lines.length === 0 ? (
                <Empty description={lyric ? "暂无歌词" : "加载中…"} image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                parsedLyric.lines.map((ln, i) => {
                  const active = i === activeLyric;
                  const trans = parsedTrans.find((x) => Math.abs(x.t - ln.t) < 0.05)?.text;
                  return (
                    <div
                      key={`${i}:${ln.t}`}
                      data-lyric-idx={i}
                      style={{
                        padding: "6px 0",
                        fontSize: active ? 15 : 13,
                        fontWeight: active ? 600 : 400,
                        color: active ? token.colorPrimary : token.colorTextSecondary,
                        transition: "color 0.2s, font-size 0.2s",
                        cursor: "pointer",
                      }}
                      onClick={() => seekTo(ln.t)}
                    >
                      <div>{ln.text || "···"}</div>
                      {trans && trans !== ln.text && (
                        <div style={{ fontSize: 12, color: token.colorTextTertiary }}>{trans}</div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>

      {/* 底部播放条 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "8px 16px",
          borderTop: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgElevated,
          flexShrink: 0,
        }}
      >
        <Cover src={current?.cover ?? ""} size={44} />
        <div style={{ width: 150, minWidth: 0 }}>
          <Text ellipsis style={{ display: "block", fontSize: 13, fontWeight: 600 }}>
            {current ? current.name : "未在播放"}
          </Text>
          <Text type="secondary" ellipsis style={{ display: "block", fontSize: 11 }}>
            {current ? current.artist : "从榜单或搜索选一首"}
          </Text>
        </div>
        <Tooltip title="歌词">
          <Button
            type={lyricOpen ? "primary" : "text"}
            size="small"
            aria-label="切换歌词面板"
            icon={<FileTextOutlined />}
            onClick={() => setLyricOpen((v) => !v)}
          />
        </Tooltip>
        <Tooltip title={currentFav ? "取消收藏" : "收藏"}>
          <Button
            type="text"
            size="small"
            aria-label={currentFav ? "取消收藏" : "收藏"}
            icon={currentFav ? <HeartFilled style={{ color: "#eb2f96" }} /> : <HeartOutlined />}
            disabled={!current}
            onClick={() => current && st.getState().toggleFavorite(current)}
          />
        </Tooltip>
        <Tooltip title={modeLabel}>
          <Button
            type="text"
            size="small"
            aria-label="切换播放模式"
            icon={modeIcon}
            onClick={() => st.getState().cycleMode()}
          />
        </Tooltip>
        <Button
          type="text"
          aria-label="上一首"
          icon={<StepBackwardOutlined />}
          disabled={queue.length === 0}
          onClick={() => st.getState().prev()}
        />
        <Button
          type="primary"
          shape="circle"
          aria-label={playing ? "暂停" : "播放"}
          icon={playing ? <PauseCircleFilled /> : <PlayCircleFilled />}
          loading={urlLoading}
          onClick={togglePlay}
        />
        <Button
          type="text"
          aria-label="下一首"
          icon={<StepForwardOutlined />}
          disabled={queue.length === 0}
          onClick={() => st.getState().next()}
        />
        <div style={{ flex: 1, minWidth: 120, display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 11, color: token.colorTextTertiary, width: 40, textAlign: "right" }}>
            {formatSec(time)}
          </span>
          <Slider
            style={{ flex: 1, margin: "0 4px" }}
            min={0}
            max={Math.max(duration || 1, 1)}
            step={0.5}
            value={Math.min(time, duration || time || 1)}
            disabled={!current}
            onChange={seekTo}
            tooltip={{ formatter: (v) => formatSec(v || 0) }}
          />
          <span style={{ fontSize: 11, color: token.colorTextTertiary, width: 40 }}>
            {formatSec(duration)}
          </span>
        </div>
        <Tooltip title={muted ? "取消静音" : "静音"}>
          <Button
            type="text"
            size="small"
            aria-label={muted ? "取消静音" : "静音"}
            icon={<SoundOutlined style={{ opacity: muted ? 0.35 : 1 }} />}
            onClick={() => st.getState().setMuted(!muted)}
          />
        </Tooltip>
        <Slider
          style={{ width: 90, margin: 0 }}
          min={0}
          max={1}
          step={0.01}
          value={muted ? 0 : volume}
          onChange={(v) => st.getState().setVolume(v)}
          tooltip={{ formatter: (v) => `${Math.round((v || 0) * 100)}%` }}
        />
      </div>
    </div>
  );
}
