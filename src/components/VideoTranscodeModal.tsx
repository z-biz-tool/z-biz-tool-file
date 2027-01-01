/**
 * 视频转码 / 压缩（README 路线图）：重编码为 H.264 MP4 / GIF / MP3，
 * 或按预设缩到 1080p / 720p / 480p。与无损剪辑（VideoCutModal，-c copy）互补：
 * 这里接受重编码，换来体积/兼容性。
 */
import { errorText } from "../utils/errorText";
import { useState, useEffect } from "react";
import {
  Modal,
  Button,
  Space,
  Input,
  InputNumber,
  Typography,
  Select,
  Alert,
  Spin,
  Row,
  Col,
  Statistic,
  Tag,
  App as AntdApp,
} from "antd";
import {
  ThunderboltOutlined,
  FolderOpenOutlined,
  VideoCameraOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

const { Text } = Typography;

interface VideoMeta {
  path: string;
  duration: number;
  width: number;
  height: number;
  size: number;
  container: string;
  video_codec: string | null;
  has_audio: boolean;
}

interface TranscodePreset {
  id: string;
  label: string;
  description: string;
}

interface TranscodeReport {
  path: string;
  size_before: number;
  size_after: number;
  duration_ms: number;
  command: string;
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(sec: number): string {
  if (!sec || !isFinite(sec)) return "0:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const VIDEO_EXTS = [
  "mp4", "m4v", "mov", "mkv", "webm", "ts", "mts", "m2ts", "avi", "flv", "wmv", "mpg", "mpeg", "3gp", "ogv",
];

export default function VideoTranscodeModal({
  open,
  onClose,
  initialPath,
}: {
  open: boolean;
  onClose: () => void;
  initialPath?: string | null;
}) {
  const { message } = AntdApp.useApp();
  const [videoPath, setVideoPath] = useState<string | null>(initialPath || null);
  const [meta, setMeta] = useState<VideoMeta | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [presets, setPresets] = useState<TranscodePreset[]>([]);
  const [preset, setPreset] = useState("compress");
  const [crf, setCrf] = useState<number | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [output, setOutput] = useState("");
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<TranscodeReport | null>(null);

  useEffect(() => {
    if (!open) return;
    invoke<TranscodePreset[]>("video_transcode_presets")
      .then(setPresets)
      .catch(() => undefined);
    if (initialPath) setVideoPath(initialPath);
  }, [open, initialPath]);

  useEffect(() => {
    if (!open || !videoPath) return;
    setMeta(null);
    setLoadError(null);
    setReport(null);
    setLoading(true);
    let cancelled = false;
    (async () => {
      try {
        const m = await invoke<VideoMeta>("video_cut_meta", { path: videoPath });
        if (!cancelled) setMeta(m);
      } catch (e) {
        if (!cancelled) setLoadError(errorText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, videoPath]);

  const pickVideo = async () => {
    try {
      const sel = await openDialog({
        multiple: false,
        filters: [{ name: "视频", extensions: VIDEO_EXTS }],
      });
      if (sel && typeof sel === "string") setVideoPath(sel);
    } catch (e) {
      message.error(`选择失败：${errorText(e)}`);
    }
  };

  const activePreset = presets.find((p) => p.id === preset);

  const doRun = async () => {
    if (!videoPath) {
      message.warning("请选择视频");
      return;
    }
    setRunning(true);
    setReport(null);
    try {
      const rep = await invoke<TranscodeReport>("video_transcode_run", {
        req: {
          input: videoPath,
          output: output.trim() || null,
          preset,
          crf: preset === "custom" ? crf : null,
          width: preset === "custom" ? width : null,
          duration: duration && duration > 0 ? duration : null,
        },
      });
      setReport(rep);
      const ratio = rep.size_before > 0 ? Math.round((rep.size_after / rep.size_before) * 100) : 0;
      message.success(`转码完成（${fmtSize(rep.size_after)}，原体积的 ${ratio}%，${rep.duration_ms}ms）`);
    } catch (e) {
      message.error(`转码失败：${errorText(e)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      title={
        <Space>
          <VideoCameraOutlined style={{ color: "#13c2c2" }} />
          <span>视频转码 / 压缩</span>
          {meta && (
            <Text type="secondary" style={{ fontWeight: 400, fontSize: 12 }}>
              {meta.width}×{meta.height} · {fmtTime(meta.duration)} · {fmtSize(meta.size)}
              {meta.video_codec ? ` · ${meta.video_codec}` : ""}
            </Text>
          )}
        </Space>
      }
      open={open}
      onCancel={onClose}
      width={760}
      footer={null}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }} size={12}>
        <Alert
          type="info"
          showIcon
          message="转码会重新编码（不是无损剪辑）：换来更小体积或更好的播放兼容性。按预设一键出片，输出默认落在源文件同目录。"
        />
        <Row gutter={8}>
          <Col flex="auto">
            <Input
              value={videoPath || ""}
              readOnly
              placeholder="选择要转码的视频..."
              aria-label="视频路径"
            />
          </Col>
          <Col>
            <Button icon={<FolderOpenOutlined />} onClick={pickVideo}>
              选择视频
            </Button>
          </Col>
        </Row>

        {loading && (
          <div style={{ textAlign: "center", padding: 16 }}>
            <Spin />
            <div style={{ marginTop: 8 }}>读取视频信息…</div>
          </div>
        )}
        {loadError && <Alert type="error" showIcon message="读取视频失败" description={loadError} />}

        {videoPath && meta && (
          <>
            <Row gutter={12}>
              <Col span={12}>
                <Text>转码预设</Text>
                <Select
                  style={{ width: "100%", marginTop: 4 }}
                  value={preset}
                  onChange={setPreset}
                  aria-label="转码预设"
                  options={presets.map((p) => ({ value: p.id, label: p.label }))}
                />
                {activePreset && (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {activePreset.description}
                  </Text>
                )}
              </Col>
              <Col span={12}>
                <Text>输出文件（留空=源文件同目录）</Text>
                <Input
                  value={output}
                  onChange={(e) => setOutput(e.target.value)}
                  placeholder="例如 D:\\out\\movie_720p.mp4"
                  style={{ marginTop: 4 }}
                />
              </Col>
            </Row>

            {preset === "custom" && (
              <Row gutter={12}>
                <Col span={8}>
                  <Text>CRF（0-51，越小越清晰越大）</Text>
                  <InputNumber
                    min={0}
                    max={51}
                    value={crf ?? 23}
                    onChange={(v) => setCrf(v == null ? null : Number(v))}
                    style={{ width: "100%", marginTop: 4 }}
                  />
                </Col>
                <Col span={8}>
                  <Text>宽度上限（px，等比缩，只缩不放）</Text>
                  <InputNumber
                    min={64}
                    max={7680}
                    value={width ?? undefined}
                    placeholder="原宽度"
                    onChange={(v) => setWidth(v == null ? null : Number(v))}
                    style={{ width: "100%", marginTop: 4 }}
                  />
                </Col>
                <Col span={8}>
                  <Text>只转前 N 秒（留空=全片）</Text>
                  <InputNumber
                    min={1}
                    max={Math.ceil(meta.duration)}
                    value={duration ?? undefined}
                    placeholder="全片"
                    onChange={(v) => setDuration(v == null ? null : Number(v))}
                    style={{ width: "100%", marginTop: 4 }}
                    addonAfter="秒"
                  />
                </Col>
              </Row>
            )}

            <Space>
              <Button
                type="primary"
                size="large"
                icon={<ThunderboltOutlined />}
                onClick={() => void doRun()}
                loading={running}
              >
                {running ? "正在转码…" : "开始转码"}
              </Button>
              {running && (
                <Text type="secondary">转码是重编码，长视频需要几分钟，期间请勿关闭应用。</Text>
              )}
            </Space>

            {report && (
              <Alert
                type="success"
                showIcon
                message={`转码完成：${fmtSize(report.size_before)} → ${fmtSize(report.size_after)}，耗时 ${report.duration_ms}ms`}
                description={
                  <Space orientation="vertical" size={4} style={{ width: "100%" }}>
                    <Row gutter={16}>
                      <Col span={8}>
                        <Statistic title="源文件" value={fmtSize(report.size_before)} />
                      </Col>
                      <Col span={8}>
                        <Statistic
                          title="成品"
                          value={fmtSize(report.size_after)}
                          valueStyle={{
                            color: report.size_after < report.size_before ? "#52c41a" : "#faad14",
                          }}
                        />
                      </Col>
                      <Col span={8}>
                        <Statistic
                          title="体积变化"
                          value={
                            report.size_before > 0
                              ? `${Math.round((report.size_after / report.size_before) * 100)}%`
                              : "-"
                          }
                        />
                      </Col>
                    </Row>
                    <Text copyable={{ text: report.path }} style={{ fontSize: 12 }}>
                      {report.path}
                    </Text>
                    <Tag style={{ fontFamily: "monospace", whiteSpace: "normal", fontSize: 11 }}>
                      {report.command}
                    </Tag>
                  </Space>
                }
              />
            )}
          </>
        )}
      </Space>
    </Modal>
  );
}
