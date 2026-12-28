import { Dropdown, Button, Tooltip } from "antd";
import {
  PlusOutlined,
  CloseOutlined,
  BookOutlined,
  PictureOutlined,
  FolderOpenOutlined,
  DownOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";
import { useFileStore, type FileTab } from "../stores/fileStore";
import { shortenHome } from "../utils/homeDir";
import { useShortcutHint } from "../_shared/ShortcutHints";

interface Props {
  onOpenNewTab: () => void;
  onSwitchTo: (path: string) => void;
  /**
   * 标签条右端的窗口级操作区（刷新 / 显示隐藏文件 / 快捷键 / 主题切换）。
   */
  actions?: ReactNode;
  /** 标签与动作区之间的弹性插槽（Omnibar 路径栏）。 */
  trailing?: ReactNode;
  /** 自绘窗口三键（decorations:false 后原生边框没了，三键归顶栏右端） */
  windowControls?: ReactNode;
}

/** 把绝对路径压缩成 tab 标题：~/Downloads/foo */
function tabTitle(tab: { path: string; kind: string }): string {
  if (tab.kind === "library") return "图书馆";
  if (tab.kind === "media") return "媒体库";
  return shortenHome(tab.path) || "/";
}

/** 不同类型 tab 的图标 */
function tabIcon(kind: string): React.ReactNode {
  if (kind === "library") return <BookOutlined style={{ fontSize: 12, color: "var(--ant-color-primary)" }} />;
  if (kind === "media") return <PictureOutlined style={{ fontSize: 12, color: "#13c2c2" }} />;
  return <FolderOpenOutlined style={{ fontSize: 12 }} />;
}

export default function TabsBar({ onOpenNewTab, onSwitchTo, actions, trailing, windowControls }: Props) {
  const hint = useShortcutHint();
  const tabs = useFileStore((s) => s.tabs);
  const activeTabId = useFileStore((s) => s.activeTabId);
  const closeTab = useFileStore((s) => s.closeTab);
  const switchTab = useFileStore((s) => s.switchTab);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;
  const activeTitle = activeTab ? tabTitle(activeTab) : "";
  const closable = tabs.length > 1;

  const selectTab = (id: string) => {
    switchTab(id);
    const tab = tabs.find((t) => t.id === id);
    // 仅 directory tab 才触发目录切换；library/media tab 不调用 onSwitchTo
    if (tab && tab.kind === "directory") onSwitchTo(tab.path);
  };

  const menuItems = tabs.map((t: FileTab) => {
    const title = tabTitle(t);
    return {
      key: t.id,
      label: (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            minWidth: 200,
            maxWidth: 360,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", flex: 1, minWidth: 0 }}>
            {tabIcon(t.kind)}
            <span
              title={t.kind === "directory" ? t.path : title}
              style={{ marginLeft: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {title}
            </span>
          </span>
          {closable && (
            <span
              role="button"
              aria-label={`关闭 tab ${title}`}
              onClick={(e) => {
                e.stopPropagation();
                closeTab(t.id);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                width: 18,
                height: 18,
                borderRadius: 6,
                fontSize: 11,
                color: "var(--ant-color-text-secondary)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "#ff4d4f";
                e.currentTarget.style.color = "white";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent";
                e.currentTarget.style.color = "var(--ant-color-text-secondary)";
              }}
            >
              <CloseOutlined />
            </span>
          )}
        </div>
      ),
    };
  });

  return (
    <div
      // Tauri 2.12+ 裸属性只认"直接点在元素本身"：子元素上一概不触发拖拽，
      // 顶栏只剩右端空条能拖。deep 才让子树内非交互元素（空白、标签文字）
      // 都可拖，button/input/role=tab 等仍由 drag.js 自动排除。
      data-tauri-drag-region="deep"
      style={{
        display: "flex",
        alignItems: "center",
        background: "var(--ant-color-bg-layout)",
        borderBottom: "1px solid var(--ant-color-border-secondary)",
        paddingLeft: 4,
        boxShadow: "0 2px 4px var(--ant-color-fill-secondary)",
        minHeight: 40,
      }}
    >
      {/* 标签收进一个下拉：标题栏只露当前标签，点开列出全部可切换 / 关闭。
          原来是横向 Tabs 排一排，标签一多就挤占路径栏位置。 */}
      {activeTab && (
        <Dropdown
          trigger={["click"]}
          placement="bottomLeft"
          menu={{
            items: menuItems,
            selectedKeys: [activeTab.id],
            onClick: ({ key }) => selectTab(key),
          }}
        >
          <button
            type="button"
            aria-label={`切换标签页（当前：${activeTitle}）`}
            title={activeTab.kind === "directory" ? activeTab.path : activeTitle}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              maxWidth: 240,
              minWidth: 80,
              height: 28,
              padding: "0 8px",
              borderRadius: 8,
              border: "1px solid var(--ant-color-border-secondary)",
              background: "var(--ant-color-bg-container)",
              color: "var(--ant-color-text)",
              cursor: "pointer",
              userSelect: "none",
              flexShrink: 0,
            }}
          >
            {tabIcon(activeTab.kind)}
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: 1,
                minWidth: 0,
                textAlign: "left",
              }}
            >
              {activeTitle}
            </span>
            <DownOutlined style={{ fontSize: 9, color: "var(--ant-color-text-tertiary)" }} />
          </button>
        </Dropdown>
      )}
      <Tooltip title={`新建标签页${hint("新建标签页")}`}>
        {/* 新建标签是"随时可点"的轻量动作，改成和其他 text 按钮一样的无底色样式。 */}
        <Button
          type="text"
          size="small"
          icon={<PlusOutlined />}
          onClick={onOpenNewTab}
          style={{ borderRadius: 8, flexShrink: 0, marginLeft: 4 }}
          aria-label="新建标签页"
        />
      </Tooltip>
      {/* 路径栏插槽：标签通常只占左边一小截，右侧大片空白正好放 Omnibar，
          顶栏两条并一条 —— 标签多时标签区自己收缩滚动，路径栏保 minWidth。
          拖拽由外层 deep 覆盖；插槽本身不再写 drag-region */}
      {trailing && (
        <div
          style={{
            flex: "1 1 260px",
            minWidth: 260,
            maxWidth: 860,
            margin: "0 8px",
            display: "flex",
            alignItems: "center",
            alignSelf: "stretch",
          }}
        >
          {trailing}
        </div>
      )}
      {/* 右端动作区。左侧那条细线把「标签」和「窗口操作」分开，
          没有标签时线也没意义，一并省掉。 */}
      {actions && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            // 路径栏有 maxWidth 上限，窄窗之外剩下的空间全由这个 auto 吃掉：
            // 动作区与窗口三键贴窗口最右，而不是挂在路径栏后面停在半空。
            marginLeft: trailing ? "auto" : tabs.length > 0 ? 4 : "auto",
            paddingLeft: tabs.length > 0 ? 8 : 0,
            paddingRight: 4,
            borderLeft: tabs.length > 0 && !trailing ? "1px solid var(--ant-color-border-secondary)" : "none",
            flexShrink: 0,
          }}
        >
          {actions}
        </div>
      )}
      {windowControls}
    </div>
  );
}
