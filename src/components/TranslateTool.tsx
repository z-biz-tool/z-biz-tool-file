/**
 * 翻译与朗读面板（对标 pot-app 的翻译 + TTS）。
 *
 * 三个入口：
 * - **文本翻译**：粘贴一段话，选目标语言，出译文；
 * - **截图翻译**：抓当前屏幕 → 离线 OCR（PP-OCRv6）→ 翻译 —— 配合已有的「取字」，
 *   外文软件/网页看不懂时直接抄译文；
 * - **选区翻译**：App.tsx 里的 Ctrl+Shift+T 取窗口选区塞进来（`initialText`）。
 *
 * 朗读走系统 TTS（Windows SAPI / macOS say / espeak），**本地发声**，不上云 ——
 * 翻译内容可能敏感，不该为了朗读再发一次网络请求。
 */
import { useEffect, useState } from "react";
import {
  App as AntdApp,
  Button,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Tabs,
  Typography,
  Alert,
  Row,
  Col,
} from "antd";
import {
  SoundOutlined,
  StopOutlined,
  CopyOutlined,
  ClearOutlined,
  TranslationOutlined,
  PictureOutlined,
  EditOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../utils/errorText";

const { Text } = Typography;
const { TextArea } = Input;

interface TranslateResult {
  text: string;
  from: string;
  to: string;
  engine: string;
  duration_ms: number;
}
interface LangOption {
  code: string;
  name: string;
}
interface EngineStatus {
  id: string;
  name: string;
  available: boolean;
  note: string;
}
interface OcrScreenshotResult {
  text: string;
  confidence: number;
  width: number;
  height: number;
  duration_ms: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 选区翻译：App.tsx 传进来的窗口选区文本 */
  initialText?: string;
}

export default function TranslateTool({ open, onClose, initialText }: Props) {
  const { message } = AntdApp.useApp();
  const [tab, setTab] = useState<string>("text");
  const [source, setSource] = useState("auto");
  const [target, setTarget] = useState("zh-CN");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState<TranslateResult | null>(null);
  const [langs, setLangs] = useState<LangOption[]>([]);
  const [statuses, setStatuses] = useState<EngineStatus[]>([]);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  useEffect(() => {
    if (!open) return;
    invoke<LangOption[]>("list_translate_languages").then(setLangs).catch(() => setLangs([]));
    invoke<EngineStatus[]>("translate_engine_status").then(setStatuses).catch(() => setStatuses([]));
  }, [open]);

  // 选区翻译：带文本进来就直接切到文本页并翻译
  useEffect(() => {
    if (!open || !initialText) return;
    setTab("text");
    setInput(initialText);
    void doTranslate(initialText);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialText]);

  const doTranslate = async (text: string) => {
    const src = text.trim();
    if (!src) {
      message.warning("先输入要翻译的内容");
      return;
    }
    setBusy(true);
    try {
      const res = await invoke<TranslateResult>("translate_text", {
        text: src,
        target,
        source: source === "auto" ? null : source,
      });
      setOutput(res);
    } catch (e) {
      message.error(`翻译失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const translateScreen = async () => {
    setBusy(true);
    try {
      // 先 OCR 再翻译：抓屏 → 离线识别 → 送翻译引擎
      const shot = await invoke<OcrScreenshotResult>("ocr_screenshot");
      if (!shot.text.trim()) {
        message.warning("屏幕上没识别到文字");
        return;
      }
      setTab("text");
      setInput(shot.text);
      const res = await invoke<TranslateResult>("translate_text", {
        text: shot.text,
        target,
        source: source === "auto" ? null : source,
      });
      setOutput(res);
      message.success(`识别 ${shot.text.length} 字，翻译完成`);
    } catch (e) {
      message.error(`截图翻译失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const speak = async () => {
    if (!output?.text) return;
    try {
      // 先掐掉上一次：连续点朗读会叠音
      await invoke("stop_speaking").catch(() => undefined);
      await invoke("speak_text", { text: output.text, voice: null });
      setSpeaking(true);
      message.info("开始朗读（再点一次停止）");
    } catch (e) {
      message.error(`朗读失败：${errorText(e)}`);
    }
  };

  const stopSpeak = async () => {
    try {
      await invoke("stop_speaking");
      setSpeaking(false);
    } catch (e) {
      message.error(`停止朗读失败：${errorText(e)}`);
    }
  };

  const copyOut = () => {
    if (!output?.text) return;
    void navigator.clipboard.writeText(output.text).then(() => message.success("译文已复制"));
  };

  const langOptions = [
    { value: "auto", label: "自动检测" },
    ...langs.map((l) => ({ value: l.code, label: l.name })),
  ];

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={880}
      title="翻译与朗读"
      destroyOnHidden
      footer={null}
    >
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "text",
            label: (
              <span>
                <EditOutlined /> 文本翻译
              </span>
            ),
            children: (
              <Row gutter={12}>
                <Col span={11}>
                  <TextArea
                    rows={9}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="粘贴或输入要翻译的内容…"
                  />
                </Col>
                <Col span={13}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%" }}>
                    <Space size={8} wrap>
                      <Select
                        size="small"
                        style={{ width: 130 }}
                        value={source}
                        onChange={setSource}
                        options={langOptions}
                      />
                      <TranslationOutlined />
                      <Select
                        size="small"
                        style={{ width: 130 }}
                        value={target}
                        onChange={setTarget}
                        options={langOptions.filter((o) => o.value !== "auto")}
                      />
                    </Space>
                    <div
                      style={{
                        flex: 1,
                        minHeight: 160,
                        padding: 10,
                        borderRadius: 6,
                        background: "var(--ant-color-fill-quaternary)",
                        whiteSpace: "pre-wrap",
                        overflow: "auto",
                      }}
                    >
                      {busy ? (
                        <Spin tip="翻译中…">
                          <div style={{ height: 40 }} />
                        </Spin>
                      ) : output ? (
                        <>
                          <div>{output.text}</div>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {output.engine} · {output.from} → {output.to} · {output.duration_ms}ms
                          </Text>
                        </>
                      ) : (
                        <Text type="secondary">译文显示在这里</Text>
                      )}
                    </div>
                    <Space size={8} wrap>
                      <Button
                        type="primary"
                        loading={busy}
                        onClick={() => void doTranslate(input)}
                      >
                        翻译
                      </Button>
                      <Button icon={<CopyOutlined />} disabled={!output} onClick={copyOut}>
                        复制
                      </Button>
                      <Button
                        icon={<SoundOutlined />}
                        disabled={!output}
                        loading={speaking}
                        onClick={() => void speak()}
                      >
                        朗读
                      </Button>
                      <Button icon={<StopOutlined />} disabled={!speaking} onClick={() => void stopSpeak()}>
                        停止
                      </Button>
                      <Button
                        icon={<ClearOutlined />}
                        onClick={() => {
                          setInput("");
                          setOutput(null);
                        }}
                      >
                        清空
                      </Button>
                    </Space>
                  </div>
                </Col>
              </Row>
            ),
          },
          {
            key: "screen",
            label: (
              <span>
                <PictureOutlined /> 截图翻译
              </span>
            ),
            children: (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <Alert
                  type="info"
                  showIcon
                  message="抓当前屏幕 → 离线 OCR 识别 → 翻译"
                  description="外文软件看不懂时用这个：抓屏后直接出译文。识别走本机 PP-OCRv6，不上传截图。"
                />
                <Button
                  type="primary"
                  icon={<PictureOutlined />}
                  loading={busy}
                  onClick={() => void translateScreen()}
                >
                  抓取当前屏幕并翻译
                </Button>
              </div>
            ),
          },
        ]}
      />
      {statuses.length > 0 && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          引擎：
          {statuses.map((s) => `${s.name}${s.available ? "" : "（不可用）"}`).join(" · ")}
          {statuses.some((s) => s.note) ? ` —— ${statuses.find((s) => s.note)?.note}` : ""}
        </Text>
      )}
    </Modal>
  );
}
