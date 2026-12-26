/**
 * 剪贴板历史面板（Ctrl+Shift+V 唤起）。
 *
 * 后端 arboard 轮询线程一直在记账（文本直存、图片落盘 PNG），这里只管
 * 展示与动作：点条目写回剪贴板并关面板；✕ 删单条；底部清空全部。
 * 图片条目的 dataURL 按需向后端取（渲染后缓存，不重复拉）。
 */
import { useEffect, useRef, useState } from "react";
import { Modal, Empty, Spin, Typography, Button, Tooltip } from "antd";
import { ClearOutlined, CopyOutlined, DeleteOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";

const { Text } = Typography;

interface ClipboardEntry {
  id: string;
  kind: "text" | "image";
  text?: string;
  imagePath?: string;
  sizeBytes: number;
  timestampMs: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export default function ClipboardHistoryModal({ open, onClose }: Props) {
  const [entries, setEntries] = useState<ClipboardEntry[] | null>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const requestedRef = useRef<Set<string>>(new Set());

  const refresh = () => {
    invoke<ClipboardEntry[]>("clipboard_history_list")
      .then(setEntries)
      .catch(() => setEntries([]));
  };

  useEffect(() => {
    if (open) refresh();
    else {
      setEntries(null);
      setImages({});
      requestedRef.current.clear();
    }
  }, [open]);

  // 图片条目按需取 dataURL
  useEffect(() => {
    if (!entries) return;
    for (const e of entries) {
      if (e.kind !== "image" || images[e.id] || requestedRef.current.has(e.id)) continue;
      requestedRef.current.add(e.id);
      invoke<string | null>("clipboard_history_image", { id: e.id })
        .then((url) => {
          if (url) setImages((prev) => ({ ...prev, [e.id]: url }));
        })
        .catch(() => {});
    }
  }, [entries, images]);

  const writeBack = async (e: ClipboardEntry) => {
    try {
      await invoke("clipboard_history_write", { id: e.id });
      setCopiedId(e.id);
      setTimeout(() => {
        setCopiedId(null);
        onClose();
      }, 450);
    } catch (err) {
      console.warn("[clipboard] 写回失败:", err);
    }
  };

  const remove = async (id: string) => {
    await invoke("clipboard_history_remove", { id }).catch(() => {});
    setEntries((prev) => prev?.filter((x) => x.id !== id) ?? null);
  };

  const clearAll = async () => {
    await invoke("clipboard_history_clear").catch(() => {});
    setEntries([]);
  };

  return (
    <Modal
      title="剪贴板历史"
      open={open}
      onCancel={onClose}
      footer={
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            点条目写回剪贴板 · Ctrl+Shift+V 随时唤起
          </Text>
          <Button size="small" icon={<ClearOutlined />} onClick={() => void clearAll()}>
            清空
          </Button>
        </div>
      }
      width={460}
      styles={{ body: { maxHeight: "58vh", overflow: "auto" } }}
      destroyOnHidden
    >
      {entries === null ? (
        <div style={{ padding: 32, textAlign: "center" }}>
          <Spin />
        </div>
      ) : entries.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary">还没有记录：复制点东西试试</Text>}
        />
      ) : (
        <div role="list" aria-label="剪贴板历史">
          {entries.map((e) => (
            <div
              key={e.id}
              role="listitem"
              tabIndex={0}
              onClick={() => void writeBack(e)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  void writeBack(e);
                }
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "8px 10px",
                borderRadius: 8,
                cursor: "pointer",
                background: copiedId === e.id ? "var(--ant-color-success-bg)" : undefined,
                borderBottom: "1px solid var(--ant-color-border-secondary)",
              }}
            >
              {e.kind === "image" ? (
                images[e.id] ? (
                  <img
                    src={images[e.id]}
                    alt="剪贴板图片"
                    style={{ width: 44, height: 44, objectFit: "cover", borderRadius: 6, flexShrink: 0 }}
                  />
                ) : (
                  <div
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 6,
                      flexShrink: 0,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      background: "var(--ant-color-fill-tertiary)",
                    }}
                  >
                    <Spin size="small" />
                  </div>
                )
              ) : (
                <CopyOutlined aria-hidden style={{ flexShrink: 0, color: "var(--ant-color-text-tertiary)" }} />
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                {e.kind === "text" ? (
                  <Text style={{ fontSize: 12, display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
                    {e.text?.slice(0, 300) || "（空）"}
                  </Text>
                ) : (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    图片 {formatBytes(e.sizeBytes)}
                  </Text>
                )}
                <Text type="secondary" style={{ fontSize: 11, display: "block" }}>
                  {formatTime(e.timestampMs)} · {formatBytes(e.sizeBytes)}
                </Text>
              </div>
              <Tooltip title="删除这条">
                <Button
                  size="small"
                  type="text"
                  icon={<DeleteOutlined />}
                  aria-label="删除剪贴板历史条目"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    void remove(e.id);
                  }}
                />
              </Tooltip>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
