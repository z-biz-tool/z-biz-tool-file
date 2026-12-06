// 资料工作台：左侧目录 + 条目混排树（状态徽标、右键菜单），右侧条目详情。
// 解析是后台任务 —— 有条目处于「解析中」时按 2.5s 轮询物料列表驱动徽标变化
// （对应 future-brain 的异步任务 + 前端轮询模型）。
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  App as AntdApp,
  Button,
  Dropdown,
  Empty,
  Input,
  Space,
  Spin,
  Tag,
  Tooltip,
  Tree,
  Typography,
} from "antd";
import type { MenuProps } from "antd";
import type { DataNode } from "antd/es/tree";
import {
  ApiOutlined,
  CodeOutlined,
  CustomerServiceOutlined,
  DeleteOutlined,
  EditOutlined,
  FileTextOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  GlobalOutlined,
  PictureOutlined,
  PlusOutlined,
  ReloadOutlined,
  SyncOutlined,
  TableOutlined,
  VideoCameraOutlined,
} from "@ant-design/icons";
import type { KbCategory, KbMaterial, KbSummary } from "./api";
import {
  kbCategoryBindLocal,
  kbCategoryCreate,
  kbCategoryDelete,
  kbCategoryRename,
  kbCategoryUnbindLocal,
  kbMaterialDelete,
  kbMaterialList,
  kbParse,
  kbSyncLocalDir,
} from "./api";
import {
  buildTree,
  collectCategoryIds,
  deriveEntryState,
  deriveEntryType,
  ENTRY_STATE_META,
  type EntryType,
  type TreeNode,
} from "./tree";
import MaterialDetail from "./MaterialDetail";
import AddMaterialModal from "./AddMaterialModal";
import PromptModal, { type PromptState } from "./PromptModal";

const { Text } = Typography;

const TYPE_ICON: Record<EntryType, React.ReactNode> = {
  document: <FileTextOutlined />,
  table: <TableOutlined />,
  image: <PictureOutlined />,
  audio: <CustomerServiceOutlined />,
  video: <VideoCameraOutlined />,
  web: <GlobalOutlined />,
  code: <CodeOutlined />,
  json: <ApiOutlined />,
};

type CtxTarget =
  | { kind: "root" }
  | { kind: "category"; categoryId: string }
  | { kind: "material"; material: KbMaterial };

