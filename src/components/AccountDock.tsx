/**
 * 左下角设置入口（活动栏底部）。
 *
 * 2026-12-28：原先点击账户头像弹出的「本机工作区 / AI 服务状态 / AI 服务设置 /
 * 切换外观 / 全局设置 / 关于」卡片整块收进设置整页视图（见 SettingsPage），
 * 这里只保留设置小齿轮 —— 点它打开设置页，所有设置类内容只有这一个入口。
 */

import { theme } from "antd";
import { SettingOutlined } from "@ant-design/icons";

export interface AccountDockProps {
  onOpenSettings: () => void;
}

export default function AccountDock({ onOpenSettings }: AccountDockProps) {
  const { token } = theme.useToken();
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
      <button
        type="button"
        aria-label="设置"
        title="设置"
        data-testid="account-dock-trigger"
        style={{
          width: 40,
          height: 40,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          border: "none",
          borderRadius: 8,
          background: "transparent",
          color: token.colorTextSecondary,
          fontSize: 18,
          cursor: "pointer",
        }}
        onClick={onOpenSettings}
      >
        <SettingOutlined />
      </button>
    </div>
  );
}
