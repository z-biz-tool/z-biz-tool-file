import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Input, Segmented, List, Typography, theme, Button } from "antd";
import { SearchOutlined, FolderOutlined, FileOutlined, BuildOutlined } from "@ant-design/icons";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useFileStore, formatFileSize, type SearchResultItem } from "../stores/fileStore";
import { EmptyState, ErrorState, LoadingState } from "../_shared";
import { searchFiles, searchContent, getIndexStats, IndexStats } from "../services/indexService";
import { App as AntdApp } from "antd";

const { Text } = Typography;

// 搜索框的淡蓝底（原来是一套紫色品牌渐变，跟全站主色 #1677ff 不是一路）
const searchBgGradient = "linear-gradient(135deg, rgba(22,119,255,0.06) 0%, rgba(64,150,255,0.06) 100%)";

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
            background: "var(--ant-colorPrimaryBg)",
            color: "var(--ant-colorPrimary)",
            padding: "0 2px",
            borderRadius: 2,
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
  const [searchError, setSearchError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const [indexStats, setIndexStats] = useState<IndexStats | null>(null);
  const [isIndexing, setIsIndexing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { setSelectedFile, setCurrentPath, indexEpoch } = useFileStore();

  const doSearch = async (searchQuery: string, searchMode: "filename" | "content") => {
    const request = ++requestRef.current;
    const isCurrent = () => request === requestRef.current;
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!searchQuery.trim() || !rootPath) return;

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
      setResults([]);
      setSearchError(String(err));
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
      message.error("索引构建失败");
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
          style={{ 
            flex: 1,
            background: searchBgGradient,
            borderRadius: 10,
            border: '1px solid rgba(22,119,255,0.1)',
            transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)'
          }}
          onFocus={(e) => {
            e.currentTarget.style.boxShadow = '0 2px 8px rgba(22,119,255,0.15)';
            e.currentTarget.style.border = '1px solid rgba(22,119,255,0.3)';
          }}
          onBlur={(e) => {
            e.currentTarget.style.boxShadow = 'none';
            e.currentTarget.style.border = '1px solid rgba(22,119,255,0.1)';
          }}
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
          style={{
            borderRadius: 8,
            overflow: 'hidden'
          }}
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
            background: "linear-gradient(90deg, rgba(22,119,255,0.05) 0%, rgba(64,150,255,0.05) 100%)",
            borderRadius: 8,
            marginTop: 6
          }}
        >
          <BuildOutlined
            style={{
              color: isIndexing ? "var(--ant-color-warning)" : "#52c41a",
              fontSize: 14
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

      {!loading && searchError !== null && (
        <div role="alert">
          <ErrorState message={`搜索失败：${searchError}`} onRetry={() => void doSearch(query, mode)} />
        </div>
      )}

      {!loading && searchError === null && hasSearched && results.length === 0 && (
        <EmptyState
          title="未找到匹配文件"
          description={`没有找到包含「${trimmedQuery}」的结果`}
          icon={
            <SearchOutlined style={{ fontSize: 48, color: "var(--ant-color-text-tertiary)" }} />
          }
        />
      )}

      {!loading && results.length > 0 && (
        <div className="search-results">
          <Text type="secondary" style={{ fontSize: 12, padding: "4px 0", display: "block" }}>
            找到 {results.length} 个结果
          </Text>
          <List
            size="small"
            dataSource={results}
            renderItem={(item) => (
              <List.Item
                onClick={() => handleResultClick(item)}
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
