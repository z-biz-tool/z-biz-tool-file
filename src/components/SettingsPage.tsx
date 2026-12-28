/**
 * 设置页（整页视图，不再是弹窗）。
 *
 * ## 2026-12-28 吸收左下角账户/状态卡片
 *
 * 原先左下角头像弹出的「本机工作区 / AI 服务状态 / AI 服务设置 / 切换外观 /
 * 全局设置 / 关于」卡片整块搬进这里：设置侧边栏顶部显示账户与运行状态，
 * 树里新增「外观」节点，左下角只留设置小齿轮。所有设置类内容只有这一个入口。
 *
 * ## 2026-12-27 从 Modal 改成页面
 *
 * 设置的东西会越来越多，弹窗装不下也盖住了上下文。现在点「设置」直接把
 * 主区换成这一页：左边配置树（分组可展开），点节点右边换面板。
 * 大模型配置沿用 AiSettingsForm；图床配置复用系统板块的 BedSettingsTab，
 * 两处读写同一份后端真源（llm_config / screenshot config）。
 *
 * ## 2026-11-09 与数据库板块共用同一份紧凑表单
 *
 * 两边都渲染 `AiSettingsForm`：分组下拉 + 密钥 / 模型 / 高级折叠 +
 * 固定高度滚动区 + 不随内容滚走的动作条。判据仍然只有 shared 一份
 * （要不要密钥、算不算配好、切厂商时地址怎么变），本文件只负责壳。
 *
 * 配置真源是家族统一落点（Rust `llm_config`），密钥不回显、只存本机。
 */

import { useEffect, useRef, useState } from "react";
import { Avatar, Badge, Button, Tree, theme } from "antd";
import {
  BulbOutlined,
  CloudUploadOutlined,
  InfoCircleOutlined,
  RobotOutlined,
  SettingOutlined,
  UserOutlined,
} from "@ant-design/icons";

import {
  createAiSettingsActions,
  loadAiConfigView,
  type FileAiConfigView,
} from "./AiSettingsPanelAdapter";
import { AiSettingsForm } from "./AiSettingsDialog";
import { BedSettingsTab } from "../apps/sys/components/tabs/BedSettingsTab";
import { APP_VERSION, BUILD_TIME, GIT_HASH } from "../_shared/version";
import { useTheme } from "../_shared";

type SettingsNode = "llm" | "bed" | "appearance" | "about";

export type SettingsTab = "llm" | "about";

interface Props {
  initialTab?: SettingsTab;
  /** AI 服务状态（后端判，不由界面猜）。三态：读取失败是「状态未知」。 */
  aiStatus?: "ready" | "unconfigured" | "unknown";
  /** 连接态文案，如「已连 prod-db」。不传则不显示这一行。 */
  connectionLabel?: string;
}

function StatusRow({ label, value, tone }: { label: string; value: string; tone?: "ok" | "warn" | "muted" }) {
  const { token } = theme.useToken();
  const color =
    tone === "ok" ? token.colorSuccess : tone === "warn" ? token.colorWarning : token.colorTextTertiary;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "2px 0",
        fontSize: 12,
      }}
    >
      <span style={{ color: token.colorTextSecondary }}>{label}</span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <span
          aria-hidden
          style={{ width: 6, height: 6, borderRadius: "50%", background: color, flexShrink: 0 }}
        />
        <span
          style={{
            color: token.colorText,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {value}
        </span>
      </span>
    </div>
  );
}

