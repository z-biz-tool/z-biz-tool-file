/**
 * 环境管理弹窗：多环境（互切）+ 全局变量。生效顺序 = 全局先铺、当前环境覆盖。
 */
import { useState } from "react";
import { Button, Input, Modal, Space, Tabs } from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";

import KvTable from "./KvTable";
import type { ApiEnvironment, ApiKV } from "./model";

interface Props {
  open: boolean;
  onClose: () => void;
  environments: ApiEnvironment[];
  globals: ApiKV[];
  activeEnvId: string;
  onAddEnvironment: (name: string) => void;
  onDeleteEnvironment: (id: string) => void;
  onPatchEnvironment: (id: string, values: ApiKV[]) => void;
  onPatchGlobals: (values: ApiKV[]) => void;
}

export default function EnvDialog({
  open,
  onClose,
  environments,
  globals,
  activeEnvId,
  onAddEnvironment,
  onDeleteEnvironment,
  onPatchEnvironment,
  onPatchGlobals,
}: Props) {
  const [newName, setNewName] = useState("");

  return (
    <Modal
      title="环境与变量"
      open={open}
      onCancel={onClose}
      footer={<Button type="primary" onClick={onClose}>完成</Button>}
      width={720}
    >
      <Tabs
        size="small"
        items={[
          {
            key: "env",
            label: "环境",
            children: (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <Space size={8}>
                  <Input
                    size="small"
                    style={{ width: 220 }}
                    value={newName}
                    placeholder="新环境名，如 dev / prod"
                    onChange={(e) => setNewName(e.target.value)}
                    onPressEnter={() => {
                      if (newName.trim()) {
                        onAddEnvironment(newName.trim());
                        setNewName("");
                      }
                    }}
                  />
                  <Button
                    size="small"
                    icon={<PlusOutlined />}
                    disabled={!newName.trim()}
                    onClick={() => {
                      onAddEnvironment(newName.trim());
                      setNewName("");
                    }}
                  >
                    新建环境
                  </Button>
                </Space>
                {environments.length === 0 && (
                  <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
                    还没有环境。环境里放 baseUrl、key 之类随部署变化的值，请求里用 {"{{变量名}}"} 引用。
                  </div>
                )}
                {environments.map((env) => (
                  <div
                    key={env.id}
                    style={{
                      border: `1px solid ${env.id === activeEnvId ? "var(--ant-color-primary)" : "var(--ant-color-border)"}`,
                      borderRadius: 8,
                      padding: 10,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        marginBottom: 6,
                        fontWeight: 600,
                      }}
                    >
                      <span>
                        {env.name}
                        {env.id === activeEnvId && (
                          <span style={{ color: "var(--ant-color-primary)", fontSize: 12 }}>（当前生效）</span>
                        )}
                      </span>
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label={`删除环境 ${env.name}`}
                        onClick={() => onDeleteEnvironment(env.id)}
                      />
                    </div>
                    <KvTable
                      value={env.values}
                      onChange={(values) => onPatchEnvironment(env.id, values)}
                      keyPlaceholder="变量名"
                      valuePlaceholder="值"
                    />
                  </div>
                ))}
              </div>
            ),
          },
          {
            key: "global",
            label: "全局变量",
            children: (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12 }}>
                  全局变量对所有请求生效；同名时当前环境的值优先。
                </div>
                <KvTable value={globals} onChange={onPatchGlobals} keyPlaceholder="变量名" valuePlaceholder="值" />
              </div>
            ),
          },
        ]}
      />
    </Modal>
  );
}
