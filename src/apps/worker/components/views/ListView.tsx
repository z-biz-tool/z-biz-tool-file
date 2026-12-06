import { useState } from "react";
import { Table, Tag, Button, Space, Select, Modal, Input, Typography, App as AntdApp } from "antd";
import { PlusOutlined, DeleteOutlined, ClearOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { Task, Agent } from "../../types";
import { useWorkerStore } from "../../stores/workerStore";
import { useViewStore } from "../../stores/viewStore";
import { useDraft } from "../../hooks/useDraft";
import { EmptyState } from "../../../../_shared";
import { hasActiveFilter } from "../../utils/taskFilters";
import { shouldOpenTaskFromRowClick, summarizeBatchUpdate } from "../../utils/listView";

const { Text } = Typography;
const { TextArea } = Input;

const STATUS_MAP: Record<string, { color: string; label: string }> = {
  todo: { color: "default", label: "待处理" },
  doing: { color: "processing", label: "进行中" },
  waiting: { color: "warning", label: "等待中" },
  review: { color: "orange", label: "待验收" },
  done: { color: "success", label: "已完成" },
};

const PRIORITY_MAP: Record<number, { color: string; label: string }> = {
  0: { color: "default", label: "无" },
  1: { color: "blue", label: "低" },
  2: { color: "orange", label: "中" },
  3: { color: "red", label: "高" },
};

interface ListViewProps {
  tasks: Task[];
  agents: Agent[];
  onTaskClick: (task: Task) => void;
}

export default function ListView({ tasks, onTaskClick }: ListViewProps) {
  // 静态 message / Modal.confirm 不吃主题与 locale：走外层 <AntdApp> 的 context 实例
  const { message: msgApi, modal } = AntdApp.useApp();
  const store = useWorkerStore();
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTaskForm, setNewTaskForm, resetNewTaskForm] = useDraft("task-new", { title: "", desc: "" });
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);

  // 空态要分叉：「一个任务都没有」和「筛选把结果筛没了」是两回事，
  // 原来两者共用 Table 默认的「暂无数据」，用户以为任务被删了。
  const { searchQuery, filterPriority, filterAgent, filterTags, clearFilters } = useViewStore();
  const filtered = hasActiveFilter({
    query: searchQuery,
    priority: filterPriority,
    agentId: filterAgent,
    tags: filterTags,
  });

  const handleCreateTask = async () => {
    if (!newTaskForm.title.trim()) return msgApi.warning("请输入任务标题");
    const currentProject = store.projects.find((p) => p.id === store.currentProjectId);
    if (!currentProject) return;
    const title = newTaskForm.title.trim();
    // onOk 是 async 且没有 confirmLoading：连点两次会建出两个同名任务。
    setCreating(true);
    try {
      const ok = await store.createTask(currentProject.id, title, newTaskForm.desc);
      if (!ok) return;
      msgApi.success(`已创建任务「${title}」`);
      setNewTaskOpen(false);
      resetNewTaskForm();
    } finally {
      setCreating(false);
    }
  };

  const handleBatchStatusChange = async (status: string) => {
    const ids = [...selectedRowKeys] as string[];
    const results = await Promise.all(ids.map((id) => store.updateTaskStatus(id, status)));
    const summary = summarizeBatchUpdate(results);
    setSelectedRowKeys([]);
    if (!summary) return;
    // 旧实现 done === 0 时直接 return：全失败也一声不吭，用户以为改完了。
    if (summary.tone === "success") msgApi.success(summary.message);
    else if (summary.tone === "warning") msgApi.warning(summary.message);
    else msgApi.error(summary.message);
  };

  const confirmDeleteTask = (record: Task) => {
    modal.confirm({
      title: `删除任务「${record.title}」？`,
      content: "该任务的对话、依赖与附件记录会一并删除，无法恢复。",
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: "cancel" },
      onOk: async () => {
        const ok = await store.deleteTask(record.id);
        if (!ok) throw new Error("delete failed"); // 失败时保持弹窗，错误已由 store 提示
        msgApi.success(`已删除任务「${record.title}」`);
      },
    });
  };

  const columns: ColumnsType<Task> = [
    {
      title: "标题",
      dataIndex: "title",
      key: "title",
      // <a onClick> 没有 href：Tab 到不了、回车不触发。换成 link 按钮后键盘可达。
      render: (text, record) => (
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => onTaskClick(record)}>
          {text}
        </Button>
      ),
      sorter: (a, b) => a.title.localeCompare(b.title),
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      width: 100,
      render: (status: string) => {
        const cfg = STATUS_MAP[status] || { color: "default", label: status };
        return <Tag color={cfg.color}>{cfg.label}</Tag>;
      },
      filters: Object.entries(STATUS_MAP).map(([k, v]) => ({ text: v.label, value: k })),
      onFilter: (value, record) => record.status === value,
    },
    {
      title: "优先级",
      dataIndex: "priority",
      key: "priority",
      width: 80,
      render: (p: number) => {
        const cfg = PRIORITY_MAP[p] || { color: "default", label: "无" };
        return <Tag color={cfg.color}>{cfg.label}</Tag>;
      },
      sorter: (a, b) => a.priority - b.priority,
    },
    {
      title: "Agent",
      dataIndex: "assigned_agent_name",
      key: "agent",
      width: 120,
      render: (name: string | null) => name || <Text type="secondary">未分配</Text>,
    },
    {
      title: "截止日期",
      dataIndex: "due_date",
      key: "due_date",
      width: 120,
      render: (d: string | null) =>
        d ? new Date(d).toLocaleDateString("zh-CN") : <Text type="secondary">-</Text>,
      sorter: (a, b) => (a.due_date || "").localeCompare(b.due_date || ""),
    },
    {
      title: "创建时间",
      dataIndex: "created_at",
      key: "created_at",
      width: 120,
      render: (d: string) => new Date(d).toLocaleDateString("zh-CN"),
      sorter: (a, b) => a.created_at.localeCompare(b.created_at),
      defaultSortOrder: "descend",
    },
    {
      title: "操作",
      key: "actions",
      width: 80,
      render: (_, record) => (
        <Button
          type="text"
          size="small"
          danger
          icon={<DeleteOutlined />}
          aria-label={`删除任务「${record.title}」`}
          onClick={(e) => {
            e.stopPropagation();
            confirmDeleteTask(record);
          }}
        />
      ),
    },
  ];

  return (
    <div>
      <div style={{ marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <Space>
          {selectedRowKeys.length > 0 && (
            <Space>
              <Text>已选 {selectedRowKeys.length} 项</Text>
              <Select
                placeholder="批量改状态"
                style={{ width: 130 }}
                onChange={handleBatchStatusChange}
                options={Object.entries(STATUS_MAP).map(([k, v]) => ({ value: k, label: v.label }))}
              />
              {/* 「取消选择」不删任何东西，用 danger 是在乱报警报 */}
              <Button onClick={() => setSelectedRowKeys([])}>取消选择</Button>
            </Space>
          )}
        </Space>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setNewTaskOpen(true)}>
          新建任务
        </Button>
      </div>

      <Table
        rowSelection={{
          selectedRowKeys,
          onChange: setSelectedRowKeys,
        }}
        columns={columns}
        dataSource={tasks}
        rowKey="id"
        size="small"
        pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
        locale={{
          emptyText: filtered ? (
            <EmptyState
              title="没有符合筛选条件的任务"
              description="当前搜索词或筛选条件把结果全部筛掉了，任务本身还在。"
              action={
                <Button icon={<ClearOutlined />} onClick={clearFilters}>
                  清除筛选
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="还没有任务"
              description="点右上角「新建任务」创建第一条。"
            />
          ),
        }}
        onRow={(record) => ({
          onClick: (e) => {
            // 点删除/勾选框/展开按钮时不要再顺带打开详情
            if (shouldOpenTaskFromRowClick(e.target as unknown as { closest?: (s: string) => unknown })) {
              onTaskClick(record);
            }
          },
          style: { cursor: "pointer" },
        })}
      />

      <Modal
        title="新建任务"
        open={newTaskOpen}
        confirmLoading={creating}
        onOk={handleCreateTask}
        onCancel={() => setNewTaskOpen(false)}
      >
        <Input
          placeholder="任务标题"
          value={newTaskForm.title}
          onChange={(e) => setNewTaskForm({ ...newTaskForm, title: e.target.value })}
          style={{ marginBottom: 8 }}
        />
        <TextArea
          placeholder="任务描述"
          rows={4}
          value={newTaskForm.desc}
          onChange={(e) => setNewTaskForm({ ...newTaskForm, desc: e.target.value })}
        />
      </Modal>
    </div>
  );
}
