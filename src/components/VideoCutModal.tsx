/**
 * 无损视频剪辑（LosslessCut 式）：时间轴选段 → ffmpeg `-c copy` 按关键帧下刀，
 * 不重新编码，大文件秒出。支持多段（去掉中间一段 = 头尾两段）与合并输出。
 *
 * 关键帧吸附：`-c copy` 只能在关键帧下刀 —— 刀口拖到非关键帧位置时 ffmpeg
 * 会从**前一个关键帧**开始保留，界面上明说并把滑块吸附到最近关键帧。
 */
import { errorText } from "../utils/errorText";
import { useState, useEffect, useMemo, useRef } from "react";
import {
  Modal,
  Button,
  Space,
  Input,
  InputNumber,
  Slider,
  Typography,
  Table,
  Row,
  Col,
  Alert,
  Spin,
  Checkbox,
  Tag,
  App as AntdApp,
} from "antd";
import {
  ScissorOutlined,
  PlusOutlined,
  DeleteOutlined,
  PlayCircleOutlined,
  PauseCircleOutlined,
  ThunderboltOutlined,
  FolderOpenOutlined,
} from "@ant-design/icons";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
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
  audio_codec: string | null;
  has_audio: boolean;
  fps: number | null;
}

interface Keyframe {
  time: number;
}

export interface CutSegment {
  start: number;
  end: number | null;
  label?: string | null;
}

interface CutReport {
  outputs: { path: string; start: number; end: number | null; size: number }[];
  duration_ms: number;
  lossless: boolean;
}

interface VideoCutModalProps {
  open: boolean;
  onClose: () => void;
  initialPath?: string | null;
}

