import type { ReactNode } from "react";
import { Layout, Button, Space, Tooltip, theme } from "antd";
import {
  BulbOutlined,
  BulbFilled,
  MenuUnfoldOutlined,
  MenuFoldOutlined,
  FolderOutlined,
} from "@ant-design/icons";
import { useTheme } from "./ThemeContext";
import { useShortcutHint } from "./ShortcutHints";

const { Header, Sider, Content } = Layout;

interface AppShellProps {
  title: string;
  icon?: ReactNode;
  /** 旧模式：常驻宽侧栏内容。与 rail 二选一 */
  sidebar?: ReactNode;
  /**
   * 新模式：活动栏（窄图标栏，VS Code 那种）。
   * 给了 rail 就走「活动栏 + 可展开面板」布局，sidebar 被忽略。
   */
  rail?: ReactNode;
  /** 活动栏右侧展开的面板。null / undefined 表示面板收起 */
  railPanel?: ReactNode;
  /** 面板区宽度，默认 280 */
  railPanelWidth?: number;
  /**
   * 非文件板块的顶部窗口条（拖拽区 + 窗口三键）。
   * 主窗是 decorations:false 的自绘窗口，拖拽区原本只在文件区的 TabsBar 上 ——
   * 切到音乐/系统/数据库等板块后窗口既拖不动也没有最小化/关闭键。
   * 传了这个节点就压在主区顶部，并给 children 让出对应高度。
   */
  topChrome?: ReactNode;
  headerExtra?: ReactNode;
  /**
   * 不渲染顶部 Header。
   *
   * file 仓走活动栏布局后，Header 左边只剩一个品牌图标、右边是一排窗口级按钮，
   * 而中间那条 48px 的高度什么都放不下 —— 等于用一整条横向空间换 7 个图标。
   * 打开这个开关后，调用方把那些按钮挪进自己的标签条（见 TabsBar 的 actions），
   * 品牌图标挪进活动栏顶部，窗口的"顶栏"就是标签条本身。
   *
   * 默认 false：其它形态（宽侧栏模式）仍然需要 Header 放折叠按钮。
   */
  hideHeader?: boolean;
  children: ReactNode;
  siderWidth?: number;
  collapsedSider?: boolean;
  onToggleSider?: () => void;
}

