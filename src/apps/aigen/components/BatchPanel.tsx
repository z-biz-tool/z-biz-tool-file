/**
 * 批量生成面板（02 §7，任务 T-Batch）。
 *
 * 一次提交多行提示词，逐条执行；整体进度 + 单条重试/取消。
 * 启动前必须确认「将发起 N 次请求」（04 §8.2 成本控制）。
 */

import { useMemo } from "react";
import {
  Alert,
  Button,
  Card,
  Input,
  Popconfirm,
  Progress,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ClearOutlined,
  DownloadOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StopOutlined,
} from "@ant-design/icons";
import { EXPORT_FILTERS, exportResult, stamp } from "../_shared/export";
import { useFeedback } from "../_shared";
import { useAIGenStore, useModelOptions, type GenKind } from "../stores/aiStore";
import { useBatchStore, type BatchItem } from "../stores/batchStore";
import { useFormField } from "../stores/uiStore";
import { useHotkeyScope } from "../_shared/hotkeys";

const { TextArea } = Input;
const { Text, Paragraph } = Typography;

const KINDS: { value: GenKind; label: string }[] = [
  { value: "text", label: "文本写作" },
  { value: "image", label: "图片生成" },
];

const STATUS_TAG: Record<string, { color: string; label: string }> = {
  queued: { color: "default", label: "排队中" },
  running: { color: "processing", label: "生成中" },
  succeeded: { color: "success", label: "成功" },
  failed: { color: "error", label: "失败" },
  cancelled: { color: "warning", label: "已取消" },
};

