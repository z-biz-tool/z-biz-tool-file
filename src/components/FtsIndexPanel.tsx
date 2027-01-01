/**
 * 全盘秒搜索引面板（SQLite FTS5，对标 Everything 的文件名索引）。
 *
 * 为什么索引要手工建：全盘遍历是分钟级的重活，还可能撞上权限弹窗，
 * 不能应用一启动就闷头扫。所以这里做成显式按钮 + 可中断 + 可见进度。
 *
 * 索引库与 JSON 内容索引（indexer.rs）是两套：JSON 那套管**全文内容**搜索，
 * FTS5 这套管**文件名**秒搜（trigram 分词，中文子串也能命中）。
 *
 * 做成弹窗（而不是直接塞进搜索侧栏）：首屏体积有门禁，
 * 「点开才用」的东西不能静态进 App.tsx —— 见 startupPayload 门禁。
 */
import { useEffect, useState } from "react";
import { App as AntdApp, Button, Modal, Progress, Space, Typography } from "antd";
import { ThunderboltOutlined, StopOutlined, ReloadOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { errorText } from "../utils/errorText";

const { Text } = Typography;

interface FtsStatus {
  running: boolean;
  indexed: number;
  dirs: number;
  db_path: string;
  db_bytes: number;
  last_built_ms: number | null;
  roots: string[];
}

interface Props {
  open: boolean;
  onClose: () => void;
}

function fmtBytes(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export default function FtsIndexPanel({ open, onClose }: Props) {
  const { message } = AntdApp.useApp();
  const [status, setStatus] = useState<FtsStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    invoke<FtsStatus>("fts_index_status")
      .then(setStatus)
      .catch(() => setStatus(null));
  };

  useEffect(() => {
    if (!open) return;
    refresh();
    // 进度事件：后台线程每处理一个目录推一次
    const un = listen<{ indexed: number; dirs: number; running: boolean }>(
      "fts-index-progress",
      (ev) => {
        setStatus((prev) =>
          prev
            ? { ...prev, indexed: ev.payload.indexed, dirs: ev.payload.dirs, running: ev.payload.running }
            : prev,
        );
      },
    );
    return () => {
      void un.then((f) => f());
    };
  }, [open]);

  const start = async (rebuild: boolean) => {
    setBusy(true);
    try {
      if (rebuild) {
        await invoke("fts_index_rebuild");
      } else {
        await invoke("fts_index_start", { roots: null });
      }
      message.success(rebuild ? "正在重建索引…" : "正在建索引…");
      refresh();
    } catch (e) {
      message.error(`索引操作失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    try {
      await invoke("fts_index_stop");
      message.info("已停止（已入库的数据保留）");
      refresh();
    } catch (e) {
      message.error(`停止失败：${errorText(e)}`);
    }
  };

  return (
    <Modal open={open} onCancel={onClose} title="全盘秒搜索引（FTS5）" footer={null} width={520}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ fontWeight: 600 }}>全盘秒搜索引（FTS5）</div>
      <Text type="secondary" style={{ fontSize: 12 }}>
        Ctrl+Shift+K 的统一搜索会走这套索引。首次建索引要遍历全盘，几分钟起步。
      </Text>
      {status ? (
        <div style={{ fontSize: 12, display: "flex", flexDirection: "column", gap: 4 }}>
          <span>
            已索引 <b>{status.indexed}</b> 项 · {status.dirs} 个目录 · 库 {fmtBytes(status.db_bytes)}
          </span>
          {status.roots.length > 0 && (
            <Text type="secondary">根目录：{status.roots.join("、")}</Text>
          )}
          {status.last_built_ms ? (
            <Text type="secondary">
              上次完成：{new Date(status.last_built_ms).toLocaleString()}
            </Text>
          ) : null}
        </div>
      ) : (
        <Text type="secondary" style={{ fontSize: 12 }}>
          索引命令不可用（后端未注册？）
        </Text>
      )}
      {status?.running && (
        <Progress
          percent={100}
          status="active"
          showInfo={false}
          size="small"
          format={() => "扫描中…"}
        />
      )}
      <Space size={6} wrap>
        <Button
          size="small"
          type="primary"
          icon={<ThunderboltOutlined />}
          loading={busy}
          disabled={status?.running}
          onClick={() => void start(false)}
        >
          开始建索引
        </Button>
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={busy}
          disabled={status?.running}
          onClick={() => void start(true)}
        >
          重建
        </Button>
        <Button
          size="small"
          icon={<StopOutlined />}
          disabled={!status?.running}
          onClick={() => void stop()}
        >
          停止
        </Button>
      </Space>
      </div>
    </Modal>
  );
}
