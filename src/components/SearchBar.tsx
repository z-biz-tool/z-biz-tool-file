import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Input, Segmented, List, Typography, theme, Button } from "antd";
import { SearchOutlined, FolderOutlined, FileOutlined, BuildOutlined } from "@ant-design/icons";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useFileStore, formatFileSize, type SearchResultItem } from "../stores/fileStore";
import { EmptyState, LoadingState, ErrorState } from "../_shared";
import { searchFiles, searchContent, getIndexStats, IndexStats } from "../services/indexService";
import { errorText } from "../utils/errorText";
import { App as AntdApp } from "antd";

const { Text } = Typography;

interface SearchBarProps {
  rootPath: string;
}

/// 高亮关键词
function highlightMatch(text: string, query: string): ReactNode {
  if (!query.trim()) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`(${escaped})`, "gi");
  const parts = text.split(regex);
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      return (
        <mark
          key={i}
          style={{
            // 原来写的是 var(--ant-colorPrimaryBg) / var(--ant-colorPrimary)（驼峰）——
            // antd 实际注入的是 kebab 形式，于是这两条声明整条失效、关键词高亮一直是空的，
            // 而且浏览器不报错。tests/cssVarContract.test.ts 现在会守住这类拼写。
            background: "var(--ant-color-primary-bg)",
            color: "var(--ant-color-primary)",
            padding: "0 2px",
            borderRadius: "var(--ant-border-radius-sm)",
          }}
        >
          {part}
        </mark>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

export default function SearchBar({ rootPath }: SearchBarProps) {
  const { message } = AntdApp.useApp();
  const { token } = theme.useToken();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"filename" | "content">("filename");
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  /** 搜索本身失败（IPC 挂了 / 后端报错）—— 必须与「没搜到结果」区分开 */
  const [searchError, setSearchError] = useState<string | null>(null);
  const [indexStats, setIndexStats] = useState<IndexStats | null>(null);
  const [isIndexing, setIsIndexing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestRef = useRef(0);

  const { setSelectedFile, setCurrentPath, indexEpoch } = useFileStore();

  const doSearch = async (searchQuery: string, searchMode: "filename" | "content") => {
    const request = ++requestRef.current;
    const isCurrent = () => request === requestRef.current;
    if (!searchQuery.trim() || !rootPath) {
      setResults([]);
      setHasSearched(false);
      setSearchError(null);
      return;
    }

    setLoading(true);
    setSearchError(null);
    setResults([]);
    setHasSearched(true);

    try {
      let res: SearchResultItem[];
      if (searchMode === "filename") {
        // 优先使用索引加速
        const indexResults = await searchFiles(searchQuery, 200);
        if (!isCurrent()) return;
        if (indexResults.length > 0) {
          res = indexResults.map((item) => ({
            name: item.name,
            path: item.path,
            is_dir: item.is_dir,
            size: item.size,
            matched_line: null,
          }));
        } else {
          // 索引为空时使用传统搜索
          res = await invoke("full_disk_search", {
            rootPath: rootPath,
            query: searchQuery,
            maxResults: 200,
          });
        }
      } else {
        // 使用索引进行内容搜索
        const contentResults = await searchContent(searchQuery, 100);
        res = contentResults.map((item) => ({
          name: item.path.split("/").pop() || "",
          path: item.path,
          is_dir: false,
          size: 0,
          matched_line: item.snippet,
        }));
      }
      if (isCurrent()) setResults(res);
    } catch (err) {
      if (!isCurrent()) return;
      // 原来这里只 console + setResults([]) —— IPC 挂了也会渲染成「未找到匹配文件」，
      // 等于把「搜索失败」说成「没有结果」，用户会以为文件真的不存在（契约四.3 / 六.1）。
      console.error("搜索失败:", err);
      setResults([]);
      setSearchError(errorText(err));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  // 加载索引统计
  useEffect(() => {
    const loadStats = async () => {
      try {
        const stats = await getIndexStats();
        setIndexStats(stats);
      } catch (error) {
        console.error("加载索引统计失败:", error);
      }
    };
    loadStats();
    // 列表对齐会悄悄改索引（删掉已不存在的、补上新的）；不跟着刷新的话，
    // 面板上那个「索引已就绪 N 个文件」会一直停在旧数字，比没修还容易误导
  }, [indexEpoch]);

  // 输入/范围变化时立即失效，不能等下一次防抖请求才丢弃旧结果。
  useLayoutEffect(() => {
    requestRef.current++;
    setResults([]);
    setSearchError(null);
    setLoading(false);
    setHasSearched(false);
    if (query.trim() && rootPath) {
      timerRef.current = setTimeout(() => {
        void doSearch(query, mode);
      }, 500);
    } else {
      setResults([]);
      setHasSearched(false);
      setSearchError(null);
    }
    return () => {
      requestRef.current++;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // indexEpoch 进来是为了：索引刚被自我修正，正在显示的结果就该重查一次，
    // 否则列表里还挂着已经不存在的路径
  }, [query, mode, rootPath, indexEpoch]);

  // 构建索引
  const buildIndex = async () => {
    setIsIndexing(true);
    try {
      await invoke("indexer_build", { rootPath: rootPath });
      const stats = await getIndexStats();
      setIndexStats(stats);
      message.success("索引构建完成");
    } catch (error) {
      console.error("构建索引失败:", error);
      message.error(`索引构建失败：${errorText(error)}`);
    } finally {
      setIsIndexing(false);
    }
  };

  const handleResultClick = (item: SearchResultItem) => {
    setSelectedFile({
      name: item.name,
      path: item.path,
      is_dir: item.is_dir,
      size: item.size,
      modified: 0,
    });
    if (item.is_dir) {
      setCurrentPath(item.path);
    }
  };

  const trimmedQuery = query.trim();

  return (
    <div style={{ padding: "10px 14px", borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 10 }}>
        <Input
          placeholder="全盘搜索文件名或内容..."
          value={query}
          onChange={(e) => {
            requestRef.current++;
            setQuery(e.target.value);
          }}
          prefix={<SearchOutlined style={{ color: "var(--ant-color-primary)", fontSize: 16 }} />}
          allowClear
          // 原来这里手写了一套 rgba(22,119,255,·) 的蓝底 + 蓝边 + 蓝阴影，
          // 还用 onFocus/onBlur 直接改 DOM style 绕过 antd 的焦点环 ——
          // 换主题不跟随、也不吃 antd 的无障碍焦点样式。全部交给 antd 自己。
          style={{ flex: 1, background: token.colorFillQuaternary }}
        />
        <Segmented
          options={[
            { label: "文件名", value: "filename" },
            { label: "内容", value: "content" },
          ]}
          value={mode}
          onChange={(v) => {
            requestRef.current++;
            setMode(v as "filename" | "content");
          }}
          size="small"
        />
      </div>

      {/* 索引状态显示 */}
      {indexStats && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 10px",
            fontSize: 12,
            color: "var(--ant-color-text-secondary)",
            background: token.colorFillQuaternary,
            borderRadius: token.borderRadius,
            marginTop: 6,
          }}
        >
          <BuildOutlined
            style={{
              color: isIndexing ? "var(--ant-color-warning)" : "var(--ant-color-success)",
              fontSize: 14,
            }}
          />
          <span>
            索引已就绪：<strong>{indexStats.total_files.toLocaleString()}</strong> 个文件
          </span>
          {!isIndexing && (
            <Button
              type="link"
              size="small"
              onClick={() => buildIndex()}
              // 这里原本写的是 color: brandGradient —— 把一个渐变字符串塞给 color
              // 是无效 CSS（color 只收颜色），实际一直被浏览器丢掉。
              // 现在直接给主题主色，链接按钮才有该有的颜色。
              style={{ padding: 0, height: "auto", color: "var(--ant-color-primary)", fontWeight: 500 }}
            >
              [重新构建]
            </Button>
          )}
          {isIndexing && <span style={{ color: "var(--ant-color-warning)", marginLeft: 4 }}>构建中...</span>}
        </div>
      )}

      {loading && <LoadingState tip="搜索中..." minHeight={120} />}

      {/* 搜索失败 ≠ 没有结果：给原因 + 重试，绝不能渲染成「未找到匹配文件」 */}
      {!loading && searchError && (
        <div role="alert">
          <ErrorState
            message={`搜索「${trimmedQuery}」失败：${searchError}`}
            onRetry={() => void doSearch(query, mode)}
          />
        </div>
      )}

      {!loading && !searchError && hasSearched && results.length === 0 && (
        <EmptyState
          title="未找到匹配文件"
          description={`没有找到包含「${trimmedQuery}」的结果`}
          icon={
            <SearchOutlined style={{ fontSize: 48, color: "var(--ant-color-text-tertiary)" }} />
          }
        />
      )}

      {!loading && !searchError && results.length > 0 && (
        <div className="search-results">
          <Text type="secondary" style={{ fontSize: 12, padding: "4px 0", display: "block" }}>
            找到 {results.length} 个结果
          </Text>
          <List
            size="small"
            dataSource={results}
            renderItem={(item) => (
              <List.Item
                // 原来只有 onClick + cursor:pointer —— 键盘用户根本走不到结果上（契约五.4）
                role="button"
                tabIndex={0}
                aria-label={`打开 ${item.name}`}
                onClick={() => handleResultClick(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleResultClick(item);
                  }
                }}
                style={{ cursor: "pointer", padding: "6px 8px" }}
              >
                <div style={{ width: "100%", overflow: "hidden" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {item.is_dir ? <FolderOutlined /> : <FileOutlined />}
                    <Text strong style={{ fontSize: 13 }}>
                      {highlightMatch(item.name, trimmedQuery)}
                    </Text>
                    {!item.is_dir && (
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {formatFileSize(item.size)}
                      </Text>
                    )}
                  </div>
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
                    {highlightMatch(item.path, trimmedQuery)}
                  </Text>
                  {item.matched_line && (
                    <Text
                      code
                      style={{
                        fontSize: 11,
                        display: "block",
                        marginTop: 2,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {highlightMatch(item.matched_line, trimmedQuery)}
                    </Text>
                  )}
                </div>
              </List.Item>
            )}
          />
        </div>
      )}
    </div>
  );
}