export default function MaterialsView({
  kb,
  reloadKey,
  focusMaterialId,
  onConsumedFocus,
  onStatsChange,
}: {
  kb: KbSummary;
  reloadKey: number;
  focusMaterialId: string | null;
  onConsumedFocus: () => void;
  onStatsChange: (stats: { material: number; parsed: number }) => void;
}) {
  const { message: msgApi, modal } = AntdApp.useApp();
  const [materials, setMaterials] = useState<KbMaterial[]>([]);
  const [categories, setCategories] = useState<KbCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedMaterialId, setSelectedMaterialId] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const [filter, setFilter] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [importTarget, setImportTarget] = useState<string | null>(null);
  // 右键菜单交给 antd Dropdown：自己画的 fixed 遮罩既没有 role=menu、也关不掉 Esc，
  // 坐标还容易和遮罩的定位基准对不上。
  const [ctxTarget, setCtxTarget] = useState<CtxTarget | null>(null);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [prompt, setPrompt] = useState<PromptState | null>(null);

  const refresh = useCallback(async () => {
    try {
      const cats = await import("./api").then((m) => m.kbCategoryTree(kb.id));
      const mats = await kbMaterialList(kb.id);
      setCategories(cats);
      setMaterials(mats);
      onStatsChange({
        material: mats.length,
        parsed: mats.filter((m) => m.parse_status === "parsed").length,
      });
    } catch (e) {
      msgApi.error(`加载资料失败: ${e}`);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kb.id]);

  useEffect(() => {
    void refresh();
  }, [refresh, reloadKey]);

  // 解析中的条目存在时轮询；全部离开 parsing 态即停。
  const hasParsing = materials.some((m) => m.parse_status === "parsing");
  useEffect(() => {
    if (!hasParsing) return;
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [hasParsing, refresh]);

  // 检索/AI 命中跳转：定位条目并展开其目录
  useEffect(() => {
    if (!focusMaterialId) return;
    setSelectedMaterialId(focusMaterialId);
    const mat = materials.find((m) => m.id === focusMaterialId);
    if (mat?.category_id) {
      // 树的节点键是 `cat:<id>`，直接用裸 id 展开不到任何节点
      const key = `cat:${mat.category_id}`;
      setExpandedKeys((keys) => (keys.includes(key) ? keys : [...keys, key]));
    }
    onConsumedFocus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMaterialId]);

  const model = useMemo(() => buildTree(categories, materials), [categories, materials]);

  const treeData = useMemo<DataNode[]>(() => {
    const filterText = filter.trim().toLowerCase();

    const materialNode = (material: KbMaterial): DataNode => {
      const stateMeta = ENTRY_STATE_META[deriveEntryState(material.parse_status)];
      return {
        key: `mat:${material.id}`,
        isLeaf: true,
        icon: (
          <span style={{ fontSize: 13, color: "var(--ant-color-text-tertiary)" }}>
            {TYPE_ICON[deriveEntryType(material)]}
          </span>
        ),
        title: (
          <span
            style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: 230 }}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {material.title}
            </span>
            <span style={{ flexShrink: 0 }}>
              {stateMeta.label === "已解析" ? (
                <Text type="success" style={{ fontSize: 11 }}>
                  已解析
                </Text>
              ) : (
                <Text
                  style={{
                    fontSize: 11,
                    color:
                      material.parse_status === "failed"
                        ? "var(--ant-color-error)"
                        : material.parse_status === "parsing"
                          ? "var(--ant-color-primary)"
                          : "var(--ant-color-text-quaternary)",
                  }}
                >
                  {stateMeta.label}
                </Text>
              )}
            </span>
          </span>
        ),
      };
    };

    const walk = (nodes: TreeNode[]): DataNode[] => {
      const out: DataNode[] = [];
      for (const node of nodes) {
        const entries = filterText
          ? node.entries.filter((e) => e.material.title.toLowerCase().includes(filterText))
          : node.entries;
        const children = walk(node.children);
        if (filterText && entries.length === 0 && children.length === 0) continue;
        out.push({
          key: `cat:${node.category.id}`,
          icon: (
            <span
              style={{
                color: node.category.local_path
                  ? "var(--ant-color-primary)"
                  : "var(--ant-color-warning)",
              }}
            >
              <FolderOutlined />
            </span>
          ),
          title: (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>{node.category.name}</span>
              {node.category.local_path ? (
                <Tooltip title={`已绑定本地文件夹：${node.category.local_path}（右键可同步）`}>
                  <Tag
                    color="blue"
                    style={{ marginRight: 0, fontSize: 10, lineHeight: "16px" }}
                    bordered={false}
                  >
                    本地
                  </Tag>
                </Tooltip>
              ) : null}
              <Text type="secondary" style={{ fontSize: 11 }}>
                {node.count}
              </Text>
            </span>
          ),
          children: [...children, ...entries.map((e) => materialNode(e.material))],
        });
      }
      return out;
    };

    const roots = walk(model.roots);
    const unclassified = filterText
      ? model.unclassified.filter((e) =>
          e.material.title.toLowerCase().includes(filterText),
        )
      : model.unclassified;
    if (unclassified.length > 0 || !filterText) {
      roots.push({
        key: "cat:__unclassified__",
        icon: <FolderOutlined style={{ color: "var(--ant-color-text-quaternary)" }} />,
        title: (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span>未分类</span>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {unclassified.length}
            </Text>
          </span>
        ),
        children: unclassified.map((e) => materialNode(e.material)),
      });
    }
    return roots;
  }, [model, filter]);

  const selectedMaterial = materials.find((m) => m.id === selectedMaterialId) || null;

  async function handleParse(material: KbMaterial) {
    try {
      await kbParse(material.id);
      msgApi.success(`「${material.title}」解析任务已提交`);
      void refresh();
    } catch (e) {
      msgApi.error(`${e}`);
    }
  }

  function handleDeleteMaterial(material: KbMaterial) {
    modal.confirm({
      title: `删除「${material.title}」？`,
      content: "将同时删除已拷入的原件副本与解析稿。源文件不受影响。",
      okText: "删除",
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        try {
          await kbMaterialDelete(material.id);
          if (selectedMaterialId === material.id) setSelectedMaterialId(null);
          msgApi.success("已删除");
          void refresh();
        } catch (e) {
          // 不能 return Promise.reject()：antd v6 会把 onOk 的拒绝重新抛出，
          // 变成未处理的 Promise 拒绝（曾经把整个窗口糊成错误页）。
          msgApi.error(`${e}`);
        }
      },
    });
  }

  function promptNewCategory(parentId: string | null) {
    setPrompt({
      title: parentId ? "新建子目录" : "新建根目录",
      placeholder: "目录名",
      onOk: async (name) => {
        const created = await kbCategoryCreate({ kbId: kb.id, parentId, name });
        setExpandedKeys((keys) => [
          ...keys,
          ...(created.parent_id ? [created.parent_id] : [created.id]).map((id) => `cat:${id}`),
        ]);
        msgApi.success(`目录「${created.name}」已创建`);
        void refresh();
      },
    });
  }

  function promptRenameCategory(category: KbCategory) {
    setPrompt({
      title: "重命名目录",
      defaultValue: category.name,
      onOk: async (name) => {
        if (name === category.name) return;
        await kbCategoryRename(category.id, name);
        msgApi.success("已重命名");
        void refresh();
      },
    });
  }

  function handleDeleteCategory(category: KbCategory, count: number) {
    modal.confirm({
      title: `删除目录「${category.name}」？`,
      content: `子目录将一并删除，目录下的 ${count} 条资料会移入「未分类」（内容不丢）。`,
      okText: "删除",
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        try {
          await kbCategoryDelete(kb.id, category.id);
          msgApi.success("目录已删除");
          void refresh();
        } catch (e) {
          msgApi.error(`${e}`);
        }
      },
    });
  }

  /** 绑定本地文件夹：选一个本地目录挂到这个目录节点上，之后可增量同步。 */
  async function bindLocalFolder(category: KbCategory) {
    try {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const picked = await openDialog({ directory: true, title: "选择要绑定的本地文件夹" });
      const localPath = Array.isArray(picked) ? picked[0] : picked;
      if (!localPath) return;
      await kbCategoryBindLocal(category.id, localPath);
      msgApi.success(`已绑定本地文件夹：${localPath}`);
      await syncLocalDir(category);
      void refresh();
    } catch (e) {
      msgApi.error(`${e}`);
    }
  }

  async function syncLocalDir(category: KbCategory) {
    try {
      const report = await kbSyncLocalDir(category.id);
      msgApi.success(
        `同步完成：新增 ${report.added}、更新 ${report.updated}、未变 ${report.unchanged}` +
          (report.removed ? `、源文件已移除 ${report.removed}` : "") +
          (report.failed ? `、失败 ${report.failed}` : ""),
      );
      void refresh();
    } catch (e) {
      msgApi.error(`${e}`);
    }
  }

  async function unbindLocalFolder(category: KbCategory) {
    try {
      await kbCategoryUnbindLocal(category.id);
      msgApi.success("已解除绑定（已导入的资料保留）");
      void refresh();
    } catch (e) {
      msgApi.error(`${e}`);
    }
  }

  /** 右键菜单的条目：跟着「右键点的是哪个节点」走，交给 antd Dropdown 渲染 */
  const ctxItems = useMemo<MenuProps["items"]>(() => {
    if (!ctxTarget) return [];
    if (ctxTarget.kind === "category") {
      const node = findNode(model.roots, ctxTarget.categoryId);
      if (!node) return [];
      const category = node.category;
      const bound = category.local_path;
      return [
        {
          key: "new-sub",
          icon: <FolderAddOutlined />,
          label: "新建子目录",
          onClick: () => promptNewCategory(category.id),
        },
        {
          key: "add-material",
          icon: <PlusOutlined />,
          label: "导入到此目录",
          onClick: () => {
            setImportTarget(category.id);
            setAddOpen(true);
          },
        },
        { type: "divider" as const },
        ...(bound
          ? [
              {
                key: "sync-local",
                icon: <SyncOutlined />,
                label: "同步此目录",
                onClick: () => void syncLocalDir(category),
              },
              {
                key: "bind-local",
                icon: <FolderOpenOutlined />,
                label: "更换本地文件夹",
                onClick: () => void bindLocalFolder(category),
              },
              {
                key: "unbind-local",
                icon: <DeleteOutlined />,
                label: "解除本地绑定",
                onClick: () => void unbindLocalFolder(category),
              },
            ]
          : [
              {
                key: "bind-local",
                icon: <FolderOpenOutlined />,
                label: "绑定本地文件夹",
                onClick: () => void bindLocalFolder(category),
              },
            ]),
        { type: "divider" as const },
        {
          key: "rename",
          icon: <EditOutlined />,
          label: "重命名",
          onClick: () => promptRenameCategory(category),
        },
        {
          key: "delete",
          icon: <DeleteOutlined />,
          label: "删除目录",
          danger: true,
          onClick: () => handleDeleteCategory(category, node.count),
        },
      ];
    }
    if (ctxTarget.kind === "material") {
      const material = ctxTarget.material;
      return [
        {
          key: "parse",
          icon: <ReloadOutlined />,
          label: material.parse_status === "parsed" ? "重新解析" : "解析",
          onClick: () => void handleParse(material),
        },
        { type: "divider" as const },
        {
          key: "delete",
          icon: <DeleteOutlined />,
          label: "删除条目",
          danger: true,
          onClick: () => handleDeleteMaterial(material),
        },
      ];
    }
    return [
      {
        key: "new-root",
        icon: <FolderAddOutlined />,
        label: "新建根目录",
        onClick: () => promptNewCategory(null),
      },
      {
        key: "add-material",
        icon: <PlusOutlined />,
        label: "导入资料",
        onClick: () => {
          setImportTarget(null);
          setAddOpen(true);
        },
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctxTarget, model]);

  // 首次加载默认展开全部目录（小库全展开更直观；用户手动折叠后不再打扰）
  useEffect(() => {
    if (loading) return;
    setExpandedKeys((keys) =>
      keys.length > 0
        ? keys
        : [
            ...collectCategoryIds(model.roots).map((id) => `cat:${id}`),
            // 未分类节点是合成节点，没有 category id，要单独给树键
            "cat:__unclassified__",
          ],
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, model]);

  return (
    <div style={{ height: "100%", display: "flex", gap: 12, minHeight: 0 }}>
      {/* 左：目录/条目混排树 */}
      <div
        style={{
          width: 320,
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 8,
          minHeight: 0,
        }}
      >
        <Space.Compact style={{ flexShrink: 0 }}>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            style={{ flexGrow: 1 }}
            onClick={() => {
              setImportTarget(null);
              setAddOpen(true);
            }}
          >
            添加资料
          </Button>
          <Tooltip title="新建根目录">
            <Button icon={<FolderAddOutlined />} aria-label="新建根目录" onClick={() => promptNewCategory(null)} />
          </Tooltip>
          <Tooltip title="新建目录并绑定本地文件夹（之后可一键同步）">
            <Button
              icon={<FolderOpenOutlined />}
              aria-label="新建目录并绑定本地文件夹"
              onClick={() => {
                // 先建一个目录，再立刻绑定本地文件夹：一次操作完成「目录 ← 本地文件夹」
                setPrompt({
                  title: "新建目录并绑定本地文件夹",
                  placeholder: "目录名（稍后可改）",
                  onOk: async (name) => {
                    const created = await kbCategoryCreate({ kbId: kb.id, parentId: null, name });
                    setExpandedKeys((keys) => [...keys, created.id]);
                    void refresh();
                    const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
                    const picked = await openDialog({ directory: true, title: "选择要绑定的本地文件夹" });
                    const localPath = Array.isArray(picked) ? picked[0] : picked;
                    if (!localPath) return;
                    await kbCategoryBindLocal(created.id, localPath);
                    msgApi.success(`已绑定本地文件夹：${localPath}`);
                    await syncLocalDir(created);
                    void refresh();
                  },
                });
              }}
            />
          </Tooltip>
          <Tooltip title="刷新列表">
            <Button icon={<ReloadOutlined />} aria-label="刷新资料列表" onClick={() => void refresh()} />
          </Tooltip>
        </Space.Compact>
        <Input.Search
          placeholder="按标题过滤"
          allowClear
          size="small"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ flexShrink: 0 }}
        />
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            border: "1px solid var(--ant-color-border-secondary)",
            borderRadius: 8,
            padding: "6px 4px",
          }}
        >
          {loading ? (
            <div style={{ display: "flex", justifyContent: "center", paddingTop: 40 }}>
              <Spin />
            </div>
          ) : treeData.length === 0 ? (
            filter.trim() ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="没有匹配的条目"
                style={{ paddingTop: 40 }}
              >
                <Button onClick={() => setFilter("")}>清空过滤</Button>
              </Empty>
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有资料"
                style={{ paddingTop: 40 }}
              >
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setAddOpen(true)}>
                  导入第一份资料
                </Button>
              </Empty>
            )
          ) : (
            <Dropdown
              trigger={["contextMenu"]}
              open={ctxOpen}
              // 只处理「关闭」：打开与否由 Tree 的 onRightClick 说了算，
              // 否则右键点到空白处也会弹出一个没有目标的菜单
              onOpenChange={(open) => {
                if (open) return;
                setCtxOpen(false);
                setCtxTarget(null);
              }}
              menu={{ items: ctxItems }}
            >
              <Tree
                showIcon
                blockNode
                treeData={treeData}
                expandedKeys={expandedKeys}
                onExpand={(keys) => setExpandedKeys(keys)}
                selectedKeys={selectedMaterialId ? [`mat:${selectedMaterialId}`] : []}
                onSelect={(keys) => {
                  const key = String(keys[0] ?? "");
                  if (key.startsWith("mat:")) {
                    setSelectedMaterialId(key.slice(4));
                  }
                }}
                onRightClick={({ event, node }) => {
                  // 只 preventDefault（挡住浏览器菜单）；不能 stopPropagation ——
                  // 外层 Dropdown 靠冒泡上来的 contextmenu 记住光标位置来定位
                  event.preventDefault();
                  const key = String(node.key);
                  if (key.startsWith("cat:")) {
                    const id = key.slice(4);
                    setCtxTarget(
                      id === "__unclassified__"
                        ? { kind: "root" }
                        : { kind: "category", categoryId: id },
                    );
                    setCtxOpen(true);
                  } else if (key.startsWith("mat:")) {
                    const material = materials.find((m) => m.id === key.slice(4));
                    if (material) {
                      setCtxTarget({ kind: "material", material });
                      setCtxOpen(true);
                    }
                  }
                }}
              />
            </Dropdown>
          )}
        </div>
      </div>

      {/* 右：条目详情 */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          border: "1px solid var(--ant-color-border-secondary)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {selectedMaterial ? (
          <MaterialDetail
            key={selectedMaterial.id}
            materialId={selectedMaterial.id}
            onChanged={() => void refresh()}
          />
        ) : (
          <Empty style={{ paddingTop: 100 }} description="在左侧选择一个条目查看解析稿" />
        )}
      </div>

      <AddMaterialModal
        kbId={kb.id}
        open={addOpen}
        defaultCategoryId={importTarget}
        onClose={() => {
          setAddOpen(false);
          setImportTarget(null);
        }}
        onAdded={() => void refresh()}
      />

      <PromptModal state={prompt} onClose={() => setPrompt(null)} />
    </div>
  );
}

function findNode(nodes: TreeNode[], categoryId: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.category.id === categoryId) return node;
    const found = findNode(node.children, categoryId);
    if (found) return found;
  }
  return undefined;
}
