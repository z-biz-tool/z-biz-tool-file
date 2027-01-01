import { useState, useEffect, useCallback, lazy, Suspense, type CSSProperties } from "react";
import { Empty, Tooltip, Button, Modal, Spin, App as AntdApp } from "antd";
import {
  CopyOutlined,
  EditOutlined,
  SwapOutlined,
  EyeOutlined,
  CodeOutlined,
  CloseOutlined,
  RobotOutlined,
  CameraOutlined,
} from "@ant-design/icons";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { getFileType, formatFileSize, formatTime, type FileEntry } from "../stores/fileStore";
import { LoadingState, ErrorState, EmptyState } from "../_shared";
import { useShortcutHint } from "../_shared/ShortcutHints";
import { buildExifItems, hasDisplayableExif, type ExifInfo } from "../utils/exifItems";

/**
 * 2026-11-06 性能优化：11 个阅读器全部走 lazy。
 *
 * 每个阅读器只对应一种文件类型（图片/视频/音频/md/csv/json/yaml/epub/pdf/office），
 * 而用户一次只会打开一种。它们静态 import 在这里，等于**每一种文件类型的
 * 代码都要在启动时下载 + 解析 + JIT 一遍** —— 哪怕这次只打算看图片。
 *
 * 逐文件 sourcemap 归因时，ImageEditor（19KB）、EpubReader（10KB）、
 * MarkdownPreview 等都在首屏包的前列。
 *
 * 注意 `body` 的赋值是「互斥的 switch 分支」—— 同一时刻只有一个会渲染，
 * 所以 lazy 的加载只会在真正要看那种文件时才发生。
 */
const EpubReader = lazy(() => import("./EpubReader"));
const PdfViewer = lazy(() => import("./PdfViewer"));
const OfficePreview = lazy(() => import("./OfficePreview"));
const AudioPlayer = lazy(() => import("./AudioPlayer"));
const VideoPlayer = lazy(() => import("./VideoPlayer"));
const ImageEditor = lazy(() => import("./ImageEditor"));
const MarkdownPreview = lazy(() => import("./MarkdownPreview"));
const CsvPreview = lazy(() => import("./CsvPreview"));
const JsonPreview = lazy(() => import("./JsonPreview"));
const YamlPreview = lazy(() => import("./YamlPreview"));
const TextConverter = lazy(() => import("./TextConverter"));

interface FileContentPreviewProps {
  file: FileEntry;
  /**
   * 是否渲染内置"基本信息 tab 头"（带"复制源码 / 转换"按钮等）。
   * - true (默认)：渲染带按钮的顶栏
   * - false：只渲染内容，外部容器自己加按钮
   */
  showTopbar?: boolean;
  /** Markdown 切换"预览/源码"按钮组（只对 md 文件生效） */
  enableMdToggle?: boolean;
  onCollapse?: () => void;
  /** 外部控制的图片编辑状态（用于把"编辑"按钮挪到 tab 栏） */
  editingImage?: boolean;
  onEditImage?: () => void;
  onExitEditImage?: () => void;
}

interface ReadResult {
  is_binary: boolean;
  content: string;
}

/** 大文本分片（>10MB 不再整份读进内存；按字节偏移逐片拉） */
interface TextChunk {
  content: string;
  offset: number;
  next_offset: number;
  total: number;
  eof: boolean;
  is_binary: boolean;
}

const BIG_TEXT_CHUNK_BYTES = 256 * 1024;

interface FileInfo {
  path: string;
  size: number;
  modified: number;
  is_dir: boolean;
}

/**
 * 文件内容预览的统一入口：按 fileType 分发到对应的专用组件。
 * 原来散落在 PreviewPane.tsx 里的"按类型分支"逻辑全部抽到这里。
 */
