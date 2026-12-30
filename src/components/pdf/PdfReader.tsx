/**
 * PDF 阅读器（PDF.js 渲染）：图书馆书架的 PDF 一等公民。
 *
 * 形态对齐 EPUB 阅读器（components/EpubReader.tsx）——两套阅读器共享同一套
 * 「读到哪记住哪」的口径与五档书页主题：
 * - **连续滚动**：整本按页铺开，只有当前页 ±RENDER_SPREAD 的 canvas 真正渲染，
 *   页外清空画布只留占位 —— 三百页的书也不会把内存吃穿。
 * - **目录**：读 PDF 大纲（getOutline），命名目标逐个解出页码，点击跳页。
 * - **书签**：按页记录，存 localStorage（键带文件路径）；列表可点跳页。
 * - **搜索**：全本取文本建索引（一次性、带缓存），命中列表带上下文摘要，点击跳页。
 * - **主题**：纸白/米黄/护眼/夜间/跟随应用 —— 画布用 CSS filter 上色，换主题
 *   不重渲染位图（夜间 = 反相+色相旋转，白底黑字变黑底白字）。
 * - **进度**：progress = 当前页/总页数（第 1 页算 0，打开≠在读），向上回调
 *   onProgress 交给图书馆落库；本地还留一份更细的（页+页内比例），下次打开
 *   优先用本地位置，没有才看图书馆的进度。
 * - **键盘**：←→ PageUp/PageDn 翻页，Home/End 首尾。
 *
 * 文档实例只装载一次（docRef），翻页/缩放只重画 canvas，不重新下载文件 ——
 * 早期版本把装载放进渲染 effect，每翻一页就重新拉一遍整本 PDF，那是 bug。
 */
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Drawer, Empty, Input, InputNumber, Segmented, Spin, Tag, Tooltip, theme } from "antd";
import {
  BookOutlined,
  EditOutlined,
  ExpandOutlined,
  FileTextOutlined,
  OrderedListOutlined,
  PrinterOutlined,
  RotateLeftOutlined,
  RotateRightOutlined,
  SearchOutlined,
  StarFilled,
  StarOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from "@ant-design/icons";
import * as pdfjsLib from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useTheme, LoadingState, ErrorState } from "../../_shared";
import { READER_THEMES, resolveTheme } from "../epub/readerModel";
import type { ReaderThemeKey } from "../epub/readerModel";
import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  clampPage,
  loadSettings,
  loadSpot,
  locatePage,
  progressOf,
  saveSettings,
  saveSpot,
  searchPages,
  DEFAULT_PDF_SETTINGS,
  type PdfSettings,
  type PdfSpot,
  type SearchHit,
} from "./pdfModel";

// 编辑面板（注释删除 / 便签 / 表单填写）按需加载：预览 PDF 不该背编辑器的包
const PdfEditPanel = lazy(() => import("../PdfEditPanel"));

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

/**
 * 字节装载走 IPC（file_read_bytes → base64 → Uint8Array），不走 asset 协议 URL：
 * CSP 的 connect-src 没有放行 asset.localhost，pdf.js 的 fetch 会被静默掐死
 * （img-src 有 asset、connect-src 没有 —— 「图片能显示、PDF 拉不动」就是这么来的）。
 * IPC 那条路是 ipc: 协议，CSP 白名单里本来就有。
 */
