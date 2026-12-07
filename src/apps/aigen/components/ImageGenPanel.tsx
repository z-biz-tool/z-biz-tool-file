import { useEffect, useState } from "react";
import {
  Card,
  Input,
  Button,
  Row,
  Col,
  Space,
  Select,
  InputNumber,
  Typography,
  Progress,
  theme,
  Tag,
} from "antd";
import { ThunderboltOutlined, DownloadOutlined, CopyOutlined, PictureOutlined, CloseCircleOutlined, AppstoreOutlined, FileImageOutlined, CloseOutlined } from "@ant-design/icons";
import { EmptyState, LoadingState, ErrorState, copyToClipboard, toGenError, useFeedback } from "../_shared";
import { exportResult, EXPORT_FILTERS, stamp } from "../_shared/export";
import { useTask, usePrompt } from "../stores/generationStore";
import { useFormField } from "../stores/uiStore";
import { hotkeyLabel, useHotkeyScope } from "../_shared/hotkeys";
import { useAIGenStore, useModelOptions } from "../stores/aiStore";
import { isBodyVariable, useTemplateStore } from "../stores/templateStore";
import TemplateManager from "./TemplateManager";
import { referenceErrorText, useReferenceStore } from "../stores/referenceStore";

const { TextArea } = Input;
const { Text } = Typography;

/** 空态的「下一步」：填一段示例提示词（只改草稿，不发起生成） */
const EXAMPLE_PROMPT = "一只橘猫坐在窗台上，午后暖光，水彩画风格";

const models = [
  { value: "dall-e-3", label: "DALL-E 3 (最新)" },
  { value: "dall-e-2", label: "DALL-E 2" },
  { value: "stable-diffusion-xl", label: "Stable Diffusion XL" },
  { value: "sd-turbo", label: "SD Turbo (快速)" },
];

const sizes = [
  { value: "1024x1024", label: "1024 x 1024（正方形）" },
  { value: "1792x1024", label: "1792 x 1024（横图）" },
  { value: "1024x1792", label: "1024 x 1792（竖图）" },
  { value: "512x512", label: "512 x 512（小图）" },
];

