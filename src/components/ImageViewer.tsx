/**
 * 全屏看图器 —— 对标 360 看图的交互范式（本机实测采集，2026-12）：
 *
 * - 顶栏徽章：文件名 + 大小 + 像素尺寸 + 序号（i/N），右侧工具簇
 * - 左侧竖向胶片条：全目录缩略图、主色描边高亮、自动跟随、可折叠
 * - 画布悬停两缘出现半透明圆形切换箭头，悬停变实心
 * - 滚轮以光标为中心缩放，光标旁短暂显示缩放比例胶囊
 * - 拖拽平移（钳制在图像边缘内，小于视口则锁中）
 * - 双击进/出系统级全屏（黑底、隐藏 chrome、箭头保留）
 * - Esc 逐级退出：幻灯片 → 信息面板 → 全屏 → 关闭看图器
 *
 * 组件是无 props 的受控壳：打开来源（照片馆/网格/媒体库/图书馆）
 * 全部通过 viewerStore.openViewer(items, index) 驱动，本组件挂载一次。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App as AntdApp, Button, Spin, theme, Tooltip } from "antd";
import {
  CloseOutlined,
  DesktopOutlined,
  DeleteOutlined,
  ExpandOutlined,
  FilePdfOutlined,
  InfoCircleOutlined,
  LeftOutlined,
  PauseCircleOutlined,
  CaretRightOutlined,
  CopyOutlined,
  PrinterOutlined,
  RedoOutlined,
  RightOutlined,
  SelectOutlined,
  SwitcherOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import { useViewerStore } from "../stores/viewerStore";
import { errorText } from "../utils/errorText";
import { formatFileSize } from "../stores/fileStore";
import {
  clampOffset,
  clampScale,
  escExitOrder,
  offsetAfterCursorZoom,
  viewerKeyAction,
} from "../utils/viewerKeys";

/** 顶栏/箭头这类悬浮 chrome 的自动隐藏时长（毫秒） */
const CHROME_IDLE_MS = 3000;
/** 缩放比例胶囊的驻留时长 */
const ZOOM_PILL_MS = 900;
/** 幻灯片间隔 */
const SLIDESHOW_INTERVAL_MS = 3500;
/** 胶片条宽度 */
const STRIP_WIDTH = 96;
/** 信息面板宽度 */
const INFO_WIDTH = 320;

interface ExifInfo {
  make: string | null;
  model: string | null;
  date_time: string | null;
  orientation: string | null;
  exposure_time: string | null;
  f_number: string | null;
  iso: string | null;
  focal_length: string | null;
  white_balance: string | null;
  flash: string | null;
  pixel_x_dimension: number | null;
  pixel_y_dimension: number | null;
  latitude: number | null;
  longitude: number | null;
  altitude: number | null;
  software: string | null;
  lens_make: string | null;
  lens_model: string | null;
}

/** EXIF 展示行：值缺失的行不渲染，面板不留空洞 */
const EXIF_ROWS: { key: keyof ExifInfo; label: string; suffix?: string }[] = [
  { key: "make", label: "相机品牌" },
  { key: "model", label: "相机型号" },
  { key: "lens_make", label: "镜头品牌" },
  { key: "lens_model", label: "镜头型号" },
  { key: "date_time", label: "拍摄时间" },
  { key: "exposure_time", label: "曝光时间", suffix: "s" },
  { key: "f_number", label: "光圈" },
  { key: "iso", label: "ISO" },
  { key: "focal_length", label: "焦距", suffix: "mm" },
  { key: "white_balance", label: "白平衡" },
  { key: "flash", label: "闪光灯" },
  { key: "software", label: "处理软件" },
];

/** 旋转角度 → 视觉尺寸宽高互换 */
function swappedIfRotated(w: number, h: number, rotation: number): [number, number] {
  return rotation % 180 === 0 ? [w, h] : [h, w];
}

/** EXIF orientation 数字 → 展示旋转角（6/8 是手机竖拍最常见的两个值） */
function orientationToRotation(raw: string | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (n === 3 || n === 4) return 180;
  if (n === 6 || n === 5) return 90;
  if (n === 8 || n === 7) return 270;
  return 0;
}