async function loadPdfBytes(filePath: string): Promise<Uint8Array> {
  const b64 = await invoke<string>("file_read_bytes", { path: filePath });
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** 页与页之间的留白（px）。 */
const PAGE_GAP = 16;
/** 当前页前后各渲染多少页（页外清空画布）。 */
const RENDER_SPREAD = 5;
/** canvas 物理像素比上限：2 以上肉眼分不出，纯耗内存。 */
const MAX_DPR = 1.5;

interface OutlineItem {
  title: string;
  page: number | null;
  children: OutlineItem[];
}

interface PdfDocumentInfo {
  title: string;
  author: string;
  pageCount: number;
}

export interface PdfReaderProps {
  filePath: string;
  /** 展示用文件名（工具栏标签兜底，无标题元数据时用）。 */
  fileName?: string;
  /** 图书馆书架带来的进度（0..1）。本地没有更细的位置时才用它。 */
  initialProgress?: number;
  /** 进度回写（0..1）：图书馆用它落 read_progress，让书架出现「在读」。 */
  onProgress?: (progress: number) => void;
}

/** 书页主题 → 画布 CSS filter。换主题只换 filter，位图不重渲染。 */
function themeFilter(t: Exclude<ReaderThemeKey, "auto">): string {
  switch (t) {
    case "sepia":
      return "sepia(0.42)";
    case "green":
      return "sepia(0.5) hue-rotate(58deg) saturate(0.85)";
    case "night":
      return "invert(0.92) hue-rotate(180deg)";
    default:
      return "none";
  }
}

export default function PdfReader({ filePath, initialProgress = 0, onProgress }: PdfReaderProps) {
  const { mode } = useTheme();
  const { token } = theme.useToken();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef(new Map<number, HTMLDivElement>());
  const canvasRefs = useRef(new Map<number, HTMLCanvasElement>());
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const spotRef = useRef<PdfSpot | null>(null);
  const textCacheRef = useRef<string[] | null>(null);
  const pendingScroll = useRef<{ page: number; ratio: number } | null>(null);
  const onProgressRef = useRef(onProgress);
  useEffect(() => {
    onProgressRef.current = onProgress;
  }, [onProgress]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [info, setInfo] = useState<PdfDocumentInfo | null>(null);
  const [settings, setSettings] = useState<PdfSettings>(DEFAULT_PDF_SETTINGS);
  const [scale, setScale] = useState(1);
  const [page, setPage] = useState(1);
  const [pageBase, setPageBase] = useState({ w: 595, h: 842 }); // A4 纵向兜底，装载后写真实值
  const [toc, setToc] = useState<OutlineItem[] | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [bmOpen, setBmOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [spot, setSpot] = useState<PdfSpot | null>(null);
  const [textMode, setTextMode] = useState(false);
  const [fallbackText, setFallbackText] = useState("");
  const [editOpen, setEditOpen] = useState(false);

  const total = info?.pageCount ?? 0;
  const effTheme = resolveTheme(settings.theme, mode === "dark");
  const filter = themeFilter(effTheme);

  // ── 文档装载（一次） ────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setInfo(null);
    setToc(null);
    setHits(null);
    setSearchTerm("");
    setTextMode(false);
    textCacheRef.current = null;
    canvasRefs.current.clear();
    pageRefs.current.clear();

    (async () => {
      try {
        const bytes = await loadPdfBytes(filePath);
        const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        docRef.current = doc;
        const md = await doc.getMetadata().catch(() => null);
        const raw = (md?.info ?? {}) as Record<string, unknown>;
        const p1 = await doc.getPage(1);
        const vp = p1.getViewport({ scale: 1 });

        // 位置：本地细粒度 spot 优先，没有再看图书馆进度
        const local = loadSpot(filePath, doc.numPages);
        spotRef.current = local;
        setSpot(local);
        const resumePage = local ? local.page : locatePage(initialProgress, doc.numPages);
        pendingScroll.current = { page: resumePage, ratio: local?.ratio ?? 0 };
        setPage(resumePage);

        const items = await doc.getOutline().catch(() => null);
        if (items?.length) {
          const resolve = async (list: typeof items): Promise<OutlineItem[]> => {
            const out: OutlineItem[] = [];
            for (const it of list) {
              let pg: number | null = null;
              try {
                let dest: unknown = it.dest;
                if (typeof dest === "string") dest = await doc.getDestination(dest);
                if (Array.isArray(dest) && dest[0]) {
                  const idx =
                    typeof dest[0] === "object" ? await doc.getPageIndex(dest[0] as never) : Number(dest[0]);
                  if (Number.isFinite(idx)) pg = idx + 1;
                }
              } catch {
                pg = null; // 解不出的目标留着标题，点了不跳
              }
              out.push({
                title: String(it.title ?? "未命名"),
                page: pg,
                children: it.items?.length ? await resolve(it.items) : [],
              });
            }
            return out;
          };
          setToc(await resolve(items));
        }

        setInfo({
          title: typeof raw.Title === "string" && raw.Title ? raw.Title : "",
          author: typeof raw.Author === "string" && raw.Author ? raw.Author : "",
          pageCount: doc.numPages,
        });
        setPageBase({ w: vp.width, h: vp.height });
        setSettings(loadSettings());
        setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError(String(e));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (docRef.current) {
        void docRef.current.destroy();
        docRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath]);

  const vertical = settings.rotation % 180 === 0;
  const pageW = (vertical ? pageBase.w : pageBase.h) * scale;
  const pageH = (vertical ? pageBase.h : pageBase.w) * scale;

  // ── 缩放：fit 模式跟随容器宽度（页宽来自真实首页尺寸） ──────
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !settings.fit) return;
    const recompute = () => {
      const cw = el.clientWidth - 32;
      if (cw <= 0) return;
      const w = settings.rotation % 180 === 0 ? pageBase.w : pageBase.h;
      setScale(Math.max(0.2, cw / w));
    };
    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [settings.fit, settings.rotation, pageBase, loading]);

  // ── 当前页：滚动位置反算 ────────────────────────────────────
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || total <= 0 || textMode) return;
    const stride = pageH + PAGE_GAP;
    const idx = Math.floor((el.scrollTop - PAGE_GAP) / stride);
    setPage(clampPage(idx + 1, total));
  }, [pageH, total, textMode]);

  // 当前页变化：进度回写 + 落 spot（防抖写盘）
  useEffect(() => {
    if (!info) return;
    onProgressRef.current?.(progressOf(page, total));
    const now = Date.now();
    const next: PdfSpot = {
      page,
      ratio: 0,
      updatedAt: now,
      bookmarks: spotRef.current?.bookmarks ?? [],
    };
    spotRef.current = next;
    const t = window.setTimeout(() => saveSpot(filePath, next), 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, info, filePath]);

  // 恢复位置：首帧布局完成后跳到目标页（书内比例再补一截）
  useLayoutEffect(() => {
    if (loading || !info || !pendingScroll.current) return;
    const target = pendingScroll.current;
    pendingScroll.current = null;
    const el = pageRefs.current.get(target.page);
    if (el) {
      el.scrollIntoView({ block: "start" });
      if (target.ratio > 0) scrollRef.current?.scrollBy({ top: target.ratio * pageH });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, info]);

  // ── 渲染可见页 + 清理远页（复用 docRef，不重新下载） ────────
  useEffect(() => {
    const doc = docRef.current;
    if (!doc || !info || textMode) return;
    let cancelled = false;
    const tasks: { cancel: () => void }[] = [];
    (async () => {
      const lo = Math.max(1, page - RENDER_SPREAD);
      const hi = Math.min(total, page + RENDER_SPREAD);
      for (let n = 1; n <= total; n++) {
        if (cancelled) break;
        const holder = pageRefs.current.get(n);
        if (!holder) continue;
        const existing = canvasRefs.current.get(n);
        if (n < lo || n > hi) {
          if (existing) {
            existing.remove();
            canvasRefs.current.delete(n);
          }
          continue;
        }
        if (existing) continue;
        try {
          const pg = await doc.getPage(n);
          if (cancelled) break;
          const rot = (pg.rotate + settings.rotation) % 360;
          const vp = pg.getViewport({ scale, rotation: rot });
          const canvas = document.createElement("canvas");
          const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
          canvas.width = Math.floor(vp.width * dpr);
          canvas.height = Math.floor(vp.height * dpr);
          canvas.style.width = `${vp.width}px`;
          canvas.style.height = `${vp.height}px`;
          canvas.style.display = "block";
          canvas.style.margin = "0 auto";
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const task = pg.render({ canvasContext: ctx, viewport: vp });
          tasks.push(task);
          await task.promise;
          if (cancelled) {
            canvas.remove();
            break;
          }
          holder.querySelectorAll("canvas").forEach((c) => c.remove());
          canvasRefs.current.set(n, canvas);
          holder.appendChild(canvas);
        } catch {
          // 单页渲染失败不打断阅读（占位还在）；翻回去会再试
        }
      }
    })();
    return () => {
      cancelled = true;
      tasks.forEach((t) => {
        try {
          t.cancel();
        } catch {
          // 已完成的任务 cancel 会抛，忽略
        }
      });
    };
  }, [filePath, page, scale, settings.rotation, info, total, textMode]);

  // ── 操作 ────────────────────────────────────────────────────
  const gotoPage = useCallback(
    (n: number) => {
      const p = clampPage(n, total);
      setPage(p);
      pageRefs.current.get(p)?.scrollIntoView({ block: "start" });
    },
    [total]
  );

  const stepPage = useCallback((dir: -1 | 1) => gotoPage(page + dir), [gotoPage, page]);

  const patchSettings = useCallback((patch: Partial<PdfSettings>) => {
    setSettings((s) => {
      const next = { ...s, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const applyZoom = useCallback(
    (dir: 1 | -1) => {
      const base = settings.fit ? Math.round(scale * 100) : settings.zoom;
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, base + dir * ZOOM_STEP));
      patchSettings({ fit: false, zoom: next });
    },
    [scale, settings.fit, settings.zoom, patchSettings]
  );

  const toggleBookmark = useCallback(() => {
    const cur: PdfSpot = spotRef.current ?? { page: 1, ratio: 0, updatedAt: 0, bookmarks: [] };
    const has = cur.bookmarks.some((b) => b.page === page);
    const bookmarks = has
      ? cur.bookmarks.filter((b) => b.page !== page)
      : [...cur.bookmarks, { page, label: "", createdAt: Date.now() }].sort((a, b) => a.page - b.page);
    const next: PdfSpot = { ...cur, bookmarks, updatedAt: Date.now() };
    spotRef.current = next;
    setSpot(next);
    saveSpot(filePath, next);
  }, [filePath, page]);

  // 文本搜索：全本索引一次性建好（缓存），命中页可跳
  const runSearch = useCallback(async () => {
    const term = searchTerm.trim();
    if (!term || !docRef.current) return;
    setSearching(true);
    try {
      if (!textCacheRef.current) {
        const pages: string[] = [];
        for (let n = 1; n <= docRef.current.numPages; n++) {
          const pg = await docRef.current.getPage(n);
          const tc = await pg.getTextContent();
          pages.push(tc.items.map((it) => ("str" in it ? it.str : "")).join(" "));
        }
        textCacheRef.current = pages;
      }
      setHits(searchPages(textCacheRef.current, term));
    } catch {
      setHits([]);
    } finally {
      setSearching(false);
    }
  }, [searchTerm]);

  // 键盘翻页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        stepPage(-1);
      } else if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
        e.preventDefault();
        stepPage(1);
      } else if (e.key === "Home") {
        e.preventDefault();
        gotoPage(1);
      } else if (e.key === "End") {
        e.preventDefault();
        gotoPage(total);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stepPage, gotoPage, total]);

  // 进度百分比（标题条与状态条共用一个口径）
  const percent = useMemo(() => (progressOf(page, total) * 100).toFixed(1), [page, total]);

  if (loading) return <LoadingState tip="加载 PDF 中…" minHeight={300} />;
  if (error) return <ErrorState message={error} />;

  const bookmarked = spot?.bookmarks.some((b) => b.page === page) ?? false;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      {/* ── 工具栏 ── */}
      <div
        style={{
          padding: "6px 12px",
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <Tooltip title="目录">
          <Button
            size="small"
            icon={<BookOutlined />}
            aria-label="目录"
            onClick={() => setTocOpen(true)}
            disabled={!toc?.length}
          />
        </Tooltip>
        <Tooltip title={bookmarked ? "移除本页书签" : "给本页加书签"}>
          <Button
            size="small"
            icon={bookmarked ? <StarFilled style={{ color: "#d9912b" }} /> : <StarOutlined />}
            aria-label={bookmarked ? "移除本页书签" : "给本页加书签"}
            onClick={toggleBookmark}
          />
        </Tooltip>
        <Tooltip title="书签列表">
          <Button
            size="small"
            icon={<OrderedListOutlined />}
            aria-label="书签列表"
            onClick={() => setBmOpen(true)}
            disabled={!spot?.bookmarks.length}
          />
        </Tooltip>
        <Tooltip title="全文搜索">
          <Button size="small" icon={<SearchOutlined />} aria-label="全文搜索" onClick={() => setSearchOpen(true)} />
        </Tooltip>

        <Button size="small" aria-label="缩小" icon={<ZoomOutOutlined />} onClick={() => applyZoom(-1)} />
        {settings.fit ? (
          <Tag style={{ margin: 0 }}>{Math.round(scale * 100)}%</Tag>
        ) : (
          <InputNumber
            size="small"
            value={settings.zoom}
            onChange={(v) => v && patchSettings({ zoom: v })}
            min={ZOOM_MIN}
            max={ZOOM_MAX}
            step={ZOOM_STEP}
            formatter={(v) => `${v}%`}
            parser={(v) => Number(v?.replace("%", "")) || 100}
            style={{ width: 74 }}
          />
        )}
        <Button size="small" aria-label="放大" icon={<ZoomInOutlined />} onClick={() => applyZoom(1)} />
        <Tooltip title="按容器宽度适配">
          <Button
            size="small"
            icon={<ExpandOutlined />}
            aria-label="适宽"
            type={settings.fit ? "primary" : "default"}
            onClick={() => patchSettings({ fit: !settings.fit })}
          />
        </Tooltip>
        <Button
          size="small"
          aria-label="向左旋转"
          icon={<RotateLeftOutlined />}
          onClick={() => patchSettings({ rotation: ((settings.rotation + 270) % 360) as PdfSettings["rotation"] })}
        />
        <Button
          size="small"
          aria-label="向右旋转"
          icon={<RotateRightOutlined />}
          onClick={() => patchSettings({ rotation: ((settings.rotation + 90) % 360) as PdfSettings["rotation"] })}
        />

        <InputNumber
          size="small"
          min={1}
          max={total}
          value={page}
          onChange={(v) => v && gotoPage(v)}
          aria-label="跳到页"
          style={{ width: 80 }}
          addonAfter={`/ ${total}`}
        />

        <div style={{ flex: 1 }} />

        {info?.title && <Tag color="blue">{info.title}</Tag>}
        {info?.author && <Tag>{info.author}</Tag>}

        <Segmented
          size="small"
          value={settings.theme}
          onChange={(v) => patchSettings({ theme: v as ReaderThemeKey })}
          options={READER_THEMES.map((t) => ({ value: t.key, label: t.label }))}
          aria-label="书页主题"
        />
        <Tooltip title={textMode ? "回到 PDF 模式" : "提取纯文本"}>
          <Button
            size="small"
            icon={<FileTextOutlined />}
            aria-label="文本模式"
            type={textMode ? "primary" : "default"}
            onClick={() => {
              if (textMode) {
                setTextMode(false);
                return;
              }
              invoke("extract_pdf_text", { path: filePath })
                .then((text: unknown) => {
                  setFallbackText(text as string);
                  setTextMode(true);
                })
                .catch(() => setTextMode(false));
            }}
          />
        </Tooltip>
        <Tooltip title="编辑（注释/表单）">
          <Button size="small" icon={<EditOutlined />} aria-label="编辑" onClick={() => setEditOpen(true)} />
        </Tooltip>
        <Tooltip title="打印">
          <Button
            size="small"
            icon={<PrinterOutlined />}
            aria-label="打印"
            onClick={() => window.open(convertFileSrc(filePath), "_blank")}
          />
        </Tooltip>
      </div>

      {/* ── 书页 ── */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        style={{
          flex: 1,
          overflow: "auto",
          background: "#525659",
          filter: filter === "none" ? undefined : filter,
        }}
      >
        {textMode ? (
          <div
            style={{
              padding: 24,
              background: "#fff",
              color: "#333",
              lineHeight: 1.8,
              fontSize: 14,
              whiteSpace: "pre-wrap",
              fontFamily: "serif",
              maxWidth: 800,
              margin: "0 auto",
              minHeight: "100%",
            }}
          >
            {fallbackText || "正在提取文本…"}
          </div>
        ) : (
          <div
            style={{
              padding: "16px 0",
              display: "flex",
              flexDirection: "column",
              gap: PAGE_GAP,
              alignItems: "center",
            }}
          >
            {Array.from({ length: total }, (_, i) => i + 1).map((n) => (
              <div
                key={n}
                ref={(el) => {
                  if (el) pageRefs.current.set(n, el);
                  else pageRefs.current.delete(n);
                }}
                data-page={n}
                style={{
                  width: pageW,
                  height: pageH,
                  background: "#ffffff",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
                  flex: "none",
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── 状态条 ── */}
      <div
        style={{
          padding: "4px 12px",
          borderTop: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
          fontSize: 12,
          color: token.colorTextSecondary,
          display: "flex",
          gap: 12,
          alignItems: "center",
        }}
      >
        <span>
          {page} / {total} 页 · {percent}%
        </span>
        {spot?.bookmarks.length ? <span>书签 {spot.bookmarks.length}</span> : null}
        <div style={{ flex: 1 }} />
        <span style={{ opacity: 0.7 }}>← → 翻页 · Home/End 首尾</span>
      </div>

      {/* ── 目录 ── */}
      <Drawer title="目录" placement="left" width={320} open={tocOpen} onClose={() => setTocOpen(false)}>
        {toc?.length ? (
          <TocList
            items={toc}
            depth={0}
            onJump={(p) => {
              gotoPage(p);
              setTocOpen(false);
            }}
          />
        ) : (
          <Empty description="这份 PDF 没有目录" />
        )}
      </Drawer>

      {/* ── 书签列表 ── */}
      <Drawer title="书签" placement="right" width={320} open={bmOpen} onClose={() => setBmOpen(false)}>
        {spot?.bookmarks.length ? (
          spot.bookmarks.map((b) => (
            <div key={b.page} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <Button
                size="small"
                onClick={() => {
                  gotoPage(b.page);
                  setBmOpen(false);
                }}
              >
                第 {b.page} 页
              </Button>
              <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                {b.label || `加于 ${new Date(b.createdAt).toLocaleString()}`}
              </span>
            </div>
          ))
        ) : (
          <Empty description="还没有书签" />
        )}
      </Drawer>

      {/* ── 搜索 ── */}
      <Drawer
        title="全文搜索"
        placement="right"
        width={380}
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        extra={
          <Button size="small" type="primary" loading={searching} onClick={() => void runSearch()}>
            搜索
          </Button>
        }
      >
        <Input
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onPressEnter={() => void runSearch()}
          placeholder="搜索全文，回车执行"
          allowClear
        />
        <div style={{ marginTop: 12 }}>
          {hits === null ? (
            <Empty description="输入关键词开始搜索" />
          ) : hits.length ? (
            hits.map((h, i) => (
              <div
                key={`${h.page}-${i}`}
                onClick={() => {
                  gotoPage(h.page);
                  setSearchOpen(false);
                }}
                style={{
                  padding: "8px 10px",
                  marginBottom: 6,
                  borderRadius: 6,
                  background: token.colorFillTertiary,
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1.6,
                }}
              >
                <Tag color="blue" style={{ marginRight: 6 }}>
                  第 {h.page} 页
                </Tag>
                {h.snippet}
              </div>
            ))
          ) : (
            <Empty description="没有找到" />
          )}
        </div>
      </Drawer>

      {/* ── 编辑 ── */}
      <Drawer
        title="PDF 编辑"
        placement="right"
        width={420}
        open={editOpen}
        onClose={() => setEditOpen(false)}
        destroyOnClose
      >
        {editOpen && (
          <Suspense fallback={<Spin style={{ display: "block", margin: "48px auto" }} />}>
            <PdfEditPanel filePath={filePath} pageCount={total} />
          </Suspense>
        )}
      </Drawer>
    </div>
  );
}

/** 目录树渲染：解出页码的可点，解不出的灰着。 */
function TocList({
  items,
  depth,
  onJump,
}: {
  items: OutlineItem[];
  depth: number;
  onJump: (page: number) => void;
}) {
  return (
    <>
      {items.map((it, i) => (
        <div key={`${depth}-${i}`}>
          <div
            onClick={it.page ? () => onJump(it.page as number) : undefined}
            style={{
              paddingLeft: 8 + depth * 16,
              paddingBlock: 5,
              cursor: it.page ? "pointer" : "default",
              color: it.page ? "inherit" : "rgba(128,128,128,0.6)",
              borderRadius: 4,
            }}
          >
            {it.title}
            {it.page ? <span style={{ float: "right", opacity: 0.55 }}>{it.page}</span> : null}
          </div>
          {it.children.length ? <TocList items={it.children} depth={depth + 1} onJump={onJump} /> : null}
        </div>
      ))}
    </>
  );
}
