/**
 * 媒体库板块（原「图片库」；2026-12-26 升级为卡片式媒体库）。
 *
 * ## 两层结构
 *
 * - **卡片层（home）**：刚进来看到的就是它 —— 每张卡片是一个圈定过的文件夹
 *   （封面 = 最多 4 张缩略图的拼贴，没图钻一级子目录找，附带图片数），点卡片直接进。
 *   「下次可以直接进」靠 localStorage 记住卡片列表，重开应用还在。
 * - **浏览层（browse）**：原来的画廊本体（MediaGallery + 目录导航三件套），
 *   原样保留；浏览里「选文件夹」圈定的目录也会自动变成一张卡片。
 *
 * 卡片只是快捷方式：移除卡片不动文件夹里的任何文件。
 *
 * ## 复用而不是重写
 *
 * 画廊本体还是 `components/MediaGallery`（678 行，画廊/列表两种版式 +
 * 三档缩略图尺寸 + 右键菜单都现成）。这个文件补两层它没有的：**卡片层**和
 * **目录导航**（MediaGallery 只 `list_directory` 单个目录，不递归也没有子目录）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { App as AntdApp, Button, Modal, Segmented, Space, Tooltip, Typography, theme } from "antd";
import {
  AppstoreOutlined,
  ArrowUpOutlined,
  CloseOutlined,
  ExportOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { MediaGallery } from "../../components/MediaGallery";
import VideoPlayer from "../../components/VideoPlayer";
import AudioPlayer from "../../components/AudioPlayer";
import { EmptyState, ErrorState } from "../../_shared/States";
import { getFileType, type FileEntry } from "../../stores/fileStore";
import {
  sizeControlEnabled,
  type MediaGallerySize,
  type MediaViewMode,
} from "../../utils/mediaLayout";
import { homeDirSync } from "../../utils/homeDir";

const { Text } = Typography;

const PREF = "z-tool-gallery-";
/** 媒体库卡片列表（string[]）：圈定过的文件夹，重开应用还在 */
const FOLDERS_KEY = "z-tool-media-folders";

type LibraryView = { kind: "home" } | { kind: "browse"; dir: string };

function loadFolders(): string[] {
  try {
    const raw = localStorage.getItem(FOLDERS_KEY);
    if (raw) {
      const arr: unknown = JSON.parse(raw);
      if (Array.isArray(arr) && arr.every((x) => typeof x === "string") && arr.length > 0) {
        return arr as string[];
      }
    }
  } catch {
    // 损坏了就走下面的首播种子
  }
  // 首次播种：上次浏览过的目录 + 标准图片目录。坏路径不拦 —— 卡片自己会显示读不了。
  const seeded: string[] = [];
  const saved = localStorage.getItem(PREF + "dir");
  if (saved) seeded.push(saved);
  const home = homeDirSync();
  if (home) seeded.push(`${home}/Pictures`);
  return [...new Set(seeded)];
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "/";
}

