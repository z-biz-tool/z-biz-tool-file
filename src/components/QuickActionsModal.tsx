import { errorText } from "../utils/errorText";
import { useEffect, useMemo, useState } from "react";
import {
  Modal,
  List,
  Button,
  Switch,
  Form,
  Input,
  Space,
  Popconfirm,
  App as AntdApp,
  Empty,
  AutoComplete,
} from "antd";
import {
  ThunderboltOutlined,
  PlusOutlined,
  DeleteOutlined,
  EditOutlined,
  CloseCircleOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { resolveHomeDir } from "../utils/homeDir";
import {
  actionResultText,
  actionSummary,
  loadAllowedPrograms,
  loadQuickActions,
  getCachedAllowedPrograms,
  resetAllowedProgramsCache,
  resolveActionCall,
  saveUserQuickActions,
  type AllowedProgram,
  type QuickAction,
} from "../utils/quickActions";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 打开时预填的作用对象：一般是当前选中的文件 */
  suggestedPath?: string;
}

/** 模式选择器：管理 / 执行 */
type Mode = "manage" | "run";

export default function QuickActionsModal({ open, onClose, suggestedPath = "" }: Props) {
  const { message, modal } = AntdApp.useApp();
  const [mode, setMode] = useState<Mode>("manage");
  const [actions, setActions] = useState<QuickAction[]>([]);
  const [editing, setEditing] = useState<QuickAction | null>(null);
  const [editingOpen, setEditingOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [targetPath, setTargetPath] = useState("");
  // 快速操作编辑表单的"程序"下拉直接走后端白名单（list_allowed_programs）。
  // 之前这里是个空白 Input，placeholder 写"/usr/bin/open"——用户敲错或拼成
  // /bin/chmod 之类，后端一句"程序未在白名单内"打回，整条动作就是死的。
  // 先读缓存立即出选项，再异步拿后端真源覆盖；invoke 失败时本地兜底仍然能选。
  const [allowedPrograms, setAllowedPrograms] = useState<AllowedProgram[]>(() =>
    getCachedAllowedPrograms(),
  );

  useEffect(() => {
    if (!open) return;
    setActions(loadQuickActions());
    // 每次打开都试一次后端：会话内拖死的话缓存也是脏的（reset 后保证能再拉）。
    resetAllowedProgramsCache();
    loadAllowedPrograms().then(setAllowedPrograms);
    // 作用对象要跟"当前选中的那个文件"走。之前只会预填主目录：选中 a.jpg 之后点
    // 「设为只读」，改的其实是 ~ —— 一个看不见、还很危险的作用域错位。
    if (suggestedPath) {
      setTargetPath(suggestedPath);
      return;
    }
    // 没有选中项（比如刚打开还没选）才退回主目录兜底
    if (!targetPath) resolveHomeDir().then(setTargetPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, suggestedPath]);

  // AutoComplete options：从 path + description 拼成 { value, label }，并按
  // 用户已敲的内容做子串过滤。optionFilterProp 默认是 "value"，这里手写 label
  // 过滤才能让用户敲"/usr/bin/say"时只看得到描述里出现"朗读"的项不奇怪。
  const programOptions = useMemo(
    () =>
      allowedPrograms.map((p) => ({
        value: p.path,
        label: (
          <Space size={4} style={{ width: "100%" }}>
            <code style={{ minWidth: 0 }}>{p.path}</code>
            <span style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12, flex: 1 }}>
              {p.description}
            </span>
          </Space>
        ),
      })),
    [allowedPrograms],
  );

  const persist = (next: QuickAction[]) => {
    setActions(next);
    saveUserQuickActions(next);
  };

  const onToggle = (id: string, enabled: boolean) => {
    persist(actions.map((a) => (a.id === id ? { ...a, enabled } : a)));
  };

  const onDelete = (id: string) => {
    persist(actions.filter((a) => a.id !== id));
  };

  const onNew = () => {
    setEditing({
      id: `user-${Date.now()}`,
      name: "新操作",
      // 默认给一个白名单里真的放行的程序：/bin/echo 会被后端直接拒掉
      program: "/usr/bin/open",
      args: ["{path}"],
      enabled: true,
    });
    setEditingOpen(true);
  };

  const onEdit = (a: QuickAction) => {
    setEditing({ ...a });
    setEditingOpen(true);
  };

  const onSaveEdit = () => {
    if (!editing) return;
    const exists = actions.find((a) => a.id === editing.id);
    const next = exists
      ? actions.map((a) => (a.id === editing.id ? editing : a))
      : [...actions, editing];
    persist(next);
    setEditingOpen(false);
    setEditing(null);
  };

  const onRun = async (a: QuickAction) => {
    if (a.dangerous) {
      // 原来是 window.confirm：桌面壳里那是系统级弹窗，不吃主题、语言也不跟站点走，
      // 而且会把整个 webview 卡住。注释说"antd Modal.confirm 已覆盖"其实没覆盖这一层
      // （那层只覆盖删除，不覆盖执行），所以这里补上走 App context 的危险确认。
      const go = await new Promise<boolean>((resolve) => {
        modal.confirm({
        focusable: { autoFocusButton: "cancel" },
          title: `执行「${a.name}」？`,
          content: "这个操作被标记为危险，会直接对目标文件运行命令。",
          okText: "执行",
          okType: "danger",
          cancelText: "取消",
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!go) return;
    }
    if (!targetPath) {
      message.warning("还没有作用目标：先在文件列表里选中一项，或在执行页填路径");
      return;
    }
    setRunning(true);
    const call = resolveActionCall(a, targetPath);
    try {
      if (call.kind === "clipboard") {
        await navigator.clipboard.writeText(call.text);
        message.success(actionResultText(call, null));
      } else if (call.kind === "command") {
        // 具名命令都带 path_guard，返回值形状各不相同：hash 是字符串，其余可能是空
        const r = await invoke<string | null>(call.command, call.args);
        message.success(`${a.name}：${actionResultText(call, r)}`);
      } else {
        const r = await invoke<{ stdout: string; stderr: string; exit_code: number }>(
          "run_shell_command",
          { program: call.program, args: call.args, filePath: targetPath },
        );
        if (r.exit_code === 0) {
          const out = r.stdout || "(无输出)";
          message.success(`执行成功，exit 0\n${out.slice(0, 300)}`);
        } else {
          message.error(`exit ${r.exit_code}\n${r.stderr.slice(0, 500)}`);
        }
      }
    } catch (err) {
      message.error(`执行失败：${errorText(err)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={680}
      title={
        <Space>
          <ThunderboltOutlined />
          <span>快速操作（Quick Actions）</span>
        </Space>
      }
    >
      <Space style={{ marginBottom: 12 }}>
        <Button
          type={mode === "manage" ? "primary" : "default"}
          onClick={() => setMode("manage")}
        >
          管理
        </Button>
        <Button
          type={mode === "run" ? "primary" : "default"}
          onClick={() => setMode("run")}
        >
          执行
        </Button>
        <div style={{ flex: 1 }} />
        {mode === "manage" && (
          <Button type="primary" icon={<PlusOutlined />} onClick={onNew}>
            新建
          </Button>
        )}
      </Space>

      {mode === "run" && (
        <div style={{ marginBottom: 12 }}>
          <Space.Compact style={{ width: "100%" }}>
            <Input
              value={targetPath}
              onChange={(e) => setTargetPath(e.target.value)}
              placeholder="目标文件路径（{path} 占位符会被替换）"
            />
          </Space.Compact>
        </div>
      )}

      {mode === "manage" ? (
        <List
          dataSource={actions}
          renderItem={(a) => (
            <List.Item
              actions={[
                <Switch
                  key="enabled"
                  checked={a.enabled !== false}
                  onChange={(v) => onToggle(a.id, v)}
                  checkedChildren="启用"
                  unCheckedChildren="禁用"
                />,
                <Button aria-label="编辑这个操作"
                  key="edit"
                  size="small"
                  icon={<EditOutlined />}
                  onClick={() => onEdit(a)}
                />,
                !a.builtin && (
                  <Popconfirm
                    key="del"
                    title="删除这个操作？"
                    onConfirm={() => onDelete(a.id)}
                  >
                    <Button aria-label="删除这个操作？" size="small" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                ),
              ].filter(Boolean)}
            >
              <List.Item.Meta
                title={
                  <Space>
                    <code style={{ color: "var(--ant-color-primary)" }}>{actionSummary(a).head}</code>
                    <span>{a.name}</span>
                    {a.builtin && <span style={{ color: "var(--ant-color-text-tertiary)", fontSize: 11 }}>内置</span>}
                    {a.dangerous && <span style={{ color: "#f5222d", fontSize: 11 }}>危险</span>}
                  </Space>
                }
                description={
                  <code style={{ fontSize: 11, color: "var(--ant-color-text-secondary)" }}>
                    {actionSummary(a).detail}
                  </code>
                }
              />
            </List.Item>
          )}
        />
      ) : (
        <>
          {actions.filter((a) => a.enabled !== false).length === 0 ? (
            <Empty description="没有启用的操作" />
          ) : (
            <Space orientation="vertical" style={{ width: "100%" }}>
              {actions
                .filter((a) => a.enabled !== false)
                .map((a) => (
                  <Button
                    key={a.id}
                    block
                    icon={a.dangerous ? <CloseCircleOutlined /> : <ThunderboltOutlined />}
                    loading={running}
                    onClick={() => onRun(a)}
                    style={{ textAlign: "left" }}
                  >
                    {a.name}
                    {a.dangerous && (
                      <span style={{ color: "#f5222d", marginLeft: 8, fontSize: 11 }}>
                        ⚠️ 危险
                      </span>
                    )}
                  </Button>
                ))}
            </Space>
          )}
        </>
      )}

      {/* 编辑 Modal */}
      <Modal
        open={editingOpen}
        onCancel={() => {
          setEditingOpen(false);
          setEditing(null);
        }}
        onOk={onSaveEdit}
        title={editing?.id.startsWith("user-") ? "新建操作" : "编辑操作"}
        okText="保存"
        cancelText="取消"
      >
        {editing && (
          <Form layout="vertical">
            <Form.Item label="名称">
              <Input
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              />
            </Form.Item>
            <Form.Item label="程序">
              <AutoComplete
                value={editing.program}
                onChange={(v) => setEditing({ ...editing, program: v })}
                options={programOptions}
                filterOption={(input, opt) => {
                  // 用户敲的是路径片段或描述片段都行；空串=全部展示
                  const q = input.trim().toLowerCase();
                  if (!q) return true;
                  return String(opt?.value ?? "").toLowerCase().includes(q);
                }}
                placeholder="/usr/bin/open（只列后端白名单里的程序）"
                // 用户可能手敲一个后端没有的路径（向后兼容旧 localStorage）：
                // 保留手输文本，但保存时由后端"程序未在白名单内"那条错误兜底。
                backfill
                allowClear
              />
            </Form.Item>
            <Form.Item label="参数（每行一个，支持 {path} 占位符）">
              <Input.TextArea
                value={editing.args.join("\n")}
                rows={4}
                onChange={(e) =>
                  setEditing({
                    ...editing,
                    args: e.target.value.split("\n").filter((s) => s.length > 0),
                  })
                }
                placeholder={"-R\n{path}"}
              />
            </Form.Item>
            <Form.Item>
              <Space>
                <Switch
                  checked={editing.dangerous || false}
                  onChange={(v) => setEditing({ ...editing, dangerous: v })}
                  checkedChildren="危险"
                  unCheckedChildren="安全"
                />
                <Switch
                  checked={editing.enabled !== false}
                  onChange={(v) => setEditing({ ...editing, enabled: v })}
                  checkedChildren="启用"
                  unCheckedChildren="禁用"
                />
              </Space>
            </Form.Item>
          </Form>
        )}
      </Modal>
    </Modal>
  );
}
