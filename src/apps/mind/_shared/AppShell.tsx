import type { ReactNode } from "react";

/**
 * 应用外框：标题栏 + 工具条 + 主体 + 状态栏。
 *
 * 只负责摆放和滚动区域，不认识任何业务：六个投影、导出对话框都往 children 里塞，
 * 这样"哪个投影在场"永远不会反过来影响外壳的尺寸计算（外壳一旦出现第二个
 * 布局分支，折叠面板和画布的滚动条就会在不同投影下表现不一致）。
 *
 * zen（免打扰）不是"把各槽位传成 undefined"的普通空态：那只藏了内容，槽位容器
 * （边框、内边距、footer 的上边线）还在，画布四周会留一圈没内容的框。要的是
 * 画布铺满整窗 + 一枚随时可退的浮标 —— 所以走独立分支。
 */
export function AppShell({
  title,
  dirty,
  toolbar,
  tabs,
  status,
  aside,
  zen = false,
  onExitZen,
  children,
}: {
  title: ReactNode;
  dirty?: boolean;
  toolbar?: ReactNode;
  tabs?: ReactNode;
  status?: ReactNode;
  aside?: ReactNode;
  zen?: boolean;
  onExitZen?: () => void;
  children: ReactNode;
}) {
  if (zen) {
    return (
      <div className="zm-shell zm-shell-zen">
        <main className="zm-body">
          <div className="zm-main">{children}</div>
        </main>
        <button
          type="button"
          className="zm-btn zm-zen-exit"
          onClick={onExitZen}
          title="退出免打扰（Esc / F9）"
        >
          退出免打扰
        </button>
      </div>
    );
  }
  return (
    <div className="zm-shell">
      <header className="zm-header">
        <div className="zm-title">
          <span className="zm-title-text">{title}</span>
          {dirty && <span className="zm-dot" title="有未保存的修改" />}
        </div>
        <div className="zm-toolbar">{toolbar}</div>
      </header>
      {tabs && <div className="zm-tabs">{tabs}</div>}
      <main className="zm-body">
        <div className="zm-main">{children}</div>
        {aside && <aside className="zm-aside">{aside}</aside>}
      </main>
      <footer className="zm-footer">{status}</footer>
    </div>
  );
}

export function ToolGroup({ children }: { children: ReactNode }) {
  return <div className="zm-toolgroup">{children}</div>;
}
