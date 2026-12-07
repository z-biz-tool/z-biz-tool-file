import { useState, useMemo, useEffect, useRef } from "react";
import {
  Modal,
  Input,
  Table,
  Segmented,
  Checkbox,
  InputNumber,
  Space,
  Progress,
  Button,
  Typography,
  App as AntdApp,
} from "antd";
import type { FileEntry } from "../stores/fileStore";
import { computeNewName, type RenameMode, type RenameOptions } from "../utils/renameModel";
import { useOperation } from "../hooks/useOperation";
import { describeProgress, isTerminal } from "../utils/operationModel";
import { errorText } from "../utils/errorText";

interface Props {
  open: boolean;
  onClose: () => void;
  onRefresh: () => void;
  files: FileEntry[];
}

const MODE_OPTIONS: { label: string; value: RenameMode }[] = [
  { label: "查找替换", value: "find_replace" },
  { label: "前缀后缀", value: "prefix_suffix" },
  { label: "自动编号", value: "auto_number" },
];

export default function BatchRename({ open, onClose, onRefresh, files }: Props) {
  const { message } = AntdApp.useApp();
  const [mode, setMode] = useState<RenameMode>("find_replace");
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [prefix, setPrefix] = useState("");
  const [suffix, setSuffix] = useState("");
  const [startNumber, setStartNumber] = useState(1);
  const [step, setStep] = useState(1);
  const [digits, setDigits] = useState(2);
  const [loading, setLoading] = useState(false);
  const operation = useOperation();

  const renameOptions: RenameOptions = useMemo(
    () => ({
      mode,
      findText,
      replaceText,
      caseSensitive,
      prefix,
      suffix,
      startNumber,
      step,
      digits,
    }),
    [mode, findText, replaceText, caseSensitive, prefix, suffix, startNumber, step, digits]
  );

  const previewData = useMemo(() => {
    return files.map((file, index) => {
      const newName = computeNewName(file.name, index, renameOptions);
      return {
        key: file.path,
        original: file.name,
        renamed: newName,
        changed: newName !== file.name,
      };
    });
  }, [files, renameOptions]);

  const hasChanges = previewData.some((item) => item.changed);

  /**
   * 为什么收尾要用 effect 而不是「在 handleOk 里等」：
   *
   * 旧实现是 `await new Promise(resolve => { setInterval(() => { if (!operation.running) resolve() }, 120) })`，
   * 而 `operation` 是**点击那一刻的渲染快照** —— `start()` 之后的 running 变化只体现在下一次渲染里，
   * 这个闭包里的 `operation.running` 永远是 false，于是 interval 第一跳就 resolve；
   * 紧接着读的 `operation.progress` 同样是陈旧的 null，落进 else 分支 ⇒
   * **后台还在改名，界面已经弹「批量重命名完成」、刷新列表并关窗**。
   * 用户点「停止」也一样：promise 照样 resolve，照样报完成并关窗（违反契约二「关闭后不得回写」）。
   */
  const startedRef = useRef(false);
  const disposedRef = useRef(false);
  useEffect(
    () => () => {
      disposedRef.current = true;
    },
    []
  );

  const handleOk = async () => {
    if (!hasChanges) {
      message.warning("没有需要重命名的文件");
      return;
    }
    setLoading(true);
    operation.reset();
    const operationId = await operation.start(
      "rename",
      files.map((f) => f.path),
      {
        mode,
        findText,
        replaceText,
        prefix,
        suffix,
        startNumber,
        step,
        digits,
        caseSensitive,
      }
    );
    if (!operationId) {
      setLoading(false);
      message.error(`批量重命名失败：${errorText(operation.error ?? "启动失败")}`);
      return;
    }
    // 命令立刻返回任务 id，真正的改名在后台跑；收尾交给下面那个 effect，
    // 它读的是**最新渲染**的 progress，而不是这里的陈旧快照。
    startedRef.current = true;
  };

  // 任务到终态才提示 / 刷新 / 关窗
  useEffect(() => {
    if (!startedRef.current) return;
    const p = operation.progress;
    if (!p || !isTerminal(p.phase)) return;
    startedRef.current = false;
    setLoading(false);
    // 面板已经关了（或组件已卸载）：不得回写已关闭的视图
    if (disposedRef.current || !open) return;
    if (p.phase === "cancelled") {
      message.warning(`批量重命名已取消（已处理 ${p.processed} / ${p.total} 个）`);
    } else if (p.phase === "error") {
      message.error(`批量重命名失败：${errorText(p.message)}`);
    } else if (p.failed > 0) {
      // 有失败项就不能只说「完成」——契约一.3「不假成功」
      message.warning(`批量重命名完成：成功 ${p.succeeded} 个，失败 ${p.failed} 个`);
    } else {
      message.success(`批量重命名完成（${p.succeeded} 个文件）`);
    }
    onRefresh();
    onClose();
    // message / onRefresh / onClose 是父组件传进来的稳定回调；progress 与 open 才是真正的触发条件
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operation.progress, open]);

  const columns = [
    {
      title: "原文件名",
      dataIndex: "original",
      key: "original",
      ellipsis: true,
    },
    {
      title: "新文件名",
      dataIndex: "renamed",
      key: "renamed",
      ellipsis: true,
      render: (text: string, record: (typeof previewData)[number]) =>
        record.changed ? (
          <Typography.Text type="success">{text}</Typography.Text>
        ) : (
          <Typography.Text type="secondary">{text}</Typography.Text>
        ),
    },
  ];

  const renderModeContent = () => {
    switch (mode) {
      case "find_replace":
        return (
          <Space orientation="vertical" style={{ width: "100%" }} size="middle">
            <div>
              <div style={{ marginBottom: 4, fontWeight: 500 }}>查找</div>
              <Input
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                placeholder="输入要查找的文本"
              />
            </div>
            <div>
              <div style={{ marginBottom: 4, fontWeight: 500 }}>替换为</div>
              <Input
                value={replaceText}
                onChange={(e) => setReplaceText(e.target.value)}
                placeholder="输入替换后的文本"
              />
            </div>
            <Checkbox
              checked={caseSensitive}
              onChange={(e) => setCaseSensitive(e.target.checked)}
            >
              区分大小写
            </Checkbox>
          </Space>
        );
      case "prefix_suffix":
        return (
          <Space orientation="vertical" style={{ width: "100%" }} size="middle">
            <div>
              <div style={{ marginBottom: 4, fontWeight: 500 }}>前缀</div>
              <Input
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder="添加到文件名前（保留扩展名）"
              />
            </div>
            <div>
              <div style={{ marginBottom: 4, fontWeight: 500 }}>后缀</div>
              <Input
                value={suffix}
                onChange={(e) => setSuffix(e.target.value)}
                placeholder="添加到扩展名前"
              />
            </div>
          </Space>
        );
      case "auto_number":
        return (
          <Space orientation="vertical" style={{ width: "100%" }} size="middle">
            <div style={{ display: "flex", gap: 16 }}>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontWeight: 500 }}>起始编号</div>
                <InputNumber
                  min={0}
                  value={startNumber}
                  onChange={(v) => setStartNumber(v ?? 1)}
                  style={{ width: "100%" }}
                />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontWeight: 500 }}>步长</div>
                <InputNumber
                  min={1}
                  value={step}
                  onChange={(v) => setStep(v ?? 1)}
                  style={{ width: "100%" }}
                />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontWeight: 500 }}>位数</div>
                <InputNumber
                  min={1}
                  max={10}
                  value={digits}
                  onChange={(v) => setDigits(v ?? 2)}
                  style={{ width: "100%" }}
                />
              </div>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              编号将插入到文件名末尾、扩展名之前，不足位数用 0 补齐。例如：文件{startNumber.toString().padStart(digits, "0")}.txt
            </Typography.Text>
          </Space>
        );
    }
  };

  return (
    <Modal
      title="批量重命名"
      open={open}
      onOk={handleOk}
      onCancel={operation.running ? () => void operation.cancel() : onClose}
      okText="应用重命名"
      cancelText={operation.running ? "停止" : "取消"}
      confirmLoading={loading}
      okButtonProps={{ disabled: !hasChanges || operation.running }}
      width={700}
    >
      <Space orientation="vertical" style={{ width: "100%" }} size="middle">
        <Segmented
          options={MODE_OPTIONS}
          value={mode}
          onChange={(v) => setMode(v as RenameMode)}
        />

        {renderModeContent()}

        {/* 进行中的进度与取消入口：没有这一段，用户只能看着转圈等它跑完 */}
        {operation.running && operation.progress && (
          <div>
            <Progress
              percent={operation.progress.percent}
              status="active"
            />
            <Typography.Text type="secondary">
              {describeProgress(operation.progress)}
            </Typography.Text>
            <Button
              size="small"
              danger
              style={{ marginLeft: 12 }}
              onClick={() => void operation.cancel()}
            >
              停止
            </Button>
          </div>
        )}

        <div>
          <Typography.Text
            type="secondary"
            style={{ marginBottom: 8, display: "block" }}
          >
            预览（共 {files.length} 个文件，{previewData.filter((d) => d.changed).length} 个将变更）
          </Typography.Text>
          <Table
            columns={columns}
            dataSource={previewData}
            pagination={false}
            size="small"
            scroll={{ y: 280 }}
          />
        </div>
      </Space>
    </Modal>
  );
}
