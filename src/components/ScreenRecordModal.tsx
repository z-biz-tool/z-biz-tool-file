/**
 * 录屏面板（对标 snow-shot 录制）：选输出位置/帧率 → 开始 → 实时状态（时长/帧数）
 * → 停止，成功后给成品路径（可复制/在资源管理器显示/直接打开）。
 *
 * 录屏本身在 Rust 侧跑（screen_record.rs：定时抓屏 → PNG 帧 → ffmpeg 编码 MP4），
 * 面板只轮询 record_status。
 */
import { errorText } from "../utils/errorText";
import { useState, useEffect, useRef } from "react";
import {
  Modal,
  Button,
  Space,
  Input,
  InputNumber,
  Typography,
  Alert,
  Row,
  Col,
  Statistic,
  App as AntdApp,
} from "antd";
import {
  VideoCameraOutlined,
  StopOutlined,
  FolderOpenOutlined,
  CopyOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";

const { Text } = Typography;

interface RecordStatus {
  recording: boolean;
  output: string;
  elapsed_ms: number;
  frames: number;
  fps: number;
  width: number;
  height: number;
  error: string | null;
}

function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m.toString().padStart(2, "0")}:${r.toString().padStart(2, "0")}`;
}

export default function ScreenRecordModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [fps, setFps] = useState(15);
  const [maxWidth, setMaxWidth] = useState<number | null>(null);
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState<RecordStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastResult, setLastResult] = useState<RecordStatus | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const poll = async () => {
    try {
      const st = await invoke<RecordStatus>("record_status");
      setStatus(st);
      if (!st.recording && st.output) setLastResult(st);
    } catch {
      // 轮询失败忽略
    }
  };

  useEffect(() => {
    if (!open) return;
    void poll();
    timerRef.current = setInterval(() => void poll(), 400);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [open]);

  const start = async () => {
    setBusy(true);
    setLastResult(null);
    try {
      const st = await invoke<RecordStatus>("record_start", {
        opts: {
          output: output.trim() || null,
          fps,
          max_width: maxWidth && maxWidth >= 64 ? maxWidth : null,
        },
      });
      setStatus(st);
      message.success("开始录屏");
    } catch (e) {
      message.error(`开始录屏失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const st = await invoke<RecordStatus>("record_stop");
      setStatus(st);
      setLastResult(st);
      if (st.error) message.warning(`录屏结束但有警告：${st.error}`);
      else message.success("录屏已停止并保存");
    } catch (e) {
      message.error(`停止录屏失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const recording = !!status?.recording;

  return (
    <Modal
      title={
        <Space>
          <VideoCameraOutlined style={{ color: "#ff4d4f" }} />
          <span>录屏</span>
        </Space>
      }
      open={open}
      onCancel={onClose}
      width={640}
      footer={null}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }} size={12}>
        <Alert
          type="info"
          showIcon
          message="录制主屏画面为 MP4（H.264）或 GIF 动图（输出文件名以 .gif 结尾即走 GIF）。v1 只录画面、不录系统声音；首次使用会后台启动 ffmpeg，结束后自动落盘。"
        />
        <Row gutter={8} align="middle">
          <Col span={6}>
            <Text>帧率</Text>
            <InputNumber
              min={1}
              max={60}
              value={fps}
              onChange={(v) => setFps(Number(v) || 15)}
              style={{ width: "100%", marginTop: 4 }}
              disabled={recording}
              addonAfter="fps"
            />
          </Col>
          <Col span={8}>
            <Text>宽度上限（留空=原分辨率）</Text>
            <InputNumber
              min={64}
              max={7680}
              value={maxWidth ?? undefined}
              placeholder="原分辨率"
              onChange={(v) => setMaxWidth(v == null ? null : Number(v))}
              style={{ width: "100%", marginTop: 4 }}
              disabled={recording}
              addonAfter="px"
            />
          </Col>
          <Col span={10}>
            <Text>输出文件（留空=临时目录；.gif 结尾=GIF 动图）</Text>
            <Input
              value={output}
              onChange={(e) => setOutput(e.target.value)}
              placeholder="例如 D:\\录屏\\demo.mp4"
              style={{ marginTop: 4 }}
              disabled={recording}
            />
          </Col>
        </Row>

        {recording ? (
          <>
            <Row gutter={16}>
              <Col span={8}>
                <Statistic title="已录时长" value={fmtElapsed(status?.elapsed_ms ?? 0)} />
              </Col>
              <Col span={8}>
                <Statistic title="帧数" value={status?.frames ?? 0} />
              </Col>
              <Col span={8}>
                <Statistic title="分辨率" value={`${status?.width ?? 0}×${status?.height ?? 0}`} />
              </Col>
            </Row>
            <Button type="primary" danger size="large" icon={<StopOutlined />} onClick={() => void stop()} loading={busy}>
              停止录屏
            </Button>
          </>
        ) : (
          <Button type="primary" size="large" icon={<VideoCameraOutlined />} onClick={() => void start()} loading={busy}>
            开始录屏
          </Button>
        )}

        {lastResult && !recording && (
          <Alert
            type={lastResult.error ? "warning" : "success"}
            showIcon
            message={
              lastResult.error
                ? `录屏结束（有警告）：${lastResult.error}`
                : `已保存：${lastResult.output}（${fmtElapsed(lastResult.elapsed_ms)}，${lastResult.frames} 帧）`
            }
            description={
              lastResult.output ? (
                <Space>
                  <Button
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => {
                      navigator.clipboard.writeText(lastResult.output).then(
                        () => message.success("已复制路径"),
                        () => message.error("复制失败"),
                      );
                    }}
                  >
                    复制路径
                  </Button>
                  <Button
                    size="small"
                    icon={<FolderOpenOutlined />}
                    onClick={() => {
                      invoke("reveal_in_finder", { path: lastResult.output }).catch((e) =>
                        message.error(`打开失败：${errorText(e)}`),
                      );
                    }}
                  >
                    在资源管理器中显示
                  </Button>
                </Space>
              ) : null
            }
          />
        )}
      </Space>
    </Modal>
  );
}
