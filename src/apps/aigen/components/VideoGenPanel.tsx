import { Card, Input, Button, Space, Select, Typography, Progress } from "antd";
import { VideoCameraOutlined, CloseCircleOutlined, DownloadOutlined } from "@ant-design/icons";
import { EmptyState, LoadingState, ErrorState, useFeedback } from "../_shared";
import { EXPORT_FILTERS, exportResult, stamp } from "../_shared/export";
import { useTask, usePrompt } from "../stores/generationStore";
import { useFormField } from "../stores/uiStore";
import { hotkeyLabel, useHotkeyScope } from "../_shared/hotkeys";
import { useAIGenStore } from "../stores/aiStore";

const { TextArea } = Input;
const { Text } = Typography;

/** 空态的「下一步」：填一段示例脚本（只改草稿，不发起生成） */
const EXAMPLE_SCRIPT = "清晨的城市街道，镜头缓慢推近一家刚开门的咖啡店，暖色调";

const durations = [
  { value: "5", label: "5 秒" },
  { value: "10", label: "10 秒" },
  { value: "15", label: "15 秒" },
  { value: "30", label: "30 秒" },
];

const resolutions = [
  { value: "720p", label: "720p" },
  { value: "1080p", label: "1080p" },
  { value: "4k", label: "4K" },
];

export default function VideoGenPanel() {
  const { message } = useFeedback();
  const [prompt, setPrompt] = usePrompt("video");
  const [duration, setDuration] = useFormField("video", "duration");
  const [resolution, setResolution] = useFormField("video", "resolution");
  const { loading, result, error, progress, submit, cancel } = useTask("video");
  const openConfig = useAIGenStore((s) => s.openConfig);
  const src = (result as string | null) ?? "";

  const handleGenerate = () => {
    if (!prompt.trim()) {
      message.warning("请输入视频脚本");
      return;
    }
    void submit("video", { prompt, params: { duration, resolution } });
  };

  const exportCurrent = () => {
    if (!src) {
      message.info("还没有可导出的视频");
      return;
    }
    void exportResult({
      defaultName: `aigen-video-${stamp()}.mp4`,
      filters: EXPORT_FILTERS.video,
      text: src,
    });
  };

  // 全局键位在这一页的落点：⌘⏎ 生成、⌘. 取消等待、⌘S 导出
  useHotkeyScope({ generate: handleGenerate, cancel, export: exportCurrent });

  const renderResult = () => {
    // T-B2：上游只回任务号时，由后端在同一个 job 里轮询，进度以 polling 状态推回来。
    // 这里**不能**用 EmptyState：它默认 description 是「请先添加内容后查看」，
    // 与「任务已提交」自相矛盾 —— 用户会以为任务没发出去而重复提交（每次都计额度）。
    if (loading && progress)
      return (
        <Space orientation="vertical" align="center" style={{ width: "100%" }} size="middle">
          <Text strong>任务已提交，正在等待上游出片</Text>
          <Progress percent={progress.percent ?? 0} status="active" style={{ width: 320 }} />
          <Text type="secondary" style={{ fontSize: 12 }}>
            上游状态：{progress.stage}（可随时取消）
          </Text>
          <Button danger icon={<CloseCircleOutlined />} onClick={cancel}>
            取消等待
          </Button>
        </Space>
      );
    if (loading) return <LoadingState tip="AI创作中..." onCancel={cancel} />;
    if (error)
      return <ErrorState error={error} onRetry={handleGenerate} onOpenConfig={openConfig} />;
    if (!src)
      return (
        <EmptyState
          title="输入提示词开始生成"
          description="填写脚本与参数后点击生成"
          action={
            <Button onClick={() => setPrompt(EXAMPLE_SCRIPT)}>填入示例脚本</Button>
          }
        />
      );
    return (
      <div style={{ textAlign: "center" }}>
        <video src={src} controls style={{ maxWidth: "100%", borderRadius: 8 }} />
        <div style={{ marginTop: 12 }}>
          <Button
            type="primary"
            ghost
            icon={<DownloadOutlined />}
            onClick={exportCurrent}
          >
            导出视频
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div>
      <Card title="视频制造">
        <Space orientation="vertical" style={{ width: "100%" }} size="middle">
          <div>
            <Text strong>视频脚本</Text>
            <TextArea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入或粘贴你的视频脚本内容..."
              rows={6}
              style={{ marginTop: 8 }}
            />
          </div>
          <Space wrap>
            <div>
              <Text style={{ marginRight: 8 }}>时长：</Text>
              <Select
                value={duration}
                onChange={setDuration}
                options={durations}
                style={{ width: 120 }}
              />
            </div>
            <div>
              <Text style={{ marginRight: 8 }}>分辨率：</Text>
              <Select
                value={resolution}
                onChange={setResolution}
                options={resolutions}
                style={{ width: 140 }}
              />
            </div>
            {loading ? (
              <Button icon={<CloseCircleOutlined />} onClick={cancel} size="large" danger>
                取消生成
              </Button>
            ) : (
              <Button
                type="primary"
                icon={<VideoCameraOutlined />}
                onClick={handleGenerate}
                size="large"
              >
                生成视频
                <span style={{ opacity: 0.72, fontSize: 11, marginLeft: 6 }}>
                  {hotkeyLabel("generate")}
                </span>
              </Button>
            )}
          </Space>
        </Space>
      </Card>

      <Card title="生成结果" style={{ marginTop: 16 }}>
        {renderResult()}
      </Card>
    </div>
  );
}