export function AppShell({
  title,
  icon,
  sidebar,
  rail,
  railPanel,
  railPanelWidth = 280,
  topChrome,
  headerExtra,
  hideHeader = false,
  children,
  siderWidth = 220,
  collapsedSider = false,
  onToggleSider,
}: AppShellProps) {
  const { mode, toggle } = useTheme();
  const { token } = theme.useToken();

  // 键位提示交给 App 的注册表推导：这里自己按平台拼一遍修饰键，既跟 matchSpec 的判定
  // 脱钩（注册表改了这里不会跟），也是全应用第三种书写口径。
  const hint = useShortcutHint();

  // 顶栏 / 侧栏 / 主区背景一律走 token。
  //
  // 原来这里写死四套渐变：亮色 #ffffff→#f6f7f3、暗色 #1a1a2e→#16213e、主区 #f4f4f0→#ecece6。
  // 问题是暗色那套深蓝跟 antd darkAlgorithm 推导出来的组件底色（#141414 系）根本不是一套色 ——
  // 同一个窗口里「外壳是深蓝、弹窗和表格是中性黑」。改读 token 后亮暗都由主题推导，
  // 「墨青」的暖纸底（colorBgLayout = #f4f4f0）也还是它。
  const surfaceBg = token.colorBgContainer;
  const layoutBg = token.colorBgLayout;
  const hairline = token.colorBorderSecondary;

  return (
    <Layout style={{ height: "100vh" }}>
      {/* hideHeader 时不渲染这一条：file 仓改成「标签条即顶栏」，
          按钮交给 TabsBar.actions，品牌图标交给活动栏顶部 */}
      {!hideHeader && (
      <Header
        role="banner"
        // 应用名不再目视显示，但仍要留给读屏与窗口识别，否则顶栏就成了无标签区域
        aria-label={title}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 16px 0 12px",
          height: 48,
          background: surfaceBg,
          borderBottom: `1px solid ${hairline}`,
        }}
      >
        <Space size={8} align="center">
          {onToggleSider && (
            <Tooltip
              title={`${collapsedSider ? "展开侧栏" : "折叠侧栏"}${hint("折叠/展开侧栏")}`}
              placement="bottom"
            >
              <Button
                type="text"
                size="small"
                icon={collapsedSider ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                onClick={onToggleSider}
                aria-label={collapsedSider ? "展开侧栏" : "折叠侧栏"}
              />
            </Tooltip>
          )}
          {/* 品牌图标：只留图标，不放应用名。
              macOS 的标题栏本来就写着窗口名，顶栏再重复一遍是同一个信息说两次，
              还占掉横向空间（右侧的操作按钮反而被挤）。紫渐变底也一并去掉 ——
              全站主色是「墨青」（designTokens 的 #0f766e / #0d9488），
              那个 #667eea→#764ba2 是另一套色，跟按钮对不上。 */}
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: token.borderRadiusSM,
              background: token.colorFillTertiary,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {icon || <FolderOutlined style={{ color: token.colorPrimary, fontSize: 15 }} />}
          </div>
        </Space>
        <Space size={4}>
          {headerExtra}
          <Tooltip
            title={`${mode === "dark" ? "切换到亮色" : "切换到暗色"}${hint("切换主题")}`}
            placement="bottom"
          >
            <Button
              type="text"
              size="small"
              icon={mode === "dark" ? <BulbFilled /> : <BulbOutlined />}
              onClick={toggle}
              aria-label={mode === "dark" ? "切换到亮色" : "切换到暗色"}
            />
          </Tooltip>
        </Space>
      </Header>
      )}
      {/*
        hasSider 是必须的：antd 的 Layout 默认 flex-direction: column，
        只有当它认得出来"这一行里有侧栏"时才切成 row。
        旧代码里有 <Sider>，antd 自己推断得出；换成活动栏的裸 div 之后，
        推断失效 —— 整行被竖着排，活动栏和面板上下叠起来（面板浮在窗口下半截）。
        这里显式声明，不依赖 antd 的隐式推断。
      */}
      <Layout hasSider>
        {/*
          活动栏模式：窄图标栏（rail）+ 可展开面板（railPanel）。
          rail 常驻只占 48px；面板按需展开，没打开时完全不占横向空间。
          旧模式（只给 sidebar）走下面的 Sider 分支，两种布局互不影响。
        */}
        {rail ? (
          <>
            {rail}
            {railPanel && (
              <div
                role="complementary"
                aria-label="侧栏面板"
                style={{
                  width: railPanelWidth,
                  flexShrink: 0,
                  // 只用 alignSelf: stretch 让这一列撑满行高。
                  // 不能同时写 height: "100%" —— 那一列在 flex 容器里高度未定，
                  // 百分比会按"父高度"解算，结果整块被推到视口下方（top=900）。
                  alignSelf: "stretch",
                  overflow: "hidden",
                  background: surfaceBg,
                  borderRight: `1px solid ${hairline}`,
                }}
              >
                {railPanel}
              </div>
            )}
          </>
        ) : (
          <Sider
            width={siderWidth}
            collapsedWidth={0}
            collapsed={collapsedSider}
            trigger={null}
            collapsible={false}
            role="navigation"
            aria-label="侧栏导航"
            style={{
              background: surfaceBg,
              borderRight: `1px solid ${hairline}`,
              overflow: "hidden",
              transition: "all 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
              flexShrink: 0,
            }}
          >
            <div
              style={{
                width: siderWidth,
                height: "100%",
                overflow: "auto",
                padding: "12px 8px",
              }}
            >
              {sidebar}
            </div>
          </Sider>
        )}
        <Content
          role="main"
          style={{
            overflow: "auto",
            background: layoutBg,
            transition: "background 0.3s ease",
            // 主区要给「显式 height」，不能只给 min-height。
            // 各子板块（思维导图、看板、词库…）的布局链整条都是 height:100%，
            // 而百分比高度要求父级高度是确定值；只有 min-height 时父级仍算 auto，
            // 子链会一路塌到画布自己的 min-height(200px)，下方露出一整块
            // 主壳渐变背景 —— 看起来就像「多出来一大块空白」。
            // 没有 Header 时整条内容区就是满高，不能再减 48px（否则底部会空一条）
            height: hideHeader ? "100vh" : "calc(100vh - 48px)",
            minHeight: hideHeader ? "100vh" : "calc(100vh - 48px)",
          }}
        >
          {topChrome ? (
            <>
              {/* 窗口条 34 + 底边 1 = 35：下面的主区必须减去这一段，否则整个板块被顶出视口 */}
              <div style={{ height: 35, flexShrink: 0 }}>{topChrome}</div>
              <div style={{ height: "calc(100vh - 35px)", minHeight: 0, overflow: "hidden" }}>{children}</div>
            </>
          ) : (
            children
          )}
        </Content>
      </Layout>
    </Layout>
  );
}