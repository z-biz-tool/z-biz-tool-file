/**
 * API 调试板块（Postman 式工作台）。
 *
 * 布局：左侧 300px = 集合树 / 历史二选一 + 底部环境栏；右侧 = 请求标签页 →
 * 请求编辑器 → 响应查看器。数据都在 apiStore（localStorage 持久化），
 * 真请求走后端 api_http（WebView 的 fetch 有 CORS，干不了这活）。
 */
import { useEffect, useMemo, useState } from "react";
import {
  App as AntdApp,
  Button,
  Dropdown,
  Empty,
  Input,
  List,
  Modal,
  Segmented,
  Select,
  Tag,
  Tooltip,
  Tree,
  TreeSelect,
} from "antd";
import type { DataNode } from "antd/es/tree";
import {
  ApiOutlined,
  ClearOutlined,
  DeleteOutlined,
  EditOutlined,
  EnvironmentOutlined,
  ExportOutlined,
  FolderAddOutlined,
  ImportOutlined,
  PlusOutlined,
} from "@ant-design/icons";

import EnvDialog from "./EnvDialog";
import ImportExportDialog from "./ImportExportDialog";
import RequestEditor from "./RequestEditor";
import ResponseViewer from "./ResponseViewer";
import { useApiStore } from "./apiStore";
import {
  methodColor,
  type ApiCollection,
  type ApiRequestDef,
} from "./model";

type RenameTarget =
  | { kind: "collection"; id: string; name: string }
  | { kind: "folder"; collectionId: string; id: string; name: string }
  | { kind: "item"; collectionId: string; folderId: string | null; id: string; name: string }
  | null;

