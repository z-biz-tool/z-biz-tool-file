/**
 * 局域网互传 tab（P3）。
 *
 * 后端 lan_transfer.rs 全在后台线程跑（UDP 广播发现 + TCP 收发），这里
 * 只做三件事：3 秒一轮拉设备/邻居列表；点「发文件」选文件后交给
 * lan_transfer_send（进度走事件）；把收发事件记成活动日志给用户看。
 */
import { useCallback, useEffect, useState } from "react";
import { App as AntdApp, Button, Input, List, Space, Table, Tag, Typography } from "antd";
import { ReloadOutlined, SendOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { errorText } from "../../../../utils/errorText";

const { Text } = Typography;

interface PeerView {
  id: string;
  name: string;
  ip: string;
  tcpPort: number;
  lastSeenMs: number;
}

interface StatusView {
  deviceId: string;
  deviceName: string;
  tcpPort: number;
  discoveryPort: number;
  receiveDir: string;
  peers: PeerView[];
}

interface LogItem {
  key: number;
  kind: "send" | "recv" | "info";
  text: string;
  at: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function timeOf(ms: number): string {
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

let logSeq = 0;

export function LanTransferTab() {
  const { message, modal } = AntdApp.useApp();
  const [status, setStatus] = useState<StatusView | null>(null);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [nameDraft, setNameDraft] = useState("");
  const [sending, setSending] = useState(false);

  const addLog = useCallback((kind: LogItem["kind"], text: string) => {
    setLogs((prev) =>
      [{ key: ++logSeq, kind, text, at: timeOf(Date.now()) }, ...prev].slice(0, 60),
    );
  }, []);

  const refresh = useCallback(() => {
    invoke<StatusView>("lan_transfer_status")
      .then((s) => {
        setStatus(s);
        setNameDraft((n) => n || s.deviceName);
      })
      .catch((e) => addLog("info", `状态获取失败：${errorText(e)}`));
  }, [addLog]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 3000);
    const unlisteners: Promise<UnlistenFn>[] = [
      listen<{ fileName: string; sent: number; total?: number; done?: boolean; error?: string }>(
        "lan-transfer-send-progress",
        (ev) => {
          const p = ev.payload;
          if (p.done === true) {
            addLog("send", `已发出「${p.fileName}」（${formatBytes(p.total ?? 0)}）`);
          } else if (p.done === false) {
            addLog("send", `「${p.fileName}」发送失败：${p.error ?? "未知错误"}`);
          }
        },
      ),
      listen<{ fileName: string; received: number; total: number }>(
        "lan-transfer-recv-progress",
        (ev) => {
          const p = ev.payload;
          if (p.total > 4 * 1024 * 1024) {
            addLog(
              "recv",
              `正在接收「${p.fileName}」 ${formatBytes(p.received)} / ${formatBytes(p.total)}`,
            );
          }
        },
      ),
      listen<{ fileName: string; path: string; size: number }>(
        "lan-transfer-received",
        (ev) => {
          const p = ev.payload;
          addLog("recv", `收到「${p.fileName}」（${formatBytes(p.size)}）→ ${p.path}`);
          message.success(`局域网收到「${p.fileName}」`);
        },
      ),
    ];
    return () => {
      window.clearInterval(timer);
      void Promise.all(unlisteners).then((uns) => uns.forEach((un) => un()));
    };
  }, [refresh, addLog, message]);

  const pickAndSend = async (peer: PeerView) => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      title: `发给「${peer.name}」`,
      multiple: true,
      directory: false,
    });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (paths.length === 0) return;
    setSending(true);
    try {
      await invoke("lan_transfer_send", { ip: peer.ip, port: peer.tcpPort, paths });
      message.success(`已开始向「${peer.name}」发送 ${paths.length} 个文件`);
    } catch (e) {
      message.error(`发送失败：${errorText(e)}`);
    } finally {
      setSending(false);
    }
  };

  const rename = async () => {
    try {
      await invoke("lan_transfer_rename", { name: nameDraft });
      message.success("设备名已更新，广播下个周期生效");
      refresh();
    } catch (e) {
      message.error(`改名失败：${errorText(e)}`);
    }
  };

  const confirmSend = (peer: PeerView) => {
    modal.confirm({
      title: `向「${peer.name}」（${peer.ip}）发送文件？`,
      content: "选中的文件会原样直传到对方的接收目录，双方都要开着 z-biz-tool。",
      okText: "选择文件并发送",
      cancelText: "取消",
      onOk: () => void pickAndSend(peer),
    });
  };

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <Text>我的设备名：</Text>
        <Input
          style={{ width: 200 }}
          value={nameDraft}
          maxLength={40}
          aria-label="本机设备名"
          onChange={(e) => setNameDraft(e.target.value)}
        />
        <Button size="small" onClick={() => void rename()}>
          改名
        </Button>
        <Text type="secondary" style={{ fontSize: 12 }}>
          同一局域网里开着 z-biz-tool 的设备会自动出现在下面（约 2 秒一报）。
        </Text>
      </div>

      <Table
        size="small"
        rowKey="id"
        loading={status === null}
        dataSource={status?.peers ?? []}
        locale={{ emptyText: "还没发现同网设备的设备 —— 确认对方也开着本应用、且在同一网段" }}
        columns={[
          { title: "设备名", dataIndex: "name", key: "name" },
          { title: "地址", key: "addr", render: (_, p) => `${p.ip}:${p.tcpPort}` },
          {
            title: "最近活跃",
            dataIndex: "lastSeenMs",
            key: "last",
            render: (ms: number) => {
              const ago = Math.max(0, Math.round((Date.now() - ms) / 1000));
              return <Tag color={ago <= 4 ? "green" : "orange"}>{ago <= 4 ? "在线" : `${ago} 秒前`}</Tag>;
            },
          },
          {
            title: "操作",
            key: "act",
            render: (_, p) => (
              <Button
                size="small"
                icon={<SendOutlined />}
                loading={sending}
                onClick={() => confirmSend(p)}
              >
                发文件
              </Button>
            ),
          },
        ]}
        pagination={false}
      />

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          接收目录：{status?.receiveDir ?? "…"} · 单文件上限 8 GB
        </Text>
        <Button size="small" icon={<ReloadOutlined />} onClick={refresh} aria-label="刷新设备列表" />
      </div>

      <div>
        <Text strong style={{ fontSize: 13 }}>
          活动记录
        </Text>
        {logs.length === 0 ? (
          <div style={{ padding: "12px 0" }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              暂无收发记录
            </Text>
          </div>
        ) : (
          <List
            size="small"
            style={{ maxHeight: 220, overflow: "auto", marginTop: 4 }}
            dataSource={logs}
            renderItem={(l) => (
              <List.Item style={{ padding: "4px 0" }}>
                <Space size={8}>
                  <Tag color={l.kind === "recv" ? "blue" : l.kind === "send" ? "green" : "default"}>
                    {l.kind === "recv" ? "收" : l.kind === "send" ? "发" : "系"}
                  </Tag>
                  <Text style={{ fontSize: 12 }}>{l.text}</Text>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    {l.at}
                  </Text>
                </Space>
              </List.Item>
            )}
          />
        )}
      </div>
    </Space>
  );
}
