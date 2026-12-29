/**
 * 响应查看器：状态条（状态码/耗时/大小）+ Body（pretty/raw/图片预览）+
 * Headers 列表 + 保存响应体到文件。文本体自动 JSON 高亮；图片类型直接预览。
 */
import { useMemo, useState } from "react";
import { Button, Empty, Segmented, Table, Tag } from "antd";
import { DownloadOutlined } from "@ant-design/icons";

import type { ApiResponse } from "./model";

interface Props {
  response: ApiResponse | null;
  sending: boolean;
  error: string | null;
  onSave: () => void;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeText(b64: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(base64ToBytes(b64));
  } catch {
    return atob(b64);
  }
}

/** 极简 JSON 语法高亮：值按类型着色，键蓝色，不引战不引依赖 */
function highlightJson(text: string): { __html: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    JSON.parse(trimmed);
  } catch {
    return null;
  }
  const escaped = trimmed
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const html = escaped.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      let cls = "tok-num";
      if (match.startsWith('"')) cls = match.endsWith(":") ? "tok-key" : "tok-str";
      else if (/true|false/.test(match)) cls = "tok-bool";
      else if (/null/.test(match)) cls = "tok-null";
      return `<span class="${cls}">${match}</span>`;
    },
  );
  return { __html: html };
}

function statusColor(status: number): string {
  if (status >= 200 && status < 300) return "#33d17a";
  if (status >= 300 && status < 400) return "#2f88ff";
  if (status >= 400 && status < 500) return "#ff9f1a";
  if (status >= 500) return "#ff4646";
  return "#8c8c8c";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export default function ResponseViewer({ response, sending, error, onSave }: Props) {
  const [view, setView] = useState<"pretty" | "raw">("pretty");
  const [bodyTab, setBodyTab] = useState<"body" | "headers">("body");
  const bodyText = useMemo(
    () => (response?.isText ? decodeText(response.bodyBase64) : ""),
    [response],
  );
  const contentType = useMemo(
    () =>
      response?.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "",
    [response],
  );
  const isImage = contentType.startsWith("image/") && !!response;

  const highlighted = useMemo(
    () => (view === "pretty" && response?.isText ? highlightJson(bodyText) : null),
    [view, response, bodyText],
  );

  if (sending) {
    return (
      <div style={{ padding: 24, color: "var(--ant-color-text-tertiary)" }}>请求中…</div>
    );
  }
  if (error) {
    return (
      <div
        style={{
          padding: 16,
          color: "#ff4646",
          background: "rgba(255,70,70,0.06)",
          borderRadius: 8,
          whiteSpace: "pre-wrap",
          fontFamily: "Consolas, monospace",
          fontSize: 13,
        }}
      >
        {error}
      </div>
    );
  }
  if (!response) {
    return (
      <div style={{ padding: 24 }}>
        <Empty description="点「发送」查看响应" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Tag color={statusColor(response.status)} style={{ fontWeight: 600, marginInlineEnd: 0 }}>
          {response.status} {response.reason}
        </Tag>
        <span style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
          {response.timeMs} ms · {formatSize(response.size)}
        </span>
        {response.finalUrl && (
          <span
            style={{
              color: "var(--ant-color-text-tertiary)",
              fontSize: 12,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
              minWidth: 0,
            }}
            title={response.finalUrl}
          >
            {response.finalUrl}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <Segmented
          size="small"
          value={view}
          onChange={(v) => setView(v as "pretty" | "raw")}
          options={[
            { value: "pretty", label: "美化" },
            { value: "raw", label: "原文" },
          ]}
        />
        <Button size="small" icon={<DownloadOutlined />} aria-label="保存响应体" onClick={onSave}>
          保存
        </Button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
        <div style={{ marginBottom: 4 }}>
          <Segmented
            size="small"
            block
            options={[
              { value: "body", label: "响应体" },
              { value: "headers", label: `Headers (${response.headers.length})` },
            ]}
            // 复用 view 之外再开一层 —— 用状态合并成一个二段选择更省事
            value={bodyTab}
            onChange={(v) => setBodyTab(v as "body" | "headers")}
          />
        </div>
        {bodyTab === "headers" ? (
          <Table
            size="small"
            pagination={false}
            dataSource={response.headers.map(([k, v], i) => ({ key: i, k, v }))}
            columns={[
              { title: "Header", dataIndex: "k", width: "34%", render: (k: string) => <b>{k}</b> },
              { title: "Value", dataIndex: "v", render: (v: string) => <span style={{ wordBreak: "break-all" }}>{v}</span> },
            ]}
            scroll={{ y: 200 }}
          />
        ) : isImage ? (
          <div style={{ padding: 12, overflow: "auto" }}>
            <img
              src={`data:${contentType};base64,${response.bodyBase64}`}
              alt="响应图片"
              style={{ maxWidth: "100%", borderRadius: 8 }}
            />
          </div>
        ) : response.isText ? (
          <pre
            className={highlighted ? "zbt-api-json" : undefined}
            style={{
              margin: 0,
              padding: 12,
              background: "var(--ant-color-fill-quaternary)",
              borderRadius: 8,
              overflow: "auto",
              flex: 1,
              minHeight: 120,
              fontFamily: "Consolas, monospace",
              fontSize: 13,
              lineHeight: 1.5,
              whiteSpace: highlighted ? "pre" : "pre-wrap",
              wordBreak: "break-all",
            }}
            dangerouslySetInnerHTML={highlighted ?? { __html: escapeHtml(bodyText) }}
          />
        ) : (
          <div style={{ padding: 16, color: "var(--ant-color-text-tertiary)", fontSize: 13 }}>
            二进制响应（{contentType || "未知类型"}，{formatSize(response.size)}）——点「保存」写入文件区
          </div>
        )}
      </div>
    </div>
  );
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
