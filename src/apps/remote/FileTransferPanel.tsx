/**
 * 控制端「文件传输」侧栏：浏览被控端目录、下载远端文件到本机、上传本机文件到远端、新建文件夹。
 * 所有文件操作都走远端控制会话的加密通道（remoteLink.fs*），由被控端 Rust 原语落盘。
 */
import { useCallback, useEffect, useState } from "react";
import { App as AntdApp, Alert, Button, Input, Modal, Progress, Tooltip } from "antd";
import {
  ArrowUpOutlined,
  CloseOutlined,
  DownloadOutlined,
  FileOutlined,
  FolderAddOutlined,
  FolderOutlined,
  ReloadOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { remoteLink } from "./link";
import { useRemoteStore } from "./remoteStore";
import { formatBytes, joinRemotePath, pathBasename } from "./protocol";
import type { RemoteFsEntry, RemoteFsListing, RemoteFsRoot } from "./types";

interface TransferTask {
  label: string;
  mode: "上传" | "下载";
  done: number;
  total: number;
}

export default function FileTransferPanel({ onClose }: { onClose: () => void }) {
  const { message } = AntdApp.useApp();
  const allowed = useRemoteStore((s) => s.peerPermissions.fileTransfer);

  const [roots, setRoots] = useState<RemoteFsRoot[]>([]);
  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [task, setTask] = useState<TransferTask | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState("");

  const loadPath = useCallback(async (path: string) => {
    setLoading(true);
    try {
      const next = await remoteLink.fsList(path);
      setListing(next);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const r = await remoteLink.fsRoots();
        if (!alive) return;
        setRoots(r);
        const first = r[0];
        if (first) {
          const next = await remoteLink.fsList(first.path);
          if (!alive) return;
          setListing(next);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [allowed]);

  const go = (path: string) => {
    if (task) return;
    void loadPath(path);
  };

  const download = async (entry: RemoteFsEntry) => {
    const dest = await saveDialog({ defaultPath: entry.name });
    if (!dest) return;
    const target = Array.isArray(dest) ? dest[0] : dest;
    if (!target) return;
    setTask({ label: entry.name, mode: "下载", done: 0, total: entry.size });
    try {
      await remoteLink.fsDownload(entry.path, target, (done, total) => {
        setTask({ label: entry.name, mode: "下载", done, total });
      });
      message.success(`已下载：${entry.name}`);
    } catch (e) {
      message.error(`下载失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTask(null);
    }
  };

  const upload = async () => {
    if (!listing) return;
    const picked = await openDialog({ multiple: false });
    const localPath = Array.isArray(picked) ? picked[0] : picked;
    if (!localPath) return;
    const name = pathBasename(localPath);
    setTask({ label: name, mode: "上传", done: 0, total: 0 });
    try {
      await remoteLink.fsUpload(localPath, listing.path, (done, total) => {
        setTask({ label: name, mode: "上传", done, total });
      });
      message.success(`已上传：${name}`);
      await loadPath(listing.path);
    } catch (e) {
      message.error(`上传失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTask(null);
    }
  };

  const confirmMkdir = async () => {
    if (!listing) return;
    const name = mkdirName.trim();
    if (!name || /[\\/]/.test(name)) {
      message.warning("文件夹名不能为空，也不能包含 / 或 \\");
      return;
    }
    try {
      await remoteLink.fsMkdir(joinRemotePath(listing.path, name));
      setMkdirOpen(false);
      setMkdirName("");
      await loadPath(listing.path);
    } catch (e) {
      message.error(`新建文件夹失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const percent = task && task.total > 0 ? Math.min(100, Math.round((task.done / task.total) * 100)) : task ? 0 : 0;

  return (
    <div
      data-testid="remote-file-panel"
      style={{
        width: 380,
        flexShrink: 0,
        borderLeft: "1px solid var(--ant-color-border-secondary)",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        background: "var(--ant-color-bg-container)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "8px 12px",
          borderBottom: "1px solid var(--ant-color-border-secondary)",
        }}
      >
        <span style={{ fontSize: 13, fontWeight: 600 }}>文件传输</span>
        <span style={{ flex: 1 }} />
        <Tooltip title="刷新当前目录">
          <Button
            size="small"
            icon={<ReloadOutlined />}
            aria-label="刷新远端目录"
            disabled={loading || !!task || !listing}
            onClick={() => listing && go(listing.path)}
          />
        </Tooltip>
        <Tooltip title="关闭文件传输">
          <Button size="small" icon={<CloseOutlined />} aria-label="关闭文件传输" onClick={onClose} />
        </Tooltip>
      </div>

      {!allowed ? (
        <div style={{ padding: 12 }}>
          <Alert type="warning" showIcon message="对方已关闭文件传输权限" />
        </div>
      ) : (
        <>
          <div style={{ padding: "8px 12px", display: "flex", flexWrap: "wrap", gap: 6 }}>
            {roots.map((r) => (
              <Button
                key={r.path}
                size="small"
                type={listing?.path === r.path ? "primary" : "text"}
                onClick={() => go(r.path)}
                disabled={!!task}
                style={{ paddingInline: 6 }}
              >
                {r.label}
              </Button>
            ))}
          </div>

          <div
            style={{
              padding: "4px 12px 8px",
              fontSize: 12,
              color: "var(--ant-color-text-secondary)",
              wordBreak: "break-all",
            }}
            data-testid="remote-file-path"
          >
            {listing?.path ?? "…"}
          </div>

          <div style={{ padding: "0 12px 8px", display: "flex", gap: 6 }}>
            <Button
              size="small"
              icon={<ArrowUpOutlined />}
              disabled={!listing?.parent || !!task || loading}
              onClick={() => listing?.parent && go(listing.parent)}
            >
              上级
            </Button>
            <Button size="small" icon={<UploadOutlined />} disabled={!listing || !!task} onClick={() => void upload()}>
              上传文件
            </Button>
            <Button
              size="small"
              icon={<FolderAddOutlined />}
              disabled={!listing || !!task}
              onClick={() => {
                setMkdirName("");
                setMkdirOpen(true);
              }}
            >
              新建文件夹
            </Button>
          </div>

          {error && (
            <div style={{ padding: "0 12px 8px" }}>
              <Alert type="error" showIcon message={error} />
            </div>
          )}

          <div style={{ flex: 1, minHeight: 0, overflow: "auto", borderTop: "1px solid var(--ant-color-border-secondary)" }}>
            {loading && !listing ? (
              <div style={{ padding: 16, fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>加载远端目录…</div>
            ) : listing && listing.entries.length === 0 ? (
              <div style={{ padding: 16, fontSize: 12, color: "var(--ant-color-text-tertiary)" }}>空目录</div>
            ) : (
              (listing?.entries ?? []).map((entry) => (
                <div
                  key={entry.path}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--ant-color-border-secondary)",
                    fontSize: 12,
                  }}
                >
                  <span style={{ color: entry.isDir ? "var(--ant-color-primary)" : "var(--ant-color-text-tertiary)" }}>
                    {entry.isDir ? <FolderOutlined /> : <FileOutlined />}
                  </span>
                  <button
                    type="button"
                    title={entry.name}
                    disabled={!entry.isDir || !!task}
                    onClick={() => entry.isDir && go(entry.path)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      textAlign: "left",
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      font: "inherit",
                      color: "inherit",
                      cursor: entry.isDir ? "pointer" : "default",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {entry.name}
                  </button>
                  {!entry.isDir && (
                    <span style={{ color: "var(--ant-color-text-tertiary)", whiteSpace: "nowrap" }}>{formatBytes(entry.size)}</span>
                  )}
                  <Tooltip title={entry.isDir ? "进入文件夹" : "下载到本机"}>
                    <Button
                      size="small"
                      type="text"
                      icon={entry.isDir ? <FolderOutlined /> : <DownloadOutlined />}
                      aria-label={entry.isDir ? `进入 ${entry.name}` : `下载 ${entry.name}`}
                      disabled={!!task}
                      onClick={() => (entry.isDir ? go(entry.path) : void download(entry))}
                    />
                  </Tooltip>
                </div>
              ))
            )}
          </div>

          {task && (
            <div style={{ padding: "8px 12px", borderTop: "1px solid var(--ant-color-border-secondary)", fontSize: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {task.mode}：{task.label}
                </span>
                <span style={{ color: "var(--ant-color-text-tertiary)", whiteSpace: "nowrap" }}>
                  {task.total > 0 ? `${formatBytes(task.done)} / ${formatBytes(task.total)}` : "…"}
                </span>
              </div>
              <Progress percent={percent} size="small" showInfo={false} status="active" />
            </div>
          )}
        </>
      )}

      <Modal
        open={mkdirOpen}
        title="新建远端文件夹"
        okText="创建"
        cancelText="取消"
        onCancel={() => setMkdirOpen(false)}
        onOk={() => void confirmMkdir()}
      >
        <Input
          value={mkdirName}
          onChange={(e) => setMkdirName(e.target.value)}
          placeholder="文件夹名称"
          maxLength={120}
          onPressEnter={() => void confirmMkdir()}
        />
      </Modal>
    </div>
  );
}
