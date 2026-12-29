/**
 * 请求编辑器：方法 + URL + 发送行，下面 Params/Headers/Body/Auth 四个标签。
 * 发送前会做 {{变量}} 插值并合并 queryParams；保存进集合走父组件的弹窗。
 */
import { useState } from "react";
import { Button, Input, Popover, Select, Space, Tabs, Tooltip } from "antd";
import {
  CopyOutlined,
  SendOutlined,
  SettingOutlined,
  StarOutlined,
} from "@ant-design/icons";

import BodyEditor from "./BodyEditor";
import KvTable from "./KvTable";
import { METHODS, toCurl, type ApiRequestDef, type DynVars } from "./model";

interface Props {
  request: ApiRequestDef;
  vars: DynVars;
  sending: boolean;
  onChange: (patch: Partial<ApiRequestDef>) => void;
  onSend: () => void;
  onSave: () => void;
}

function SettingsPopover({
  request,
  onChange,
}: {
  request: ApiRequestDef;
  onChange: (patch: Partial<ApiRequestDef>) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, width: 260 }}>
      <label style={{ fontSize: 12 }}>
        超时（毫秒）
        <Input
          size="small"
          type="number"
          value={request.timeoutMs}
          onChange={(e) => onChange({ timeoutMs: Number(e.target.value) || 30000 })}
        />
      </label>
      <label style={{ fontSize: 12, display: "flex", gap: 6, alignItems: "center" }}>
        <input
          type="checkbox"
          checked={request.followRedirects}
          onChange={(e) => onChange({ followRedirects: e.target.checked })}
        />
        跟随重定向
      </label>
      <label style={{ fontSize: 12, display: "flex", gap: 6, alignItems: "center" }}>
        <input
          type="checkbox"
          checked={request.verifyTls}
          onChange={(e) => onChange({ verifyTls: e.target.checked })}
        />
        校验 TLS 证书（自签可关）
      </label>
    </div>
  );
}

