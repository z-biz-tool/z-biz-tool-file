/**
 * RSS / Atom 自动订阅下载（qBittorrent RSS 自动下载面）。
 *
 * 订阅列表 + 条目列表 + 每条订阅的自动下载规则（标题关键词 / 大小区间）。
 * 下载交给 aria2 RPC（与「离线下载」面板同一 daemon），本面板只负责订阅与规则。
 * 后台线程每 30 分钟刷新 auto_download 订阅，新条目按规则自动入队。
 */
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntdApp,
  Button,
  Checkbox,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import {
  CloudDownloadOutlined,
  DeleteOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../utils/errorText";

const { Text } = Typography;

interface RssSubscription {
  id: string;
  name: string;
  url: string;
  auto_download: boolean;
  include_keywords: string[];
  exclude_keywords: string[];
  min_size: number;
  max_size: number;
  last_fetched_ms: number;
  last_error: string | null;
}

interface RssItem {
  guid: string;
  title: string;
  link: string;
  enclosure: string;
  size: number;
  pub_date: string;
  fetched: boolean;
}

interface RssFeed {
  sub_id: string;
  items: RssItem[];
  last_count: number;
}

interface RssStore {
  subs: RssSubscription[];
  feeds: RssFeed[];
}

function fmtSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(ms: number): string {
  if (!ms) return "从未";
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

const splitWords = (s: string): string[] =>
  s
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export default function RssModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntdApp.useApp();
  const [subs, setSubs] = useState<RssSubscription[]>([]);
  const [feeds, setFeeds] = useState<RssFeed[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newUrl, setNewUrl] = useState("");
  const [newName, setNewName] = useState("");
  const [autoOnAdd, setAutoOnAdd] = useState(false);
  const [adding, setAdding] = useState(false);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  // 规则编辑草稿（按 sub id 存，保存时一次提交）
  const [ruleDraft, setRuleDraft] = useState<{
    id: string;
    include: string;
    exclude: string;
    minKb: number | null;
    maxKb: number | null;
  } | null>(null);

  const reload = useCallback(async () => {
    try {
      const s = await invoke<RssStore>("rss_list");
      setSubs(s.subs);
      setFeeds(s.feeds);
      setSelectedId((prev) => {
        if (prev && s.subs.some((x) => x.id === prev)) return prev;
        return s.subs.length ? s.subs[0].id : null;
      });
    } catch (e) {
      message.error(`读取订阅失败：${errorText(e)}`);
    }
  }, [message]);

  useEffect(() => {
    if (!open) return;
    void reload();
  }, [open, reload]);

  const addSub = async () => {
    if (!newUrl.trim()) {
      message.warning("请输入 RSS / Atom 订阅地址");
      return;
    }
    setAdding(true);
    try {
      const sub = await invoke<RssSubscription>("rss_add", {
        url: newUrl.trim(),
        name: newName.trim() || null,
        autoDownload: autoOnAdd,
      });
      setNewUrl("");
      setNewName("");
      setAutoOnAdd(false);
      setSelectedId(sub.id);
      message.success(`已添加「${sub.name}」，点刷新拉取条目`);
      await reload();
    } catch (e) {
      message.error(`添加失败：${errorText(e)}`);
    } finally {
      setAdding(false);
    }
  };

  const removeSub = async (id: string) => {
    try {
      await invoke("rss_remove", { id });
      message.success("已删除订阅");
      await reload();
    } catch (e) {
      message.error(`删除失败：${errorText(e)}`);
    }
  };

  const refreshSub = async (id: string, name: string) => {
    setRefreshing(id);
    try {
      const feed = await invoke<RssFeed>("rss_refresh", { id });
      const fresh = feed.items.filter((i) => !i.fetched).length;
      message.success(`「${name}」已刷新：${feed.items.length} 条（${fresh} 条未下载）`);
      await reload();
    } catch (e) {
      message.error(`刷新失败：${errorText(e)}`);
    } finally {
      setRefreshing(null);
    }
  };

  const refreshAll = async () => {
    setRefreshingAll(true);
    try {
      const r = await invoke<{ ok: number; errors: string[] }>("rss_refresh_all");
      message.success(`已刷新 ${r.ok} 个订阅${r.errors.length ? `，${r.errors.length} 个失败` : ""}`);
      await reload();
    } catch (e) {
      message.error(`刷新失败：${errorText(e)}`);
    } finally {
      setRefreshingAll(false);
    }
  };

  const toggleAuto = async (sub: RssSubscription, val: boolean) => {
    try {
      await invoke("rss_update", { sub: { ...sub, auto_download: val } });
      setSubs((prev) => prev.map((s) => (s.id === sub.id ? { ...s, auto_download: val } : s)));
    } catch (e) {
      message.error(`保存失败：${errorText(e)}`);
    }
  };

  const startEditRule = (sub: RssSubscription) => {
    setRuleDraft({
      id: sub.id,
      include: sub.include_keywords.join(" "),
      exclude: sub.exclude_keywords.join(" "),
      minKb: sub.min_size > 0 ? Math.round(sub.min_size / 1024) : null,
      maxKb: sub.max_size > 0 ? Math.round(sub.max_size / 1024) : null,
    });
  };

  const saveRule = async () => {
    if (!ruleDraft) return;
    const sub = subs.find((s) => s.id === ruleDraft.id);
    if (!sub) {
      setRuleDraft(null);
      return;
    }
    const next: RssSubscription = {
      ...sub,
      include_keywords: splitWords(ruleDraft.include),
      exclude_keywords: splitWords(ruleDraft.exclude),
      min_size: ruleDraft.minKb && ruleDraft.minKb > 0 ? Math.round(ruleDraft.minKb * 1024) : 0,
      max_size: ruleDraft.maxKb && ruleDraft.maxKb > 0 ? Math.round(ruleDraft.maxKb * 1024) : 0,
    };
    try {
      await invoke("rss_update", { sub: next });
      message.success("规则已保存");
      setRuleDraft(null);
      await reload();
    } catch (e) {
      message.error(`保存失败：${errorText(e)}`);
    }
  };

  const downloadItem = async (subId: string, item: RssItem) => {
    setDownloading(item.guid);
    try {
      await invoke<string>("rss_download_item", { subId, guid: item.guid });
      message.success("已送到 Aria2 下载队列（需 aria2 RPC 在线）");
      await reload();
    } catch (e) {
      message.error(`下载失败：${errorText(e)}`);
    } finally {
      setDownloading(null);
    }
  };

  const openLink = async (url: string) => {
    try {
      await invoke("open_qr_url", { url });
    } catch (e) {
      message.error(`打开失败：${errorText(e)}`);
    }
  };

  const selected = subs.find((s) => s.id === selectedId) ?? null;
  const selectedFeed = selected ? feeds.find((f) => f.sub_id === selected.id) ?? null : null;
  const items = selectedFeed?.items ?? [];

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={
        <Space>
          <CloudDownloadOutlined style={{ color: "#722ed1" }} />
          <span>RSS 订阅（自动下载 · qBittorrent 式）</span>
        </Space>
      }
      width={980}
      footer={null}
      destroyOnHidden
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          添加 RSS / Atom 订阅地址；开启「自动下载」后，每隔 30 分钟后台刷新一次，
          新条目按规则（标题关键词 / 大小区间）自动送进 Aria2 下载队列。下载需要 aria2c RPC 在线（离线下载面板可一键启动）。
        </Text>

        {/* 添加订阅 */}
        <Space.Compact style={{ width: "100%" }}>
          <Input
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            placeholder="https://example.com/feed.xml"
            onPressEnter={addSub}
            aria-label="RSS 订阅地址"
          />
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="名称（可选）"
            style={{ width: 180 }}
            aria-label="订阅名称"
          />
          <Button type="primary" icon={<PlusOutlined />} onClick={addSub} loading={adding}>
            添加订阅
          </Button>
        </Space.Compact>
        <div>
          <Checkbox checked={autoOnAdd} onChange={(e) => setAutoOnAdd(e.target.checked)}>
            新订阅默认开启自动下载
          </Checkbox>
          <Button
            size="small"
            icon={<SyncOutlined />}
            loading={refreshingAll}
            disabled={subs.length === 0}
            onClick={refreshAll}
            style={{ marginLeft: 12 }}
          >
            全部刷新
          </Button>
        </div>

        <div style={{ display: "flex", gap: 12, minHeight: 320 }}>
          {/* 左：订阅列表 */}
          <div style={{ width: 300, flexShrink: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>订阅（{subs.length}）</div>
            {subs.length === 0 && (
              <Alert type="info" showIcon message="还没有订阅" description="在上方粘贴一个 RSS / Atom 地址试试。" />
            )}
            <div style={{ overflow: "auto", maxHeight: 360, display: "flex", flexDirection: "column", gap: 6 }}>
              {subs.map((s) => (
                <div
                  key={s.id}
                  onClick={() => setSelectedId(s.id)}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    border: s.id === selectedId ? "1px solid var(--ant-color-primary)" : "1px solid transparent",
                    background: s.id === selectedId ? "rgba(114,46,209,0.08)" : undefined,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                    <Text ellipsis style={{ fontWeight: 500, maxWidth: 190 }} title={s.url}>
                      {s.name}
                    </Text>
                    <Space size={2}>
                      <Switch
                        size="small"
                        checked={s.auto_download}
                        onChange={(v) => toggleAuto(s, v)}
                        aria-label={`自动下载「${s.name}」`}
                      />
                    </Space>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      上次刷新：{fmtTime(s.last_fetched_ms)}
                    </Text>
                    <Space size={2}>
                      <Button
                        size="small"
                        type="text"
                        icon={<ReloadOutlined />}
                        loading={refreshing === s.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void refreshSub(s.id, s.name);
                        }}
                        aria-label={`刷新「${s.name}」`}
                      />
                      <Popconfirm title={`删除订阅「${s.name}」？`} onConfirm={() => void removeSub(s.id)}>
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`删除「${s.name}」`}
                        />
                      </Popconfirm>
                    </Space>
                  </div>
                  {s.last_error && (
                    <Text type="danger" style={{ fontSize: 11 }}>
                      上次失败：{s.last_error}
                    </Text>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* 右：选中订阅的条目 */}
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            {selected ? (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                      {selected.name} · 条目（{items.length}）
                      {selected.auto_download && (
                        <Tag color="purple" style={{ marginLeft: 6 }}>
                          自动下载
                        </Tag>
                      )}
                    </div>
                    <Text type="secondary" ellipsis style={{ fontSize: 11, maxWidth: 380 }} title={selected.url}>
                      {selected.url}
                    </Text>
                  </div>
                  <Button size="small" onClick={() => startEditRule(selected)}>
                    规则
                  </Button>
                </div>

                {ruleDraft && ruleDraft.id === selected.id && (
                  <div
                    style={{
                      border: "1px solid var(--ant-color-border)",
                      borderRadius: 6,
                      padding: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      background: "rgba(0,0,0,0.02)",
                    }}
                  >
                    <Text style={{ fontSize: 12 }}>自动下载规则（留空 = 不限；仅对新抓到的条目生效）</Text>
                    <Space wrap size={6}>
                      <Input
                        size="small"
                        style={{ width: 200 }}
                        placeholder="标题必须包含（空格分隔任一命中）"
                        value={ruleDraft.include}
                        onChange={(e) => setRuleDraft({ ...ruleDraft, include: e.target.value })}
                        aria-label="包含关键词"
                      />
                      <Input
                        size="small"
                        style={{ width: 200 }}
                        placeholder="标题排除（空格分隔任一命中）"
                        value={ruleDraft.exclude}
                        onChange={(e) => setRuleDraft({ ...ruleDraft, exclude: e.target.value })}
                        aria-label="排除关键词"
                      />
                      <InputNumber
                        size="small"
                        min={0}
                        placeholder="最小 KB"
                        value={ruleDraft.minKb}
                        onChange={(v) => setRuleDraft({ ...ruleDraft, minKb: v as number | null })}
                      />
                      <InputNumber
                        size="small"
                        min={0}
                        placeholder="最大 KB"
                        value={ruleDraft.maxKb}
                        onChange={(v) => setRuleDraft({ ...ruleDraft, maxKb: v as number | null })}
                      />
                    </Space>
                    <Space>
                      <Button size="small" type="primary" onClick={saveRule}>
                        保存规则
                      </Button>
                      <Button size="small" onClick={() => setRuleDraft(null)}>
                        取消
                      </Button>
                    </Space>
                  </div>
                )}

                {items.length === 0 ? (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    暂无条目。点左侧订阅的刷新按钮拉取。
                  </Text>
                ) : (
                  <Table
                    size="small"
                    rowKey="guid"
                    pagination={false}
                    scroll={{ y: 320 }}
                    dataSource={items}
                    columns={[
                      {
                        title: "标题",
                        dataIndex: "title",
                        ellipsis: true,
                        render: (t: string, r: RssItem) => (
                          <span title={r.link || t}>
                            {t || "（无标题）"}
                            {r.fetched && (
                              <Tag color="green" style={{ marginLeft: 6 }}>
                                已下载
                              </Tag>
                            )}
                          </span>
                        ),
                      },
                      {
                        title: "大小",
                        dataIndex: "size",
                        width: 84,
                        render: (n: number) => (n > 0 ? fmtSize(n) : "—"),
                      },
                      {
                        title: "时间",
                        dataIndex: "pub_date",
                        width: 150,
                        ellipsis: true,
                        render: (d: string) => <Text type="secondary" style={{ fontSize: 11 }}>{d || "—"}</Text>,
                      },
                      {
                        title: "操作",
                        width: 96,
                        render: (_: unknown, r: RssItem) => {
                          const url = r.enclosure.trim() || r.link.trim();
                          return (
                            <Space size={2}>
                              <Button
                                size="small"
                                type="text"
                                icon={<CloudDownloadOutlined />}
                                loading={downloading === r.guid}
                                disabled={!url}
                                onClick={() => void downloadItem(selected.id, r)}
                                aria-label={`下载「${r.title || r.guid}」`}
                              />
                              <Button
                                size="small"
                                type="text"
                                icon={<LinkOutlined />}
                                disabled={!r.link}
                                onClick={() => void openLink(r.link)}
                                aria-label={`打开链接「${r.title || r.guid}」`}
                              />
                            </Space>
                          );
                        },
                      },
                    ]}
                  />
                )}
              </>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                左侧选择或添加一个订阅。
              </Text>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