export default function BatchPanel() {
  const { message, modal } = useFeedback();
  const [kind, setKind] = useFormField("batch", "kind");
  const [modelRaw, setModelRaw] = useFormField("batch", "model");
  const [raw, setRaw] = useFormField("batch", "raw");
  // 表单里"跟随服务商默认"是 undefined，草稿层只能存 string，故在面板侧换算
  const model = modelRaw || undefined;
  const items = useBatchStore((s) => s.items);
  const running = useBatchStore((s) => s.running);
  const start = useBatchStore((s) => s.start);
  const retry = useBatchStore((s) => s.retry);
  const cancel = useBatchStore((s) => s.cancel);
  const cancelAll = useBatchStore((s) => s.cancelAll);
  const clear = useBatchStore((s) => s.clear);
  const { options: providerModels } = useModelOptions(kind);
  const openConfig = useAIGenStore((s) => s.openConfig);

  const prompts = useMemo(
    () =>
      raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    [raw]
  );
  const succeeded = items.filter((i) => i.status === "succeeded").length;
  const failed = items.filter((i) => i.status === "failed").length;
  const done = items.filter((i) => i.status !== "queued" && i.status !== "running").length;

  const confirmAndStart = () => {
    if (!prompts.length) {
      message.warning("请至少输入一行提示词");
      return;
    }
    const spec = KINDS.find((k) => k.value === kind)!;
    // start() 会整批覆盖上一批：已有结果时必须先说清「会被丢掉多少条」
    const overwriting = items.length;
    // 04 §8.2：批量执行前给出请求数确认
    modal.confirm({
      title: `将发起 ${prompts.length} 次请求`,
      content: (
        <Space orientation="vertical" size={4}>
          <Text>类型：{spec.label}</Text>
          <Text>模型：{model ?? (providerModels?.length ? providerModels[0].value : "服务商默认")}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            上游并发受全局闸门限制（同时最多 2 条），超出的会在服务端排队
          </Text>
          {overwriting > 0 && (
            <Text type="danger" style={{ fontSize: 12 }}>
              当前队列里的 {overwriting} 条结果（含已成功的 {succeeded} 条）会被这次新批次整体覆盖，无法找回。
            </Text>
          )}
        </Space>
      ),
      okText: overwriting > 0 ? `覆盖并开始批量` : "开始批量",
      okButtonProps: overwriting > 0 ? { danger: true } : undefined,
      cancelText: "取消",
      // antd 6：顶层 autoFocusButton 已废弃，焦点默认落在「取消」上（要花额度的那一步不该是默认项）
      focusable: { autoFocusButton: "cancel" },
      onOk: () => {
        const params =
          kind === "image"
            ? { count: 1, size: "1024x1024", model }
            : { model, temperature: 0.7, maxTokens: 1024 };
        start(kind, prompts, params);
      },
    });
  };

  // 全局键位在这一页的落点：⌘⏎ 仍走「确认后才开跑」那条路径，⌘. 取消整批
  useHotkeyScope({ generate: () => confirmAndStart(), cancel: () => cancelAll() });

  return (
    <div style={{ maxWidth: 980, margin: "0 auto" }}>
      <Card
        title="批量生成"
        extra={
          <Space>
            {items.length > 0 && (
              <>
                <Text type="secondary" style={{ fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                  成功 {succeeded} / 失败 {failed} / 共 {items.length}
                </Text>
                {/* 破坏性操作：整批结果直接丢弃，必须二次确认并说清条数 */}
                <Popconfirm
                  title={`清空这 ${items.length} 条批量结果？`}
                  description={`其中 ${succeeded} 条已成功、${failed} 条失败；清空后无法找回，未导出的结果会一并丢失。`}
                  okText="清空"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={clear}
                >
                  <Button size="small" icon={<ClearOutlined />} disabled={running}>
                    清空
                  </Button>
                </Popconfirm>
              </>
            )}
          </Space>
        }
      >
        <Space orientation="vertical" style={{ width: "100%" }} size="middle">
          <Space wrap size="middle">
            <Select
              value={kind}
              onChange={(v) => setKind(v)}
              options={KINDS.map((k) => ({ value: k.value, label: k.label }))}
              style={{ width: 140 }}
              size="large"
            />
            <Select
              allowClear
              placeholder="模型（默认取服务商第一个）"
              value={model}
              onChange={(v) => setModelRaw(v ?? "")}
              style={{ minWidth: 260 }}
              size="large"
              options={providerModels ?? []}
            />
            <Button
              type="primary"
              size="large"
              icon={<PlayCircleOutlined />}
              onClick={confirmAndStart}
              disabled={running}
              loading={running}
            >
              开始批量
            </Button>
            {running && (
              <Button danger size="large" icon={<StopOutlined />} onClick={cancelAll}>
                全部取消
              </Button>
            )}
          </Space>

          <div>
            <Text strong>提示词清单（每行一条）</Text>
            <TextArea
              rows={8}
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              placeholder={"写一段关于秋天的短文\n介绍 Tauri 的桌面端优势\n一只橘猫在窗台晒太阳"}
              style={{ marginTop: 8 }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              已识别 {prompts.length} 条提示词
            </Text>
          </div>

          {prompts.length > 20 && (
            <Alert
              type="warning"
              showIcon
              message={`本次将发起 ${prompts.length} 次上游请求，注意额度消耗`}
            />
          )}
        </Space>
      </Card>

      {items.length > 0 && (
        <Card title="执行队列" style={{ marginTop: 16 }}>
          <Progress
            percent={Math.round((done / items.length) * 100)}
            status={running ? "active" : failed ? "exception" : "success"}
            style={{ marginBottom: 16 }}
          />
          <Table<BatchItem>
            size="small"
            rowKey="key"
            dataSource={items}
            pagination={{ pageSize: 10, size: "small" }}
            columns={[
              {
                title: "提示词",
                dataIndex: "prompt",
                render: (p: string) => (
                  <Paragraph ellipsis={{ rows: 2, tooltip: p }} style={{ marginBottom: 0 }}>
                    {p}
                  </Paragraph>
                ),
              },
              {
                title: "状态",
                dataIndex: "status",
                width: 96,
                render: (s: string, row) => (
                  <Tooltip title={row.error ? `${row.error.code}：${row.error.message}` : undefined}>
                    <Tag color={STATUS_TAG[s]?.color}>{STATUS_TAG[s]?.label ?? s}</Tag>
                  </Tooltip>
                ),
              },
              {
                title: "结果",
                dataIndex: "result",
                render: (r: string | null, row) =>
                  row.status === "succeeded" ? (
                    <Paragraph
                      ellipsis={{ rows: 2, tooltip: r ?? undefined }}
                      style={{ marginBottom: 0, fontSize: 12 }}
                    >
                      {r}
                    </Paragraph>
                  ) : (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {row.error?.message ?? "—"}
                    </Text>
                  ),
              },
              {
                title: "耗时",
                dataIndex: "durationMs",
                width: 80,
                render: (d: number | null) => (
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>
                    {d ? `${(d / 1000).toFixed(1)}s` : "—"}
                  </span>
                ),
              },
              {
                title: "操作",
                key: "ops",
                width: 120,
                render: (_, row) => (
                  <Space size={4}>
                    {(row.status === "running" || row.status === "queued") && (
                      <Button size="small" danger icon={<StopOutlined />} aria-label="取消这一条生成" onClick={() => cancel(row.key)} />
                    )}
                    {row.status === "failed" && (
                      <Tooltip title="重试这一条">
                        <Button size="small" icon={<ReloadOutlined />} aria-label="重试这一条" onClick={() => retry(row.key)} />
                      </Tooltip>
                    )}
                    {row.status === "succeeded" && row.kind === "text" && row.result && (
                      <Tooltip title="导出这一条">
                        <Button
                          size="small"
                          icon={<DownloadOutlined />}
                          aria-label="导出这一条"
                          onClick={() =>
                            void exportResult({
                              defaultName: `aigen-batch-${stamp()}.md`,
                              filters: EXPORT_FILTERS.text,
                              text: row.result ?? "",
                            })
                          }
                        />
                      </Tooltip>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        </Card>
      )}

      {items.length === 0 && !providerModels?.length && (
        <Alert
          style={{ marginTop: 16 }}
          type="info"
          showIcon
          message="还没配置服务商"
          description={
            <Button size="small" type="link" onClick={openConfig}>
              去「服务商与密钥」添加
            </Button>
          }
        />
      )}
    </div>
  );
}
