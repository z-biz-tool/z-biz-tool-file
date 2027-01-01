/**
 * OCR 文字识别（对标 Umi-OCR 的四件套）：图片 / PDF 逐页 / 截屏取字 / 去水印。
 *
 * 默认引擎是内嵌的离线 PP-OCRv6（oar-ocr，进程内推理，模型首次用时从
 * ModelScope 拉到 ~/.oar，之后完全离线），不再依赖系统 tesseract。
 * 后端命令：ocr_image（返回逐框坐标）/ ocr_pdf（文字层优先，扫描件逐页识别）/
 * ocr_screenshot（抓主屏即识）/ ocr_undress_watermark（按排除框过滤）。
 */
import { errorText } from "../utils/errorText";
import { useState, useEffect, useMemo, useRef } from "react";
import {
  Modal,
  Button,
  Space,
  Select,
  Input,
  Typography,
  Card,
  Row,
  Col,
  Statistic,
  Alert,
  Spin,
  Progress,
  Tabs,
  App as AntdApp,
} from "antd";
import {
  FileSearchOutlined,
  CopyOutlined,
  DownloadOutlined,
  ReloadOutlined,
  ScanOutlined,
  GlobalOutlined,
  FilePdfOutlined,
  CameraOutlined,
  ClearOutlined,
  QrcodeOutlined,
} from "@ant-design/icons";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

const { Text } = Typography;

interface OcrLanguage {
  code: string;
  name: string;
}

