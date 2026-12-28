import { Tabs, Button, Tooltip } from "antd";
import { PlusOutlined, CloseOutlined, BookOutlined, PictureOutlined, FolderOpenOutlined } from "@ant-design/icons";
import type { ReactNode } from "react";
import { useFileStore } from "../stores/fileStore";
import { shortenHome } from "../utils/homeDir";
import { useShortcutHint } from "../_shared/ShortcutHints";

interface Props {
  onOpenNewTab: () => void;
  onSwitchTo: (path: string) => void;
  /**
   * 标签条右端的窗口级操作区（刷新 / 显示隐藏文件 / 快捷键 / 主题切换）。
   *
   * 这些按钮原来在 48px 高的顶栏里，而顶栏左边只有一个品牌图标 ——
   * 一整条横向空间换几个图标，跟下面的标签条又各占一行。
   * 合到标签条右端后：窗口只有一条"顶栏"，标签在左、动作在右，
   * 也和「标签条 = 当前窗口的操作带」这个心智对齐。
   */
  actions?: ReactNode;
  /**
   * 标签与动作区之间的弹性插槽（Omnibar 路径栏）。
   *
   * 标签通常只占左边一小截、右端动作只有几个图标，中间原本是大片空白，
   * 路径栏又独占一整行 —— 两条并一条后空白被路径栏吃掉，窗口矮一行。
   */
  trailing?: ReactNode;
  /** 自绘窗口三键（decorations:false 后原生边框没了，三键归顶栏右端） */
  windowControls?: ReactNode;
}

/** 把绝对路径压缩成 tab 标题：~/Downloads/foo */
function tabTitle(tab: { path: string; kind: string }): string {
  // 特殊 tab（library / media）显示友好名
  if (tab.kind === "library") return "图书馆";
  if (tab.kind === "media") return "媒体库";
  // 普通目录 tab
  return shortenHome(tab.path) || "/";
}

/** 不同类型 tab 的图标
 *  文件夹 tab 之前套了渐变文字（紫的→后来蓝的），渐变在 12px 图标上只是糊掉，
 *  并不会真的「更好看」。这里跟另外两个一样用纯色，靠图标形状区分类型。 */
function tabIcon(kind: string): React.ReactNode {
  if (kind === "library") return <BookOutlined style={{ fontSize: 12, color: 'var(--ant-color-primary)' }} />;
  if (kind === "media") return <PictureOutlined style={{ fontSize: 12, color: '#13c2c2' }} />;
  return <FolderOpenOutlined style={{ fontSize: 12 }} />;
}