export default function ImageGenPanel() {
  const { token } = theme.useToken();
  const { message } = useFeedback();
  const [prompt, setPrompt] = usePrompt("image");
  // 参数进持久化草稿：重启后回到上次那组 size/count
  const [count, setCount] = useFormField("image", "count");
  const [model, setModel] = useFormField("image", "model");
  const [size, setSize] = useFormField("image", "size");
  const [negative, setNegative] = useFormField("image", "negative");
  const [managing, setManaging] = useState(false);
  const refImage = useReferenceStore((s) => s.image);
  const refLabel = useReferenceStore((s) => s.label);
  const refBusy = useReferenceStore((s) => s.busy);
  const pickRef = useReferenceStore((s) => s.pick);
  const clearRef = useReferenceStore((s) => s.clear);
  const { loading, result, error, progress, submit, cancel } = useTask("image");
  const openConfig = useAIGenStore((s) => s.openConfig);
  const { options: providerModels, providerName } = useModelOptions("image");
  const modelOptions = providerModels ?? models;
  const images = (result as string[] | null) ?? [];

  // 02 §1.2：图片风格预设走模板库（内置 3 条 + 用户自建），变量插槽单独填
  const templates = useTemplateStore((s) => s.items);
  const loadTemplates = useTemplateStore((s) => s.load);
  const selectedId = useTemplateStore((s) => s.selected.image);
  const selectTemplate = useTemplateStore((s) => s.select);
  const varValues = useTemplateStore((s) => s.values);
  const setVarValue = useTemplateStore((s) => s.setValue);
  const renderSelected = useTemplateStore((s) => s.renderSelected);

  useEffect(() => {
    void loadTemplates("image");
  }, [loadTemplates]);

  const template = templates.find((t) => t.id === selectedId);
  const bodyVar = template?.variables.find(isBodyVariable);
  const extraVars = (template?.variables ?? []).filter((v) => v !== bodyVar);

  useEffect(() => {
    if (providerModels && !providerModels.some((m) => m.value === model)) {
      setModel(providerModels[0].value);
    }
  }, [providerModels, model]);

  const handleGenerate = async () => {
    let full = prompt;
    if (template) {
      try {
        const rendered = await renderSelected("image", prompt);
        if (rendered && rendered.missing.length) {
          message.warning(`还有变量没填：${rendered.missing.join("、")}`);
          return;
        }
        if (rendered) full = rendered.text;
      } catch (e) {
        const err = toGenError(e);
        message.error(`${err.message}（${err.code}）`);
        return;
      }
    }
    if (!full.trim()) {
      message.warning("请输入提示词");
      return;
    }
    void submit("image", {
      prompt: full,
      model,
      params: {
        count,
        size,
        negativePrompt: negative.trim() || null,
        referenceImage: refImage?.dataUrl ?? null,
      },
    });
  };

  // H2：不再依赖 `<a download>` 在 webview 里的不确定行为，改走 dialog + Rust 落盘
  const handleExport = (url: string, idx: number) =>
    void exportResult({
      defaultName: `aigen-image-${stamp()}-${idx + 1}.png`,
      filters: EXPORT_FILTERS.image,
      text: url,
    });

  const handleCopyUrl = (url: string) => {
    void copyToClipboard(url, "已复制图片 URL");
  };

  // 全局键位在这一页的落点：⌘⏎ 生成、⌘. 取消、⌘S 导出本轮第一张
  useHotkeyScope({
    generate: () => void handleGenerate(),
    cancel,
    export: () => {
      if (!images.length) {
        message.info("还没有可导出的图片");
        return;
      }
      void handleExport(images[0], 0);
    },
  });

  const renderResult = () => {
    // 长任务必须看得见进度：上游推回 polling 状态时显示百分比与阶段，而不是一个空转圈
    if (loading && progress)
      return (
        <Space orientation="vertical" align="center" style={{ width: "100%" }} size="middle">
          <Text strong>任务已提交，正在等上游出图</Text>
          <Progress percent={progress.percent ?? 0} status="active" style={{ width: 320 }} />
          <Text type="secondary" style={{ fontSize: 12 }}>
            上游状态：{progress.stage}（可随时取消）
          </Text>
          <Button danger icon={<CloseCircleOutlined />} onClick={cancel}>
            取消生成
          </Button>
        </Space>
      );
    if (loading) return <LoadingState tip="AI 正在绘制中..." onCancel={cancel} />;
    if (error) return <ErrorState error={error} onRetry={handleGenerate} onOpenConfig={openConfig} />;
    if (!images.length)
      return (
        <EmptyState
          title="准备创作你的第一张 AI 图片"
          description="在上方输入描述，AI 将为你生成精美图像"
          action={
            <Button icon={<ThunderboltOutlined />} onClick={() => setPrompt(EXAMPLE_PROMPT)}>
              填入示例提示词
            </Button>
          }
        />
      );
    return (
      <Row gutter={[20, 20]}>
        {images.map((url, idx) => (
          <Col key={idx} xs={24} sm={12} md={8} lg={6}>
            <Card
              hoverable
              style={{ borderRadius: token.borderRadiusLG, overflow: "hidden" }}
              cover={
                <img
                  src={url}
                  alt={`生成图片 ${idx + 1}`}
                  style={{ width: "100%", height: 200, objectFit: "cover" }}
                />
              }
              actions={[
                <Button key="download" type="primary" icon={<DownloadOutlined />} aria-label={`下载第 ${idx + 1} 张`} onClick={() => void handleExport(url, idx)} />,
                <Button key="copy" icon={<CopyOutlined />} aria-label={`复制第 ${idx + 1} 张的链接`} onClick={() => handleCopyUrl(url)} />,
              ]}
            >
              <Card.Meta
                description={
                  <Space orientation="vertical" style={{ width: "100%" }} size={4}>
                    <Tag color="purple" icon={<PictureOutlined />}>
                      {modelOptions.find((m) => m.value === model)?.label ?? model}
                    </Tag>
                    <Tag color="blue">{sizes.find(s => s.value === size)?.label.split("（")[0]}</Tag>
                  </Space>
                }
              />
            </Card>
          </Col>
        ))}
      </Row>
    );
  };

  return (
    <div style={{ maxWidth: 900, margin: "0 auto" }}>
      <Card
        title={
          <Space>
            <PictureOutlined style={{ color: token.colorPrimary, fontSize: 18 }} />
            <span style={{ fontWeight: 600 }}>AI 图片生成</span>
          </Space>
        }
        style={{ borderRadius: token.borderRadiusLG }}
      >
        <Space orientation="vertical" style={{ width: "100%" }} size="large">
          <div style={{ padding: "4px" }}>
            <Text strong style={{ display: "block", marginBottom: 10 }}>
              提示词
            </Text>
            <TextArea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="描述你想要生成的图片，例如：一只可爱的橘猫坐在窗台上，阳光温暖，水彩画风格"
              rows={5}
              style={{
                marginTop: 8,
                borderRadius: token.borderRadiusLG,
                resize: "vertical",
                background: token.colorBgContainer,
              }}
            />
            <div
              style={{
                marginTop: 10,
                fontSize: 13,
                color: "var(--ant-color-text-secondary)",
                background: "var(--ant-color-fill-quaternary)",
                padding: "8px 12px",
                borderRadius: token.borderRadius,
              }}
            >
              提示：越详细的描述，生成的图片越精美
            </div>
          </div>
          <div>
            <Space style={{ width: "100%", justifyContent: "space-between" }}>
              <Text style={{ fontWeight: 500 }}>风格预设（模板库）：</Text>
              <Button size="small" type="link" icon={<AppstoreOutlined />} onClick={() => setManaging(true)}>
                管理模板库
              </Button>
            </Space>
            <Space wrap style={{ marginTop: 6 }}>
              <Select
                allowClear
                placeholder="不用预设"
                value={selectedId}
                onChange={(v) => selectTemplate("image", v)}
                style={{ width: 220 }}
                size="large"
                options={templates.map((t) => ({
                  value: t.id,
                  label: `${t.favorite ? "★ " : ""}${t.name}${t.builtin ? "" : "（我的）"}`,
                }))}
              />
              {extraVars.map((v) => (
                <Input
                  key={v}
                  size="large"
                  addonBefore={`{${v}}`}
                  style={{ width: 220 }}
                  value={varValues[template?.id ?? ""]?.[v] ?? ""}
                  onChange={(e) => template && setVarValue(template.id, v, e.target.value)}
                />
              ))}
            </Space>
          </div>

          <Space wrap style={{ padding: "4px" }}>
            <div>
              <Text style={{ marginRight: 10, fontWeight: 500 }}>
                模型{providerName ? `（${providerName}）` : ""}：
              </Text>
              <Select
                value={model}
                onChange={setModel}
                options={modelOptions}
                style={{ width: 200, borderRadius: token.borderRadius }}
                size="large"
                // antd 6：dropdownStyle 已废弃
                styles={{ popup: { root: { borderRadius: token.borderRadius } } }}
              />
            </div>
            <div>
              <Text style={{ marginRight: 10, fontWeight: 500 }}>尺寸：</Text>
              <Select
                value={size}
                onChange={setSize}
                options={sizes}
                style={{ width: 200, borderRadius: token.borderRadius }}
                size="large"
                // antd 6：dropdownStyle 已废弃
                styles={{ popup: { root: { borderRadius: token.borderRadius } } }}
              />
            </div>
            <div>
              <Text style={{ marginRight: 10, fontWeight: 500 }}>数量：</Text>
              <InputNumber
                min={1}
                max={10}
                value={count}
                onChange={(v) => setCount(v || 1)}
                style={{ width: 100, borderRadius: token.borderRadius }}
                size="large"
              />
            </div>
            <div style={{ width: "100%", marginTop: 4 }}>
              <Text style={{ marginRight: 10, fontWeight: 500 }}>参考图：</Text>
              {refImage ? (
                <Tag
                  color="blue"
                  closable
                  onClose={clearRef}
                  closeIcon={<CloseOutlined />}
                  style={{ height: 40, lineHeight: "38px" }}
                >
                  <FileImageOutlined /> {refLabel}
                </Tag>
              ) : (
                <Button
                  size="large"
                  icon={<FileImageOutlined />}
                  loading={refBusy}
                  onClick={() =>
                    void pickRef().catch((e) => message.error(referenceErrorText(e)))
                  }
                >
                  选本地图片（PNG/JPEG/WEBP/GIF，≤8MB）
                </Button>
              )}
            </div>
            <div style={{ width: "100%", marginTop: 4 }}>
              <Text style={{ marginRight: 10, fontWeight: 500 }}>负面提示词：</Text>
              <Input
                value={negative}
                onChange={(e) => setNegative(e.target.value)}
                placeholder="只想在支持的服务商上生效，例如：模糊、水印、多余的手指（留空则不下发）"
                maxLength={1000}
                allowClear
                style={{ width: 520 }}
                size="large"
              />
            </div>
            {loading ? (
              <Button
                danger
                size="large"
                icon={<CloseCircleOutlined />}
                onClick={cancel}
                style={{ minWidth: 160, height: 44, borderRadius: token.borderRadiusLG, fontWeight: 600 }}
              >
                取消生成
              </Button>
            ) : (
              // 主按钮不覆盖 background / boxShadow：type="primary" 走仓级「墨青」
              <Button
                type="primary"
                size="large"
                icon={<ThunderboltOutlined />}
                onClick={() => void handleGenerate()}
                style={{
                  minWidth: 160,
                  height: 44,
                  borderRadius: token.borderRadiusLG,
                  fontWeight: 600,
                }}
              >
                生成图片
                <span style={{ opacity: 0.72, fontSize: 11, marginLeft: 6 }}>
                  {hotkeyLabel("generate")}
                </span>
              </Button>
            )}
          </Space>
        </Space>
      </Card>

      <Card
        title={
          <Space>
            <span style={{ fontSize: 16 }}>🖼️</span>
            <span style={{ fontWeight: 600 }}>生成结果</span>
          </Space>
        }
        style={{ marginTop: 24, borderRadius: token.borderRadiusLG }}
      >
        {renderResult()}
      </Card>

      <TemplateManager open={managing} onClose={() => setManaging(false)} kind="image" />
    </div>
  );
}
