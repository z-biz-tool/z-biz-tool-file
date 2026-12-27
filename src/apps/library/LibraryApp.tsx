/**
 * 图书馆 app（活动栏第三个 app）。
 *
 * 三栏：左归纳 / 中书目 / 右阅读。
 *
 * 定位：它**不是**另一个文件浏览器，而是叠在本地文件树上的一层书目视图 ——
 * 文件还在原来的位置（右键「在 Finder 中显示」能到），图书馆只记「有哪些书、
 * 怎么归类、读到哪了」。所以这里所有的删除动作都只是「从图书馆移除」，
 * 磁盘上的文件分毫不动。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  App as AntdApp,
  Button,
  Input,
  Segmented,
  Select,
  theme,
  Tooltip,
  Typography,
} from "antd";
import {
  AppstoreOutlined,
  BarsOutlined,
  FolderAddOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SearchOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import FacetSidebar from "./components/FacetSidebar";
import BookList, { type BookAction } from "./components/BookList";
import ReaderPane from "./components/ReaderPane";
import CollectionDialog from "./components/CollectionDialog";
import BookMetaDialog from "./components/BookMetaDialog";
import { libraryApi, type Collection, type LibraryEntry, type LibraryFacets } from "./libraryClient";
import { viewTitle, viewToFilter, type LibraryView } from "./facets";
import { renderPdfCover } from "../../utils/pdfCover";

const { Text } = Typography;

/** 读上次拖出来的分栏宽度；0/缺失/非法一律回默认 */
function numPref(key: string, fallback: number): number {
  const v = Number(localStorage.getItem(key));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const clampSplit = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));

const SORT_OPTIONS = [
  { value: "added", label: "最近加入" },
  { value: "title", label: "书名" },
  { value: "author", label: "作者" },
  { value: "year", label: "出版年份" },
  { value: "rating", label: "评分" },
  { value: "lastRead", label: "最近阅读" },
];