export default function RequestEditor({ request, vars, sending, onChange, onSend, onSave }: Props) {
  const [curlOpen, setCurlOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  // const 别名让 TS 的判别收窄流进回调（直接写 request.auth.kind 守卫在 onChange 里收不住）
  const basicAuth = request.auth.kind === "basic" ? request.auth : null;
  const apiKeyAuth = request.auth.kind === "apikey" ? request.auth : null;
  const bearerAuth = request.auth.kind === "bearer" ? request.auth : null;

  const sendDisabled = sending || !request.url.trim();

  const copyCurl = async () => {
    const curl = toCurl(request, vars);
    try {
      await navigator.clipboard.writeText(curl);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch {
      setCurlOpen(true);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, minHeight: 0 }}>
      {/* ── 请求行 ── */}
      <div style={{ display: "flex", gap: 8 }}>
        <Select
          style={{ width: 124 }}
          value={request.method}
          onChange={(method) => onChange({ method })}
          options={METHODS.map((m) => ({
            value: m.value,
            label: <span style={{ color: m.color, fontWeight: 600 }}>{m.value}</span>,
          }))}
          aria-label="请求方法"
        />
        <Input
          value={request.url}
          placeholder="https://api.example.com/xxx　支持 {{变量}}"
          onChange={(e) => onChange({ url: e.target.value })}
          onPressEnter={() => !sendDisabled && onSend()}
          style={{ fontFamily: "Consolas, monospace" }}
          allowClear
        />
        <Tooltip title={request.url.trim() ? "发送 (Enter)" : "先填 URL"}>
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sending}
            disabled={sendDisabled}
            onClick={onSend}
          >
            发送
          </Button>
        </Tooltip>
        <Tooltip title="保存到集合">
          <Button icon={<StarOutlined />} aria-label="保存到集合" onClick={onSave} />
        </Tooltip>
        <Popover
          content={<SettingsPopover request={request} onChange={onChange} />}
          trigger="click"
          placement="bottomRight"
        >
          <Tooltip title="请求设置（超时/重定向/TLS）">
            <Button icon={<SettingOutlined />} aria-label="请求设置" />
          </Tooltip>
        </Popover>
        <Popover
          content={
            <pre
              style={{
                maxWidth: 560,
                maxHeight: 320,
                overflow: "auto",
                margin: 0,
                fontFamily: "Consolas, monospace",
                fontSize: 12,
                whiteSpace: "pre-wrap",
              }}
            >
              {toCurl(request, vars)}
            </pre>
          }
          open={curlOpen}
          onOpenChange={setCurlOpen}
          trigger="click"
          placement="bottomRight"
        >
          <Tooltip title={saved ? "已复制 cURL" : "复制为 cURL"}>
            <Button icon={<CopyOutlined />} aria-label="复制为 cURL" onClick={copyCurl} />
          </Tooltip>
        </Popover>
      </div>

      {/* ── 四个标签 ── */}
      <Tabs
        size="small"
        items={[
          {
            key: "params",
            label: `Params${request.queryParams.filter((kv) => kv.enabled && kv.key).length ? ` (${request.queryParams.filter((kv) => kv.enabled && kv.key).length})` : ""}`,
            children: (
              <KvTable
                value={request.queryParams}
                onChange={(queryParams) => onChange({ queryParams })}
                keyPlaceholder="查询参数名"
                valuePlaceholder="值（支持 {{变量}}）"
              />
            ),
          },
          {
            key: "headers",
            label: `Headers${request.headers.filter((kv) => kv.enabled && kv.key).length ? ` (${request.headers.filter((kv) => kv.enabled && kv.key).length})` : ""}`,
            children: (
              <KvTable
                value={request.headers}
                onChange={(headers) => onChange({ headers })}
                keyPlaceholder="Header 名"
                valuePlaceholder="值（支持 {{变量}}）"
              />
            ),
          },
          {
            key: "body",
            label: "Body",
            children: <BodyEditor value={request.body} onChange={(body) => onChange({ body })} />,
          },
          {
            key: "auth",
            label: "Auth",
            children: (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 520 }}>
                <Select
                  value={request.auth.kind}
                  style={{ width: 160 }}
                  onChange={(kind) => {
                    switch (kind) {
                      case "bearer":
                        onChange({ auth: { kind: "bearer", token: "" } });
                        break;
                      case "basic":
                        onChange({ auth: { kind: "basic", username: "", password: "" } });
                        break;
                      case "apikey":
                        onChange({ auth: { kind: "apikey", header: "X-API-Key", value: "" } });
                        break;
                      default:
                        onChange({ auth: { kind: "none" } });
                    }
                  }}
                  options={[
                    { value: "none", label: "无认证" },
                    { value: "bearer", label: "Bearer Token" },
                    { value: "basic", label: "Basic Auth" },
                    { value: "apikey", label: "API Key (Header)" },
                  ]}
                  aria-label="认证方式"
                />
                {bearerAuth && (
                  <Input.Password
                    value={bearerAuth.token}
                    placeholder="Token（支持 {{变量}}）"
                    onChange={(e) => onChange({ auth: { kind: "bearer", token: e.target.value } })}
                  />
                )}
                {basicAuth && (
                  <Space size={8}>
                    <Input
                      style={{ width: 220 }}
                      value={basicAuth.username}
                      placeholder="用户名"
                      onChange={(e) =>
                        onChange({
                          auth: { kind: "basic", username: e.target.value, password: basicAuth.password },
                        })
                      }
                    />
                    <Input.Password
                      style={{ width: 220 }}
                      value={basicAuth.password}
                      placeholder="密码"
                      onChange={(e) =>
                        onChange({
                          auth: { kind: "basic", username: basicAuth.username, password: e.target.value },
                        })
                      }
                    />
                  </Space>
                )}
                {apiKeyAuth && (
                  <Space size={8}>
                    <Input
                      style={{ width: 180 }}
                      value={apiKeyAuth.header}
                      placeholder="Header 名"
                      onChange={(e) =>
                        onChange({ auth: { kind: "apikey", header: e.target.value, value: apiKeyAuth.value } })
                      }
                    />
                    <Input.Password
                      style={{ width: 280 }}
                      value={apiKeyAuth.value}
                      placeholder="Key 值（支持 {{变量}}）"
                      onChange={(e) =>
                        onChange({ auth: { kind: "apikey", header: apiKeyAuth.header, value: e.target.value } })
                      }
                    />
                  </Space>
                )}
                <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
                  OAuth2 授权码流程暂未内置——可先在浏览器拿到 token 后选 Bearer 填入。
                </div>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