export interface OcrBox {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface OcrResult {
  text: string;
  confidence: number;
  language: string;
  duration_ms: number;
  boxes?: OcrBox[];
}

interface OcrPdfResult {
  text: string;
  confidence: number;
  pages: { page: number; text: string; confidence: number }[];
  source: string;
  duration_ms: number;
}

interface OcrScreenshotResult {
  text: string;
  confidence: number;
  width: number;
  height: number;
  duration_ms: number;
}

interface OcrExcludeResult {
  text: string;
  kept: number;
  dropped: number;
  duration_ms: number;
}

export interface QrCodeHit {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface OcrToolProps {
  open: boolean;
  onClose: () => void;
  initialPath?: string | null;
}

type TabKey = "image" | "pdf" | "screenshot" | "watermark";

const IMAGE_EXTS = ["png", "jpg", "jpeg", "bmp", "tiff", "tif", "webp", "gif"];

function confColor(c: number): string {
  return c >= 80 ? "#52c41a" : c >= 50 ? "#faad14" : "#ff4d4f";
}

/** 识别结果卡片（复制 / 导出 / 统计 / 可编辑文本），图片与截屏两个 tab 共用。 */
function ResultCard({
  text,
  setText,
  confidence,
  duration,
  onCopy,
  onExport,
  onClear,
}: {
  text: string;
  setText: (v: string) => void;
  confidence: number;
  duration: number;
  onCopy: () => void;
  onExport: () => void;
  onClear: () => void;
}) {
  return (
    <Card
      size="small"
      title="识别结果"
      extra={
        <Space>
          <Button size="small" icon={<CopyOutlined />} onClick={onCopy} disabled={!text}>
            复制
          </Button>
          <Button size="small" icon={<DownloadOutlined />} onClick={onExport} disabled={!text}>
            导出 .txt
          </Button>
          <Button size="small" icon={<ClearOutlined />} onClick={onClear}>
            清空
          </Button>
        </Space>
      }
    >
      <Row gutter={16} style={{ marginBottom: 12 }}>
        <Col span={8}>
          <Statistic
            title="置信度"
            value={confidence}
            suffix="%"
            precision={1}
            valueStyle={{ color: confColor(confidence) }}
          />
          <Progress
            percent={Math.min(100, confidence)}
            strokeColor={confColor(confidence)}
            showInfo={false}
          />
        </Col>
        <Col span={8}>
          <Statistic title="耗时" value={duration} suffix="ms" />
        </Col>
        <Col span={8}>
          <Statistic title="字符数" value={text.length} />
        </Col>
      </Row>
      <Input.TextArea
        value={text}
        onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setText(e.target.value)}
        autoSize={{ minRows: 8, maxRows: 20 }}
        style={{ fontFamily: "monospace", fontSize: 13 }}
        placeholder="识别结果将显示在这里..."
      />
    </Card>
  );
}

export default function OcrTool({ open, onClose, initialPath }: OcrToolProps) {
  const { message } = AntdApp.useApp();
  const [tab, setTab] = useState<TabKey>("image");
  const [languages, setLanguages] = useState<OcrLanguage[]>([]);
  const [selectedLang, setSelectedLang] = useState("auto");
  const [engineNote, setEngineNote] = useState<string>("");

  // 图片 tab
  const [imagePath, setImagePath] = useState<string | null>(initialPath || null);
  const [text, setText] = useState("");
  const [confidence, setConfidence] = useState(0);
  const [duration, setDuration] = useState(0);
  const [running, setRunning] = useState(false);
  const [boxes, setBoxes] = useState<OcrBox[]>([]);
  const [showBoxes, setShowBoxes] = useState(true);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  // 二维码识别（纯 Rust 离线解码，与文字识别互相独立）
  const [qrRunning, setQrRunning] = useState(false);
  const [qrCodes, setQrCodes] = useState<QrCodeHit[]>([]);

  // PDF tab
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [pdfPage, setPdfPage] = useState<number>(0);
  const [pdfRunning, setPdfRunning] = useState(false);
  const [pdfResult, setPdfResult] = useState<OcrPdfResult | null>(null);

  // 截屏取字 tab
  const [shotRunning, setShotRunning] = useState(false);
  const [shotText, setShotText] = useState("");
  const [shotConf, setShotConf] = useState(0);
  const [shotMs, setShotMs] = useState(0);

  // 去水印 tab
  const [wmPath, setWmPath] = useState<string | null>(null);
  const [wmRunning, setWmRunning] = useState(false);
  const [wmBoxes, setWmBoxes] = useState<OcrBox[]>([]);
  const [wmDims, setWmDims] = useState<{ w: number; h: number } | null>(null);
  const [wmExcluded, setWmExcluded] = useState<Set<number>>(new Set());
  const [wmResult, setWmResult] = useState<OcrExcludeResult | null>(null);
  const wmImgRef = useRef<HTMLImageElement>(null);

  const initialIsPdf = useMemo(
    () => !!initialPath && /\.pdf$/i.test(initialPath),
    [initialPath],
  );

  useEffect(() => {
    if (!open) return;
    invoke<OcrLanguage[]>("list_ocr_languages")
      .then(setLanguages)
      .catch((e) => {
        message.warning(`读取语言列表失败: ${errorText(e)}`);
      });
    invoke<{ engine: string; model_cached: boolean; tesseract: boolean; model_dir: string }>(
      "ocr_engine_status",
    )
      .then((st) => {
        setEngineNote(
          st.model_cached
            ? `离线引擎 ${st.engine} 已就绪`
            : `离线引擎 ${st.engine} 首次识别时会下载约 30MB 模型到 ${st.model_dir}`,
        );
      })
      .catch(() => setEngineNote(""));
    if (initialPath) {
      if (initialIsPdf) {
        setTab("pdf");
        setPdfPath(initialPath);
      } else {
        setImagePath(initialPath);
        setWmPath(initialPath);
      }
    }
  }, [open, initialPath, initialIsPdf, message]);

  // 换图清掉上一张的结果和叠加框
  useEffect(() => {
    setBoxes([]);
    setText("");
    setConfidence(0);
    setImgDims(null);
    setQrCodes([]);
  }, [imagePath]);

  useEffect(() => {
    setWmBoxes([]);
    setWmExcluded(new Set());
    setWmResult(null);
    setWmDims(null);
  }, [wmPath]);

  const pickImage = async (target: "image" | "wm") => {
    try {
      const sel = await openDialog({
        multiple: false,
        filters: [{ name: "图片", extensions: IMAGE_EXTS }],
      });
      if (sel && typeof sel === "string") {
        if (target === "image") setImagePath(sel);
        else setWmPath(sel);
      }
    } catch (e) {
      message.error(`选择失败：${errorText(e)}`);
    }
  };

  const pickPdf = async () => {
    try {
      const sel = await openDialog({
        multiple: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (sel && typeof sel === "string") {
        setPdfPath(sel);
        setPdfResult(null);
      }
    } catch (e) {
      message.error(`选择失败：${errorText(e)}`);
    }
  };

  const doImageOcr = async () => {
    if (!imagePath) {
      message.warning("请选择图片");
      return;
    }
    setRunning(true);
    setText("");
    try {
      const result = await invoke<OcrResult>("ocr_image", {
        path: imagePath,
        language: selectedLang,
      });
      setText(result.text);
      setConfidence(result.confidence);
      setDuration(result.duration_ms);
      setBoxes(result.boxes ?? []);
      message.success(`识别完成，耗时 ${result.duration_ms}ms`);
    } catch (e) {
      message.error(`OCR 失败：${errorText(e)}`);
    } finally {
      setRunning(false);
    }
  };

  const doQrScan = async () => {
    if (!imagePath) {
      message.warning("请选择图片");
      return;
    }
    setQrRunning(true);
    try {
      const found = await invoke<QrCodeHit[]>("ocr_qr_codes", { path: imagePath });
      setQrCodes(found);
      if (found.length > 0) {
        message.success(`识别到 ${found.length} 个二维码`);
      } else {
        message.info("图片里没有识别到二维码");
      }
    } catch (e) {
      message.error(`二维码识别失败：${errorText(e)}`);
    } finally {
      setQrRunning(false);
    }
  };

  const doPdfOcr = async () => {
    if (!pdfPath) {
      message.warning("请选择 PDF");
      return;
    }
    setPdfRunning(true);
    setPdfResult(null);
    try {
      const result = await invoke<OcrPdfResult>("ocr_pdf", {
        path: pdfPath,
        language: selectedLang,
        page: pdfPage,
      });
      setPdfResult(result);
      message.success(
        `PDF 识别完成（${result.pages.length} 页，${result.source === "text-layer" ? "直接读文字层" : "逐页 OCR"}，${result.duration_ms}ms）`,
      );
    } catch (e) {
      message.error(`PDF OCR 失败：${errorText(e)}`);
    } finally {
      setPdfRunning(false);
    }
  };

  const doShotOcr = async () => {
    setShotRunning(true);
    try {
      const result = await invoke<OcrScreenshotResult>("ocr_screenshot");
      setShotText(result.text);
      setShotConf(result.confidence);
      setShotMs(result.duration_ms);
      message.success(`截屏识别完成（${result.width}×${result.height}，${result.duration_ms}ms）`);
    } catch (e) {
      message.error(`截屏取字失败：${errorText(e)}`);
    } finally {
      setShotRunning(false);
    }
  };

  const doWmDetect = async () => {
    if (!wmPath) {
      message.warning("请选择图片");
      return;
    }
    setWmRunning(true);
    setWmResult(null);
    try {
      const result = await invoke<OcrResult>("ocr_image", {
        path: wmPath,
        language: selectedLang,
      });
      setWmBoxes(result.boxes ?? []);
      setWmExcluded(new Set());
      message.success(`已识别 ${result.boxes?.length ?? 0} 个文本块，点击要剔除的水印文字`);
    } catch (e) {
      message.error(`识别失败：${errorText(e)}`);
    } finally {
      setWmRunning(false);
    }
  };

  const doWmApply = async () => {
    if (!wmPath || wmBoxes.length === 0) return;
    setWmRunning(true);
    try {
      const excludes = [...wmExcluded]
        .map((i) => wmBoxes[i])
        .filter(Boolean)
        .map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
      const result = await invoke<OcrExcludeResult>("ocr_undress_watermark", {
        path: wmPath,
        language: selectedLang,
        excludes,
      });
      setWmResult(result);
      message.success(`已剔除 ${result.dropped} 块，保留 ${result.kept} 块`);
    } catch (e) {
      message.error(`去水印失败：${errorText(e)}`);
    } finally {
      setWmRunning(false);
    }
  };

  const copyText = (value: string) => {
    navigator.clipboard.writeText(value).then(
      () => message.success("已复制"),
      () => message.error("复制失败"),
    );
  };

  const exportText = (value: string, stemSource: string | null) => {
    if (!value) {
      message.warning("暂无内容");
      return;
    }
    const stem = stemSource?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") || "ocr";
    const blob = new Blob([value], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${stem}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const langSelect = (
    <Select
      style={{ width: "100%" }}
      value={selectedLang}
      onChange={setSelectedLang}
      aria-label="识别语言"
      options={[
        ...languages.map((l) => ({ value: l.code, label: l.name })),
        { value: "chi_sim", label: "简体中文（需 tesseract）" },
        { value: "eng", label: "英语（需 tesseract）" },
      ]}
    />
  );

  const imagePreview = imagePath ? (
    <div
      style={{
        position: "relative",
        display: "inline-block",
        maxWidth: "100%",
        border: "1px solid var(--ant-color-border-secondary, rgba(0,0,0,0.08))",
        borderRadius: 6,
        overflow: "hidden",
        background: "var(--ant-color-fill-tertiary)",
      }}
    >
      <img
        ref={imgRef}
        src={convertFileSrc(imagePath)}
        alt="待识别图片"
        style={{ display: "block", maxWidth: "100%", maxHeight: 320 }}
        onLoad={(e) => {
          const el = e.currentTarget;
          setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
        }}
      />
      {showBoxes && imgDims && boxes.length > 0 && (
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          {boxes.map((b, i) => (
            <div
              key={i}
              title={`${b.text}（${b.confidence.toFixed(0)}%）`}
              style={{
                position: "absolute",
                left: `${(b.x / imgDims.w) * 100}%`,
                top: `${(b.y / imgDims.h) * 100}%`,
                width: `${(b.w / imgDims.w) * 100}%`,
                height: `${(b.h / imgDims.h) * 100}%`,
                border: `1.5px solid ${confColor(b.confidence)}`,
                background: "rgba(47,136,255,0.08)",
                borderRadius: 2,
              }}
            />
          ))}
        </div>
      )}
    </div>
  ) : null;

  return (
    <Modal
      title={
        <Space>
          <ScanOutlined style={{ color: "#13c2c2" }} />
          <span>OCR 文字识别</span>
          {engineNote && (
            <Text type="secondary" style={{ fontWeight: 400, fontSize: 12 }}>
              {engineNote}
            </Text>
          )}
        </Space>
      }
      open={open}
      onCancel={onClose}
      width={920}
      footer={null}
      destroyOnHidden
    >
      <Tabs
        activeKey={tab}
        onChange={(k) => setTab(k as TabKey)}
        items={[
          {
            key: "image",
            label: (
              <span>
                <ScanOutlined /> 图片识别
              </span>
            ),
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={12}>
                <Row gutter={12}>
                  <Col span={16}>
                    <Text>选择图片</Text>
                    <Space.Compact style={{ width: "100%", marginTop: 4 }}>
                      <Input value={imagePath || ""} readOnly placeholder="选择要识别的图片..." />
                      <Button onClick={() => pickImage("image")} icon={<FileSearchOutlined />}>
                        选择
                      </Button>
                    </Space.Compact>
                  </Col>
                  <Col span={8}>
                    <Text>
                      <GlobalOutlined /> 识别语言
                    </Text>
                    <div style={{ marginTop: 4 }}>{langSelect}</div>
                  </Col>
                </Row>
                <Space>
                  <Button
                    type="primary"
                    size="large"
                    icon={<ScanOutlined />}
                    onClick={doImageOcr}
                    loading={running}
                    disabled={!imagePath}
                  >
                    开始识别
                  </Button>
                  <Button
                    size="large"
                    icon={<QrcodeOutlined />}
                    onClick={doQrScan}
                    loading={qrRunning}
                    disabled={!imagePath}
                  >
                    识别二维码
                  </Button>
                  {boxes.length > 0 && (
                    <Button onClick={() => setShowBoxes((v) => !v)}>
                      {showBoxes ? "隐藏文本框" : `显示文本框（${boxes.length}）`}
                    </Button>
                  )}
                </Space>
                {imagePreview}
                {qrCodes.length > 0 && (
                  <Card
                    size="small"
                    title={`二维码（${qrCodes.length} 个）`}
                    extra={
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => copyText(qrCodes.map((q) => q.text).join("\n"))}
                      >
                        复制全部
                      </Button>
                    }
                  >
                    <Space orientation="vertical" style={{ width: "100%" }} size={8}>
                      {qrCodes.map((q, i) => (
                        <Space.Compact key={i} style={{ width: "100%" }}>
                          <Input value={q.text} readOnly />
                          <Button
                            icon={<CopyOutlined />}
                            onClick={() => copyText(q.text)}
                            aria-label="复制二维码内容"
                          />
                          {/^https?:\/\//i.test(q.text) && (
                            <Button
                              icon={<GlobalOutlined />}
                              onClick={() => {
                                invoke("open_qr_url", { url: q.text }).catch((e) =>
                                  message.error(`打开链接失败：${errorText(e)}`),
                                );
                              }}
                              aria-label="在浏览器打开"
                            />
                          )}
                        </Space.Compact>
                      ))}
                    </Space>
                  </Card>
                )}
                {running && (
                  <div style={{ textAlign: "center", padding: 24 }}>
                    <Spin size="large" />
                    <div style={{ marginTop: 12, color: "var(--ant-color-text-tertiary)" }}>
                      OCR 引擎处理中...
                    </div>
                  </div>
                )}
                {(text || confidence > 0) && (
                  <ResultCard
                    text={text}
                    setText={setText}
                    confidence={confidence}
                    duration={duration}
                    onCopy={() => copyText(text)}
                    onExport={() => exportText(text, imagePath)}
                    onClear={() => {
                      setText("");
                      setConfidence(0);
                      setBoxes([]);
                    }}
                  />
                )}
              </Space>
            ),
          },
          {
            key: "pdf",
            label: (
              <span>
                <FilePdfOutlined /> PDF 识别
              </span>
            ),
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={12}>
                <Alert
                  type="info"
                  showIcon
                  message="有文字层的 PDF 直接读文字层（秒出、不烧推理）；扫描件自动逐页 OCR。页码填 0 识别全部页。"
                />
                <Row gutter={12}>
                  <Col span={14}>
                    <Text>选择 PDF</Text>
                    <Space.Compact style={{ width: "100%", marginTop: 4 }}>
                      <Input value={pdfPath || ""} readOnly placeholder="选择要识别的 PDF..." />
                      <Button onClick={pickPdf} icon={<FileSearchOutlined />}>
                        选择
                      </Button>
                    </Space.Compact>
                  </Col>
                  <Col span={4}>
                    <Text>页码（0=全部）</Text>
                    <Input
                      type="number"
                      min={0}
                      value={pdfPage}
                      onChange={(e) => setPdfPage(Math.max(0, Number(e.target.value) || 0))}
                      style={{ marginTop: 4 }}
                    />
                  </Col>
                  <Col span={6}>
                    <Text>识别语言</Text>
                    <div style={{ marginTop: 4 }}>{langSelect}</div>
                  </Col>
                </Row>
                <Button
                  type="primary"
                  icon={<FilePdfOutlined />}
                  onClick={doPdfOcr}
                  loading={pdfRunning}
                  disabled={!pdfPath}
                >
                  开始识别 PDF
                </Button>
                {pdfRunning && (
                  <div style={{ textAlign: "center", padding: 24 }}>
                    <Spin size="large" />
                    <div style={{ marginTop: 12 }}>逐页识别中，扫描件页数多时需要一点时间...</div>
                  </div>
                )}
                {pdfResult && (
                  <Card
                    size="small"
                    title={`识别结果（${pdfResult.pages.length} 页 · ${pdfResult.source === "text-layer" ? "文字层" : "逐页 OCR"}）`}
                    extra={
                      <Space>
                        <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(pdfResult.text)}>
                          复制全文
                        </Button>
                        <Button
                          size="small"
                          icon={<DownloadOutlined />}
                          onClick={() => exportText(pdfResult.text, pdfPath)}
                        >
                          导出 .txt
                        </Button>
                      </Space>
                    }
                  >
                    <Row gutter={16} style={{ marginBottom: 12 }}>
                      <Col span={8}>
                        <Statistic
                          title="平均置信度"
                          value={pdfResult.confidence}
                          suffix="%"
                          precision={1}
                          valueStyle={{ color: confColor(pdfResult.confidence) }}
                        />
                      </Col>
                      <Col span={8}>
                        <Statistic title="耗时" value={pdfResult.duration_ms} suffix="ms" />
                      </Col>
                      <Col span={8}>
                        <Statistic title="字符数" value={pdfResult.text.length} />
                      </Col>
                    </Row>
                    <Input.TextArea
                      value={pdfResult.text}
                      readOnly
                      autoSize={{ minRows: 10, maxRows: 22 }}
                      style={{ fontFamily: "monospace", fontSize: 13 }}
                    />
                  </Card>
                )}
              </Space>
            ),
          },
          {
            key: "screenshot",
            label: (
              <span>
                <CameraOutlined /> 截屏取字
              </span>
            ),
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={12}>
                <Alert
                  type="info"
                  showIcon
                  message="点击后抓取主屏当前画面并识别文字（窗口越小越不挡内容；需要框选区域请用全局截图 Ctrl+Shift+X 后点工具条的「取字」）。"
                />
                <Button
                  type="primary"
                  size="large"
                  icon={<CameraOutlined />}
                  onClick={doShotOcr}
                  loading={shotRunning}
                >
                  截屏并识别当前屏幕
                </Button>
                {shotRunning && (
                  <div style={{ textAlign: "center", padding: 24 }}>
                    <Spin size="large" />
                  </div>
                )}
                {(shotText || shotConf > 0) && (
                  <ResultCard
                    text={shotText}
                    setText={setShotText}
                    confidence={shotConf}
                    duration={shotMs}
                    onCopy={() => copyText(shotText)}
                    onExport={() => exportText(shotText, "screenshot")}
                    onClear={() => {
                      setShotText("");
                      setShotConf(0);
                    }}
                  />
                )}
              </Space>
            ),
          },
          {
            key: "watermark",
            label: (
              <span>
                <ClearOutlined /> 去水印
              </span>
            ),
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={12}>
                <Alert
                  type="info"
                  showIcon
                  message="先识别图片里所有文本块，再点击要剔除的水印/干扰文字（在图上点框或点下方标签），最后生成干净文本。"
                />
                <Row gutter={12}>
                  <Col span={18}>
                    <Text>选择图片</Text>
                    <Space.Compact style={{ width: "100%", marginTop: 4 }}>
                      <Input value={wmPath || ""} readOnly placeholder="选择带水印的图片..." />
                      <Button onClick={() => pickImage("wm")} icon={<FileSearchOutlined />}>
                        选择
                      </Button>
                    </Space.Compact>
                  </Col>
                  <Col span={6}>
                    <Text>识别语言</Text>
                    <div style={{ marginTop: 4 }}>{langSelect}</div>
                  </Col>
                </Row>
                <Space>
                  <Button
                    type="primary"
                    icon={<ScanOutlined />}
                    onClick={doWmDetect}
                    loading={wmRunning}
                    disabled={!wmPath}
                  >
                    识别文本块
                  </Button>
                  <Button
                    type="primary"
                    danger
                    icon={<ClearOutlined />}
                    onClick={doWmApply}
                    loading={wmRunning}
                    disabled={wmBoxes.length === 0}
                  >
                    生成去水印文本（剔除 {wmExcluded.size} 块）
                  </Button>
                </Space>
                {wmPath && (
                  <div
                    style={{
                      position: "relative",
                      display: "inline-block",
                      maxWidth: "100%",
                      border: "1px solid var(--ant-color-border-secondary, rgba(0,0,0,0.08))",
                      borderRadius: 6,
                      overflow: "hidden",
                    }}
                  >
                    <img
                      ref={wmImgRef}
                      src={convertFileSrc(wmPath)}
                      alt="带水印图片"
                      style={{ display: "block", maxWidth: "100%", maxHeight: 300 }}
                      onLoad={(e) => {
                        const el = e.currentTarget;
                        setWmDims({ w: el.naturalWidth, h: el.naturalHeight });
                      }}
                    />
                    {wmDims && wmBoxes.length > 0 && (
                      <div style={{ position: "absolute", inset: 0 }}>
                        {wmBoxes.map((b, i) => {
                          const excluded = wmExcluded.has(i);
                          return (
                            <div
                              key={i}
                              title={`${b.text}（点击${excluded ? "取消剔除" : "标记为水印剔除"}）`}
                              onClick={() => {
                                setWmExcluded((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(i)) next.delete(i);
                                  else next.add(i);
                                  return next;
                                });
                              }}
                              style={{
                                position: "absolute",
                                left: `${(b.x / wmDims.w) * 100}%`,
                                top: `${(b.y / wmDims.h) * 100}%`,
                                width: `${(b.w / wmDims.w) * 100}%`,
                                height: `${(b.h / wmDims.h) * 100}%`,
                                border: `1.5px solid ${excluded ? "#ff4d4f" : "#2f88ff"}`,
                                background: excluded
                                  ? "rgba(255,77,79,0.25)"
                                  : "rgba(47,136,255,0.08)",
                                cursor: "pointer",
                                borderRadius: 2,
                              }}
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
                {wmBoxes.length > 0 && (
                  <Space wrap size={[4, 4]}>
                    {wmBoxes.map((b, i) => (
                      <Button
                        key={i}
                        size="small"
                        danger={wmExcluded.has(i)}
                        onClick={() => {
                          setWmExcluded((prev) => {
                            const next = new Set(prev);
                            if (next.has(i)) next.delete(i);
                            else next.add(i);
                            return next;
                          });
                        }}
                      >
                        {b.text}
                      </Button>
                    ))}
                  </Space>
                )}
                {wmResult && (
                  <Card
                    size="small"
                    title={`去水印结果（保留 ${wmResult.kept} 块，剔除 ${wmResult.dropped} 块，${wmResult.duration_ms}ms）`}
                    extra={
                      <Space>
                        <Button
                          size="small"
                          icon={<CopyOutlined />}
                          onClick={() => copyText(wmResult.text)}
                          disabled={!wmResult.text}
                        >
                          复制
                        </Button>
                        <Button
                          size="small"
                          icon={<ReloadOutlined />}
                          onClick={() => doWmApply()}
                        >
                          重新生成
                        </Button>
                      </Space>
                    }
                  >
                    <Input.TextArea
                      value={wmResult.text}
                      readOnly
                      autoSize={{ minRows: 6, maxRows: 16 }}
                      style={{ fontFamily: "monospace", fontSize: 13 }}
                    />
                  </Card>
                )}
              </Space>
            ),
          },
        ]}
      />
    </Modal>
  );
}