function fmtTime(sec: number): string {
  if (!sec || !isFinite(sec)) return "0:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 10);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}.${ms}`;
  return `${m}:${s.toString().padStart(2, "0")}.${ms}`;
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 最近的 keyframe 时间（吸附用）；没有关键帧信息返回 null。 */
function nearestKeyframe(keys: number[], t: number): number | null {
  if (keys.length === 0) return null;
  let best = keys[0];
  let bestD = Math.abs(keys[0] - t);
  for (const k of keys) {
    const d = Math.abs(k - t);
    if (d < bestD) {
      best = k;
      bestD = d;
    }
  }
  return best;
}

export default function VideoCutModal({ open, onClose, initialPath }: VideoCutModalProps) {
  const { message, modal } = AntdApp.useApp();
  const [videoPath, setVideoPath] = useState<string | null>(initialPath || null);
  const [meta, setMeta] = useState<VideoMeta | null>(null);
  const [keyframes, setKeyframes] = useState<number[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null);

  const [current, setCurrent] = useState(0); // 当前播放时间（秒）
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const rafRef = useRef<number | null>(null);

  const [segments, setSegments] = useState<CutSegment[]>([]);
  const [merge, setMerge] = useState(false);
  const [snapKeyframe, setSnapKeyframe] = useState(true);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<CutReport | null>(null);

  useEffect(() => {
    if (!open) return;
    invoke<boolean>("video_cut_available")
      .then(setAvailable)
      .catch(() => setAvailable(false));
    if (initialPath) {
      setVideoPath(initialPath);
    }
  }, [open, initialPath]);

  useEffect(() => {
    if (!open || !videoPath) return;
    setMeta(null);
    setKeyframes([]);
    setLoadError(null);
    setSegments([]);
    setReport(null);
    setCurrent(0);
    setLoading(true);
    let cancelled = false;
    (async () => {
      try {
        const m = await invoke<VideoMeta>("video_cut_meta", { path: videoPath });
        if (cancelled) return;
        setMeta(m);
        setSegments([{ start: 0, end: Math.round(m.duration * 10) / 10, label: null }]);
        // 关键帧可能较多，静默加载
        invoke<Keyframe[]>("video_cut_keyframes", { path: videoPath })
          .then((ks) => {
            if (!cancelled) setKeyframes(ks.map((k) => k.time));
          })
          .catch(() => undefined);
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

  // 播放时同步 current（rAF）
  useEffect(() => {
    if (!playing) return;
    const tick = () => {
      const v = videoRef.current;
      if (v) setCurrent(v.currentTime);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    };
  }, [playing]);

  const pickVideo = async () => {
    try {
      const sel = await openDialog({
        multiple: false,
        filters: [
          {
            name: "视频",
            extensions: ["mp4", "m4v", "mov", "mkv", "webm", "ts", "mts", "m2ts", "avi", "flv", "wmv", "mpg", "mpeg", "3gp", "ogv"],
          },
        ],
      });
      if (sel && typeof sel === "string") {
        setVideoPath(sel);
      }
    } catch (e) {
      message.error(`选择失败：${errorText(e)}`);
    }
  };

  const seek = (t: number) => {
    const v = videoRef.current;
    const clamped = Math.max(0, Math.min(t, meta?.duration ?? t));
    if (v) v.currentTime = clamped;
    setCurrent(clamped);
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play();
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  };

  /** 把某段时间吸附到最近关键帧（仅当吸附开关开着且有 keyframe 数据）。 */
  const snap = (t: number): number => {
    if (!snapKeyframe) return t;
    const k = nearestKeyframe(keyframes, t);
    return k != null ? k : t;
  };

  const addSegment = (start: number, end: number | null) => {
    setSegments((prev) => [...prev, { start: Math.round(start * 10) / 10, end: end == null ? null : Math.round(end * 10) / 10, label: null }]);
  };

  const updateSegment = (idx: number, patch: Partial<CutSegment>) => {
    setSegments((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const removeSegment = (idx: number) => {
    setSegments((prev) => prev.filter((_, i) => i !== idx));
  };

  const keyHint = useMemo(() => {
    if (snapKeyframe && keyframes.length > 0) {
      return `已加载 ${keyframes.length} 个关键帧；刀口会自动吸附到最近关键帧（-c copy 只能在关键帧下刀）`;
    }
    if (snapKeyframe) {
      return "没读到关键帧信息（缺 ffprobe）：刀口不会吸附，实际起点会落在目标时间点之前最近的关键帧";
    }
    return "关键帧吸附已关闭：-c copy 的实际起点可能早于你填的时间";
  }, [snapKeyframe, keyframes.length]);

  const doCut = async () => {
    if (!videoPath || !meta) return;
    if (segments.length === 0) {
      message.warning("至少需要一个片段");
      return;
    }
    const normalized = segments.map((s) => ({
      start: snapKeyframe ? snap(s.start) : s.start,
      end: s.end == null ? null : snapKeyframe ? snap(s.end) : s.end,
      label: s.label ?? null,
    }));
    for (let i = 0; i < normalized.length; i++) {
      const s = normalized[i];
      if (!(s.start >= 0) || (s.end != null && s.end <= s.start)) {
        message.warning(`片段 ${i + 1} 的时间范围无效（终点需大于起点）`);
        return;
      }
    }
    setRunning(true);
    setReport(null);
    try {
      const rep = await invoke<CutReport>("video_cut_run", {
        req: {
          input: videoPath,
          outputDir: null,
          outputName: null,
          segments: normalized,
          merge,
        },
      });
      setReport(rep);
      message.success(
        `剪辑完成（${rep.outputs.length} 个文件，${rep.duration_ms}ms${rep.lossless ? "，全程无损" : "，合并时重编码"}）`,
      );
    } catch (e) {
      message.error(`剪辑失败：${errorText(e)}`);
    } finally {
      setRunning(false);
    }
  };

  const cancelCut = () => {
    void invoke("video_cut_cancel", { jobId: "" }).catch(() => undefined);
  };

  const confirmClose = () => {
    if (running) {
      modal.confirm({
        title: "正在剪辑中，要取消并关闭吗？",
        okText: "取消剪辑并关闭",
        cancelText: "继续等待",
        onOk: () => {
          cancelCut();
          onClose();
        },
      });
      return;
    }
    onClose();
  };

  return (
    <Modal
      title={
        <Space>
          <ScissorOutlined style={{ color: "#fa8c16" }} />
          <span>无损视频剪辑</span>
          {meta && (
            <Text type="secondary" style={{ fontWeight: 400, fontSize: 12 }}>
              {meta.width}×{meta.height} · {fmtTime(meta.duration)} · {fmtSize(meta.size)}
              {meta.video_codec ? ` · ${meta.video_codec}` : ""}
              {meta.fps ? ` · ${meta.fps.toFixed(2)}fps` : ""}
            </Text>
          )}
        </Space>
      }
      open={open}
      onCancel={confirmClose}
      width={920}
      footer={null}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }} size={12}>
        {available === false && (
          <Alert
            type="warning"
            showIcon
            message="未检测到可用的 ffmpeg / ffprobe"
            description="无损剪辑依赖 ffmpeg。Windows 执行 winget install Gyan.FFmpeg，macOS 执行 brew install ffmpeg，装完重启应用。"
          />
        )}
        <Row gutter={8}>
          <Col flex="auto">
            <Input
              value={videoPath || ""}
              readOnly
              placeholder="选择要剪辑的视频..."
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
          <div style={{ textAlign: "center", padding: 24 }}>
            <Spin />
            <div style={{ marginTop: 8 }}>读取视频信息…</div>
          </div>
        )}
        {loadError && <Alert type="error" showIcon message="读取视频失败" description={loadError} />}

        {videoPath && meta && (
          <>
            {/* 播放器 + 时间轴 */}
            <div
              style={{
                background: "#000",
                borderRadius: 6,
                overflow: "hidden",
                position: "relative",
              }}
            >
              <video
                ref={videoRef}
                src={convertFileSrc(videoPath)}
                style={{ width: "100%", maxHeight: 320, display: "block" }}
                onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                onClick={togglePlay}
              />
            </div>
            <Row gutter={8} align="middle">
              <Col>
                <Button
                  type="primary"
                  shape="circle"
                  icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                  onClick={togglePlay}
                  aria-label={playing ? "暂停" : "播放"}
                />
              </Col>
              <Col>
                <Text style={{ fontVariantNumeric: "tabular-nums" }}>
                  {fmtTime(current)} / {fmtTime(meta.duration)}
                </Text>
              </Col>
              <Col flex="auto">
                <Slider
                  min={0}
                  max={meta.duration}
                  step={0.01}
                  value={current}
                  onChange={(v) => seek(v)}
                  tooltip={{ formatter: (v) => fmtTime(v ?? 0) }}
                />
              </Col>
              <Col>
                <Space size={4}>
                  <Button
                    size="small"
                    onClick={() => addSegment(snap(current), segments[0]?.end ?? meta.duration)}
                    icon={<PlusOutlined />}
                  >
                    以当前时间为起点加片段
                  </Button>
                </Space>
              </Col>
            </Row>

            {keyframes.length > 0 && (
              <div style={{ position: "relative", height: 10, marginTop: -8 }}>
                {/* 关键帧刻度带：按时间比例摆放小竖条 */}
                {keyframes.length <= 200
                  ? keyframes.map((k, i) => (
                      <div
                        key={i}
                        title={`关键帧 ${fmtTime(k)}`}
                        onClick={() => seek(k)}
                        style={{
                          position: "absolute",
                          left: `${(k / meta.duration) * 100}%`,
                          top: 0,
                          width: 1.5,
                          height: 10,
                          background: "#fa8c16",
                          opacity: 0.7,
                          cursor: "pointer",
                        }}
                      />
                    ))
                  : null}
              </div>
            )}

            <Alert type="info" showIcon message={keyHint} />

            <div>
              <Row justify="space-between" align="middle" style={{ marginBottom: 6 }}>
                <Text strong>片段表（{segments.length} 段）</Text>
                <Space>
                  <Checkbox
                    checked={snapKeyframe}
                    onChange={(e) => setSnapKeyframe(e.target.checked)}
                  >
                    吸附到关键帧
                  </Checkbox>
                  <Checkbox
                    checked={merge}
                    onChange={(e) => setMerge(e.target.checked)}
                  >
                    多段合并成一个文件
                  </Checkbox>
                  <Button
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={() => addSegment(0, meta.duration)}
                  >
                    加片段
                  </Button>
                </Space>
              </Row>
              <Table<CutSegment & { key: number }>
                size="small"
                pagination={false}
                dataSource={segments.map((s, i) => ({ ...s, key: i }))}
                columns={[
                  {
                    title: "#",
                    width: 40,
                    render: (_v, _r, i) => i + 1,
                  },
                  {
                    title: "起点（秒）",
                    width: 170,
                    render: (_v, r, i) => (
                      <InputNumber
                        size="small"
                        min={0}
                        max={meta.duration}
                        step={0.1}
                        value={r.start}
                        onChange={(v) => updateSegment(i, { start: Number(v) || 0 })}
                        style={{ width: 140 }}
                      />
                    ),
                  },
                  {
                    title: "终点（秒，留空=到片尾）",
                    width: 200,
                    render: (_v, r, i) => (
                      <InputNumber
                        size="small"
                        min={0}
                        max={meta.duration}
                        step={0.1}
                        value={r.end ?? undefined}
                        placeholder="片尾"
                        onChange={(v) => updateSegment(i, { end: v == null ? null : Number(v) })}
                        style={{ width: 170 }}
                      />
                    ),
                  },
                  {
                    title: "时长",
                    width: 110,
                    render: (_v, r) => (
                      <Text style={{ fontVariantNumeric: "tabular-nums" }}>
                        {fmtTime(Math.max(0, (r.end ?? meta.duration) - r.start))}
                      </Text>
                    ),
                  },
                  {
                    title: "备注名（输出文件名用，可选）",
                    render: (_v, r, i) => (
                      <Input
                        size="small"
                        value={r.label ?? ""}
                        placeholder={`片段${i + 1}`}
                        onChange={(e) => updateSegment(i, { label: e.target.value || null })}
                      />
                    ),
                  },
                  {
                    title: "",
                    width: 44,
                    render: (_v, _r, i) => (
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => removeSegment(i)}
                        aria-label="删除片段"
                      />
                    ),
                  },
                ]}
              />
            </div>

            <Space>
              <Button
                type="primary"
                danger
                size="large"
                icon={<ThunderboltOutlined />}
                onClick={() => void doCut()}
                loading={running}
                disabled={segments.length === 0 || available === false}
              >
                {running ? "正在无损剪辑…" : "开始无损剪辑（-c copy）"}
              </Button>
            </Space>
            {running && (
              <Space>
                <Text type="secondary">大文件也是秒出；正在写盘时可以取消。</Text>
                <Button size="small" danger onClick={cancelCut}>
                  取消剪辑
                </Button>
              </Space>
            )}

            {report && (
              <Alert
                type={report.lossless ? "success" : "warning"}
                showIcon
                message={`剪辑完成：${report.outputs.length} 个文件，耗时 ${report.duration_ms}ms${report.lossless ? "" : "（合并时退到重编码）"}`}
                description={
                  <Space orientation="vertical" size={4} style={{ width: "100%" }}>
                    {report.outputs.map((o) => (
                      <Row key={o.path} gutter={8} align="middle">
                        <Col flex="auto">
                          <Text copyable={{ text: o.path }} style={{ fontSize: 12 }}>
                            {o.path}
                          </Text>
                        </Col>
                        <Col>
                          <Tag>{fmtSize(o.size)}</Tag>
                        </Col>
                      </Row>
                    ))}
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
