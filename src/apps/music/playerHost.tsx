/**
 * 常驻音乐播放器宿主（挂在 App 根部，跨板块常驻）。
 *
 * 为什么不在 MusicApp 里放 `<audio>`：活动栏切换板块是**卸载组件**——
 * 切到文件管理时 MusicApp 被卸载，`<audio>` 跟着销毁，歌就断了。
 * 所以真正的播放引擎（<audio>、直链解析、播完切歌、音量）全在这层：
 * - MusicApp 只是遥控器（改 store，经 `getPlayerAudio()` 拿元素做 seek）；
 * - 不在音乐板块时，右下角浮一条迷你播放条，可暂停/下一首/点标题回板块。
 */
import { useCallback, useEffect, useRef } from "react";
import { App as AntdApp, Tooltip } from "antd";
import {
  PauseCircleFilled,
  PlayCircleFilled,
  StepForwardOutlined,
  CustomerServiceOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../../utils/errorText";
import { formatSec } from "./model";
import { useMusicStore } from "./musicStore";

let sharedAudio: HTMLAudioElement | null = null;

/** 真机播放元素（由宿主挂载）。MusicApp 的进度条/歌词点击走它 seek。 */
export function getPlayerAudio(): HTMLAudioElement | null {
  return sharedAudio;
}

export default function MusicPlayerHost({
  activeApp,
  onOpenMusic,
}: {
  activeApp: string;
  onOpenMusic: () => void;
}) {
  const { message } = AntdApp.useApp();
  const audioRef = useRef<HTMLAudioElement>(null);

  const queue = useMusicStore((s) => s.queue);
  const currentIndex = useMusicStore((s) => s.currentIndex);
  const playing = useMusicStore((s) => s.playing);
  const volume = useMusicStore((s) => s.volume);
  const muted = useMusicStore((s) => s.muted);
  const time = useMusicStore((s) => s.time);
  const duration = useMusicStore((s) => s.duration);
  const urlLoading = useMusicStore((s) => s.urlLoading);
  const current = currentIndex >= 0 ? queue[currentIndex] ?? null : null;

  useEffect(() => {
    sharedAudio = audioRef.current;
    return () => {
      if (sharedAudio === audioRef.current) sharedAudio = null;
    };
  }, []);

  /* 切歌：先停旧歌清 src → 解析新直链 → 按 playing 决定是否自动播 */
  useEffect(() => {
    const audio = audioRef.current;
    const st = useMusicStore.getState();
    if (!audio || !current) {
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      st.setTime(0);
      st.setDuration(0);
      return;
    }
    let cancelled = false;
    st.setUrlLoading(true);
    st.setTime(0);
    st.setDuration(current.duration_sec || 0);
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    invoke<string>("music_online_url", { source: current.source, songId: current.id })
      .then((url) => {
        if (cancelled) return;
        audio.src = url;
        audio.load();
        if (useMusicStore.getState().playing) {
          audio.play().catch((e) => {
            message.warning(`无法播放：${errorText(e)}`);
            useMusicStore.getState().setPlaying(false);
          });
        }
      })
      .catch((e) => {
        if (cancelled) return;
        message.error(`获取播放地址失败：${errorText(e)}`);
        useMusicStore.getState().setPlaying(false);
      })
      .finally(() => {
        if (!cancelled) useMusicStore.getState().setUrlLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.source, current?.id, message]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!current || !playing) {
      audio.pause();
      return;
    }
    if (audio.src) {
      audio.play().catch(() => {
        if (useMusicStore.getState().playing) useMusicStore.getState().setPlaying(false);
      });
    }
  }, [playing, current]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = muted ? 0 : volume;
  }, [volume, muted]);

  const handleEnded = useCallback(() => {
    const st = useMusicStore.getState();
    if (st.mode === "loop" || st.queue.length === 1) {
      const audio = audioRef.current;
      if (audio) {
        audio.currentTime = 0;
        audio.play().catch(() => {});
      }
      return;
    }
    st.next();
  }, []);

  const st = useMusicStore.getState();
  const showMini = activeApp !== "music" && !!current;
  const pct = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;

  return (
    <>
      <audio
        ref={audioRef}
        preload="auto"
        onTimeUpdate={(e) => useMusicStore.getState().setTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) useMusicStore.getState().setDuration(d);
        }}
        onEnded={handleEnded}
        onError={() => {
          if (useMusicStore.getState().urlLoading) return;
          const a = audioRef.current;
          if (a && a.src) {
            message.error("音频加载失败（直链可能已过期），请重试或换一首");
            useMusicStore.getState().setPlaying(false);
          }
        }}
      />
      {showMini && current && (
        <div
          style={{
            position: "fixed",
            right: 16,
            bottom: 16,
            zIndex: 900,
            width: 296,
            borderRadius: 10,
            overflow: "hidden",
            background: "var(--ant-color-bg-elevated)",
            border: "1px solid var(--ant-color-border-secondary)",
            boxShadow: "0 6px 24px rgba(0, 0, 0, 0.18)",
          }}
        >
          <div
            style={{
              height: 2,
              width: `${pct}%`,
              background: "var(--ant-color-primary)",
              transition: "width 0.2s linear",
            }}
          />
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px" }}>
            <button
              type="button"
              aria-label="回到在线音乐板块"
              title="回到在线音乐板块"
              onClick={onOpenMusic}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flex: 1,
                minWidth: 0,
                border: "none",
                background: "transparent",
                cursor: "pointer",
                padding: 0,
                textAlign: "left",
                color: "inherit",
              }}
            >
              {current.cover ? (
                <img
                  src={current.cover}
                  alt=""
                  width={36}
                  height={36}
                  style={{ borderRadius: 6, objectFit: "cover", flexShrink: 0 }}
                />
              ) : (
                <span
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 6,
                    background: "var(--ant-color-fill-tertiary)",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <CustomerServiceOutlined />
                </span>
              )}
              <span style={{ minWidth: 0, flex: 1 }}>
                <span
                  style={{
                    display: "block",
                    fontSize: 13,
                    fontWeight: 600,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {current.name}
                </span>
                <span
                  style={{
                    display: "block",
                    fontSize: 11,
                    color: "var(--ant-color-text-tertiary)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {current.artist} · {formatSec(time)} / {formatSec(duration)}
                </span>
              </span>
            </button>
            <Tooltip title={playing ? "暂停" : "播放"}>
              <button
                type="button"
                aria-label={playing ? "暂停" : "播放"}
                onClick={() => {
                  if (urlLoading) return;
                  useMusicStore.getState().setPlaying(!useMusicStore.getState().playing);
                }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: "50%",
                  border: "none",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: "var(--ant-color-primary)",
                  color: "#fff",
                  fontSize: 16,
                  flexShrink: 0,
                }}
              >
                {playing ? <PauseCircleFilled /> : <PlayCircleFilled />}
              </button>
            </Tooltip>
            <Tooltip title="下一首">
              <button
                type="button"
                aria-label="下一首"
                onClick={() => st.next()}
                style={{
                  width: 28,
                  height: 28,
                  border: "none",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: "transparent",
                  color: "var(--ant-color-text-secondary)",
                  fontSize: 15,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <StepForwardOutlined />
              </button>
            </Tooltip>
          </div>
        </div>
      )}
    </>
  );
}
