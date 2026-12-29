/**
 * 通用键值行编辑器：Params / Headers / urlencoded / 环境变量共用。
 * 每行 = 启用勾选 + 键 + 值 + 删除；底部「+ 添加」常驻。
 * 图标按钮全部带 aria-label（iconButtonLabel 门禁全站扫）。
 */
import { Button, Checkbox, Input } from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";

import type { ApiKV } from "./model";

interface Props {
  value: ApiKV[];
  onChange: (next: ApiKV[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}

export default function KvTable({ value, onChange, keyPlaceholder = "键", valuePlaceholder = "值" }: Props) {
  const patch = (idx: number, patch: Partial<ApiKV>) => {
    onChange(value.map((kv, i) => (i === idx ? { ...kv, ...patch } : kv)));
  };
  const remove = (idx: number) => onChange(value.filter((_, i) => i !== idx));
  const add = () => onChange([...value, { key: "", value: "", enabled: true }]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {value.length === 0 && (
        <div style={{ color: "var(--ant-color-text-tertiary)", fontSize: 12, padding: "2px 0" }}>
          暂无条目
        </div>
      )}
      {value.map((kv, idx) => (
        <div key={idx} style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <Checkbox
            checked={kv.enabled}
            onChange={(e) => patch(idx, { enabled: e.target.checked })}
            aria-label="启用该条目"
          />
          <Input
            size="small"
            value={kv.key}
            placeholder={keyPlaceholder}
            style={{ width: 200 }}
            onChange={(e) => patch(idx, { key: e.target.value })}
          />
          <Input
            size="small"
            value={kv.value}
            placeholder={valuePlaceholder}
            style={{ flex: 1, minWidth: 0 }}
            onChange={(e) => patch(idx, { value: e.target.value })}
          />
          <Button
            size="small"
            type="text"
            icon={<DeleteOutlined />}
            aria-label="删除该条目"
            onClick={() => remove(idx)}
          />
        </div>
      ))}
      <div>
        <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={add}>
          添加
        </Button>
      </div>
    </div>
  );
}
