/**
 * 设置页（整页视图，不再是弹窗）。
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
import { Tree, theme } from "antd";
import {
  CloudUploadOutlined,
  InfoCircleOutlined,
  RobotOutlined,
  SettingOutlined,
} from "@ant-design/icons";

import {
  createAiSettingsActions,
  loadAiConfigView,
  type FileAiConfigView,
} from "./AiSettingsPanelAdapter";
import { AiSettingsForm } from "./AiSettingsDialog";
import { BedSettingsTab } from "../apps/sys/components/tabs/BedSettingsTab";
import { APP_VERSION, BUILD_TIME, GIT_HASH } from "../_shared/version";

type SettingsNode = "llm" | "bed" | "about";

interface Props {
  initialTab?: "llm" | "about";
}

export default function SettingsPage({ initialTab = "llm" }: Props) {
  const { token } = theme.useToken();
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
      children: [{ title: "关于", key: "about", icon: <InfoCircleOutlined /> }],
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
            width: 208,
            flexShrink: 0,
            padding: "12px 8px",
            borderRight: `1px solid ${token.colorBorderSecondary}`,
            overflowY: "auto",
          }}
        >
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