export default function SettingsPage({
  initialTab = "llm",
  aiStatus = "unknown",
  connectionLabel,
}: Props) {
  const { token } = theme.useToken();
  const { mode, toggle: toggleTheme } = useTheme();
  const themeLabel = mode === "dark" ? "深色" : "亮色";
  const connected = !!connectionLabel && connectionLabel !== "未连接";
  const [active, setActive] = useState<SettingsNode>(initialTab);
  const [view, setView] = useState<FileAiConfigView | null>(null);
  // 动作对象必须稳定：表单拿它当 effect 依赖，每次渲染换引用会重复拉预设。
  const actionsRef = useRef<ReturnType<typeof createAiSettingsActions> | null>(null);
  if (!actionsRef.current) actionsRef.current = createAiSettingsActions();

  const refresh = () => {
    loadAiConfigView()
      .then(setView)
      .catch(() => setView(null));
  };
  // 挂载即拉配置视图（页面态没有 open 时机）
  // refresh 每次渲染都是新引用，依赖它会让页面反复拉配置
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => refresh(), []);

  const treeData = [
    {
      title: "服务配置",
      selectable: false,
      children: [
        { title: "大模型配置", key: "llm", icon: <RobotOutlined /> },
        { title: "图床配置", key: "bed", icon: <CloudUploadOutlined /> },
      ],
    },
    {
      title: "常规",
      selectable: false,
      children: [
        { title: "外观", key: "appearance", icon: <BulbOutlined /> },
        { title: "关于", key: "about", icon: <InfoCircleOutlined /> },
      ],
    },
  ];

  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--ant-color-bg-container)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "12px 16px",
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          flexShrink: 0,
        }}
      >
        <SettingOutlined style={{ color: token.colorPrimary }} />
        <span style={{ fontWeight: 600, fontSize: 14 }}>设置</span>
      </div>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <nav
          aria-label="设置目录"
          style={{
            width: 248,
            flexShrink: 0,
            padding: "12px 8px",
            borderRight: `1px solid ${token.colorBorderSecondary}`,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          {/* 账户 / 登录态 + 运行状态：原左下角账户卡片搬到这里 */}
          <div
            style={{
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadius,
              padding: "10px 12px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Badge
                dot
                color={
                  aiStatus === "ready"
                    ? token.colorSuccess
                    : aiStatus === "unconfigured"
                      ? token.colorWarning
                      : token.colorTextTertiary
                }
              >
                <Avatar
                  size={32}
                  icon={<UserOutlined />}
                  style={{ background: token.colorPrimaryBg, color: token.colorPrimary }}
                />
              </Badge>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: token.colorText }}>本机工作区</div>
                <div style={{ fontSize: 11, color: token.colorTextTertiary }}>本地模式 · 未登录</div>
              </div>
            </div>
            <div
              style={{
                marginTop: 8,
                paddingTop: 8,
                borderTop: `1px solid ${token.colorBorderSecondary}`,
              }}
            >
              <StatusRow
                label="AI 服务"
                value={
                  aiStatus === "ready" ? "已就绪" : aiStatus === "unconfigured" ? "未配置" : "状态未知"
                }
                tone={aiStatus === "ready" ? "ok" : aiStatus === "unconfigured" ? "warn" : "muted"}
              />
              {connectionLabel !== undefined && (
                <StatusRow label="数据库连接" value={connectionLabel} tone={connected ? "ok" : "muted"} />
              )}
              <StatusRow label="外观" value={themeLabel} tone="muted" />
            </div>
          </div>

          <Tree
            blockNode
            defaultExpandAll
            selectedKeys={[active]}
            onSelect={(keys) => {
              const k = keys[0];
              if (typeof k === "string") setActive(k as SettingsNode);
            }}
            treeData={treeData}
          />
          <div
            style={{
              marginTop: "auto",
              paddingTop: 10,
              borderTop: `1px solid ${token.colorBorderSecondary}`,
              fontSize: 11,
              color: token.colorTextTertiary,
              lineHeight: 1.6,
            }}
          >
            密钥只保存在本机系统密钥库，不会上传
          </div>
        </nav>
        <section
          style={{
            flex: 1,
            minWidth: 0,
            height: "100%",
            // 大模型面板自带滚动区 + 不滚走的动作条，外壳再滚会出现双滚动条
            overflowY: active === "llm" ? "hidden" : "auto",
          }}
        >
          {active === "llm" ? (
            <AiSettingsForm
              view={view}
              actions={actionsRef.current!}
              onSaved={refresh}
              scrollMax="calc(100vh - 220px)"
            />
          ) : active === "bed" ? (
            <div style={{ padding: "16px 20px 24px" }}>
              <BedSettingsTab />
            </div>
          ) : active === "appearance" ? (
            <div style={{ padding: "16px 20px 24px", maxWidth: 520 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: token.colorText, marginBottom: 4 }}>外观</div>
              <p style={{ margin: "0 0 12px", fontSize: 12, color: token.colorTextSecondary }}>
                当前为{themeLabel}模式。切换后全站主题与配色立即生效。
              </p>
              <Button onClick={toggleTheme} icon={<BulbOutlined />}>
                切换为{mode === "dark" ? "亮色" : "深色"}
              </Button>
            </div>
          ) : (
            <div
              style={{
                padding: "16px 20px 24px",
                color: token.colorTextSecondary,
                fontSize: 13,
                lineHeight: 1.8,
              }}
            >
              <p style={{ margin: 0 }}>
                <strong>z-biz-tool-file</strong> v{APP_VERSION}
              </p>
              <p style={{ margin: 0 }}>
                构建 {BUILD_TIME} · {GIT_HASH}
              </p>
              <p style={{ margin: 0 }}>基于 Tauri 2 + React 19 + Rust 的本地工作台。</p>
              <p style={{ margin: 0 }}>
                AI 服务由你自己配置，密钥保存在本机系统密钥库，不会上传到服务器。
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