function basenameOf(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

/** 文件夹卡片：封面 = 最多 4 张缩略图的拼贴（一眼看出里面是什么），
 *  顶层没图就钻一级子目录凑（相册库「图都收在子文件夹」的常见结构），
 *  纯视频目录拿视频帧垫，全空才退回文件夹图标。角标 = 图片数 · 视频数。 */
function FolderCard({
  dir,
  onEnter,
  onRemove,
}: {
  dir: string;
  onEnter: () => void;
  onRemove: () => void;
}) {
  const { token } = theme.useToken();
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [videoCover, setVideoCover] = useState<string | null>(null);
  const [counts, setCounts] = useState<{ imgs: number; vids: number; auds: number } | null>(
    null,
  );
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const grab = async (paths: string[]): Promise<string[]> => {
      const out: string[] = [];
      for (const p of paths) {
        try {
          const t = await invoke<{ data: string }>("get_image_thumbnail", {
            path: p,
            maxSize: 220,
          });
          out.push(`data:image/png;base64,${t.data}`);
        } catch {
          // 单张失败不拖垮整版拼贴
        }
        if (cancelled) return [];
        if (out.length >= 4) break;
      }
      return out;
    };
    (async () => {
      try {
        const files = await invoke<FileEntry[]>("list_directory", { path: dir });
        if (cancelled) return;
        const imgs = files.filter((f) => !f.is_dir && getFileType(f.name) === "image");
        const vids = files.filter((f) => !f.is_dir && getFileType(f.name) === "video");
        const auds = files.filter((f) => !f.is_dir && getFileType(f.name) === "audio");
        setCounts({ imgs: imgs.length, vids: vids.length, auds: auds.length });

        let picks = await grab(imgs.slice(0, 6).map((f) => f.path));
        // 顶层没图：钻一级子目录凑图（Pictures 这种套娃相册库）
        if (picks.length === 0) {
          const found: string[] = [];
          for (const sd of files.filter((f) => f.is_dir).slice(0, 8)) {
            if (cancelled) return;
            try {
              const sub = await invoke<FileEntry[]>("list_directory", { path: sd.path });
              found.push(
                ...sub
                  .filter((f) => !f.is_dir && getFileType(f.name) === "image")
                  .map((f) => f.path),
              );
            } catch {
              // 子目录读不了就跳过
            }
            if (found.length >= 6) break;
          }
          picks = await grab(found.slice(0, 6));
        }
        if (cancelled) return;
        setThumbs(picks);
        if (picks.length === 0 && vids[0]) {
          const t = await invoke<{ thumb_path: string }>("get_video_thumbnail", {
            path: vids[0].path,
          });
          if (!cancelled && t.thumb_path) setVideoCover(convertFileSrc(t.thumb_path));
        }
      } catch {
        if (!cancelled) setBroken(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dir]);

  const countLabel =
    counts === null
      ? ""
      : [
          counts.imgs > 0 ? `${counts.imgs} 图` : null,
          counts.vids > 0 ? `${counts.vids} 视频` : null,
          counts.auds > 0 ? `${counts.auds} 音频` : null,
        ]
          .filter(Boolean)
          .join(" · ");

  return (
    <div
      role="listitem"
      tabIndex={0}
      aria-label={`文件夹 ${basenameOf(dir)}${countLabel ? `，${countLabel}` : ""}`}
      onClick={onEnter}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onEnter();
        }
      }}
      style={{
        width: 216,
        cursor: "pointer",
        borderRadius: 10,
        border: `1px solid ${token.colorBorderSecondary}`,
        background: token.colorBgContainer,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "relative",
          aspectRatio: "4 / 3",
          background: token.colorFillQuaternary,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {thumbs.length >= 2 ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gridTemplateRows: "1fr 1fr",
              gap: 2,
              background: token.colorFillQuaternary,
            }}
          >
            {thumbs.slice(0, 4).map((src, i) => (
              <img
                key={i}
                src={src}
                alt=""
                style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
              />
            ))}
          </div>
        ) : thumbs.length === 1 ? (
          <img
            src={thumbs[0]}
            alt=""
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
        ) : videoCover ? (
          <img
            src={videoCover}
            alt=""
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
        ) : (
          <FolderOpenOutlined
            aria-hidden
            style={{ fontSize: 34, color: broken ? token.colorTextQuaternary : token.colorTextTertiary }}
          />
        )}
        {countLabel && (
          <span
            style={{
              position: "absolute",
              right: 6,
              bottom: 6,
              fontSize: 11,
              color: "#fff",
              background: "rgba(0,0,0,0.45)",
              borderRadius: token.borderRadiusSM,
              padding: "1px 6px",
            }}
          >
            {countLabel}
          </span>
        )}
        <Button
          size="small"
          type="text"
          icon={<CloseOutlined />}
          aria-label={`移除卡片 ${basenameOf(dir)}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          style={{ position: "absolute", top: 2, right: 2, color: "rgba(255,255,255,0.85)" }}
        />
      </div>
      <div style={{ padding: "8px 10px" }}>
        <Text strong ellipsis style={{ fontSize: 13, display: "block" }} title={dir}>
          {basenameOf(dir)}
        </Text>
        <Text type="secondary" style={{ fontSize: 11 }} ellipsis title={dir}>
          {broken ? "读不到这个文件夹" : dir}
        </Text>
      </div>
    </div>
  );
}

export default function GalleryApp() {
  const { message, modal } = AntdApp.useApp();
  const [view, setView] = useState<LibraryView>({ kind: "home" });
  const [folders, setFolders] = useState<string[]>(loadFolders);
  const [viewMode, setViewMode] = useState<MediaViewMode>(
    () => (localStorage.getItem(PREF + "view") as MediaViewMode) || "gallery",
  );
  const [size, setSize] = useState<MediaGallerySize>(
    () => (localStorage.getItem(PREF + "size") as MediaGallerySize) || "medium",
  );
  // 浏览层看哪类媒体：图片 / 视频 / 音频。卡片层三类都算。
  const [browseType, setBrowseType] = useState<"image" | "video" | "audio">("image");
  // 应用内播放中的媒体（null = 关闭）；视频走 VideoPlayer，音频走 AudioPlayer
  const [playing, setPlaying] = useState<{ path: string; name: string; kind: "video" | "audio" } | null>(
    null,
  );
  // 换目录 / 删图后要重新 list。MediaGallery 的 effect 依赖 `directory`，
  // 但同一个目录刷新时它感知不到 —— 用一个自增的 key 强制它重挂。
  const [reloadKey, setReloadKey] = useState(0);

  const dir = view.kind === "browse" ? view.dir : "";

  useEffect(() => {
    localStorage.setItem(FOLDERS_KEY, JSON.stringify(folders));
  }, [folders]);
  useEffect(() => {
    if (dir) localStorage.setItem(PREF + "dir", dir);
  }, [dir]);
  useEffect(() => {
    localStorage.setItem(PREF + "view", viewMode);
  }, [viewMode]);
  useEffect(() => {
    localStorage.setItem(PREF + "size", size);
  }, [size]);

  /** 圈定目录 = 收进卡片墙（提到最前）并进入浏览 */
  const addFolder = useCallback((d: string) => {
    setFolders((prev) => [d, ...prev.filter((x) => x !== d)]);
    setView({ kind: "browse", dir: d });
  }, []);
  // 外壳右键「加入媒体库」：主壳转发来的目录 → 收卡并直接进入浏览。
  // 用 window 事件而不是 tauri 事件：App 壳负责切板块，进到本板块后的
  // 动作归本组件，两层各管各的。
  useEffect(() => {
    const handler = (e: Event) => {
      const dir = (e as CustomEvent<string>).detail;
      if (typeof dir === "string" && dir) {
        sessionStorage.removeItem("zbt-media-pending"); // 事件已消费，清掉挂载兜底
        addFolder(dir);
      }
    };
    window.addEventListener("zbt-media-browse", handler);
    return () => window.removeEventListener("zbt-media-browse", handler);
  }, [addFolder]);
  // 挂载兜底：事件在挂载前广播过的话（懒挂载竞态），这里补收
  useEffect(() => {
    const dir = sessionStorage.getItem("zbt-media-pending");
    if (dir) {
      sessionStorage.removeItem("zbt-media-pending");
      addFolder(dir);
    }
  }, [addFolder]);

  const removeFolder = useCallback(
    (d: string) => {
      modal.confirm({
        title: "移除这个文件夹卡片？",
        content: "只从媒体库移除快捷卡片，文件夹和里面的图片不受影响。",
        okText: "移除",
        cancelText: "取消",
        onOk: () => {
          setFolders((prev) => prev.filter((x) => x !== d));
          setView((v) => (v.kind === "browse" && v.dir === d ? { kind: "home" } : v));
        },
      });
    },
    [modal],
  );

  const pickDir = useCallback(async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: "选择要浏览的文件夹",
      });
      if (typeof picked === "string" && picked) addFolder(picked);
    } catch (e) {
      message.error("选择文件夹失败: " + String(e));
    }
  }, [addFolder, message]);

  /** 双击打开：能播的直接进应用内播放器；浏览器内核解不了的容器
   *  （mkv/avi/wmv 等）直接交给系统播放器，不给用户一块黑屏 */
  const openItem = useCallback(
    (item: { path: string; name: string }) => {
      const kind = getFileType(item.name);
      if (kind === "video" && !/\.(mp4|m4v|webm|mov)$/i.test(item.name)) {
        invoke("open_with_default_app", { path: item.path }).catch((e) =>
          message.error("打开失败: " + String(e)),
        );
        return;
      }
      if (kind === "video" || kind === "audio") {
        setPlaying({ path: item.path, name: item.name, kind });
        return;
      }
      invoke("open_with_default_app", { path: item.path }).catch((e) =>
        message.error("打开失败: " + String(e)),
      );
    },
    [message],
  );

  const revealItem = useCallback(
    (item: { path: string }) => {
      invoke("reveal_in_finder", { path: item.path }).catch((e) =>
        message.error("打开 Finder 失败: " + String(e)),
      );
    },
    [message],
  );

  /**
   * 删除一张图：确认 → 移到回收站 → 通知画廊摘掉，和文件管理同一个口径。
   * 用 context 的 modal，不用静态 Modal.confirm（主题/locale 才跟得上）。
   */
  const deleteItem = useCallback(
    (item: { name: string; path: string }, afterDeleted: () => void) => {
      modal.confirm({
        title: "移到回收站？",
        content: `「${item.name}」将移到回收站，可以再恢复。`,
        okText: "移到回收站",
        okButtonProps: { danger: true },
        cancelText: "取消",
        // 破坏性确认框默认焦点落在「取消」：手快按回车不会把图删掉
        focusable: { autoFocusButton: "cancel" },
        onOk: async () => {
          try {
            await invoke("delete_to_trash", { path: item.path });
            afterDeleted();
            message.success("已移到回收站");
          } catch (e) {
            message.error("删除失败: " + String(e));
          }
        },
      });
    },
    [modal, message],
  );

  /**
   * 这个目录读不了时给一句人话，而不是让画廊停在空白网格上。
   * 默认的 ~/Pictures 在有些机器上根本不存在 —— 自动退回主目录。
   */
  const [dirMissing, setDirMissing] = useState(false);
  const [dirError, setDirError] = useState("");
  useEffect(() => {
    let cancelled = false;
    if (!dir) {
      setDirMissing(true);
      setDirError("");
      return;
    }
    invoke("get_file_info", { path: dir })
      .then(() => {
        if (cancelled) return;
        setDirMissing(false);
        setDirError("");
      })
      .catch((e) => {
        if (cancelled) return;
        const h = homeDirSync();
        if (h && dir === `${h}/Pictures`) {
          addFolder(h);
          return;
        }
        setDirMissing(true);
        setDirError(String(e ?? "").trim());
      });
    return () => {
      cancelled = true;
    };
  }, [dir, addFolder]);

  const home = useMemo(() => homeDirSync(), []);

  const browseToolbar = (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "10px 14px",
        borderBottom: "1px solid var(--ant-color-border-secondary)",
        background: "var(--ant-color-bg-container)",
        flexShrink: 0,
      }}
    >
      <Tooltip title="返回文件夹卡片" placement="bottom">
        <Button
          size="small"
          type="text"
          icon={<AppstoreOutlined />}
          onClick={() => setView({ kind: "home" })}
          aria-label="返回文件夹卡片"
        />
      </Tooltip>
      <Tooltip title="上级文件夹" placement="bottom">
        <Button
          size="small"
          type="text"
          icon={<ArrowUpOutlined />}
          onClick={() =>
            setView((v) =>
              v.kind === "browse" && v.dir !== "/"
                ? { kind: "browse", dir: v.dir && v.dir !== "/" ? parentOf(v.dir) : v.dir }
                : v,
            )
          }
          disabled={!dir || dir === "/"}
          aria-label="上级文件夹"
        />
      </Tooltip>

      <Tooltip title={dir || "还没有选目录"} placement="bottom">
        <Text
          style={{
            fontSize: 13,
            maxWidth: 420,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            direction: "rtl",
            textAlign: "left",
          }}
        >
          {dir || "—"}
        </Text>
      </Tooltip>

      <Button size="small" icon={<FolderOpenOutlined />} onClick={pickDir}>
        选文件夹
      </Button>
      {home && dir !== home && (
        <Button size="small" type="text" onClick={() => addFolder(home)}>
          回到主目录
        </Button>
      )}

      <div style={{ flex: 1 }} />

      <Space size={8}>
        <Segmented
          size="small"
          value={browseType}
          onChange={(v) => setBrowseType(v as "image" | "video")}
          options={[
            { label: "图片", value: "image" },
            { label: "视频", value: "video" },
            { label: "音频", value: "audio" },
          ]}
          aria-label="切换媒体类型"
        />
        <Segmented
          size="small"
          value={viewMode}
          onChange={(v) => setViewMode(v as MediaViewMode)}
          options={[
            { label: "画廊", value: "gallery" },
            { label: "列表", value: "list" },
          ]}
          aria-label="切换版式"
        />
        <Tooltip
          title={
            sizeControlEnabled(viewMode, browseType)
              ? "缩略图尺寸"
              : "列表视图没有缩略图尺寸可调；切回「画廊」后可选"
          }
          placement="bottom"
        >
          <span style={{ display: "inline-flex" }}>
            <Segmented
              size="small"
              disabled={!sizeControlEnabled(viewMode, browseType)}
              value={size}
              onChange={(v) => setSize(v as MediaGallerySize)}
              options={[
                { label: "小", value: "small" },
                { label: "中", value: "medium" },
                { label: "大", value: "large" },
              ]}
              aria-label="缩略图尺寸"
            />
          </span>
        </Tooltip>
        <Tooltip title="重新读取这个目录" placement="bottom">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            onClick={() => setReloadKey((k) => k + 1)}
            aria-label="刷新"
          />
        </Tooltip>
      </Space>
    </div>
  );

  if (view.kind === "home") {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          background: "var(--ant-color-bg-layout)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 14px",
            borderBottom: "1px solid var(--ant-color-border-secondary)",
            background: "var(--ant-color-bg-container)",
            flexShrink: 0,
          }}
        >
          <Text strong style={{ fontSize: 14 }}>
            媒体库
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {folders.length} 个文件夹
          </Text>
          <div style={{ flex: 1 }} />
          <Button size="small" icon={<FolderAddOutlined />} onClick={pickDir}>
            添加文件夹
          </Button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          {folders.length === 0 ? (
            <EmptyState
              title="还没有圈定文件夹"
              description="把常用的图片 / 视频 / 音频文件夹收进来，下次从卡片直接进"
              action={
                <Button type="primary" icon={<FolderAddOutlined />} onClick={pickDir}>
                  添加文件夹
                </Button>
              }
            />
          ) : (
            <div
              role="list"
              aria-label="媒体库文件夹"
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 12,
                padding: 16,
                alignContent: "flex-start",
              }}
            >
              {folders.map((d) => (
                <FolderCard
                  key={d}
                  dir={d}
                  onEnter={() => setView({ kind: "browse", dir: d })}
                  onRemove={() => removeFolder(d)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "var(--ant-color-bg-layout)",
      }}
    >
      {browseToolbar}
      <div style={{ flex: 1, overflow: "hidden", minHeight: 0 }}>
        {dirMissing ? (
          <ErrorState
            message={
              `读不到这个文件夹：${dir || "（还没有选目录）"}。` +
              "可能是路径不存在、已被移动或删除；也可能没有读取权限" +
              "（macOS 首次访问「桌面 / 文稿 / 下载」需要在系统设置里给本应用授权）。" +
              (dirError ? `后端给的原因：${dirError}。` : "") +
              "点「重试」重新选一个文件夹。"
            }
            onRetry={pickDir}
          />
        ) : (
          <MediaGallery
            key={`${dir}::${browseType}::${reloadKey}`}
            directory={dir}
            mediaType={browseType}
            viewMode={viewMode}
            size={size}
            onOpen={openItem}
            onReveal={revealItem}
            onDelete={deleteItem}
          />
        )}
      </div>

      {/* 应用内播放：双击视频卡片弹出。编解码浏览器不认时（mkv/avi 等），
          视频区会是黑的 —— 底部常驻「用默认应用打开」给条出路。 */}
      <Modal
        title={playing?.name}
        open={playing !== null}
        onCancel={() => setPlaying(null)}
        footer={
          <Button
            icon={<ExportOutlined />}
            onClick={() => {
              if (playing) void invoke("open_with_default_app", { path: playing.path });
            }}
          >
            用默认应用打开
          </Button>
        }
        width="min(92vw, 1100px)"
        destroyOnHidden
      >
        {playing &&
          (playing.kind === "video" ? (
            <div style={{ background: "#000" }}>
              <VideoPlayer filePath={playing.path} fileName={playing.name} />
            </div>
          ) : (
            <AudioPlayer filePath={playing.path} fileName={playing.name} />
          ))}
      </Modal>
    </div>
  );
}
