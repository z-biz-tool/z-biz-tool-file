import { useCallback, useEffect, useMemo, useState } from "react";
import {
  App as AntdApp,
  Button,
  Empty,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { DeleteOutlined, SaveOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { errorText } from "../utils/errorText";

interface PdfAnnotation {
  page: number;
  id: number;
  kind: string;
  contents: string;
  author: string;
  date: string;
  has_quadpoints: boolean;
}

interface PdfFormField {
  name: string;
  full_name: string;
  kind: string;
  value: string;
  options: string[];
  read_only: boolean;
}

interface Props {
  filePath: string;
  pageCount: number;
}

const KIND_LABEL: Record<string, string> = {
  Text: "便签",
  Highlight: "高亮",
  FreeText: "文字",
  Square: "矩形",
  Circle: "圆形",
  Ink: "手绘",
  Line: "线条",
  Stamp: "图章",
  Underline: "下划线",
  StrikeOut: "删除线",
  Squiggly: "波浪线",
  FileAttachment: "附件",
};

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

/** D:20261218090000+00'00' → 2026-12-18 09:00 */
function formatDate(raw: string): string {
  const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(raw);
  if (!match) return raw;
  const [, y, m, d, hh, mm] = match;
  return `${y}-${m}-${d}${hh ? " " + hh : ""}${mm ? ":" + mm : ""}`;
}

/** 原名.pdf → 原名_edited.pdf：写命令一律另存，不覆写原件 */
function editedPath(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  const base = dot > 0 ? filePath.slice(0, dot) : filePath;
  return `${base}_edited.pdf`;
}

export default function PdfEditPanel({ filePath, pageCount }: Props) {
  const { message } = AntdApp.useApp();
  const [annots, setAnnots] = useState<PdfAnnotation[] | null>(null);
  const [annotBusy, setAnnotBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [notePage, setNotePage] = useState(1);
  const [noteText, setNoteText] = useState("");
  const [author, setAuthor] = useState("");
  const [fields, setFields] = useState<PdfFormField[] | null>(null);
  const [fieldBusy, setFieldBusy] = useState(false);
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});

  useEffect(() => {
    setAnnotBusy(true);
    invoke<PdfAnnotation[]>("list_pdf_annotations", { path: filePath })
      .then(setAnnots)
      .catch((e) => {
        setAnnots([]);
        message.error("读取注释失败：" + errorText(e));
      })
      .finally(() => setAnnotBusy(false));
  }, [filePath, message]);

  const loadFields = useCallback(async () => {
    setFieldBusy(true);
    try {
      const list = await invoke<PdfFormField[]>("list_pdf_form_fields", {
        path: filePath,
      });
      setFields(list);
      setDraftValues(Object.fromEntries(list.map((f) => [f.full_name, f.value])));
      if (list.length === 0) message.info("这份 PDF 没有可填写的表单");
    } catch (e) {
      message.error("读取表单失败：" + errorText(e));
    } finally {
      setFieldBusy(false);
    }
  }, [filePath, message]);

  const pickOutput = useCallback(async () => {
    const target = editedPath(filePath);
    const sel = await saveDialog({
      title: "另存为",
      defaultPath: target,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!sel) return null;
    if (sel === filePath) {
      message.warning("输出文件与原件相同，请换一个文件名");
      return null;
    }
    return sel;
  }, [filePath, message]);

  const deleteSelected = useCallback(async () => {
    if (selectedIds.length === 0) return;
    const output = await pickOutput();
    if (!output) return;
    setAnnotBusy(true);
    try {
      const count = await invoke<number>("delete_pdf_annotations", {
        inputPath: filePath,
        outputPath: output,
        ids: selectedIds,
      });
      message.success(`已删除 ${count} 条注释，另存到: ${output}`);
      setSelectedIds([]);
    } catch (e) {
      message.error("删除注释失败：" + errorText(e));
    } finally {
      setAnnotBusy(false);
    }
  }, [filePath, message, pickOutput, selectedIds]);

  const addNote = useCallback(async () => {
    if (!noteText.trim()) {
      message.warning("请输入便签内容");
      return;
    }
    const output = await pickOutput();
    if (!output) return;
    setAnnotBusy(true);
    try {
      // 便签位置固定落在页面右上角：v1 不做画布上点选定位（iframe
      // 跨域拿不到点击坐标），需要精确定位等引入 pdf.js 后再说
      await invoke("add_pdf_note", {
        inputPath: filePath,
        outputPath: output,
        page: notePage,
        x: 40,
        y: 780,
        text: noteText.trim(),
        author: author.trim(),
      });
      message.success(`已添加便签，另存到: ${output}`);
      setNoteText("");
    } catch (e) {
      message.error("添加便签失败：" + errorText(e));
    } finally {
      setAnnotBusy(false);
    }
  }, [author, filePath, message, notePage, noteText, pickOutput]);

  const fillFields = useCallback(async () => {
    if (!fields) return;
    const values = fields
      .filter((f) => !f.read_only && f.kind !== "Signature")
      .map((f) => ({
        name: f.full_name,
        value: draftValues[f.full_name] ?? "",
      }));
    if (values.length === 0) {
      message.info("没有可填写的字段");
      return;
    }
    const output = await pickOutput();
    if (!output) return;
    setFieldBusy(true);
    try {
      const count = await invoke<number>("fill_pdf_form_fields", {
        inputPath: filePath,
        outputPath: output,
        values,
      });
      message.success(`已填写 ${count} 个字段，另存到: ${output}`);
    } catch (e) {
      message.error("填写表单失败：" + errorText(e));
    } finally {
      setFieldBusy(false);
    }
  }, [draftValues, fields, filePath, message, pickOutput]);

  const annotTable = useMemo(
    () => (
      <>
        <Table<PdfAnnotation>
          size="small"
          rowKey="id"
          loading={annotBusy && annots === null}
          dataSource={annots ?? []}
          locale={{ emptyText: <Empty description="没有注释" /> }}
          pagination={annots && annots.length > 8 ? { pageSize: 8 } : false}
          rowSelection={{
            selectedRowKeys: selectedIds,
            onChange: (keys) => setSelectedIds(keys as number[]),
          }}
          columns={[
            {
              title: "页",
              dataIndex: "page",
              width: 44,
            },
            {
              title: "类型",
              dataIndex: "kind",
              width: 72,
              render: (kind: string) => <Tag>{kindLabel(kind)}</Tag>,
            },
            {
              title: "内容",
              dataIndex: "contents",
              ellipsis: true,
              render: (text: string, record) => (
                <Typography.Text
                  ellipsis={{ tooltip: `${text}${record.author ? ` — ${record.author}` : ""}` }}
                  style={{ maxWidth: 180 }}
                >
                  {text || "—"}
                </Typography.Text>
              ),
            },
            {
              title: "作者",
              dataIndex: "author",
              width: 90,
              ellipsis: true,
            },
            {
              title: "日期",
              dataIndex: "date",
              width: 120,
              render: (raw: string) => (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {formatDate(raw)}
                </Typography.Text>
              ),
            },
          ]}
        />
        <Button
          aria-label="删除选中注释"
          block
          danger
          disabled={selectedIds.length === 0 || annotBusy}
          icon={<DeleteOutlined />}
          loading={annotBusy && selectedIds.length > 0}
          onClick={deleteSelected}
          style={{ marginTop: 8 }}
        >
          删除选中（{selectedIds.length}）并另存
        </Button>
      </>
    ),
    [annots, annotBusy, deleteSelected, selectedIds],
  );

  const noteForm = useMemo(
    () => (
      <Space direction="vertical" style={{ width: "100%" }} size={8}>
        <Space size={8}>
          <span>页码</span>
          <InputNumber
            aria-label="便签页码"
            min={1}
            max={Math.max(pageCount, 1)}
            value={notePage}
            onChange={(v) => v && setNotePage(v)}
            style={{ width: 80 }}
          />
          <span>作者</span>
          <Input
            aria-label="便签作者"
            placeholder="可选"
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            style={{ width: 140 }}
          />
        </Space>
        <Input.TextArea
          aria-label="便签内容"
          rows={4}
          placeholder="便签内容"
          value={noteText}
          onChange={(e) => setNoteText(e.target.value)}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          便签固定放在所选页的左上角；结果另存为新文件，不覆盖原件。
        </Typography.Text>
        <Button
          aria-label="添加便签"
          block
          type="primary"
          disabled={annotBusy}
          icon={<SaveOutlined />}
          loading={annotBusy && !!noteText.trim()}
          onClick={addNote}
        >
          添加并另存
        </Button>
      </Space>
    ),
    [addNote, annotBusy, author, notePage, noteText, pageCount],
  );

  const formPanel = useMemo(() => {
    if (!fields) {
      return (
        <Space direction="vertical" style={{ width: "100%" }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            读取 PDF 里的 AcroForm 表单字段后即可直接填写，结果另存为新文件。
          </Typography.Text>
          <Button block loading={fieldBusy} onClick={loadFields}>
            读取表单字段
          </Button>
        </Space>
      );
    }
    if (fields.length === 0) {
      return <Empty description="这份 PDF 没有表单" />;
    }
    return (
      <Space direction="vertical" style={{ width: "100%" }} size={8}>
        <Space direction="vertical" style={{ width: "100%" }} size={6}>
          {fields.map((field) => {
            const disabled = field.read_only || field.kind === "Signature";
            const label = `${field.full_name}（${field.kind}）`;
            return (
              <div key={field.full_name}>
                <Typography.Text
                  ellipsis={{ tooltip: label }}
                  style={{ fontSize: 12, maxWidth: 300, display: "block" }}
                  type={disabled ? "secondary" : undefined}
                >
                  {label}
                </Typography.Text>
                {field.kind === "CheckBox" ? (
                  <Switch
                    aria-label={label}
                    checked={
                      draftValues[field.full_name] === "on" ||
                      (!!draftValues[field.full_name] &&
                        draftValues[field.full_name] !== "/Off")
                    }
                    disabled={disabled}
                    // 勾选传不带 / 的占位值：后端会取字段外观键里的真实 on 值
                    // （可能是 /Checked /Yes …），不赌任何一个固定名
                    onChange={(on) =>
                      setDraftValues((prev) => ({
                        ...prev,
                        [field.full_name]: on ? "on" : "/Off",
                      }))
                    }
                  />
                ) : field.options.length > 0 ? (
                  <Select
                    aria-label={label}
                    style={{ width: "100%" }}
                    value={draftValues[field.full_name] || undefined}
                    disabled={disabled}
                    placeholder="选择…"
                    options={field.options.map((opt) => ({ value: opt, label: opt }))}
                    onChange={(v) =>
                      setDraftValues((prev) => ({ ...prev, [field.full_name]: v }))
                    }
                  />
                ) : (
                  <Input
                    aria-label={label}
                    value={draftValues[field.full_name]}
                    disabled={disabled}
                    onChange={(e) =>
                      setDraftValues((prev) => ({
                        ...prev,
                        [field.full_name]: e.target.value,
                      }))
                    }
                  />
                )}
              </div>
            );
          })}
        </Space>
        <Button
          aria-label="填写表单并另存"
          block
          type="primary"
          loading={fieldBusy}
          onClick={fillFields}
        >
          填写并另存
        </Button>
      </Space>
    );
  }, [draftValues, fieldBusy, fields, fillFields, loadFields]);

  return (
    <Tabs
      size="small"
      items={[
        { key: "annots", label: "注释", children: annotTable },
        { key: "note", label: "便签", children: noteForm },
        { key: "form", label: "表单", children: formPanel },
      ]}
      tabBarStyle={{ marginTop: 4 }}
    />
  );
}
