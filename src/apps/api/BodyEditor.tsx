/**
 * 请求体编辑器：none / raw(JSON·XML·HTML·Text·JS) / form-data(含文件) /
 * x-www-form-urlencoded / GraphQL / binary(文件)。
 * form-data 与 binary 的文件路径走系统选择对话框（plugin-dialog）。
 */
import { Button, Input, Radio, Select, Space, Tooltip } from "antd";
import { DeleteOutlined, FileAddOutlined, FormatPainterOutlined } from "@ant-design/icons";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";

import KvTable from "./KvTable";
import { RAW_MIMES, type ApiBody, type ApiFormField } from "./model";

interface Props {
  value: ApiBody;
  onChange: (next: ApiBody) => void;
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function prettyXml(text: string): string {
  // 仅做缩进美化：标签间插入换行 + 两空格层级
  const tokens = text.replace(/>\s*</g, ">\n<").split("\n");
  let depth = 0;
  return tokens
    .map((line) => {
      if (/^<\//.test(line)) depth = Math.max(0, depth - 1);
      const indented = "  ".repeat(depth) + line;
      if (/^<[^/!?]/.test(line) && !/\/>$/.test(line) && !/<\/[\w:.-]+>$/.test(line)) depth += 1;
      return indented;
    })
    .join("\n");
}

export default function BodyEditor({ value, onChange }: Props) {
  const b = value;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <Radio.Group
        size="small"
        value={b.kind}
        onChange={(e) => {
          const kind = e.target.value as ApiBody["kind"];
          if (kind === b.kind) return;
          switch (kind) {
            case "none":
              onChange({ kind: "none" });
              break;
            case "raw":
              onChange({ kind: "raw", mime: "application/json", content: "" });
              break;
            case "formdata":
              onChange({ kind: "formdata", fields: [] });
              break;
            case "urlencoded":
              onChange({ kind: "urlencoded", items: [] });
              break;
            case "graphql":
              onChange({ kind: "graphql", query: "", variables: "" });
              break;
            case "binary":
              onChange({ kind: "binary", path: "" });
              break;
          }
        }}
        optionType="button"
        options={[
          { value: "none", label: "无" },
          { value: "raw", label: "raw" },
          { value: "formdata", label: "form-data" },
          { value: "urlencoded", label: "x-www-form-urlencoded" },
          { value: "graphql", label: "GraphQL" },
          { value: "binary", label: "binary" },
        ]}
      />

      {b.kind === "raw" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <Space size={8}>
            <Select
              size="small"
              style={{ width: 140 }}
              value={b.mime}
              options={RAW_MIMES}
              onChange={(mime) => onChange({ ...b, mime })}
              aria-label="raw 内容类型"
            />
            {b.mime === "application/json" && (
              <Tooltip title="格式化 JSON">
                <Button
                  size="small"
                  icon={<FormatPainterOutlined />}
                  aria-label="格式化 JSON"
                  onClick={() => onChange({ ...b, content: prettyJson(b.content) })}
                >
                  格式化
                </Button>
              </Tooltip>
            )}
            {b.mime === "application/xml" && (
              <Button
                size="small"
                icon={<FormatPainterOutlined />}
                aria-label="美化 XML"
                onClick={() => onChange({ ...b, content: prettyXml(b.content) })}
              >
                美化
              </Button>
            )}
          </Space>
          <Input.TextArea
            value={b.content}
            onChange={(e) => onChange({ ...b, content: e.target.value })}
            placeholder="请求体内容"
            autoSize={{ minRows: 8, maxRows: 20 }}
            style={{ fontFamily: "Consolas, monospace", fontSize: 13 }}
          />
        </div>
      )}

      {b.kind === "formdata" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {b.fields.length === 0 && (
            <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>暂无字段</div>
          )}
          {b.fields.map((f: ApiFormField, idx) => (
            <div key={idx} style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={f.enabled}
                onChange={(e) =>
                  onChange({
                    ...b,
                    fields: b.fields.map((x, i) => (i === idx ? { ...x, enabled: e.target.checked } : x)),
                  })
                }
                aria-label="启用该字段"
              />
              <Input
                size="small"
                style={{ width: 180 }}
                value={f.key}
                placeholder="键"
                onChange={(e) =>
                  onChange({
                    ...b,
                    fields: b.fields.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)),
                  })
                }
              />
              <Select
                size="small"
                style={{ width: 82 }}
                value={f.isFile ? "file" : "text"}
                options={[
                  { value: "text", label: "text" },
                  { value: "file", label: "file" },
                ]}
                onChange={(t) =>
                  onChange({
                    ...b,
                    fields: b.fields.map((x, i) => (i === idx ? { ...x, isFile: t === "file" } : x)),
                  })
                }
                aria-label="字段类型"
              />
              {f.isFile ? (
                <Button
                  size="small"
                  icon={<FileAddOutlined />}
                  aria-label="选择文件"
                  onClick={async () => {
                    const picked = await openFileDialog({ multiple: false });
                    if (typeof picked === "string") {
                      onChange({
                        ...b,
                        fields: b.fields.map((x, i) => (i === idx ? { ...x, value: picked } : x)),
                      });
                    }
                  }}
                >
                  {f.value ? f.value.split(/[\\/]/).pop() : "选择文件"}
                </Button>
              ) : (
                <Input
                  size="small"
                  style={{ flex: 1, minWidth: 0 }}
                  value={f.value}
                  placeholder="值"
                  onChange={(e) =>
                    onChange({
                      ...b,
                      fields: b.fields.map((x, i) => (i === idx ? { ...x, value: e.target.value } : x)),
                    })
                  }
                />
              )}
              <Button
                size="small"
                type="text"
                danger
                aria-label="删除该字段"
                onClick={() => onChange({ ...b, fields: b.fields.filter((_, i) => i !== idx) })}
                icon={<DeleteOutlined />}
              />
            </div>
          ))}
          <div>
            <Button
              size="small"
              type="dashed"
              onClick={() => onChange({ ...b, fields: [...b.fields, { key: "", value: "", isFile: false, enabled: true }] })}
            >
              添加字段
            </Button>
          </div>
        </div>
      )}

      {b.kind === "urlencoded" && <KvTable value={b.items} onChange={(items) => onChange({ ...b, items })} />}

      {b.kind === "graphql" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <Input.TextArea
            value={b.query}
            onChange={(e) => onChange({ ...b, query: e.target.value })}
            placeholder={"query { ... }"}
            autoSize={{ minRows: 6, maxRows: 16 }}
            style={{ fontFamily: "Consolas, monospace", fontSize: 13 }}
          />
          <Input.TextArea
            value={b.variables}
            onChange={(e) => onChange({ ...b, variables: e.target.value })}
            placeholder='variables（JSON，可留空）如 {"id": 1}'
            autoSize={{ minRows: 3, maxRows: 8 }}
            style={{ fontFamily: "Consolas, monospace", fontSize: 13 }}
          />
        </div>
      )}

      {b.kind === "binary" && (
        <Space size={8}>
          <Button
            icon={<FileAddOutlined />}
            aria-label="选择二进制文件"
            onClick={async () => {
              const picked = await openFileDialog({ multiple: false });
              if (typeof picked === "string") onChange({ kind: "binary", path: picked });
            }}
          >
            {b.path ? b.path.split(/[\\/]/).pop()! : "选择文件"}
          </Button>
          {b.path && (
            <span style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>{b.path}</span>
          )}
        </Space>
      )}
    </div>
  );
}