/** 缩放倍率的展示口径：贴合态显示"适应"，1:1 显示"100%"，其余显示整数百分比 */
function scaleBadgeText(scale: number, fitScale: number): string {
  if (fitScale > 0 && Math.abs(scale - fitScale) < fitScale * 0.01) return "适应窗口";
  if (Math.abs(scale - 1) < 0.01) return "100%";
  return `${Math.round(scale * 100)}%`;
}

// =============== 胶片条条目：缩略图自取，与画廊 ImageItem 同一套后端 ===============

const StripItem: React.FC<{
  path: string;
  name: string;
  active: boolean;
  colorPrimary: string;
  onPick: () => void;
}> = ({ path, name, active, colorPrimary, onPick }) => {
  const [thumb, setThumb] = useState<string | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    invoke<{ data: string }>("get_image_thumbnail", { path, maxSize: 160 })
      .then((r) => {
        if (alive) setThumb(`data:image/png;base64,${r.data}`);
      })
      .catch(() => {
        // 缩略图失败不阻断看图：胶片条上留个空格子，点开大图仍然可用
      });
    return () => {
      alive = false;
    };
  }, [path]);

  return (
    <div
      onClick={onPick}
      title={name}
      role="button"
      aria-label={`查看 ${name}`}
      aria-current={active}
      style={{
        margin: "6px auto",
        width: 76,
        height: 76,
        borderRadius: 8,
        overflow: "hidden",
        cursor: "pointer",
        opacity: thumb ? 1 : 0.5,
        background: "rgba(255,255,255,0.08)",
        boxShadow: active ? `0 0 0 2px ${colorPrimary}` : "none",
        transition: "box-shadow 0.15s",
      }}
    >
      {thumb && (
        <img
          src={thumb}
          alt={name}
          draggable={false}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      )}
    </div>
  );
};

// =============== 主组件 ===============

interface ImageViewerProps {
  /**
   * 与全站弹窗一致的 open 语义：lazyModal 靠它决定何时首次挂载（拆首屏包）。
   * 挂载后的显隐由 viewerStore 驱动（打开方不经过本组件的 props），
   * 所以这个 prop 只参与"要不要渲染"，不参与状态。
   */
  open?: boolean;
}