export default function FileContentPreview({
  file,
  showTopbar = true,
  enableMdToggle = false,
  onCollapse,
  editingImage: editingImageProp,
  onEditImage,
  onExitEditImage,
}: FileContentPreviewProps) {
  const hint = useShortcutHint();
  const { message: antdMessage } = AntdApp.useApp();
  const fileType = getFileType(file.name);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [textContent, setTextContent] = useState("");
  const [fileInfo, setFileInfo] = useState<FileInfo | null>(null);
  // 大文本分片（>10MB 自动进入）：bigNext 是下一片的 offset，bigTotal 是文件总字节
  const [bigNext, setBigNext] = useState<number | null>(null);
  const [bigTotal, setBigTotal] = useState(0);
  const [bigLoading, setBigLoading] = useState(false);
  // 内部状态兜底：外部没传 editingImage 时用本地 state
  const [editingImageLocal, setEditingImageLocal] = useState(false);
  const editingImage = editingImageProp ?? editingImageLocal;
  const setEditingImage = (v: boolean) => {
    if (editingImageProp !== undefined) {
      if (v) onEditImage?.();
      else onExitEditImage?.();
    } else {
      setEditingImageLocal(v);
    }
  };
  const [showConverter, setShowConverter] = useState(false);
  const [mdPreviewMode, setMdPreviewMode] = useState(true);
  const [mdCopied, setMdCopied] = useState(false);
  // AI 摘要
  const [aiSummaryOpen, setAiSummaryOpen] = useState(false);
  const [aiSummary, setAiSummary] = useState("");
  const [aiSummaryLoading, setAiSummaryLoading] = useState(false);
  const [aiSummaryElapsed, setAiSummaryElapsed] = useState(0);
  // EXIF
  const [exif, setExif] = useState<ExifInfo | null>(null);

  // 加载文本内容 + 文件信息
  useEffect(() => {
    setError("");
    setTextContent("");
    setFileInfo(null);
    setExif(null);
    setBigNext(null);
    setBigTotal(0);
    setBigLoading(false);
    if (file.is_dir) {
      setLoading(false);
      return;
    }

    // 文件元信息：拿不到就少显示一行，不挡预览，但要在控制台留痕
    invoke<FileInfo>("get_file_info", { path: file.path })
      .then((info) => setFileInfo(info))
      .catch((e) => {
        console.warn("[preview] 读取文件信息失败:", e);
        setFileInfo(null);
      });

    if (fileType === "text" || fileType === "markdown") {
      setLoading(true);
      let cancelled = false;
      invoke<ReadResult>("read_file_content", { path: file.path })
        .then((r) => {
          if (cancelled) return;
          if (r.is_binary) {
            setError(r.content);
          } else {
            setTextContent(r.content);
          }
        })
        .catch(async (err) => {
          if (cancelled) return;
          const msg = String(err);
          if (!msg.includes("过大")) {
            setError("读取文件失败: " + msg);
            return;
          }
          // 大文本：整份读失败后自动改走分片模式（第一片 256KB + 「加载更多」）
          setBigLoading(true);
          try {
            const c = await invoke<TextChunk>("read_text_chunk", {
              path: file.path,
              offset: 0,
              limit: BIG_TEXT_CHUNK_BYTES,
            });
            if (cancelled) return;
            if (c.is_binary) {
              setError(c.content);
            } else {
              setTextContent(c.content);
              setBigNext(c.eof ? null : c.next_offset);
              setBigTotal(c.total);
            }
          } catch (e2) {
            if (!cancelled) setError("读取大文件失败: " + String(e2));
          } finally {
            if (!cancelled) setBigLoading(false);
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [file.path, file.is_dir, fileType]);

  /** 大文本「加载更多」：再拉一片接在末尾 */
  const loadMoreBigText = useCallback(async () => {
    if (bigNext == null || bigLoading) return;
    setBigLoading(true);
    try {
      const c = await invoke<TextChunk>("read_text_chunk", {
        path: file.path,
        offset: bigNext,
        limit: BIG_TEXT_CHUNK_BYTES,
      });
      setTextContent((prev) => prev + c.content);
      setBigNext(c.eof ? null : c.next_offset);
    } catch (e) {
      antdMessage.error("读取下一片失败: " + String(e));
    } finally {
      setBigLoading(false);
    }
  }, [bigNext, bigLoading, file.path, antdMessage]);

  // EXIF 只能在 effect 里拉：放在 render 里每次重渲染都会再 invoke 一次（setExif 触发重渲染 → 死循环）
  useEffect(() => {
    if (file.is_dir || fileType !== "image") return;
    let alive = true;
    invoke<ExifInfo | null>("read_exif", { path: file.path })
      .then((info) => {
        if (alive) setExif(info);
      })
      .catch((e) => {
        // 很多格式本来就没有 EXIF，读不到不算错误，但要能查
        console.warn("[preview] 读取 EXIF 失败:", e);
        if (alive) setExif(null);
      });
    return () => {
      alive = false;
    };
  }, [file.path, file.is_dir, fileType]);

  const handleMdCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(textContent);
      setMdCopied(true);
      setTimeout(() => setMdCopied(false), 2000);
    } catch {
      /* clipboard 偶发被拒；可从源码模式手动复制 */
    }
  }, [textContent]);

  const handleAiSummary = useCallback(async () => {
    if (file.is_dir) {
      antdMessage.warning("目录不支持 AI 摘要");
      return;
    }
    setAiSummaryOpen(true);
    setAiSummary("");
    setAiSummaryLoading(true);
    setAiSummaryElapsed(0);
    try {
      const result = await invoke<{ summary: string; elapsed_ms: number }>(
        "ai_summarize_file",
        { path: file.path, customPrompt: null },
      );
      setAiSummary(result.summary);
      setAiSummaryElapsed(result.elapsed_ms);
    } catch (err) {
      setAiSummary(`❌ 摘要失败：${err}\n\n提示：到 设置 → AI/LLM 配置 填入 API Key。`);
    } finally {
      setAiSummaryLoading(false);
    }
  }, [file.path, file.is_dir, antdMessage]);

  // ——— 渲染分支 ———
  let body: React.ReactNode;

  if (loading) {
    body = <LoadingState tip="加载文件中..." minHeight={300} />;
  } else if (error) {
    body = <ErrorState message={error} onRetry={() => window.location.reload()} />;
  } else if (file.is_dir) {
    body = (
      <Empty
        description="文件夹不支持内容预览"
        style={{ marginTop: 60 }}
      />
    );
  } else {
    switch (fileType) {
      case "image": {
        // EXIF 在 effect 里异步加载（仅 JPEG/TIFF 有意义，HEIC/WebP 等可能没数据）
        // 在图片下方显示 EXIF 信息
        // 判空统一走 hasDisplayableExif：它在 utils 里用 Number.isFinite，
        // 能挡住后端返回的 null（原来是 `!== undefined`，null 会漏过去）
        const showExif = hasDisplayableExif(exif);
        const exifInfo: ExifInfo | null = showExif ? exif : null;
        // 图片渲染：自然尺寸 + 容器 overflow:auto，超出时出滚动条（不再用 objectFit 缩到看不见）
        const renderImage = (extraStyle?: CSSProperties) => (
          <div
            style={{
              position: "relative",
              background: "#000",
              overflow: "auto",
              ...extraStyle,
            }}
          >
            <img
              src={convertFileSrc(file.path)}
              alt={file.name}
              style={{
                display: "block",
                maxWidth: "100%",
                // 高度不限制，按原始尺寸显示；超出容器时由父 div 滚动
              }}
            />
          </div>
        );
        if (editingImage) {
          body = (
            <ImageEditor
              filePath={file.path}
              onBack={() => setEditingImage(false)}
            />
          );
        } else if (exifInfo) {
          body = (
            <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
              <div style={{ flex: 1, minHeight: 0 }}>
                {renderImage({ height: "100%" })}
              </div>
              <ExifPanel exif={exifInfo} />
            </div>
          );
        } else {
          body = renderImage({ height: "100%" });
        }
        break;
      }
      case "video":
        body = <VideoPlayer filePath={file.path} fileName={file.name} />;
        break;
      case "audio":
        body = <AudioPlayer filePath={file.path} fileName={file.name} />;
        break;
      case "markdown":
        body = (
          <div style={{ position: "relative", height: "100%" }}>
            {mdPreviewMode ? (
              <MarkdownPreview content={textContent} showCopyButton={false} />
            ) : (
              <pre className="preview-text">{textContent}</pre>
            )}
            <Button
              icon={<SwapOutlined />}
              onClick={() => setShowConverter(true)}
              style={{ position: "absolute", top: 12, right: 12 }}
              size="small"
            >
              转换
            </Button>
          </div>
        );
        break;
      case "text": {
        const ext = file.name.split(".").pop()?.toLowerCase() || "";
        const isStructured = ["csv", "json", "yaml", "yml", "toml", "ini", "conf", "env"].includes(ext);
        if (isStructured) {
          if (ext === "csv") {
            body = <CsvPreview content={textContent} fileName={file.name} />;
          } else if (ext === "json") {
            body = <JsonPreview content={textContent} fileName={file.name} />;
          } else {
            const fmt = (["yaml", "yml"].includes(ext)
              ? "yaml"
              : ext === "toml"
              ? "toml"
              : ext === "env"
              ? "env"
              : "ini") as "yaml" | "toml" | "env" | "ini";
            body = <YamlPreview content={textContent} fileName={file.name} format={fmt} />;
          }
        } else {
          body = (
            <div style={{ position: "relative", height: "100%", overflow: "auto" }}>
              <pre className="preview-text">{textContent}</pre>
              {bigNext != null && (
                <div style={{ textAlign: "center", padding: "12px 0 24px" }}>
                  <Button onClick={() => void loadMoreBigText()} loading={bigLoading}>
                    {`加载更多（已读 ${(bigNext / 1024).toFixed(0)}KB / ${(bigTotal / 1024 / 1024).toFixed(1)}MB）`}
                  </Button>
                </div>
              )}
              {bigNext == null && bigTotal > 0 && bigTotal > BIG_TEXT_CHUNK_BYTES && (
                <div style={{ textAlign: "center", padding: "8px 0 16px", color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
                  已读完全部 {(bigTotal / 1024 / 1024).toFixed(1)}MB
                </div>
              )}
              <Button
                icon={<SwapOutlined />}
                onClick={() => setShowConverter(true)}
                style={{ position: "absolute", top: 12, right: 12 }}
              >
                转换格式
              </Button>
            </div>
          );
        }
        break;
      }
      case "epub":
      case "mobi":
        body = <EpubReader filePath={file.path} fileName={file.name} />;
        break;
      case "pdf":
        body = <PdfViewer filePath={file.path} fileName={file.name} />;
        break;
      case "doc":
        body = (
          <OfficePreview filePath={file.path} fileName={file.name} />
        );
        break;
      default:
        body = (
          <EmptyState
            title="暂不支持预览"
            description={`文件类型 "${fileType}" 暂无专用预览`}
          />
        );
    }
  }

  // ——— 顶栏（可选） ———
  const topbar = !showTopbar ? null : (
    <div
      style={{
        padding: "8px 12px",
        borderBottom: "1px solid var(--ant-color-border-secondary)",
        background: "var(--ant-color-bg-container)",
        fontSize: 12,
        color: "var(--ant-color-text-secondary)",
        display: "flex",
        gap: 16,
        flexWrap: "wrap",
        alignItems: "center",
      }}
    >
      <span style={{ color: "var(--ant-color-text)", fontSize: 13, fontWeight: 600 }}>
        {file.name}
      </span>
      {fileInfo && (
        <>
          <span>大小: {formatFileSize(fileInfo.size)}</span>
          <span>修改: {formatTime(fileInfo.modified)}</span>
        </>
      )}
      <div style={{ flex: 1 }} />
      {fileType === "image" && !editingImage && (
        <Tooltip title="编辑图片（裁剪/旋转/滤镜，导出走 save_image_data）">
          <Button
            size="small"
            type="text"
            icon={<EditOutlined />}
            onClick={() => setEditingImage(true)}
            aria-label="编辑图片"
          >
            编辑图片
          </Button>
        </Tooltip>
      )}
      {onCollapse && (
        <Tooltip title={`收起预览${hint("显示/隐藏预览区")}`}>
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            onClick={onCollapse}
            aria-label="收起预览面板"
          />
        </Tooltip>
      )}
      {fileType === "markdown" && enableMdToggle && (
        <Button
          size="small"
          type={mdPreviewMode ? "primary" : "text"}
          icon={mdPreviewMode ? <EyeOutlined /> : <CodeOutlined />}
          onClick={() => setMdPreviewMode(!mdPreviewMode)}
        >
          {mdPreviewMode ? "预览" : "源码"}
        </Button>
      )}
      {fileType === "markdown" && (
        <Tooltip title={mdCopied ? "已复制" : "复制源码"}>
          <Button
            size="small"
            type={mdCopied ? "primary" : "text"}
            icon={<CopyOutlined />}
            onClick={handleMdCopy}
            aria-label="复制 Markdown 源码"
          />
        </Tooltip>
      )}
      {/* AI 摘要（仅非目录文件） */}
      {!file.is_dir && (
        <Tooltip title="AI 摘要（用 LLM 设置里的模型）">
          <Button
            size="small"
            type="text"
            icon={<RobotOutlined />}
            onClick={handleAiSummary}
            aria-label="AI 摘要"
          />
        </Tooltip>
      )}
    </div>
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      {topbar}
      <div style={{ flex: 1, overflow: "auto", background: "var(--ant-color-bg-layout)" }}>
        {/* 阅读器都是 lazy 的，加载期间给个骨架 —— 不然会是一片空白，
            用户会以为程序卡死了 */}
        <Suspense fallback={<LoadingState tip="加载预览中..." minHeight={300} />}>
          {body}
        </Suspense>
      </div>
      {/* 文本转换器是弹窗形态（open 语义），但它被无条件渲染 ——
          lazy 组件在首帧就会发起 import，等于又把它拖回首屏。
          所以这里只在 showConverter 为真时才挂载。 */}
      {showConverter && (
        <Suspense fallback={null}>
          <TextConverter
            open={showConverter}
            filePath={file.path}
            fileName={file.name}
            content={textContent}
            onClose={() => setShowConverter(false)}
          />
        </Suspense>
      )}
      <Modal
        open={aiSummaryOpen}
        onCancel={() => setAiSummaryOpen(false)}
        footer={null}
        width={600}
        title={
          <span>
            <RobotOutlined style={{ marginRight: 8 }} />
            AI 摘要 — {file.name}
          </span>
        }
      >
        {aiSummaryLoading ? (
          <div style={{ padding: "40px 0", textAlign: "center" }}>
            <Spin tip="正在调用 LLM..." />
          </div>
        ) : (
          <>
            <div
              style={{
                whiteSpace: "pre-wrap",
                lineHeight: 1.8,
                fontSize: 14,
                padding: "8px 0",
              }}
            >
              {aiSummary}
            </div>
            {aiSummaryElapsed > 0 && (
              <div
                style={{
                  marginTop: 12,
                  fontSize: 11,
                  color: "var(--ant-color-text-tertiary)",
                  textAlign: "right",
                }}
              >
                耗时 {(aiSummaryElapsed / 1000).toFixed(1)}s
              </div>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}

/**
 * EXIF 面板。取值与判空逻辑在 utils/exifItems（纯函数，可被单测覆盖），
 * 这里只负责渲染。
 */
function ExifPanel({ exif }: { exif: ExifInfo }) {
  const items = buildExifItems(exif);
  if (items.length === 0) return null;
  return (
    <div
      style={{
        background: "var(--ant-color-bg-container)",
        borderTop: "1px solid var(--ant-color-border-secondary)",
        padding: "8px 12px",
        fontSize: 12,
        maxHeight: 160,
        overflow: "auto",
        flexShrink: 0,
      }}
    >
      <div style={{ marginBottom: 4, color: "var(--ant-color-text-tertiary)", fontSize: 11 }}>
        <CameraOutlined style={{ marginRight: 4 }} />EXIF 元数据
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px" }}>
        {items.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <span style={{ color: "var(--ant-color-text-tertiary)" }}>{k}</span>
            <span style={{ fontFamily: "ui-monospace, monospace" }}>{v}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
