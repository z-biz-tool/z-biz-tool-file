/**
 * 常驻远程宿主：随 App 根节点挂载，切换板块不卸载 —— 被控/控制会话不中断。
 *
 * 两个职责：
 *  1) 引擎接线：主开关从「持久化配置」恢复时主动注册到中继（store 订阅本身在
 *     link.ts 里，这里负责把「允许被控」的状态在启动后推一次）；
 *  2) 全局浮条：不在远程控制板块时，若正在被控或控制中，右下角挂一条状态条
 *     （可回到板块 / 断开）；被控时红色，控制中时蓝色，与音乐板块迷你播放条同一定位习惯。
 */
import { useEffect } from "react";
import { Button } from "antd";
import {
  CheckOutlined,
  CloseOutlined,
  CustomerServiceOutlined,
  DisconnectOutlined,
  LockOutlined,
  RadarChartOutlined,
} from "@ant-design/icons";
import { remoteLink } from "./link";
import { useRemoteStore } from "./remoteStore";

export default function RemoteHost({ activeApp, onOpenRemote }: { activeApp: string; onOpenRemote: () => void }) {
  const session = useRemoteStore((s) => s.session);
  const allowControl = useRemoteStore((s) => s.allowControl);
  const inputLocked = useRemoteStore((s) => s.inputLocked);

  // 启动恢复：把持久化的「允许被控」重新注册到中继（临时密码已在 store merge 里刷新）
  useEffect(() => {
    remoteLink.syncPresence();
    const beforeUnload = () => {
      remoteLink.syncPresence();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);

  // 反馈环：allowControl 变化时 focus 到引擎同步（store 订阅已做，这里只保证首帧后跑一次）
  useEffect(() => {
    remoteLink.syncPresence();
  }, [allowControl]);

  const showBar = activeApp !== "remote" && !!session;
  if (!showBar) return null;

  const hosting = session?.role === "host";
  const pendingApproval = hosting && session?.pending === true;
  return (
    <div
      data-testid="remote-global-bar"
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        zIndex: 910,
        width: 316,
        background: "var(--ant-color-bg-elevated)",
        border: `1px solid ${hosting ? "var(--ant-color-red-5, #ff4d4f)" : "var(--ant-color-primary-border)"}`,
        borderRadius: 10,
        boxShadow: "0 6px 20px rgba(0,0,0,0.18)",
        padding: "8px 10px",
        display: "flex",
        alignItems: "center",
        gap: 10,
      }}
    >
      <div
        style={{
          width: 34,
          height: 34,
          borderRadius: 8,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: hosting ? "var(--ant-color-red-1, #fff1f0)" : "var(--ant-color-primary-bg)",
          color: hosting ? "var(--ant-color-red-6, #cf1322)" : "var(--ant-color-primary)",
          fontSize: 16,
        }}
      >
        {hosting ? <RadarChartOutlined /> : <CustomerServiceOutlined />}
      </div>
      <button
        type="button"
        onClick={onOpenRemote}
        style={{
          flex: 1,
          minWidth: 0,
          textAlign: "left",
          border: "none",
          background: "transparent",
          cursor: "pointer",
          padding: 0,
          font: "inherit",
          color: "inherit",
        }}
        aria-label="回到远程控制板块"
      >
        <div style={{ fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {pendingApproval ? "收到远程控制请求" : hosting ? "正在被远程控制" : "远程控制中"}
          <span style={{ marginLeft: 6, fontWeight: 400, color: "var(--ant-color-text-tertiary)" }}>
            {session?.peer.name || session?.peer.id || ""}
          </span>
        </div>
        <div style={{ fontSize: 11, color: "var(--ant-color-text-tertiary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {pendingApproval
            ? "对方已通过密码校验，等待你同意"
            : hosting
              ? inputLocked
                ? "输入已锁定 · 点击返回"
                : "画面与输入共享中 · 点击返回"
              : "屏幕共享与输入进行中 · 点击返回"}
        </div>
      </button>
      {pendingApproval ? (
        <>
          <Button
            size="small"
            type="primary"
            icon={<CheckOutlined />}
            aria-label="同意远程控制"
            onClick={() => remoteLink.acceptSession()}
          />
          <Button
            size="small"
            danger
            icon={<CloseOutlined />}
            aria-label="拒绝远程控制"
            onClick={() => remoteLink.rejectSession()}
          />
        </>
      ) : (
        <>
          {hosting && (
            <Button
              size="small"
              icon={<LockOutlined />}
              aria-label={inputLocked ? "解锁输入" : "锁定输入"}
              type="text"
              onClick={() => remoteLink.setInputLocked(!inputLocked)}
            />
          )}
          <Button
            size="small"
            danger
            icon={<DisconnectOutlined />}
            aria-label="断开远程会话"
            type="text"
            onClick={() => remoteLink.endSession("已在浮条上断开")}
          />
        </>
      )}
    </div>
  );
}
