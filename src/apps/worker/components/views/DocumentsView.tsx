import { useState, useEffect, useRef } from "react";
import { Card, Button, Input, List, Typography, Space, Modal, Spin, Alert, App as AntdApp, theme } from "antd";
import { PlusOutlined, FileTextOutlined, DeleteOutlined, EditOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import MDEditor from "@uiw/react-md-editor";
import type { ProjectDocument } from "../../types";
import { EmptyState, ErrorState, useTheme } from "../../../../_shared";
import {
  addDocument, isDocumentDirty, nextSelectionAfterRemove, removeDocument, replaceDocument,
} from "../../utils/documentsLayout";

const { Text } = Typography;

const errorText = (e: unknown): string => {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
};

interface DocumentsViewProps {
  projectId: string;
}

export default function DocumentsView({ projectId }: DocumentsViewProps) {
  // 静态 message / Modal.confirm 不吃主题与 locale：走外层 <AntdApp> 的 context 实例
  const { message: msgApi, modal } = AntdApp.useApp();
  const { token } = theme.useToken();
  // MD 编辑器自带一套配色：写死 data-color-mode="light" 时，主壳切暗色后
  // 编辑区仍是白底（正文却是深色字），所以这里跟仓级主题走。
  const { mode } = useTheme();
  const [docs, setDocs] = useState<ProjectDocument[]>([]);
  const [selectedDoc, setSelectedDoc] = useState<ProjectDocument | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState("");
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const loadDocs = async () => {
    const seq = ++loadSeq.current;
    if (!projectId) {
      setDocs([]);
      setSelectedDoc(null);
      setEditMode(false);
      setLoadError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const result = await invoke<ProjectDocument[]>("list_documents", { projectId });
      if (seq !== loadSeq.current) return; // 项目已经切走，旧请求的结果不能覆盖新项目
      setDocs(result);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      // 加载失败不能显示成「暂无文档」—— 那是在编数据。
      setDocs([]);
      setLoadError(errorText(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    // 切项目时先清干净，避免上一个项目的文档停留一帧被误点
    setDocs([]);
    setSelectedDoc(null);
    setEditMode(false);
    setEditContent("");
    void loadDocs();
  }, [projectId]);

  const dirty = editMode && isDocumentDirty(selectedDoc, editContent);

  const confirmDiscard = (onOk: () => void) => {
    if (!dirty || !selectedDoc) {
      onOk();
      return;
    }
    modal.confirm({
      title: "放弃未保存的修改？",
      content: `「${selectedDoc.title}」有未保存的内容，离开后这些修改会丢失。`,
      okText: "放弃修改",
      cancelText: "继续编辑",
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: "cancel" },
      onOk,
    });
  };

  const openDoc = (doc: ProjectDocument) => {
    confirmDiscard(() => {
      setSelectedDoc(doc);
      setEditContent(doc.content);
      setEditMode(false);
    });
  };

  const handleCreateDoc = async () => {
    if (!newDocTitle.trim()) {
      msgApi.warning("请输入文档标题");
      throw new Error("empty title");
    }
    const title = newDocTitle.trim();
    setCreating(true);
    try {
      const doc = await invoke<ProjectDocument>("create_document", {
        projectId,
        title,
        content: "",
      });
      setDocs((prev) => addDocument(prev, doc));
      setNewDocOpen(false);
      setNewDocTitle("");
      confirmDiscard(() => {
        setSelectedDoc(doc);
        setEditMode(true);
        setEditContent("");
      });
      msgApi.success(`已创建文档「${title}」`);
    } catch (e) {
      msgApi.error(`创建失败：${errorText(e)}`);
      throw e; // 失败时保持弹窗与已填标题
    } finally {
      setCreating(false);
    }
  };

  const handleSaveDoc = async () => {
    if (!selectedDoc) return;
    setSaving(true);
    try {
      const updated = await invoke<ProjectDocument>("update_document", {
        docId: selectedDoc.id,
        title: undefined,
        content: editContent,
      });
      setDocs((prev) => replaceDocument(prev, updated));
      setSelectedDoc(updated);
      setEditMode(false);
      msgApi.success(`已保存「${updated.title}」`);
    } catch (e) {
      msgApi.error(`保存失败：${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const cancelEdit = () => {
    confirmDiscard(() => {
      setEditMode(false);
      setEditContent(selectedDoc?.content ?? "");
    });
  };

  const handleDeleteDoc = (doc: ProjectDocument) => {
    modal.confirm({
      title: `删除文档「${doc.title}」？`,
      content: "正文删除后无法恢复。",
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        setDeletingId(doc.id);
        try {
          await invoke("delete_document", { docId: doc.id });
        } catch (e) {
          msgApi.error(`删除失败：${errorText(e)}`);
          throw e; // 弹窗不关，用户可以重试或取消
        } finally {
          setDeletingId(null);
        }
        const next = nextSelectionAfterRemove(docs, doc.id);
        setDocs((prev) => removeDocument(prev, doc.id));
        if (selectedDoc?.id === doc.id) {
          setSelectedDoc(next);
          setEditContent(next?.content ?? "");
          setEditMode(false);
        }
        msgApi.success(`已删除文档「${doc.title}」`);
      },
    });
  };

  return (
    // 100vh → 100%：主区已给确定高度，再要 viewport 会在 900×600 的窗口里溢出
    <div style={{ display: "flex", height: "calc(100% - 180px)", gap: 16 }}>
      {/* 文档列表 */}
      <div style={{ width: 240, flexShrink: 0 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <Text strong>文档</Text>
          <Button
            size="small"
            icon={<PlusOutlined />}
            aria-label="新建文档"
            disabled={!projectId}
            onClick={() => setNewDocOpen(true)}
          />
        </div>
        {!projectId ? (
          <Alert type="info" showIcon message="请先选择项目" description="文档按项目隔离，选中项目后才能查看或新建。" />
        ) : loading ? (
          <div style={{ textAlign: "center", padding: 24 }}>
            <Spin size="small" />
          </div>
        ) : loadError ? (
          <Alert
            type="error"
            showIcon
            message="文档加载失败"
            description={loadError}
            action={<Button size="small" onClick={() => void loadDocs()}>重试</Button>}
          />
        ) : (
          <List
            size="small"
            dataSource={docs}
            renderItem={(doc) => (
              <List.Item
                // 原来只有 onClick：Tab 到不了、回车不触发，键盘用户根本打不开文档。
                role="button"
                tabIndex={0}
                aria-label={`打开文档「${doc.title}」`}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openDoc(doc);
                  }
                }}
                style={{
                  cursor: "pointer",
                  background: selectedDoc?.id === doc.id ? token.colorPrimaryBg : undefined,
                  padding: "8px 12px",
                  borderRadius: 6,
                }}
                onClick={() => openDoc(doc)}
                actions={[
                  <Button
                    key="del"
                    type="text"
                    size="small"
                    danger
                    loading={deletingId === doc.id}
                    aria-label={`删除文档「${doc.title}」`}
                    icon={<DeleteOutlined />}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteDoc(doc);
                    }}
                  />,
                ]}
              >
                <List.Item.Meta
                  avatar={<FileTextOutlined style={{ fontSize: 16, color: "var(--ant-color-primary)" }} />}
                  title={<Text style={{ fontSize: 13 }} ellipsis>{doc.title}</Text>}
                  description={
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {new Date(doc.updated_at).toLocaleDateString("zh-CN")}
                    </Text>
                  }
                />
              </List.Item>
            )}
            locale={{ emptyText: <EmptyState title="暂无文档" description="点右上角 + 创建这个项目的第一篇文档。" /> }}
          />
        )}
      </div>

      {/* 文档内容 */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>
        {selectedDoc ? (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <Space>
                <Text strong style={{ fontSize: 16 }}>{selectedDoc.title}</Text>
                {dirty && <Text type="warning" style={{ fontSize: 12 }}>有未保存的修改</Text>}
              </Space>
              <Space>
                {editMode ? (
                  <>
                    <Button onClick={cancelEdit}>取消</Button>
                    <Button type="primary" loading={saving} onClick={handleSaveDoc}>保存</Button>
                  </>
                ) : (
                  <Button icon={<EditOutlined />} onClick={() => { setEditMode(true); setEditContent(selectedDoc.content); }}>
                    编辑
                  </Button>
                )}
              </Space>
            </div>
            {editMode ? (
              <div style={{ flex: 1, minHeight: 400 }} data-color-mode={mode}>
                <MDEditor
                  value={editContent}
                  onChange={(val) => setEditContent(val || "")}
                  height={500}
                  preview="live"
                />
              </div>
            ) : (
              <Card style={{ flex: 1, overflow: "auto" }}>
                <div data-color-mode={mode}>
                  <MDEditor.Markdown source={selectedDoc.content || "暂无内容，点击编辑开始撰写"} />
                </div>
              </Card>
            )}
          </>
        ) : loadError ? (
          // 旧实现把加载失败画成 Empty「文档加载失败，请重试」—— 文案在道歉，界面上却没有重试按钮。
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <ErrorState message={loadError} onRetry={() => void loadDocs()} />
          </div>
        ) : (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <EmptyState title="选择或创建一个文档" description="左侧列表点开一篇文档，或点 + 新建。" />
          </div>
        )}
      </div>

      <Modal
        title="新建文档"
        open={newDocOpen}
        confirmLoading={creating}
        onOk={handleCreateDoc}
        onCancel={() => setNewDocOpen(false)}
      >
        <Input
          placeholder="文档标题"
          value={newDocTitle}
          onChange={(e) => setNewDocTitle(e.target.value)}
          onPressEnter={handleCreateDoc}
        />
      </Modal>
    </div>
  );
}
