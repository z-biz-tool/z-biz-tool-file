/**
 * 文件版本快照面板（右键「版本快照」唤起）。
 *
 * 后端 snapshots.rs 管「快照库按路径指纹分目录、每文件最多 20 份、恢复前
 * 自动把当前内容存档」这些事，这里只管列出与动作：建一份新快照、回滚到
 * 某版本（会先自动存当前，不会丢现在）、删某一份。空态提示「还没有快照」。
 */
import { useCallback, useEffect, useState } from "react";
import { App as AntdApp, Button, Empty, List, Modal, Spin, Typography } from "antd";
import {
  HistoryOutlined,
  RollbackOutlined,
  SaveOutlined,
  DeleteOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../utils/errorText";

const { Text } = Typography;

interface SnapshotInfo {
  timestampMs: number;
  sizeBytes: number;
  fileName: string;
}

interface SnapshotsResult {
  entries: SnapshotInfo[];
  storeDir: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatStamp(ts: number): string {
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 要快照的文件绝对路径；open 为真时必须非空 */
  path: string | null;
}

export default function SnapshotModal({ open, onClose, path }: Props) {
  const { message, modal } = AntdApp.useApp();
  const [info, setInfo] = useState<SnapshotsResult | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    if (!path) return;
    invoke<SnapshotsResult>("snapshot_list", { path })
      .then(setInfo)
      .catch((e) => message.error(`读取快照失败：${errorText(e)}`));
  }, [path, message]);

  useEffect(() => {
    if (open) reload();
    else setInfo(null);
  }, [open, reload]);

  const create = async () => {
    if (!path) return;
    setBusy(true);
    try {
      const s = await invoke<SnapshotInfo>("snapshot_create", { path });
      message.success(`已存快照（${formatStamp(s.timestampMs)}）`);
      reload();
    } catch (e) {
      message.error(`快照失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const restore = (s: SnapshotInfo) => {
    if (!path) return;
    modal.confirm({
      title: `恢复到 ${formatStamp(s.timestampMs)} 这一份？`,
      content: "恢复前会自动把当前内容也存成一份快照，现在这版不会丢。",
      okText: "恢复",
      cancelText: "取消",
      onOk: async () => {
        try {
          const guard = await invoke<SnapshotInfo>("snapshot_restore", { path, timestampMs: s.timestampMs });
          message.success(`已恢复；恢复前的内容存为 ${formatStamp(guard.timestampMs)}`);
          reload();
        } catch (e) {
          message.error(`恢复失败：${errorText(e)}`);
        }
      },
    });
  };

  const remove = (s: SnapshotInfo) => {
    if (!path) return;
    modal.confirm({
      title: `删除 ${formatStamp(s.timestampMs)} 这份快照？`,
      content: "只删这一份历史版本，原文件不动。",
      okText: "删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        try {
          await invoke("snapshot_delete", { path, timestampMs: s.timestampMs });
          reload();
        } catch (e) {
          message.error(`删除快照失败：${errorText(e)}`);
        }
      },
    });
  };

  const name = path ? path.split(/[\\/]/).pop() || path : "";

  return (
    <Modal
      title={
        <span>
          <HistoryOutlined aria-hidden /> 版本快照 · {name}
        </span>
      }
      open={open}
      onCancel={onClose}
      footer={
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            每个文件最多保留 20 份，超出自动裁最旧的
          </Text>
          <Button type="primary" icon={<SaveOutlined />} loading={busy} onClick={() => void create()}>
            存一份快照
          </Button>
        </div>
      }
      width={560}
      styles={{ body: { maxHeight: "56vh", overflow: "auto" } }}
      destroyOnHidden
    >
      {info === null ? (
        <div style={{ padding: 32, textAlign: "center" }}>
          <Spin />
        </div>
      ) : info.entries.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary">这个文件还没有快照，点右下角「存一份快照」开始</Text>}
        />
      ) : (
        <List
          size="small"
          dataSource={info.entries}
          renderItem={(s) => (
            <List.Item
              style={{ padding: "8px 4px", borderBottom: "1px solid var(--ant-color-border-secondary)" }}
              actions={[
                <Button key="restore" size="small" icon={<RollbackOutlined />} onClick={() => restore(s)}>
                  恢复
                </Button>,
                <Button key="del" size="small" type="text" icon={<DeleteOutlined />} aria-label="删除这份快照" onClick={() => remove(s)} />,
              ]}
            >
              <div style={{ minWidth: 0 }}>
                <Text style={{ fontSize: 13 }}>{formatStamp(s.timestampMs)}</Text>
                <Text type="secondary" style={{ fontSize: 11, display: "block" }}>
                  {formatBytes(s.sizeBytes)}
                </Text>
              </div>
            </List.Item>
          )}
        />
      )}
    </Modal>
  );
}