export default function LibraryApp() {
  const { message, modal } = AntdApp.useApp();
  const { token } = theme.useToken();

  const [facets, setFacets] = useState<LibraryFacets | null>(null);
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [view, setView] = useState<LibraryView>({ kind: "all" });
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("added");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");

  const [selected, setSelected] = useState<LibraryEntry | null>(null);
  const [readerOpen, setReaderOpen] = useState(true);

  // 分栏边线：左右两条都能拖宽（拖完记 localStorage），双击把那一栏向左归拢。
  // readerWidth 存 0 表示「从未拖过，按默认 46% 走」。
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [facetWidth, setFacetWidth] = useState(() => numPref("zbt-library-facet-w", 216));
  const [facetOpen, setFacetOpen] = useState(true);
  const [readerWidth, setReaderWidth] = useState(() => numPref("zbt-library-reader-w", 0));
  useEffect(() => {
    localStorage.setItem("zbt-library-facet-w", String(Math.round(facetWidth)));
    localStorage.setItem("zbt-library-reader-w", String(Math.round(readerWidth)));
  }, [facetWidth, readerWidth]);

  // 持久化的栏宽是大屏上拖出来的；窗口变小后若不收敛，中间书目区会被挤成
  // 一条竖缝（工具条逐项换行竖着摞成小屏错位）。盯住容器实际宽度，把两栏
  // 钳回「中间至少 360px」的约束内。
  const widthsRef = useRef({ facetWidth, readerWidth, facetOpen, readerOpen });
  widthsRef.current = { facetWidth, readerWidth, facetOpen, readerOpen };
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const reclamp = (): void => {
      const box = el.clientWidth;
      if (!box || box <= 0) return;
      const { facetWidth: fw, readerWidth: rw, facetOpen: fo, readerOpen: rOpen } = widthsRef.current;
      const readerTake = rOpen ? rw : 0;
      const facetMax = Math.min(420, Math.max(160, box - readerTake - 360));
      setFacetWidth((w) => Math.min(w, facetMax));
      if (rOpen && rw > 0) {
        const readerMax = Math.min(
          Math.round(box * 0.72),
          Math.max(320, box - (fo ? Math.min(fw, facetMax) : 0) - 360),
        );
        setReaderWidth((w) => Math.min(w, readerMax));
      }
    };
    reclamp();
    const ro = new ResizeObserver(reclamp);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 拖动分栏：中间书目区永远保底 360px，右栏最宽 72% 视窗、左栏最宽 420px
  const startPaneDrag = (e: ReactMouseEvent, side: "facet" | "reader"): void => {
    e.preventDefault();
    const x0 = e.clientX;
    const box = rootRef.current?.clientWidth ?? window.innerWidth;
    const startFacet = facetWidth;
    const startReader = readerWidth || Math.round(box * 0.46);
    const midFloor = 360;
    const move = (ev: MouseEvent): void => {
      const dx = ev.clientX - x0;
      if (side === "facet") {
        const max = Math.min(420, box - (readerOpen ? startReader : 0) - midFloor);
        setFacetWidth(clampSplit(startFacet + dx, 160, Math.max(160, max)));
      } else {
        const max = Math.min(Math.round(box * 0.72), box - (facetOpen ? startFacet : 0) - midFloor);
        setReaderWidth(clampSplit(startReader - dx, 320, Math.max(320, max)));
      }
    };
    const up = (): void => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const [collectionDialog, setCollectionDialog] = useState<{
    open: boolean;
    target: Collection | null;
  }>({ open: false, target: null });
  const [metaTarget, setMetaTarget] = useState<LibraryEntry | null>(null);

  const collections = useMemo(
    () => facets?.collections.map((c) => c.collection) ?? [],
    [facets],
  );
  const currentCollectionId = view.kind === "collection" ? view.id : undefined;
  // =============== 取数 ===============

  const refreshFacets = useCallback(async () => {
    try {
      setFacets(await libraryApi.facets());
    } catch (e) {
      message.error("读取归纳信息失败: " + String(e));
    }
  }, [message]);

  // 搜索用防抖：每敲一个字就查一次，几百本书时后端要读整份 JSON
  const searchRef = useRef<number | null>(null);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    if (searchRef.current) window.clearTimeout(searchRef.current);
    searchRef.current = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => {
      if (searchRef.current) window.clearTimeout(searchRef.current);
    };
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    libraryApi
      .query(viewToFilter(view, { search: debouncedSearch, sort }))
      .then((list) => {
        if (!cancelled) setEntries(list);
      })
      .catch((e) => {
        if (!cancelled) message.error("查书失败: " + String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view, debouncedSearch, sort, message]);

  useEffect(() => {
    void refreshFacets();
  }, [refreshFacets]);

  // 统一搜索的图书深链：挂载后先收 sessionStorage 兜底，再听即时事件。
  // 事件可能在 entries 就绪前到（板块懒挂载竞态），所以依赖 entries 重放一遍。
  useEffect(() => {
    const openById = (id: string) => {
      const hit = entries.find((e) => e.id === id);
      if (hit) {
        setSelected(hit);
        setReaderOpen(true);
        return true;
      }
      return false;
    };
    try {
      const pending = sessionStorage.getItem("zbt-library-pending-open");
      if (pending && openById(pending)) sessionStorage.removeItem("zbt-library-pending-open");
    } catch {
      /* sessionStorage 不可用就只走事件 */
    }
    const onOpen = (ev: Event) => {
      const id = (ev as CustomEvent<string>).detail;
      if (typeof id === "string") openById(id);
    };
    window.addEventListener("zbt-library-open", onOpen);
    return () => window.removeEventListener("zbt-library-open", onOpen);
  }, [entries]);

  /** 改完数据之后统一走这里，保证「列表」和「侧栏计数」不会各说各话 */
  const reload = useCallback(async () => {
    await Promise.all([refreshFacets()]);
    setLoading(true);
    try {
      setEntries(await libraryApi.query(viewToFilter(view, { search: debouncedSearch, sort })));
    } catch (e) {
      message.error("刷新失败: " + String(e));
    } finally {
      setLoading(false);
    }
  }, [refreshFacets, view, debouncedSearch, sort, message]);

  // ───────────────────────── PDF 封面补齐 ─────────────────────────
  // PDF 没有内置封面可抽（后端两条路都只认 epub/mobi 家族），改由前端
  // pdf.js 渲染首页落盘。扫到有 PDF 缺封面就后台逐本补，凑齐一次刷新；
  // 生成失败的 id 记账不重试，避免「失败 → 刷新 → 再失败」的死循环。
  const coverTriedRef = useRef<Set<string>>(new Set());
  const coverBusyRef = useRef(false);
  useEffect(() => {
    if (coverBusyRef.current) return;
    const targets = entries.filter(
      (e) => !e.cover_url && !coverTriedRef.current.has(e.id) && e.format === "pdf",
    );
    if (targets.length === 0) return;
    coverBusyRef.current = true;
    void (async () => {
      let saved = 0;
      for (const entry of targets) {
        coverTriedRef.current.add(entry.id);
        try {
          const dataUrl = await renderPdfCover(entry.path);
          await libraryApi.saveCover(entry.id, dataUrl);
          saved += 1;
        } catch (e) {
          console.warn("[library] PDF 封面生成失败（不再重试）:", entry.title, e);
        }
      }
      coverBusyRef.current = false;
      if (saved > 0) void reload();
    })();
  }, [entries, reload]);

  // =============== 交互 ===============

  /**
   * 阅读器回写进度。
   *
   * 阅读器那边已经按 350ms 防抖，这里再加一道"变化小于半个百分点就不落库"：
   * 每翻一页都 invoke 一次会把整份 library.json 反复读写，几百本书时肉眼可见地拖。
   * 内存里的 entries / selected 同步改掉，所以列表上的进度条即时动，不必重查。
   */
  const lastWritten = useRef<Record<string, number>>({});
  const handleReadProgress = useCallback((entry: LibraryEntry, progress: number) => {
    const p = progress <= 0 ? 0.01 : Math.min(1, progress);
    const prev = lastWritten.current[entry.id];
    if (prev !== undefined && Math.abs(prev - p) < 0.005 && p < 1) return;
    lastWritten.current[entry.id] = p;

    const patch = { read_progress: p, last_read_at: Math.floor(Date.now() / 1000) };
    setEntries((list) => list.map((b) => (b.id === entry.id ? { ...b, ...patch } : b)));
    setSelected((s) => (s && s.id === entry.id ? { ...s, ...patch } : s));
    void libraryApi.setReadProgress(entry.id, p).catch((e) => {
      // 写库失败不打断阅读：阅读器本地另存了一份位置，下次打开照样落回原处
      console.warn("[library] 回写阅读进度失败（可忽略，阅读器本地另有位置）", e);
    });
  }, []);

  const openEntry = useCallback(
    (entry: LibraryEntry) => {
      setSelected(entry);
      setReaderOpen(true);
      // 打开即标记「在读」：书是拿来看的，读到一半关掉再回来，
      // 「在读」这一档应该已经有它。已读完的不动。
      if ((entry.read_progress ?? 0) <= 0) {
        void libraryApi
          .setReadStatus(entry.id, "reading")
          .then(() => refreshFacets())
          .catch((e) => {
            // 标记失败不该打断阅读
            console.warn("[library] 标记「在读」失败（可忽略，不影响阅读）", e);
          });
      }
    },
    [refreshFacets],
  );

  const handleAction = useCallback(
    async (action: BookAction, entry: LibraryEntry) => {
      try {
        switch (action) {
          case "open-external":
            await invoke("open_with_default_app", { path: entry.path });
            break;
          case "reveal":
            await invoke("reveal_in_finder", { path: entry.path });
            break;
          case "toggle-favorite": {
            const fav = await libraryApi.toggleFavorite(entry.id);
            setSelected((s) => (s && s.id === entry.id ? { ...s, favorite: fav } : s));
            await reload();
            break;
          }
          case "mark-unread":
          case "mark-reading":
          case "mark-finished": {
            const status =
              action === "mark-unread"
                ? "unread"
                : action === "mark-reading"
                  ? "reading"
                  : "finished";
            await libraryApi.setReadStatus(entry.id, status);
            await reload();
            break;
          }
          case "edit-meta":
            setMetaTarget(entry);
            break;
          case "remove-from-collection":
            if (!currentCollectionId) break;
            modal.confirm({
              title: `从本图书集移除「${entry.title}」？`,
              content: "它会离开这个集，但还在图书馆里，磁盘上的文件也不动。",
              okText: "移除",
              cancelText: "取消",
              okButtonProps: { danger: true },
              focusable: { autoFocusButton: "cancel" },
              onOk: async () => {
                // antd v6 会把 onOk 的拒绝重新抛出成未处理拒绝 —— 只 toast，不 throw
                try {
                  await libraryApi.removeFromCollection([entry.id], currentCollectionId);
                  await reload();
                } catch (e) {
                  message.error("移除失败: " + String(e));
                }
              },
            });
            break;
          case "remove-entry":
            modal.confirm({
              title: `从图书馆移除「${entry.title}」？`,
              content: "只删掉这条书目记录，文件还在原处，不会被删除。",
              okText: "移除",
              cancelText: "取消",
              okButtonProps: { danger: true },
              focusable: { autoFocusButton: "cancel" },
              onOk: async () => {
                try {
                  await libraryApi.removeEntry(entry.id);
                  if (selected?.id === entry.id) setSelected(null);
                  await reload();
                } catch (e) {
                  message.error("移除失败: " + String(e));
                }
              },
            });
            break;
        }
      } catch (e) {
        message.error(String(e));
      }
    },
    [currentCollectionId, modal, message, reload, selected?.id],
  );

  // =============== 图书集 ===============

  const submitCollection = useCallback(
    async (values: { name: string; description?: string; color?: string }) => {
      const target = collectionDialog.target;
      if (target) {
        await libraryApi.updateCollection(target.id, values);
        message.success("已保存");
      } else {
        const created = await libraryApi.createCollection(
          values.name,
          values.description,
          values.color,
        );
        message.success(`已创建「${created.name}」`);
        setView({ kind: "collection", id: created.id });
      }
      setCollectionDialog({ open: false, target: null });
      await reload();
    },
    [collectionDialog.target, message, reload],
  );

  const deleteCurrentCollection = useCallback(() => {
    if (view.kind !== "collection") return;
    const name = collections.find((c) => c.id === view.id)?.name ?? "这个图书集";
    modal.confirm({
      title: `删除「${name}」？`,
      content: "集里的书不会从图书馆消失，只是不再属于这个集。",
      okText: "删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        try {
          await libraryApi.deleteCollection(view.id);
          setView({ kind: "all" });
          await reload();
        } catch (e) {
          message.error("删除失败: " + String(e));
        }
      },
    });
  }, [view, collections, modal, message, reload]);

  // =============== 收书 ===============

  const addScanDir = useCallback(async () => {
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "选择书库目录" });
      if (typeof picked !== "string") return;
      setBusy(true);
      await libraryApi.addScanDir(picked);
      const stats = await libraryApi.scanBooks();
      await libraryApi.enrichMetadata(200);
      await reload();
      const total =
        stats && typeof stats === "object" && "total_library" in stats
          ? (stats as { total_library: number }).total_library
          : null;
      message.success(total != null ? `已收书，馆藏 ${total} 本` : "已收书");
    } catch (e) {
      message.error("收书失败: " + String(e));
    } finally {
      setBusy(false);
    }
  }, [message, reload]);

  const rescan = useCallback(async () => {
    setBusy(true);
    try {
      await libraryApi.scanBooks();
      const filled = await libraryApi.enrichMetadata(200);
      await reload();
      message.success(filled > 0 ? `已刷新书目，补全 ${filled} 条元数据` : "已刷新书目");
    } catch (e) {
      message.error("刷新失败: " + String(e));
    } finally {
      setBusy(false);
    }
  }, [message, reload]);

  // =============== 渲染 ===============

  /** 当前查询是否带筛选条件 —— 空态要分「馆藏是空的」和「筛选没命中」两种说法 */
  const hasFilter = debouncedSearch.trim() !== "" || view.kind !== "all";

  return (
    // 整块铺容器底色（白）：三栏同色，栏与栏只靠边线区分 ——
    // 原来中间没底色透出壳层暖灰，左右白中间灰，观感割裂。
    <div
      ref={rootRef}
      style={{ height: "100%", display: "flex", minWidth: 0, background: token.colorBgContainer }}
    >
      {facetOpen && (
        <>
          <div style={{ width: facetWidth, flexShrink: 0, height: "100%" }}>
            <FacetSidebar
              facets={facets}
              view={view}
              onView={(v) => {
                setView(v);
                setSelected(null);
              }}
              onNewCollection={() => setCollectionDialog({ open: true, target: null })}
            />
          </div>
          <div
            className="z-tool-splitter zbt-vsplit"
            role="separator"
            aria-orientation="vertical"
            aria-label="筛选面板边线：拖动调宽，双击向左归拢"
            onMouseDown={(e) => startPaneDrag(e, "facet")}
            onDoubleClick={() => setFacetOpen(false)}
          />
        </>
      )}

      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        {/* 工具条。不折行：小窗里折行会让控件竖着摞成一列，宁可横向滚动 */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 12px",
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
            flexShrink: 0,
            flexWrap: "nowrap",
            overflowX: "auto",
            overflowY: "hidden",
          }}
        >
          <Text strong style={{ fontSize: 13, whiteSpace: "nowrap" }}>
            {viewTitle(view, collections)}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
            {entries.length} 本
          </Text>

          {!facetOpen && (
            <Tooltip title="展开筛选面板">
              <Button
                size="small"
                icon={<MenuUnfoldOutlined />}
                aria-label="展开筛选面板"
                onClick={() => setFacetOpen(true)}
              />
            </Tooltip>
          )}

          <div style={{ flex: 1 }} />

          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
            placeholder="搜书名 / 作者 / 标签 / 系列"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 220, minWidth: 120, flexShrink: 1 }}
          />
          <Select
            size="small"
            value={sort}
            onChange={setSort}
            options={SORT_OPTIONS}
            style={{ width: 104 }}
            aria-label="排序方式"
          />
          <Segmented
            size="small"
            value={viewMode}
            onChange={(v) => setViewMode(v as "grid" | "list")}
            options={[
              { value: "grid", icon: <AppstoreOutlined />, title: "封面墙" },
              { value: "list", icon: <BarsOutlined />, title: "列表" },
            ]}
            aria-label="视图切换"
          />
          {currentCollectionId && (
            <>
              <Button
                size="small"
                onClick={() => {
                  const target = collections.find((c) => c.id === currentCollectionId) ?? null;
                  setCollectionDialog({ open: true, target });
                }}
              >
                重命名
              </Button>
              <Button size="small" danger onClick={deleteCurrentCollection}>
                删除集
              </Button>
            </>
          )}
          <Tooltip title="重新扫描书库并补全元数据">
            <Button
              size="small"
              icon={<SyncOutlined />}
              aria-label="刷新书目"
              loading={busy}
              onClick={rescan}
            />
          </Tooltip>
          <Tooltip title="把某个目录下的书收进图书馆">
            <Button
              size="small"
              icon={<FolderAddOutlined />}
              aria-label="添加扫描目录"
              onClick={addScanDir}
            >
              添加目录
            </Button>
          </Tooltip>
          <Tooltip title="刷新">
            <Button size="small" icon={<ReloadOutlined />} aria-label="刷新" onClick={reload} />
          </Tooltip>
        </div>

        {/* 书目 */}
        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <BookList
            entries={entries}
            loading={loading}
            selectedId={selected?.id ?? null}
            viewMode={viewMode}
            currentCollectionId={currentCollectionId}
            hasFilter={hasFilter}
            onSelect={openEntry}
            onAction={handleAction}
          />
        </div>
      </div>

      {readerOpen && (
        <>
          <div
            className="z-tool-splitter zbt-vsplit"
            role="separator"
            aria-orientation="vertical"
            aria-label="阅读器边线：拖动调宽，双击归拢"
            onMouseDown={(e) => startPaneDrag(e, "reader")}
            onDoubleClick={() => {
              setReaderOpen(false);
              setSelected(null);
            }}
          />
          <div style={{ width: readerWidth || "46%", minWidth: 320, flexShrink: 0, height: "100%" }}>
            <ReaderPane
              entry={selected}
              onReadProgress={handleReadProgress}
              onClose={() => {
                setReaderOpen(false);
                setSelected(null);
              }}
              onOpenExternal={(e) => void handleAction("open-external", e)}
              onReveal={(e) => void handleAction("reveal", e)}
            />
          </div>
        </>
      )}

      <CollectionDialog
        open={collectionDialog.open}
        collection={collectionDialog.target}
        onCancel={() => setCollectionDialog({ open: false, target: null })}
        onSubmit={submitCollection}
      />

      <BookMetaDialog
        open={metaTarget !== null}
        entry={metaTarget}
        onCancel={() => setMetaTarget(null)}
        onSubmit={async (patch) => {
          if (!metaTarget) return;
          try {
            await libraryApi.updateMeta(metaTarget.id, patch);
            setMetaTarget(null);
            message.success("已保存");
            await reload();
          } catch (e) {
            message.error("保存失败: " + String(e));
          }
        }}
      />
    </div>
  );
}
