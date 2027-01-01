/**
 * 全局启动器（Flow.Launcher 式，Alt+Space 唤起）。
 *
 * 行为：输入即筛选 ——
 *   1) 首列「应用」：活动栏的各个板块（文件管理/终端/图书馆/…），输入名字模糊匹配；
 *   2) 首列「命令」：常用面板入口（统一搜索、翻译、OCR、录屏……），命中就开；
 *   3) 其余仍是统一搜索的多路检索（文件名/全盘秒搜/全文/图书/词库/认知库）。
 * 空输入时只显示「应用+命令」的固定清单（Flow.Launcher 的首屏）。
 *
 * 快捷键：Alt+Space 在 Rust 侧注册（lib.rs）→ emit launcher-toggle → 本面板。
 * 统一搜索（Ctrl+Shift+K）仍保留，两者共享 runSearch 的多路检索。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { App as AntdApp, Modal, Input, Empty, Spin, Typography, Button, Tooltip } from "antd";
import {
  SearchOutlined,
  AppstoreOutlined,
  ThunderboltOutlined,
  FolderOpenOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { fuzzyMatch } from "../utils/fuzzyMatch";
import { runSearch, type Row } from "./UnifiedSearchModal";

const { Text } = Typography;

export interface LauncherCommand {
  id: string;
  label: string;
  keywords?: string;
  action: () => void;
}

export interface LauncherApp {
  key: string;
  label: string;
}

export type LauncherRow =
  | { k: "app"; app: string; label: string }
  | { k: "cmd"; id: string; label: string; run: () => void }
  | { k: "search"; row: Row };

interface Props {
  open: boolean;
  onClose: () => void;
  apps: LauncherApp[];
  commands: LauncherCommand[];
  onOpenApp: (key: string) => void;
  onOpenBook: (id: string) => void;
  onNavigate: (app: string) => void;
}

function scoreApp(q: string, label: string): number {
  if (!q) return 0;
  const m = fuzzyMatch(q, label);
  return m ? m.score : -1;
}

export default function LauncherModal({
  open,
  onClose,
  apps,
  commands,
  onOpenApp,
  onOpenBook,
  onNavigate,
}: Props) {
  const { message } = AntdApp.useApp();
  const [query, setQuery] = useState("");
  const [searchRows, setSearchRows] = useState<Row[] | null>(null);
  const [active, setActive] = useState(0);
  const runIdRef = useRef(0);
  const activeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSearchRows(null);
      setActive(0);
      runIdRef.current += 1;
    }
  }, [open]);

  // 防抖检索（复用统一搜索的多路）；空输入不请求
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setSearchRows(null);
      return;
    }
    const id = ++runIdRef.current;
    const t = setTimeout(() => {
      runSearch(q)
        .then((rs) => {
          if (runIdRef.current !== id) return;
          setSearchRows(rs);
        })
        .catch(() => {
          if (runIdRef.current === id) setSearchRows([]);
        });
    }, 260);
    return () => clearTimeout(t);
  }, [query, open]);

  const rows: LauncherRow[] = useMemo(() => {
    const q = query.trim();
    const out: LauncherRow[] = [];
    if (!q) {
      for (const a of apps) out.push({ k: "app", app: a.key, label: a.label });
      for (const c of commands) out.push({ k: "cmd", id: c.id, label: c.label, run: c.action });
      return out;
    }
    // 应用 + 命令：模糊匹配打分排序
    const appHits = apps
      .map((a) => ({ a, s: scoreApp(q, a.label) }))
      .filter((x) => x.s >= 0)
      .sort((x, y) => y.s - x.s)
      .slice(0, 6);
    for (const h of appHits) out.push({ k: "app", app: h.a.key, label: h.a.label });
    const cmdHits = commands
      .map((c) => ({ c, s: Math.max(scoreApp(q, c.label), scoreApp(q, c.keywords ?? "")) }))
      .filter((x) => x.s >= 0)
      .sort((x, y) => y.s - x.s)
      .slice(0, 6);
    for (const h of cmdHits) out.push({ k: "cmd", id: h.c.id, label: h.c.label, run: h.c.action });
    // 多路检索结果
    if (searchRows) {
      for (const r of searchRows) out.push({ k: "search", row: r });
    }
    return out;
  }, [query, apps, commands, searchRows]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active, rows.length]);

  const activateRow = (lr: LauncherRow) => {
    if (lr.k === "app") {
      onOpenApp(lr.app);
      onClose();
      return;
    }
    if (lr.k === "cmd") {
      lr.run();
      onClose();
      return;
    }
    const row = lr.row;    switch (row.g) {
      case "files":
      case "fts":
        if (row.isDir) void invoke("reveal_in_finder", { path: row.path }).catch(() => {});
        else void invoke("open_with_default_app", { path: row.path }).catch(() => {});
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

  const onInputKeyDown = (e: React.KeyboardEvent) => {
    if (rows.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const lr = rows[active];
      if (lr) activateRow(lr);
    }
  };

  const groupOf = (lr: LauncherRow): string => {
    if (lr.k === "app") return "应用";
    if (lr.k === "cmd") return "命令";
    switch (lr.row.g) {
      case "files":
        return "文件";
      case "fts":
        return "全盘秒搜";
      case "content":
        return "全文";
      case "books":
        return "图书";
      case "glossary":
        return "词库";
      case "kb":
        return "认知库";
    }
  };

  const titleOf = (lr: LauncherRow): string => {
    if (lr.k === "app") return `跳转到「${lr.label}」`;
    if (lr.k === "cmd") return lr.label;
    return lr.row.label;
  };

  const subOf = (lr: LauncherRow): string => {
    if (lr.k === "app") return "板块";
    if (lr.k === "cmd") return "命令";
    const r = lr.row;
    if (r.g === "glossary") return r.content.slice(0, 120);
    return r.sub;
  };

  let lastGroup: string | null = null;
  const searching = query.trim().length > 0 && searchRows === null;

  return (
    <Modal
      title="启动器"
      open={open}
      onCancel={onClose}
      footer={
        <Text type="secondary" style={{ fontSize: 12 }}>
          ↑↓ 选择 · Enter 执行 · Esc 关闭 · Alt+Space 随时唤起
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
        placeholder="输入应用名 / 命令 / 文件名…"
        aria-label="启动器输入框"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onInputKeyDown}
      />
      <div style={{ marginTop: 8 }}>
        {searching && (
          <div style={{ padding: 28, textAlign: "center" }}>
            <Spin />
          </div>
        )}
        {!searching && rows.length === 0 && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<Text type="secondary">没有匹配的应用、命令或文件</Text>}
          />
        )}
        {rows.length > 0 && (
          <div role="listbox" aria-label="启动器结果">
            {rows.map((lr, i) => {
              const g = groupOf(lr);
              const header = g !== lastGroup ? ((lastGroup = g), true) : false;
              const isActive = i === active;
              return (
                <div key={`${lr.k}-${i}`}>
                  {header && (
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--ant-color-text-tertiary)",
                        padding: "8px 6px 2px",
                        textTransform: "uppercase",
                        letterSpacing: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      {lr.k === "app" ? (
                        <AppstoreOutlined aria-hidden />
                      ) : lr.k === "cmd" ? (
                        <ThunderboltOutlined aria-hidden />
                      ) : (
                        <SearchOutlined aria-hidden />
                      )}
                      {g}
                    </div>
                  )}
                  <div
                    ref={isActive ? activeRef : undefined}
                    role="option"
                    aria-selected={isActive}
                    tabIndex={-1}
                    onClick={() => activateRow(lr)}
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
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        strong={isActive}
                        style={{
                          fontSize: 13,
                          display: "block",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {titleOf(lr)}
                      </Text>
                      <Text
                        type="secondary"
                        style={{
                          fontSize: 11,
                          display: "block",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {subOf(lr)}
                      </Text>
                    </div>
                    {lr.k === "search" && "path" in lr.row && (
                      <Tooltip title="在资源管理器中显示">
                        <Button
                          size="small"
                          type="text"
                          icon={<FolderOpenOutlined />}
                          aria-label="在资源管理器中显示"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            const p = (lr.row as { path: string }).path;
                            void invoke("reveal_in_finder", { path: p }).catch(() => {});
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
