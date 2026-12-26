/**
 * 设置中心。
 *
 * ## 2026-12-26 改造：左树 + 右内容
 *
 * 之前的 560px 双 Tab（AI 服务 / 关于）装不下越来越多的配置：图床配置
 * 孤零零藏在系统板块页签里，设置中心反而看不到。改成桌面软件常见的
 * 结构 —— 左边一棵配置树（分组可展开），点节点右边换面板。大模型配置
 * 沿用 AiSettingsForm；图床配置直接复用系统板块的 BedSettingsTab，
 * 两处读写同一份后端真源（llm_config / screenshot config）。
 *
 * 配置真源是家族统一落点（Rust `llm_config`），密钥不回显、只存本机。
 */

import { useRef, useState } from "react";
import { Modal, Tree, theme } from "antd";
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
  open: boolean;
  onClose: () => void;
  /** 左下角账户区「关于」直接落到关于页。 */
  initialTab?: "llm" | "about";
}

export default function SettingsModal({ open, onClose, initialTab = "llm" }: Props) {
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
    <Modal
      open={open}
      afterOpenChange={(nextOpen) => {
        if (nextOpen) {
          setActive(initialTab);
          refresh();
        }
      }}
      onCancel={onClose}
      footer={null}
      width={880}
      centered
      destroyOnHidden
      styles={{
        body: { padding: 0 },
        header: {
          marginBottom: 0,
          padding: "14px 20px",
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
        },
      }}
      title={
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <SettingOutlined style={{ color: token.colorPrimary }} />
          设置
        </span>
      }
    >
      <div style={{ display: "flex", height: 560 }}>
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
              scrollMax="500px"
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
    </Modal>
  );
}