export default function ImageViewer({ open: openProp }: ImageViewerProps) {
  const { token } = theme.useToken();
  const { message, modal } = AntdApp.useApp();
  const { open, items, index, close, next, prev, goTo, removeCurrent, afterDelete } =
    useViewerStore();

  const current = items[index];

  // 变换状态：scale 是"显示宽/原图宽"，offset 是图像中心相对视口中心的屏幕位移
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [fitScale, setFitScale] = useState(0);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // chrome 与面板
  const [chromeVisible, setChromeVisible] = useState(true);
  const [showStrip, setShowStrip] = useState(true);
  const [showInfo, setShowInfo] = useState(false);
  const [exif, setExif] = useState<ExifInfo | null>(null);
  const [exifLoading, setExifLoading] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [slideshow, setSlideshow] = useState(false);
  const [zoomPill, setZoomPill] = useState<{ x: number; y: number; text: string } | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ w: 0, h: 0 });

  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    baseX: number;
    baseY: number;
  } | null>(null);
  const chromeTimer = useRef<number | null>(null);
  const pillTimer = useRef<number | null>(null);
  const confirmingRef = useRef(false);
  // EXIF 按 path 缓存：幻灯片/来回切换时不重复读
  const exifCache = useRef<Map<string, ExifInfo>>(new Map());
  // 用户手动转过角度后，EXIF orientation 不再覆写
  const userRotatedRef = useRef(false);

  const src = useMemo(() => (current ? convertFileSrc(current.path) : ""), [current?.path]);

  // ---------- 视口尺寸 ----------
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !open) return;
    const ro = new ResizeObserver(() => {
      setViewport({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setViewport({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [open]);

  // ---------- 换图：重置变换 + 拉 EXIF ----------
  useEffect(() => {
    if (!open || !current) return;
    setLoaded(false);
    setLoadError(false);
    setNatural(null);
    setOffset({ x: 0, y: 0 });
    userRotatedRef.current = false;
    // 旋转角度先归零，等 EXIF orientation 到位后再纠正（照片馆常见手机竖拍）
    setRotation(0);
    setScale(1);
    setFitScale(0);

    const cached = exifCache.current.get(current.path);
    if (cached) {
      setExif(cached);
    } else {
      setExif(null);
      setExifLoading(true);
      let alive = true;
      invoke<ExifInfo>("read_exif", { path: current.path })
        .then((info) => {
          exifCache.current.set(current.path, info);
          if (alive) setExif(info);
        })
        .catch(() => {
          // 没有 EXIF 不是错误（截图/网络图），面板里少几行即可
        })
        .finally(() => {
          if (alive) setExifLoading(false);
        });
      return () => {
        alive = false;
      };
    }
  }, [open, current?.path]);

  // EXIF orientation 只在用户未手动旋转时应用一次
  useEffect(() => {
    if (!exif || userRotatedRef.current) return;
    const r = orientationToRotation(exif.orientation);
    if (r !== 0) setRotation(r);
  }, [exif]);

  // ---------- 贴合计算：视口/原图/旋转任一变化都要重算 ----------
  useEffect(() => {
    if (!loaded || !natural || viewport.w <= 0 || viewport.h <= 0) return;
    const [dw, dh] = swappedIfRotated(natural.w, natural.h, rotation);
    const fit = Math.min(viewport.w / dw, viewport.h / dh);
    setFitScale(fit);
    setScale((prev) => {
      // 上一态就是贴合（或刚换图）→ 跟随新 fit；处于自由缩放/1:1 → 保持倍率只钳边
      if (fitScale === 0 || Math.abs(prev - fitScale) < fitScale * 0.01) return fit;
      return prev;
    });
  }, [loaded, natural, rotation, viewport, fitScale]);

  // 拖拽/缩放结束后按显示尺寸钳边；fitScale 就位后也要跑一遍（旋转、改窗口）
  useEffect(() => {
    if (!loaded || !natural || fitScale <= 0) return;
    const [dw, dh] = swappedIfRotated(natural.w * scale, natural.h * scale, rotation);
    setOffset((prev) => ({
      x: clampOffset(prev.x, dw, viewport.w),
      y: clampOffset(prev.y, dh, viewport.h),
    }));
  }, [scale, rotation, viewport, fitScale, loaded, natural]);

  // ---------- chrome 自动隐藏 ----------
  const wakeChrome = useCallback(() => {
    setChromeVisible(true);
    if (chromeTimer.current) window.clearTimeout(chromeTimer.current);
    chromeTimer.current = window.setTimeout(() => setChromeVisible(false), CHROME_IDLE_MS);
  }, []);
  useEffect(() => {
    if (!open) return;
    wakeChrome();
    return () => {
      if (chromeTimer.current) window.clearTimeout(chromeTimer.current);
      if (pillTimer.current) window.clearTimeout(pillTimer.current);
    };
  }, [open, wakeChrome]);

  // ---------- 全屏 ----------
  const toggleFullscreen = useCallback(async () => {
    try {
      const w = getCurrentWindow();
      const target = !isFullscreen;
      await w.setFullscreen(target);
      setIsFullscreen(target);
    } catch {
      // capability 未开/平台不支持时静默：窗口模式照样能看图
    }
  }, [isFullscreen]);

  useEffect(() => {
    if (!open) return;
    return () => {
      // 关闭看图器时若还压着系统全屏，退出，否则主窗口卡在全屏出不来
      if (isFullscreen) {
        getCurrentWindow().setFullscreen(false).catch(() => {});
      }
    };
  }, [open, isFullscreen]);

  // ---------- 缩放 ----------
  const zoomAt = useCallback(
    (factor: number, cx: number, cy: number) => {
      if (!viewportRef.current || fitScale <= 0) return;
      const rect = viewportRef.current.getBoundingClientRect();
      const cursorToCenterX = cx - rect.left - viewport.w / 2 - offset.x;
      const cursorToCenterY = cy - rect.top - viewport.h / 2 - offset.y;
      const next = clampScale(scale * factor, fitScale);
      const real = next / scale;
      if (real !== 1) {
        // 旋转 90/270 时拖拽轴向互换，光标缩放按中心处理（低频场景，误差可接受）。
        // 两个 setState 都放在 updater 外：React 的 updater 必须是纯函数，
        // StrictMode 下 updater 会双跑，副作用写进去位移就翻倍。
        if (rotation % 180 === 0) {
          setOffset({
            x: offsetAfterCursorZoom(offset.x, cursorToCenterX, real),
            y: offsetAfterCursorZoom(offset.y, cursorToCenterY, real),
          });
        }
        setScale(next);
      }
      setZoomPill({
        x: cx + 18,
        y: cy + 18,
        text: scaleBadgeText(next, fitScale),
      });
      if (pillTimer.current) window.clearTimeout(pillTimer.current);
      pillTimer.current = window.setTimeout(() => setZoomPill(null), ZOOM_PILL_MS);
    },
    [fitScale, offset, rotation, scale, viewport],
  );

  const zoomCenter = useCallback(
    (factor: number) => {
      zoomAt(factor, viewport.w / 2, viewport.h / 2 + (viewportRef.current?.getBoundingClientRect().top ?? 0));
    },
    [zoomAt, viewport],
  );

  const toggleFitOr100 = useCallback(() => {
    if (fitScale <= 0) return;
    const atFit = Math.abs(scale - fitScale) < fitScale * 0.01;
    setScale(atFit ? clampScale(1, fitScale) : fitScale);
  }, [fitScale, scale]);

  // ---------- 幻灯片 ----------
  useEffect(() => {
    if (!open || !slideshow) return;
    const t = window.setInterval(() => {
      // 到尾张自动停，不回卷：回卷会让"循环放映"在用户没要求时一直跑
      const s = useViewerStore.getState();
      if (s.index >= s.items.length - 1) {
        setSlideshow(false);
        return;
      }
      s.next();
    }, SLIDESHOW_INTERVAL_MS);
    return () => window.clearInterval(t);
  }, [open, slideshow]);

  // ---------- 删除 ----------
  const confirmDelete = useCallback(() => {
    if (!current || confirmingRef.current) return;
    confirmingRef.current = true;
    modal.confirm({
      title: "移到回收站？",
      content: `「${current.name}」将移到回收站，可以在回收站中恢复。`,
      okText: "移到回收站",
      okType: "danger",
      cancelText: "取消",
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        try {
          await invoke("delete_to_trash", { path: current.path });
          message.success(`已把「${current.name}」移到回收站`);
          removeCurrent();
          afterDelete?.();
        } catch (err) {
          message.error(`删除「${current.name}」失败：${String(err)}`);
        } finally {
          confirmingRef.current = false;
        }
      },
      onCancel: () => {
        confirmingRef.current = false;
      },
    });
  }, [current, modal, message, removeCurrent, afterDelete]);

  // ---------- 关闭（含全屏层级） ----------
  const requestClose = useCallback(() => {
    close();
  }, [close]);

  // ---------- 桌面集成：壁纸 / 打印 / 转 PDF ----------
  const handleSetWallpaper = useCallback(() => {
    if (!current) return;
    invoke("set_desktop_wallpaper", { path: current.path, style: "fill" })
      .then(() => message.success("已设为桌面壁纸（填充模式）"))
      .catch((err) => message.error(`设置壁纸失败：${errorText(err)}`));
  }, [current, message]);

  const handlePrint = useCallback(() => {
    if (!current) return;
    invoke("print_image", { path: current.path })
      .then(() => message.info("已交给系统打印程序"))
      .catch((err) => message.error(`打印失败：${errorText(err)}`));
  }, [current, message]);

  // ---------- 复制图片（时光看图右键菜单的最后一项） ----------
  // 走 web 剪贴板（WebView2 是 Chromium，async clipboard 写图片直接可用）：
  // asset 协议取字节 → 解码 → 画到画布统一转成 PNG → ClipboardItem 写入。
  // 不走 clipboard 插件：它的 writeImage 要的是解码后的 RGBA 裸数据，
  // 还得自带宽高，而画布转 PNG 这一步本来就省不掉。
  const handleCopyImage = useCallback(async () => {
    if (!current) return;
    try {
      const res = await fetch(convertFileSrc(current.path));
      if (!res.ok) throw new Error(`读取失败（${res.status}）`);
      const bmp = await createImageBitmap(await res.blob());
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext("2d")?.drawImage(bmp, 0, 0);
      bmp.close();
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png")
      );
      if (!blob) throw new Error("PNG 编码失败");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      message.success("已复制图片到剪贴板");
    } catch (err) {
      message.error(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [current, message]);

  /** 当前看图器里的整列图片合成一份 PDF（保存对话框选落点） */
  const handleExportPdf = useCallback(async () => {
    if (!current) return;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const base = current.name.replace(/\.[^.]+$/, "");
      const dest = await save({
        title: "导出 PDF",
        defaultPath: `${base}.pdf`,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!dest) return;
      const pages = await invoke<number>("images_to_pdf", {
        inputPaths: items.map((it) => it.path),
        outputPath: dest,
      });
      message.success(`已导出 ${pages} 页 PDF：${dest}`);
    } catch (err) {
      message.error(`导出 PDF 失败：${errorText(err)}`);
    }
  }, [current, items]);

  const handleEsc = useCallback(() => {
    const order = escExitOrder({ slideshow, fullscreen: isFullscreen, info: showInfo });
    const first = order[0];
    if (first === "slideshow") setSlideshow(false);
    else if (first === "info") setShowInfo(false);
    else if (first === "fullscreen") {
      getCurrentWindow().setFullscreen(false).catch(() => {});
      setIsFullscreen(false);
    } else requestClose();
  }, [slideshow, isFullscreen, showInfo, requestClose]);

  // ---------- 键盘 ----------
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (confirmingRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      const action = viewerKeyAction(e);
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case "next":
          next();
          break;
        case "prev":
          prev();
          break;
        case "first":
          goTo(0);
          break;
        case "last":
          goTo(items.length - 1);
          break;
        case "zoomIn":
          zoomCenter(1.25);
          break;
        case "zoomOut":
          zoomCenter(1 / 1.25);
          break;
        case "fit":
          if (fitScale > 0) setScale(fitScale);
          break;
        case "orig":
          setScale(clampScale(1, fitScale));
          break;
        case "rotateCw":
          userRotatedRef.current = true;
          setRotation((r) => (r + 90) % 360);
          break;
        case "rotateCcw":
          userRotatedRef.current = true;
          setRotation((r) => (r + 270) % 360);
          break;
        case "info":
          setShowInfo((v) => !v);
          break;
        case "strip":
          setShowStrip((v) => !v);
          break;
        case "slideshow":
          setSlideshow((v) => !v);
          break;
        case "delete":
          confirmDelete();
          break;
        case "fullscreen":
          void toggleFullscreen();
          break;
        case "close":
          handleEsc();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, next, prev, goTo, items.length, zoomCenter, fitScale, confirmDelete, toggleFullscreen, handleEsc]);

  // ---------- 胶片条自动跟随 ----------
  useEffect(() => {
    if (!open || !showStrip) return;
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-strip-index="${index}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [index, showStrip, open]);

  // ---------- 指针拖拽 ----------
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    wakeChrome();
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      baseX: offset.x,
      baseY: offset.y,
    };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    wakeChrome();
    const d = dragRef.current;
    if (!d?.active) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    if (!d.moved || !natural) return;
    const [dw, dh] = swappedIfRotated(natural.w * scale, natural.h * scale, rotation);
    const rawX = d.baseX + (rotation % 180 === 0 ? dx : dy);
    const rawY = d.baseY + (rotation % 180 === 0 ? dy : dx);
    setOffset({
      x: clampOffset(rawX, dw, viewport.w),
      y: clampOffset(rawY, dh, viewport.h),
    });
  };
  const onPointerUp = () => {
    if (dragRef.current) dragRef.current.active = false;
  };

  const onImageLoad = () => {
    const img = imgRef.current;
    if (img) setNatural({ w: img.naturalWidth, h: img.naturalHeight });
    setLoaded(true);
  };

  if (!open || openProp === false || !current) return null;

  const hasPrev = index > 0;
  const hasNext = index < items.length - 1;
  const arrowOpacity = chromeVisible ? 1 : 0;
  const pointerCursor = scale > fitScale && fitScale > 0 ? "grab" : "default";

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 3000,
        background: isFullscreen ? "#000" : "rgba(10,10,10,0.97)",
        userSelect: "none",
      }}
      role="dialog"
      aria-label="图片查看器"
    >
      {/* 画布：滚轮缩放必须 preventDefault，React 合成事件是 passive，挂原生 */}
      <div
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={() => void toggleFullscreen()}
        onMouseMove={wakeChrome}
        style={{ position: "absolute", inset: 0, overflow: "hidden", cursor: pointerCursor }}
      />
      <img
        key={`${current.path}#${reloadKey}`}
        ref={imgRef}
        src={src}
        alt={current.name}
        draggable={false}
        onLoad={onImageLoad}
        onError={() => {
          setLoadError(true);
          setLoaded(true);
        }}
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${scale})`,
          maxHeight: "none",
          pointerEvents: "none",
          visibility: loaded && !loadError ? "visible" : "hidden",
        }}
      />

      {/* 相邻预加载：翻页瞬开的关键 */}
      {items[index + 1] && (
        <img src={convertFileSrc(items[index + 1].path)} alt="" style={{ display: "none" }} />
      )}
      {items[index - 1] && (
        <img src={convertFileSrc(items[index - 1].path)} alt="" style={{ display: "none" }} />
      )}

      {/* 加载/错误态 */}
      {!loaded && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          }}
        >
          <Spin size="large" />
        </div>
      )}
      {loadError && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            color: token.colorTextSecondary,
          }}
        >
          <div>这张图加载失败：{current.name}</div>
          <Button
            onClick={() => {
              setLoadError(false);
              setLoaded(false);
              setReloadKey((v) => v + 1);
            }}
          >
            重试
          </Button>
        </div>
      )}

      {/* 左右切换箭头：悬停画布两缘出现（与 360 看图一致），边界处不显示 */}
      {hasPrev && (
        <button
          aria-label="上一张"
          onClick={() => prev()}
          style={{
            position: "absolute",
            left: 16,
            top: "50%",
            transform: "translateY(-50%)",
            width: 48,
            height: 48,
            borderRadius: "50%",
            border: "none",
            background: "rgba(255,255,255,0.22)",
            color: "#fff",
            fontSize: 20,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            opacity: arrowOpacity,
            transition: "opacity 0.2s, background 0.15s",
            pointerEvents: arrowOpacity ? "auto" : "none",
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = token.colorPrimary)}
          onMouseLeave={(e) => (e.currentTarget.style.background = "rgba(255,255,255,0.22)")}
        >
          <LeftOutlined />
        </button>
      )}
      {hasNext && (
        <button
          aria-label="下一张"
          onClick={() => next()}
          style={{
            position: "absolute",
            right: 16,
            top: "50%",
            transform: "translateY(-50%)",
            width: 48,
            height: 48,
            borderRadius: "50%",
            border: "none",
            background: "rgba(255,255,255,0.22)",
            color: "#fff",
            fontSize: 20,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            opacity: arrowOpacity,
            transition: "opacity 0.2s, background 0.15s",
            pointerEvents: arrowOpacity ? "auto" : "none",
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = token.colorPrimary)}
          onMouseLeave={(e) => (e.currentTarget.style.background = "rgba(255,255,255,0.22)")}
        >
          <RightOutlined />
        </button>
      )}

      {/* 顶栏 */}
      <div
        onMouseMove={wakeChrome}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 56,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 16px",
          background: "linear-gradient(to bottom, rgba(0,0,0,0.65), transparent)",
          opacity: arrowOpacity,
          transition: "opacity 0.2s",
          pointerEvents: arrowOpacity ? "auto" : "none",
        }}
      >
        <span
          style={{
            color: "#fff",
            fontSize: 14,
            fontWeight: 500,
            maxWidth: 320,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={current.name}
        >
          {current.name}
        </span>
        {current.size != null && (
          <span style={badgeStyle}>{formatFileSize(current.size)}</span>
        )}
        {natural && (
          <span style={badgeStyle}>
            {natural.w}×{natural.h}像素
          </span>
        )}
        <span style={badgeStyle}>
          {index + 1}/{items.length}
        </span>
        {fitScale > 0 && (
          <span
            style={{ ...badgeStyle, cursor: "pointer" }}
            onClick={toggleFitOr100}
            title="点击在「适应窗口」与「100%」间切换"
            role="button"
            aria-label="缩放模式"
          >
            {scaleBadgeText(scale, fitScale)}
          </span>
        )}

        <div style={{ marginLeft: "auto", display: "flex", gap: 2 }}>
          <ViewerToolButton
            title={`适应窗口 (F)`}
            icon={<ExpandOutlined />}
            onClick={() => fitScale > 0 && setScale(fitScale)}
          />
          <ViewerToolButton
            title="100% 原始大小 (1)"
            icon={<span style={{ fontSize: 12, fontWeight: 600 }}>1:1</span>}
            onClick={() => setScale(clampScale(1, fitScale))}
          />
          <ViewerToolButton
            title="向左旋转 (R)"
            icon={<UndoOutlined />}
            onClick={() => {
              userRotatedRef.current = true;
              setRotation((r) => (r + 270) % 360);
            }}
          />
          <ViewerToolButton
            title="向右旋转 (Shift+R)"
            icon={<RedoOutlined />}
            onClick={() => {
              userRotatedRef.current = true;
              setRotation((r) => (r + 90) % 360);
            }}
          />
          <ViewerToolButton
            title={slideshow ? "暂停幻灯片 (空格)" : "播放幻灯片 (空格)"}
            icon={slideshow ? <PauseCircleOutlined /> : <CaretRightOutlined />}
            active={slideshow}
            onClick={() => setSlideshow((v) => !v)}
          />
          <ViewerToolButton
            title="胶片条 (B)"
            icon={<SwitcherOutlined />}
            active={showStrip}
            onClick={() => setShowStrip((v) => !v)}
          />
          <ViewerToolButton
            title="图片信息 (I)"
            icon={<InfoCircleOutlined />}
            active={showInfo}
            onClick={() => setShowInfo((v) => !v)}
          />
          <ViewerToolButton
            title="设为桌面壁纸"
            icon={<DesktopOutlined />}
            onClick={handleSetWallpaper}
          />
          <ViewerToolButton
            title="复制图片到剪贴板"
            icon={<CopyOutlined />}
            onClick={() => void handleCopyImage()}
          />
          <ViewerToolButton title="打印" icon={<PrinterOutlined />} onClick={handlePrint} />
          <ViewerToolButton
            title="整列图片导出 PDF"
            icon={<FilePdfOutlined />}
            onClick={() => void handleExportPdf()}
          />
          <ViewerToolButton
            title="用系统默认程序打开"
            icon={<SelectOutlined />}
            onClick={() =>
              invoke("open_with_default_app", { path: current.path }).catch((err) =>
                message.error(`打开失败：${String(err)}`),
              )
            }
          />
          <ViewerToolButton
            title="移到回收站 (Del)"
            icon={<DeleteOutlined />}
            onClick={confirmDelete}
          />
          <ViewerToolButton title="关闭 (Esc)" icon={<CloseOutlined />} onClick={requestClose} />
        </div>
      </div>

      {/* 缩放比例胶囊：跟随光标短暂显示（360 看图同款反馈） */}
      {zoomPill && (
        <div
          style={{
            position: "fixed",
            left: zoomPill.x,
            top: zoomPill.y,
            zIndex: 3001,
            background: "rgba(20,20,20,0.85)",
            color: "#fff",
            fontSize: 14,
            fontWeight: 600,
            padding: "4px 12px",
            borderRadius: 999,
            pointerEvents: "none",
          }}
        >
          {zoomPill.text}
        </div>
      )}

      {/* 左侧胶片条 */}
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 56,
          bottom: 0,
          width: showStrip ? STRIP_WIDTH : 0,
          overflow: "hidden",
          background: "rgba(16,16,16,0.85)",
          transition: "width 0.2s",
          opacity: arrowOpacity,
          pointerEvents: arrowOpacity ? "auto" : "none",
        }}
      >
        <div
          ref={stripRef}
          data-strip-container=""
          style={{
            width: STRIP_WIDTH,
            height: "100%",
            overflowY: "auto",
            overflowX: "hidden",
            padding: "6px 0 16px",
          }}
        >
          {items.map((it, i) => (
            <div key={it.path} data-strip-index={i}>
              <StripItem
                path={it.path}
                name={it.name}
                active={i === index}
                colorPrimary={token.colorPrimary}
                onPick={() => goTo(i)}
              />
            </div>
          ))}
        </div>
      </div>
      {/*
        折叠手柄必须在胶片条容器外：收起时容器 width=0 + overflow hidden，
        手柄放里面会被整个裁掉，用户从此找不到展开入口。
      */}
      <button
        aria-label={showStrip ? "收起胶片条" : "展开胶片条"}
        onClick={() => setShowStrip((v) => !v)}
        style={{
          position: "absolute",
          left: showStrip ? STRIP_WIDTH - 14 : 0,
          top: "50%",
          zIndex: 10,
          width: 14,
          height: 48,
          border: "none",
          borderRadius: showStrip ? "6px 0 0 6px" : "0 6px 6px 0",
          background: "rgba(16,16,16,0.85)",
          color: "#fff",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 10,
          padding: 0,
          opacity: arrowOpacity,
          transition: "left 0.2s, opacity 0.2s",
          pointerEvents: arrowOpacity ? "auto" : "none",
        }}
      >
        {showStrip ? <LeftOutlined /> : <RightOutlined />}
      </button>

      {/* 右侧信息面板 */}
      <div
        style={{
          position: "absolute",
          right: 0,
          top: 56,
          bottom: 0,
          width: showInfo ? INFO_WIDTH : 0,
          overflow: "hidden",
          background: "rgba(16,16,16,0.92)",
          transition: "width 0.2s",
        }}
      >
        <div
          style={{
            width: INFO_WIDTH,
            height: "100%",
            overflowY: "auto",
            padding: "16px 18px",
            color: "#eee",
            fontSize: 13,
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 12 }}>图片信息</div>
          <InfoRow label="文件名" value={current.name} />
          {natural && <InfoRow label="尺寸" value={`${natural.w} × ${natural.h} 像素`} />}
          {current.size != null && <InfoRow label="大小" value={formatFileSize(current.size)} />}
          <InfoRow label="路径" value={current.path} />
          <div style={{ fontSize: 15, fontWeight: 600, margin: "16px 0 8px" }}>拍摄信息 (EXIF)</div>
          {exifLoading && <Spin size="small" />}
          {!exifLoading && !exif && (
            <div style={{ color: "rgba(255,255,255,0.45)" }}>没有 EXIF 信息</div>
          )}
          {exif &&
            EXIF_ROWS.map((row) => {
              const v = exif[row.key];
              if (v == null || v === "") return null;
              return <InfoRow key={row.key} label={row.label} value={`${v}${row.suffix ?? ""}`} />;
            })}
          {exif?.latitude != null && exif?.longitude != null && (
            <InfoRow
              label="GPS"
              value={`${exif.latitude.toFixed(6)}, ${exif.longitude.toFixed(6)}`}
            />
          )}
        </div>
      </div>

      {/* 幻灯片播放中的轻提示 */}
      {slideshow && chromeVisible && (
        <div
          style={{
            position: "absolute",
            bottom: 20,
            left: "50%",
            transform: "translateX(-50%)",
            background: "rgba(20,20,20,0.85)",
            color: "#fff",
            fontSize: 12,
            padding: "4px 12px",
            borderRadius: 999,
            pointerEvents: "none",
          }}
        >
          幻灯片播放中 · 空格暂停
        </div>
      )}
    </div>
  );
}

const badgeStyle: React.CSSProperties = {
  background: "rgba(255,255,255,0.18)",
  color: "#fff",
  fontSize: 12,
  padding: "2px 8px",
  borderRadius: 4,
  whiteSpace: "nowrap",
};

const ViewerToolButton: React.FC<{
  title: string;
  icon: React.ReactNode;
  active?: boolean;
  onClick: () => void;
}> = ({ title, icon, active, onClick }) => (
  <Tooltip title={title} placement="bottom">
    <Button
      type="text"
      size="small"
      aria-label={title}
      onClick={onClick}
      icon={icon}
      style={{
        color: active ? "var(--ant-color-primary)" : "#fff",
        minWidth: 32,
        height: 32,
        borderRadius: 6,
      }}
    />
  </Tooltip>
);

const InfoRow: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div style={{ display: "flex", gap: 8, padding: "3px 0", alignItems: "flex-start" }}>
    <span style={{ color: "rgba(255,255,255,0.45)", flex: "0 0 72px" }}>{label}</span>
    <span style={{ flex: 1, minWidth: 0, wordBreak: "break-all" }}>{value}</span>
  </div>
);
