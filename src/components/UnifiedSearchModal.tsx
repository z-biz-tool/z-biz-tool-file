/**
 * 统一搜索面板（Ctrl+Shift+K 唤起）。
 *
 * 不加后端命令：六路检索全部复用已注册的 Tauri 命令并行发出
 * （文件名/全文走 indexer、全盘秒搜走 FTS5、图书走 library_query，词库走 glossary_search，
 * 认知库先 kb_base_list 再逐库 kb_search），Promise.allSettled 兜底，
 * 单路挂了只少一组，不炸整面板。结果按 组→组 平铺，↑↓ 移动、Enter 激活。
 */
import { useEffect, useRef, useState } from "react";
import { App as AntdApp, Modal, Input, Empty, Spin, Typography, Button, Tooltip } from "antd";
import {
  SearchOutlined,
  FileOutlined,
  FileTextOutlined,
  BookOutlined,
  TagsOutlined,
  DatabaseOutlined,
  FolderOpenOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";

const { Text } = Typography;

interface FileHit {
  path: string;
  name: string;
  is_dir: boolean;
  size: number;
  ext: string;
}
interface ContentHit {
  path: string;
  word: string;
  line_number: number;
  snippet: string;
}
interface BookHit {
  id: string;
  kind: string;
  title: string;
  author: string | null;
  path: string;
}
interface TermHit {
  id: string;
  term: string;
  content: string;
  tags: string[];
}
interface KbBaseInfo {
  id: string;
  name: string;
  material_count?: number;
}
interface KbHit {
  material_id: string;
  title: string;
  category_path: string[];
  snippet: string;
  score: number;
}
/** FTS5 全盘秒搜命中 */
interface FtsHit {
  path: string;
  name: string;
  is_dir: boolean;
  size: number;
  modified_ms: number;
  score: number;
}

type Row =
  | { g: "files"; label: string; sub: string; path: string; isDir: boolean }
  | { g: "fts"; label: string; sub: string; path: string; isDir: boolean }
  | { g: "content"; label: string; sub: string; path: string }
  | { g: "books"; label: string; sub: string; bookId: string }
  | { g: "glossary"; label: string; sub: string; term: string; content: string }
  | { g: "kb"; label: string; sub: string };

export type { Row };

const GROUP_LABEL: Record<Row["g"], string> = {
  files: "文件",
  fts: "全盘秒搜",
  content: "全文",
  books: "图书",
  glossary: "词库",
  kb: "认知库",
};

const GROUP_ICON: Record<Row["g"], React.ReactNode> = {
  files: <FileOutlined aria-hidden />,
  fts: <ThunderboltOutlined aria-hidden />,
  content: <FileTextOutlined aria-hidden />,
  books: <BookOutlined aria-hidden />,
  glossary: <TagsOutlined aria-hidden />,
  kb: <DatabaseOutlined aria-hidden />,
};

function clipRow(rows: Row[], g: Row["g"], n: number): Row[] {
  const picked = rows.filter((r) => r.g === g).slice(0, n);
  return picked;
}

export async function runSearch(q: string): Promise<Row[]> {
  const [files, fts, content, books, terms, kbBases] = await Promise.allSettled([
    invoke<{ results: FileHit[] }>("indexer_search_files", { query: q, maxResults: 12 }),
    // FTS5 全盘秒搜：索引建好后才是毫秒级；没建索引时这一路直接失败，不影响其它路
    invoke<FtsHit[]>("fts_search", { query: q, limit: 20 }),
    invoke<{ results: ContentHit[] }>("indexer_search_content", { query: q, maxResults: 8 }),
    invoke<BookHit[]>("library_query", { filter: { search: q, sort: "title" } }),
    invoke<TermHit[]>("glossary_search", { query: q, topN: 8 }),
    invoke<KbBaseInfo[]>("kb_base_list"),
  ]);

  const rows: Row[] = [];
  if (files.status === "fulfilled") {
    for (const r of files.value.results.slice(0, 12)) {
      rows.push({ g: "files", label: r.name, sub: r.path, path: r.path, isDir: r.is_dir });
    }
  }
  if (fts.status === "fulfilled") {
    for (const r of fts.value.slice(0, 20)) {
      rows.push({ g: "fts", label: r.name, sub: r.path, path: r.path, isDir: r.is_dir });
    }
  }
  if (content.status === "fulfilled") {
    for (const r of content.value.results.slice(0, 8)) {
      rows.push({ g: "content", label: r.word, sub: r.snippet, path: r.path });
    }
  }
  if (books.status === "fulfilled") {
    for (const b of books.value.slice(0, 10)) {
      rows.push({ g: "books", label: b.title, sub: b.author || b.path, bookId: b.id });
    }
  }
  if (terms.status === "fulfilled") {
    for (const t of terms.value.slice(0, 8)) {
      rows.push({ g: "glossary", label: t.term, sub: t.content.slice(0, 120), term: t.term, content: t.content });
    }
  }
  if (kbBases.status === "fulfilled") {
    const perKb = await Promise.allSettled(
      kbBases.value.slice(0, 5).map((b) =>
        invoke<KbHit[]>("kb_search", { kbId: b.id, query: q, topK: 5 }).then((hits) =>
          hits.map((h) => ({ hit: h, baseName: b.name })),
        ),
      ),
    );
    for (const one of perKb) {
      if (one.status !== "fulfilled") continue;
      for (const { hit, baseName } of one.value.slice(0, 5)) {
        rows.push({ g: "kb", label: hit.title, sub: `【${baseName}】${hit.snippet.slice(0, 120)}` });
      }
    }
  }

  // 每组截断后整体限长，避免面板无限长
  return [
    ...clipRow(rows, "files", 12),
    ...clipRow(rows, "fts", 20),
    ...clipRow(rows, "content", 8),
    ...clipRow(rows, "books", 10),
    ...clipRow(rows, "glossary", 8),
    ...clipRow(rows, "kb", 10),
  ];
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 图书命中：切到图书馆板块并翻开这本书 */
  onOpenBook: (id: string) => void;
  /** 认知库命中：切板块 */
  onNavigate: (app: string) => void;
}

export default function UnifiedSearchModal({ open, onClose, onOpenBook, onNavigate }: Props) {
  const { message } = AntdApp.useApp();
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [active, setActive] = useState(0);
  const runIdRef = useRef(0);
  const activeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setRows(null);
      setActive(0);
      runIdRef.current += 1;
    }
  }, [open]);

  // 防抖检索：350ms 落定才发五路请求；过期响应直接丢弃
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setRows(null);
      return;
    }
    const id = ++runIdRef.current;
    const t = setTimeout(() => {
      runSearch(q)
        .then((rs) => {
          if (runIdRef.current !== id) return;
          setRows(rs);
          setActive(0);
        })
        .catch(() => {
          if (runIdRef.current === id) setRows([]);
        });
    }, 350);
    return () => clearTimeout(t);
  }, [query, open]);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active, rows]);

  const activate = (row: Row) => {
    switch (row.g) {
      case "files":
      case "fts":
        if (row.isDir) {
          void invoke("reveal_in_finder", { path: row.path }).catch(() => {});
        } else {
          void invoke("open_with_default_app", { path: row.path }).catch(() => {});
        }
        onClose();
        break;
      case "content":
        void invoke("open_with_default_app", { path: row.path }).catch(() => {});
        onClose();
        break;
      case "books":
        onOpenBook(row.bookId);
        onClose();
        break;
      case "glossary":
        void navigator.clipboard.writeText(`${row.term}：${row.content}`).then(() => {
          message.success("词条已复制");
        });
        onClose();
        break;
      case "kb":
        onNavigate("knowledge");
        onClose();
        break;
    }
  };

  const reveal = (row: Row) => {
    if ("path" in row) {
      void invoke("reveal_in_finder", { path: row.path }).catch(() => {});
    }
  };

  const onInputKeyDown = (e: React.KeyboardEvent) => {
    if (!rows || rows.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows[active];
      if (row) activate(row);
    }
  };

  let lastGroup: Row["g"] | null = null;

  return (
    <Modal
      title="统一搜索"
      open={open}
      onCancel={onClose}
      footer={
        <Text type="secondary" style={{ fontSize: 12 }}>
          ↑↓ 选择 · Enter 打开 · Ctrl+Shift+K 随时唤起
        </Text>
      }
      width={640}
      styles={{ body: { maxHeight: "56vh", overflow: "auto", paddingTop: 8 } }}
      destroyOnHidden
    >
      <Input
        size="large"
        autoFocus
        allowClear
        prefix={<SearchOutlined aria-hidden style={{ color: "var(--ant-color-text-tertiary)" }} />}
        placeholder="搜文件名、全文、图书、词库、认知库…"
        aria-label="统一搜索关键词"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onInputKeyDown}
      />
      <div style={{ marginTop: 8 }}>
        {!query.trim() ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<Text type="secondary">文件名 / 全文 / 图书 / 词库 / 认知库，一次搜完</Text>}
          />
        ) : rows === null ? (
          <div style={{ padding: 28, textAlign: "center" }}>
            <Spin />
          </div>
        ) : rows.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<Text type="secondary">没有匹配的结果</Text>} />
        ) : (
          <div role="listbox" aria-label="统一搜索结果">
            {rows.map((row, i) => {
              const header = row.g !== lastGroup ? ((lastGroup = row.g), true) : false;
              const isActive = i === active;
              return (
                <div key={`${row.g}-${i}`}>
                  {header && (
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--ant-color-text-tertiary)",
                        padding: "8px 6px 2px",
                        textTransform: "uppercase",
                        letterSpacing: 1,
                      }}
                    >
                      {GROUP_ICON[row.g]} {GROUP_LABEL[row.g]}
                    </div>
                  )}
                  <div
                    ref={isActive ? activeRef : undefined}
                    role="option"
                    aria-selected={isActive}
                    tabIndex={-1}
                    onClick={() => activate(row)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "7px 10px",
                      borderRadius: 8,
                      cursor: "pointer",
                      background: isActive ? "var(--ant-color-primary-bg)" : undefined,
                    }}
                  >
                    <span style={{ flexShrink: 0, color: "var(--ant-color-text-tertiary)" }}>
                      {GROUP_ICON[row.g]}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Text strong={isActive} style={{ fontSize: 13, display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {row.label}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11, display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {row.sub}
                      </Text>
                    </div>
                    {"path" in row && (
                      <Tooltip title="在资源管理器中显示">
                        <Button
                          size="small"
                          type="text"
                          icon={<FolderOpenOutlined />}
                          aria-label="在资源管理器中显示"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            reveal(row);
                          }}
                        />
                      </Tooltip>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
