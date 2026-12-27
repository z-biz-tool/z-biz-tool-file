/**
 * 自绘窗口三键。主窗口 decorations:false 后原生的最小化/最大化/关闭没了，
 * 顶栏右端补上这三颗；拖拽与双击最大化由 TabsBar 的 data-tauri-drag-region
 * 承担，这里只管按键本身。三键一律阻止冒泡，防止按下时把窗口拖走。
 */
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BorderOutlined, CloseOutlined, MinusOutlined, SwitcherOutlined } from "@ant-design/icons";

const btnStyle: React.CSSProperties = {
  width: 42,
  height: 34,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  border: "none",
  background: "transparent",
  color: "var(--ant-color-text-secondary)",
  cursor: "pointer",
  fontSize: 13,
};

export default function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const win = getCurrentWindow();
    let alive = true;
    const sync = async () => {
      try {
        const m = await win.isMaximized();
        if (alive) setMaximized(m);
      } catch {
        // 权限缺失时按钮退化为无状态，不影响其余功能
      }
    };
    void sync();
    const un = win.onResized(() => void sync());
    return () => {
      alive = false;
      void un.then((f) => f());
    };
  }, []);

  const win = getCurrentWindow();
  const key = (label: string, onClick: () => void, icon: React.ReactNode, danger = false) => (
    <button
      aria-label={label}
      title={label}
      onClick={onClick}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = danger ? "#e81123" : "var(--ant-color-fill-tertiary)";
        if (danger) e.currentTarget.style.color = "#fff";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        e.currentTarget.style.color = "var(--ant-color-text-secondary)";
      }}
      style={btnStyle}
    >
      {icon}
    </button>
  );

  return (
    <div style={{ display: "flex", alignItems: "center", marginLeft: 2 }}>
      {key("最小化", () => void win.minimize(), <MinusOutlined />)}
      {key(
        maximized ? "还原" : "最大化",
        () => void win.toggleMaximize(),
        maximized ? <SwitcherOutlined /> : <BorderOutlined />,
      )}
      {key("关闭", () => void win.close(), <CloseOutlined />, true)}
    </div>
  );
}