export default function TabsBar({ onOpenNewTab, onSwitchTo, actions, trailing, windowControls }: Props) {
  const hint = useShortcutHint();
  const tabs = useFileStore((s) => s.tabs);
  const activeTabId = useFileStore((s) => s.activeTabId);
  const closeTab = useFileStore((s) => s.closeTab);
  const switchTab = useFileStore((s) => s.switchTab);

  // 注意：原来这里有一句 `if (tabs.length === 0) return null`。
  // 按钮搬进来之后那句话会把右端的窗口级动作一起藏掉 —— 一条 tab 都没有时
  // 连主题切换都点不到。改成只让 Tabs 这一段条件渲染，容器与 actions 常驻。

  const items = tabs.map((t) => {
    // 下面 title 的取材规则：目录 tab 用真实 path；library/media 的 path 是伪路径
    // (library://main)，hover 出来只会让人以为界面坏了，所以退回可见标题同源。
    const title = tabTitle(t);
    return {
      key: t.id,
      label: (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            maxWidth: 200,
            userSelect: "none",
            padding: "4px 8px",
            borderRadius: 8,
            transition: "all 0.2s cubic-bezier(0.4, 0, 0.2, 1)",
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            // 双击 tab = 新建（macOS 行为）
            onOpenNewTab();
          }}
          onMouseEnter={(ev) => {
            if ((ev.target as HTMLElement).closest('.ant-tabs-tab')) {
              (ev.currentTarget as HTMLElement).style.background = "var(--ant-color-fill-quaternary)";
            }
          }}
          onMouseLeave={(ev) => {
            if ((ev.target as HTMLElement).closest('.ant-tabs-tab')) {
              (ev.currentTarget as HTMLElement).style.background = "transparent";
            }
          }}
        >
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 180,
            }}
            title={t.kind === "directory" ? t.path : tabTitle(t)}
          >
            {tabIcon(t.kind)}
            <span style={{ marginLeft: 4 }}>{title}</span>
          </span>
        </span>
      ),
      closable: tabs.length > 1,
      closeIcon: (
        <span
          onClick={(e) => {
            e.stopPropagation();
            closeTab(t.id);
          }}
          style={{ 
            fontSize: 11, 
            padding: "0 2px",
            borderRadius: 6,
            width: 16,
            height: 16,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "all 0.2s cubic-bezier(0.4, 0, 0.2, 1)",
          }}
          aria-label={`关闭 tab ${title}`}
          onMouseEnter={(e) => {
            (e.currentTarget as HTMLElement).style.background = "#ff4d4f";
            (e.currentTarget as HTMLElement).style.color = "white";
          }}
          onMouseLeave={(e) => {
            (e.currentTarget as HTMLElement).style.background = "transparent";
            (e.currentTarget as HTMLElement).style.color = "var(--ant-color-text-secondary)";
          }}
        >
          <CloseOutlined />
        </span>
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
        // 标签条原来是写死的亮白渐变 + 黑边：深色主题下它在工具栏上方横着一条白条
        background: "var(--ant-color-bg-layout)",
        borderBottom: "1px solid var(--ant-color-border-secondary)",
        paddingLeft: 4,
        boxShadow: "0 2px 4px var(--ant-color-fill-secondary)",
        // 顶栏取消后这一条就是窗口最上面，给它一个最小高度，
        // 免得 tab 全关掉时整条塌下去、右边按钮贴到窗口边缘
        minHeight: 40,
      }}
    >
      {tabs.length > 0 && (
        <>
          {/* v5 的 cardGutter 在 v6 已被移除（tsc：Property 'cardGutter' does not exist）。
              之前挂着它没人发现：实测卡片间距 2px（antd 默认 margin），8px 从来没生效过。 */}
          <Tabs
            type="editable-card"
            hideAdd
            size="small"
            activeKey={activeTabId ?? undefined}
            onChange={(key) => {
              switchTab(key as string);
              const tab = tabs.find((t) => t.id === key);
              // 仅 directory tab 才触发目录切换；library/media tab 不调用 onSwitchTo
              if (tab && tab.kind === "directory") onSwitchTo(tab.path);
            }}
            onEdit={(targetKey, action) => {
              if (action === "remove") {
                closeTab(targetKey as string);
              }
            }}
            items={items}
            // 有 trailing（路径栏）时标签区让位：按内容收缩、多了自己滚动，
            // 不要 flex:1 把路径栏挤没
            style={trailing ? { flex: "0 1 auto", minWidth: 140, maxWidth: "46%", minHeight: 32 } : { flex: 1, minHeight: 32 }}
            tabBarStyle={{ margin: 0, borderBottom: "none" }}
          />
          <Tooltip title={`新建标签页${hint("新建标签页")}`}>
            {/* 新建标签是"随时可点"的轻量动作，原来是实心渐变圆块，
                在标签条末尾像个主按钮。改成和其他 text 按钮一样的无底色样式。 */}
            <Button
              type="text"
              size="small"
              icon={<PlusOutlined />}
              onClick={onOpenNewTab}
              style={{ borderRadius: 8, flexShrink: 0 }}
              aria-label="新建标签页"
            />
          </Tooltip>
        </>
      )}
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
      {/* 没有 tab 时 actions 靠 marginLeft:auto 贴右；没有 actions 时
          整个容器可能只剩 40px 高的一条空带，这里不再额外撑开 */}
    </div>
  );
}