export default function ApiApp() {
  const { message, modal } = AntdApp.useApp();
  const store = useApiStore();
  const {
    collections,
    environments,
    globals,
    activeEnvId,
    history,
    tabs,
    activeTabId,
  } = store;

  const [sideTab, setSideTab] = useState<"collections" | "history">("collections");
  const [envOpen, setEnvOpen] = useState(false);
  const [ioOpen, setIoOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameTarget>(null);
  const [renameName, setRenameName] = useState("");
  const [newCollectionOpen, setNewCollectionOpen] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState("");
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveDest, setSaveDest] = useState<string | null>(null);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;

  // 首次进入保证有一张可用的请求页
  useEffect(() => {
    if (tabs.length === 0) store.newTab();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ctrl+Enter 发送
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && activeTab) {
        e.preventDefault();
        void store.send(activeTab.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab, store]);

  // ── 集合树 ──
  const treeData: DataNode[] = useMemo(
    () =>
      collections.map((c) => ({
        key: `c:${c.id}`,
        title: renderCollectionTitle(c),
        children: [
          ...c.folders.map((f) => ({
            key: `f:${c.id}:${f.id}`,
            title: renderFolderTitle(c.id, f.id, f.name),
            children: f.items.map((it) => renderRequestNode(c.id, f.id, it.id, it.name, it.request)),
          })),
          ...c.items.map((it) => renderRequestNode(c.id, null, it.id, it.name, it.request)),
        ],
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collections],
  );

  function renderCollectionTitle(c: ApiCollection) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <b>{c.name}</b>
        <Dropdown
          trigger={["contextMenu"]}
          menu={{
            items: [
              { key: "addReq", icon: <PlusOutlined />, label: "新建请求" },
              { key: "addFolder", icon: <FolderAddOutlined />, label: "新建文件夹" },
              { key: "rename", icon: <EditOutlined />, label: "重命名" },
              { key: "export", icon: <ExportOutlined />, label: "导出 Postman JSON" },
              { type: "divider" },
              { key: "delete", icon: <DeleteOutlined />, label: "删除集合", danger: true },
            ],
            onClick: ({ key }) => {
              if (key === "rename") {
                setRenameTarget({ kind: "collection", id: c.id, name: c.name });
                setRenameName(c.name);
              } else if (key === "delete") {
                modal.confirm({
                  title: `删除集合「${c.name}」？`,
                  content: "集合下的所有请求一并删除，不可恢复。",
                  okText: "删除",
                  okButtonProps: { danger: true },
                  onOk: () => store.deleteCollection(c.id),
                });
              } else if (key === "addFolder") {
                store.addFolder(c.id, "新建文件夹");
              } else if (key === "export") {
                void store.exportCollectionToFile(c.id);
              } else if (key === "addReq") {
                // 根上建一条空白请求并直接开成工作 tab
                store.addRequestItem(c.id, null, "新请求");
                setSideTab("collections");
              }
            },
          }}
        >
          <span role="button" tabIndex={0}>
            {c.name}
          </span>
        </Dropdown>
      </span>
    );
  }

  function renderFolderTitle(collectionId: string, folderId: string, name: string) {
    return (
      <Dropdown
        trigger={["contextMenu"]}
        menu={{
          items: [
            { key: "rename", icon: <EditOutlined />, label: "重命名" },
            { key: "delete", icon: <DeleteOutlined />, label: "删除文件夹", danger: true },
          ],
          onClick: ({ key }) => {
            if (key === "rename") {
              setRenameTarget({ kind: "folder", collectionId, id: folderId, name });
              setRenameName(name);
            } else if (key === "delete") {
              modal.confirm({
                title: `删除文件夹「${name}」？`,
                okText: "删除",
                okButtonProps: { danger: true },
                onOk: () => store.deleteFolder(collectionId, folderId),
              });
            }
          },
        }}
      >
        <span role="button" tabIndex={0}>
          {name}
        </span>
      </Dropdown>
    );
  }

  function renderRequestNode(
    collectionId: string,
    folderId: string | null,
    itemId: string,
    name: string,
    request: ApiRequestDef,
  ): DataNode {
    return {
      key: `r:${collectionId}:${folderId ?? "root"}:${itemId}`,
      title: (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Tag
            color={methodColor(request.method)}
            style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: "16px" }}
          >
            {request.method}
          </Tag>
          <Dropdown
            trigger={["contextMenu"]}
            menu={{
              items: [
                { key: "rename", icon: <EditOutlined />, label: "重命名" },
                { key: "duplicate", icon: <PlusOutlined />, label: "创建副本" },
                { type: "divider" },
                { key: "delete", icon: <DeleteOutlined />, label: "删除请求", danger: true },
              ],
              onClick: ({ key }) => {
                if (key === "rename") {
                  setRenameTarget({ kind: "item", collectionId, folderId, id: itemId, name });
                  setRenameName(name);
                } else if (key === "delete") {
                  modal.confirm({
                    title: `删除请求「${name}」？`,
                    okText: "删除",
                    okButtonProps: { danger: true },
                    onOk: () => store.deleteItem(collectionId, folderId, itemId),
                  });
                } else if (key === "duplicate") {
                  store.duplicateItem(collectionId, folderId, itemId);
                }
              },
            }}
          >
            <span role="button" tabIndex={0}>
              {name}
            </span>
          </Dropdown>
        </span>
      ),
    };
  }

  const onSelectTree = (keys: React.Key[]) => {
    const key = String(keys[0] ?? "");
    if (!key.startsWith("r:")) return;
    const [, collectionId, folderRaw, itemId] = key.split(":");
    const folderId = folderRaw === "root" ? null : folderRaw;
    const c = collections.find((x) => x.id === collectionId);
    if (!c) return;
    const pool = folderId ? c.folders.find((f) => f.id === folderId)?.items : c.items;
    const item = pool?.find((it) => it.id === itemId);
    if (!item) return;
    store.openTabFromRequest(item.name, item.request, {
      collectionId,
      folderId,
      itemId,
    });
  };

  // ── 保存到集合 ──
  const openSaveModal = () => {
    if (!activeTab) return;
    setSaveName(activeTab.origin ? activeTab.name : activeTab.name || "新请求");
    setSaveDest(activeTab.origin ? `${activeTab.origin.collectionId}:${activeTab.origin.folderId ?? "root"}` : null);
    setSaveOpen(true);
  };

  const doSave = () => {
    if (!activeTab || !saveDest) {
      message.warning("选择要保存到的集合");
      return;
    }
    const [collectionId, folderRaw] = saveDest.split(":");
    const folderId = folderRaw === "root" ? null : folderRaw;
    const name = saveName.trim() || "未命名";
    store.saveTabToCollection(activeTab.id, collectionId, folderId, name);
    setSaveOpen(false);
    message.success("已保存到集合");
  };

  const saveTreeData = collections.map((c) => ({
    value: `${c.id}:root`,
    title: c.name,
    children: c.folders.map((f) => ({ value: `${c.id}:${f.id}`, title: `📁 ${f.name}` })),
  }));

  // ── 重命名 ──
  const doRename = () => {
    if (!renameTarget || !renameName.trim()) return;
    if (renameTarget.kind === "collection") store.renameCollection(renameTarget.id, renameName.trim());
    if (renameTarget.kind === "folder") store.renameFolder(renameTarget.collectionId, renameTarget.id, renameName.trim());
    if (renameTarget.kind === "item")
      store.renameItem(renameTarget.collectionId, renameTarget.folderId, renameTarget.id, renameName.trim());
    setRenameTarget(null);
  };

  return (
    <div
      style={{ display: "flex", height: "100%", minHeight: 0, overflow: "hidden" }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "s" && activeTab) {
          e.preventDefault();
          openSaveModal();
        }
      }}
    >
      {/* ── 左侧：集合 / 历史 ── */}
      <aside
        style={{
          width: 300,
          flex: "0 0 300px",
          borderRight: "1px solid var(--ant-color-border)",
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <div style={{ padding: "8px 10px 0" }}>
          <Segmented
            block
            value={sideTab}
            onChange={(v) => setSideTab(v as "collections" | "history")}
            options={[
              { value: "collections", label: "集合", icon: <ApiOutlined /> },
              { value: "history", label: "历史", icon: <ImportOutlined /> },
            ]}
          />
        </div>

        {sideTab === "collections" ? (
          <div style={{ flex: 1, overflow: "auto", padding: "8px 6px", minHeight: 0 }}>
            {collections.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有集合"
                style={{ marginTop: 40 }}
              />
            ) : (
              <Tree
                blockNode
                showLine={false}
                treeData={treeData}
                onSelect={onSelectTree}
                defaultExpandAll
              />
            )}
            <Button
              size="small"
              type="dashed"
              block
              icon={<PlusOutlined />}
              onClick={() => setNewCollectionOpen(true)}
              style={{ marginTop: 8 }}
            >
              新建集合
            </Button>
          </div>
        ) : (
          <div style={{ flex: 1, overflow: "auto", padding: "8px 10px", minHeight: 0 }}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
              <Button size="small" icon={<ClearOutlined />} aria-label="清空历史" onClick={() => store.clearHistory()}>
                清空
              </Button>
            </div>
            {history.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有请求记录" />
            ) : (
              <List
                size="small"
                dataSource={history}
                renderItem={(h) => (
                  <List.Item
                    style={{ cursor: "pointer", padding: "6px 4px" }}
                    onClick={() => store.openTabFromRequest(h.url.slice(0, 40), h.request, null)}
                  >
                    <div style={{ width: "100%", overflow: "hidden" }}>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <Tag color={methodColor(h.method)} style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: "16px" }}>
                          {h.method}
                        </Tag>
                        <span style={{ fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {h.url}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--ant-color-text-tertiary)" }}>
                        {h.status} · {h.timeMs}ms · {new Date(h.at).toLocaleTimeString()}
                      </div>
                    </div>
                  </List.Item>
                )}
              />
            )}
          </div>
        )}

        {/* 底部环境栏 */}
        <div
          style={{
            borderTop: "1px solid var(--ant-color-border)",
            padding: "8px 10px",
            display: "flex",
            gap: 6,
            alignItems: "center",
          }}
        >
          <EnvironmentOutlined aria-label="环境" />
          <Select
            size="small"
            style={{ flex: 1, minWidth: 0 }}
            value={activeEnvId || ""}
            onChange={(id) => store.setActiveEnv(id)}
            options={[
              { value: "", label: "无环境" },
              ...environments.map((e) => ({ value: e.id, label: e.name })),
            ]}
            aria-label="切换环境"
          />
          <Tooltip title="管理环境与全局变量">
            <Button size="small" icon={<EditOutlined />} aria-label="管理环境" onClick={() => setEnvOpen(true)} />
          </Tooltip>
          <Tooltip title="导入 / 导出 Postman 集合">
            <Button size="small" icon={<ImportOutlined />} aria-label="导入导出" onClick={() => setIoOpen(true)} />
          </Tooltip>
        </div>
      </aside>

      {/* ── 右侧：标签页 + 编辑器 + 响应 ── */}
      <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
        {/* 请求标签条 */}
        <div
          style={{
            display: "flex",
            gap: 4,
            padding: "6px 10px 0",
            overflowX: "auto",
            borderBottom: "1px solid var(--ant-color-border)",
            flexWrap: "nowrap",
          }}
        >
          {tabs.map((t) => (
            <span
              key={t.id}
              onClick={() => store.setActiveTab(t.id)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "5px 10px",
                borderRadius: "6px 6px 0 0",
                cursor: "pointer",
                fontSize: 12,
                whiteSpace: "nowrap",
                background: t.id === activeTabId ? "var(--ant-color-bg-container)" : "transparent",
                border: t.id === activeTabId ? "1px solid var(--ant-color-border)" : "1px solid transparent",
                borderBottom: "none",
                color: t.id === activeTabId ? "var(--ant-color-text)" : "var(--ant-color-text-tertiary)",
              }}
            >
              <Tag color={methodColor(t.request.method)} style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "14px" }}>
                {t.request.method}
              </Tag>
              <span style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis" }}>{t.name}</span>
              <span
                role="button"
                tabIndex={0}
                aria-label={`关闭标签 ${t.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  store.closeTab(t.id);
                }}
                style={{ opacity: 0.6 }}
              >
                ×
              </span>
            </span>
          ))}
          <Tooltip title="新建请求页">
            <Button size="small" type="text" icon={<PlusOutlined />} aria-label="新建请求页" onClick={() => store.newTab()} />
          </Tooltip>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", padding: "12px 14px", gap: 10, overflow: "auto" }}>
          {activeTab ? (
            <>
              <RequestEditor
                request={activeTab.request}
                vars={store.dynVars()}
                sending={activeTab.sending}
                onChange={(patch) => store.patchTabRequest(activeTab.id, patch)}
                onSend={() => void store.send(activeTab.id)}
                onSave={openSaveModal}
              />
              <div style={{ borderTop: "1px solid var(--ant-color-border)", paddingTop: 10, minHeight: 200, display: "flex", flexDirection: "column" }}>
                <ResponseViewer
                  response={activeTab.response}
                  sending={activeTab.sending}
                  error={activeTab.error}
                  onSave={() => void store.saveResponseToFile(activeTab.id)}
                />
              </div>
            </>
          ) : (
            <Empty description="新建或从集合选择一个请求" />
          )}
        </div>
      </main>

      {/* ── 弹窗群 ── */}
      <EnvDialog
        open={envOpen}
        onClose={() => setEnvOpen(false)}
        environments={environments}
        globals={globals}
        activeEnvId={activeEnvId}
        onAddEnvironment={(name) => store.addEnvironment(name)}
        onDeleteEnvironment={(id) => store.deleteEnvironment(id)}
        onPatchEnvironment={(id, values) => store.patchEnvironment(id, values)}
        onPatchGlobals={(values) => store.patchGlobals(values)}
      />

      <ImportExportDialog
        open={ioOpen}
        onClose={() => setIoOpen(false)}
        collections={collections.map((c) => ({ id: c.id, name: c.name }))}
        onImport={(text) => {
          store.importPostman(text);
          message.success("导入成功");
          setIoOpen(false);
        }}
        onExport={(id) => void store.exportCollectionToFile(id)}
        onError={(m) => message.error(m)}
      />

      <Modal
        title="重命名"
        open={renameTarget != null}
        onCancel={() => setRenameTarget(null)}
        onOk={doRename}
        okText="确定"
        cancelText="取消"
      >
        <Input
          value={renameName}
          onChange={(e) => setRenameName(e.target.value)}
          onPressEnter={doRename}
        />
      </Modal>

      <Modal
        title="新建集合"
        open={newCollectionOpen}
        onCancel={() => setNewCollectionOpen(false)}
        onOk={() => {
          if (!newCollectionName.trim()) return;
          store.addCollection(newCollectionName.trim());
          setNewCollectionName("");
          setNewCollectionOpen(false);
        }}
        okText="创建"
        cancelText="取消"
      >
        <Input
          value={newCollectionName}
          placeholder="集合名"
          onChange={(e) => setNewCollectionName(e.target.value)}
          onPressEnter={() => {
            if (!newCollectionName.trim()) return;
            store.addCollection(newCollectionName.trim());
            setNewCollectionName("");
            setNewCollectionOpen(false);
          }}
        />
      </Modal>

      <Modal
        title="保存请求到集合"
        open={saveOpen}
        onCancel={() => setSaveOpen(false)}
        onOk={doSave}
        okText="保存"
        cancelText="取消"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <Input
            value={saveName}
            placeholder="请求名称"
            onChange={(e) => setSaveName(e.target.value)}
          />
          <TreeSelect
            style={{ width: "100%" }}
            placeholder="选择集合 / 文件夹"
            value={saveDest ?? undefined}
            onChange={(v) => setSaveDest(v)}
            treeData={saveTreeData}
            treeDefaultExpandAll
          />
          {collections.length === 0 && (
            <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
              还没有集合——先在左侧「新建集合」。
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
