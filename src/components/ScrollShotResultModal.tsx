/**
 * 滚动截屏成品弹窗：展示拼好的长图，提供「另存为」「复制」「在资源管理器中显示」。
 * 长图本身已由 Rust 落盘临时 PNG，这里只做展示与转存。
 */
import { errorText } from "../utils/errorText";
import { useEffect, useState } from "react";
import { Modal, Button, Space, Typography, Alert, App as AntdApp } from "antd";
import {
  DownloadOutlined,
  CopyOutlined,
  FolderOpenOutlined,
  CheckCircleOutlined,
} from "@ant-design/icons";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";

const { Text } = Typography;

export interface ScrollShotResult {
  path: string;
  width: number;
  height: number;
  pages: number;
  duration_ms: number;
}

export default function ScrollShotResultModal({
  open,
  result,
  onClose,
}: {
  open: boolean;
  result: ScrollShotResult | null;
  onClose: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    // 新结果到达时重置保存态
    setSaving(false);
  }, [result?.path]);

  if (!result) return null;

  const doSaveAs = async () => {
    setSaving(true);
    try {
      const dest = await saveDialog({
        title: "保存长截图",
        defaultPath: `zbt-scrollshot-${Date.now()}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!dest) return;
      await invoke("screenshot_save", { cropPath: result.path, dest });
      message.success("长截图已保存");
    } catch (e) {
      message.error(`保存失败：${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const doCopy = async () => {
    try {
      const resp = await fetch(convertFileSrc(result.path));
      const blob = await resp.blob();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      message.success("长截图已复制到剪贴板");
    } catch (e) {
      message.error(`复制失败：${errorText(e)}`);
    }
  };

  return (
    <Modal
      title={
        <Space>
          <CheckCircleOutlined style={{ color: "#52c41a" }} />
          <span>滚动截屏完成</span>
        </Space>
      }
      open={open}
      onCancel={onClose}
      width={720}
      footer={null}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }} size={12}>
        <Alert
          type="success"
          showIcon
          message={`${result.pages} 屏拼接 · ${result.width}×${result.height} · 耗时 ${result.duration_ms}ms`}
        />
        <div
          style={{
            maxHeight: "52vh",
            overflow: "auto",
            border: "1px solid var(--ant-color-border-secondary, rgba(0,0,0,0.08))",
            borderRadius: 6,
            background: "var(--ant-color-fill-tertiary)",
          }}
        >
          <img
            src={convertFileSrc(result.path)}
            alt="滚动截屏长图"
            style={{ display: "block", width: "100%" }}
          />
        </div>
        <Space>
          <Button type="primary" icon={<DownloadOutlined />} onClick={() => void doSaveAs()} loading={saving}>
            另存为…
          </Button>
          <Button icon={<CopyOutlined />} onClick={() => void doCopy()}>
            复制到剪贴板
          </Button>
          <Button
            icon={<FolderOpenOutlined />}
            onClick={() => {
              invoke("reveal_in_finder", { path: result.path }).catch((e) =>
                message.error(`打开失败：${errorText(e)}`),
              );
            }}
          >
            在资源管理器中显示
          </Button>
        </Space>
        <Text type="secondary" style={{ fontSize: 12 }}>
          临时文件：{result.path}
        </Text>
      </Space>
    </Modal>
  );
}
