import { useEffect, useMemo, useState } from "react";
import { Empty, Input, Modal, Typography, theme, Button, Space, Tooltip, App as AntdApp } from "antd";
import { EditOutlined, UndoOutlined } from "@ant-design/icons";
import {
  describeShortcuts,
  filterShortcutDocs,
  type ShortcutSpec,
} from "../_shared/useKeyboardShortcuts";
import {
  comboFromEvent,
  findConflict,
  type KeyCombo,
} from "../utils/shortcutOverrides";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 就是 useKeyboardShortcuts 吃的那一份数组 */
  specs: ShortcutSpec[];
  /** 已有的自定义键位（以 description 为 id） */
  overrides?: Record<string, KeyCombo>;
  /** 保存一条自定义键位；传 null 表示恢复默认 */
  onChangeOverride?: (description: string, combo: KeyCombo | null) => void;
}

const { Text } = Typography;

/**
 * 快捷键面板。
 *
 * 它吃调用方传进来的 spec 数组，而不是自己另写一份"功能 → 键位"表：
 * 键位一旦改了、某条删了，手抄的表就开始教用户按一个不存在的组合键，
 * 而这种错只有人去试才知道。
 *
 * 改键（P2）：每行右侧「改键」进入录制态，按下新组合键即保存；冲突当场提示；
 * 恢复默认清掉覆盖。覆盖表以 description 为 id，由 App 套用到 spec 上。
 */
export default function ShortcutHelp({ open, onClose, specs, overrides, onChangeOverride }: Props) {
  const { token } = theme.useToken();
  const { message, modal } = AntdApp.useApp();
  const [query, setQuery] = useState("");
  // 正在录制的行（description）；null = 没在录制
  const [recording, setRecording] = useState<string | null>(null);

  // 重新打开不该带着上一次的搜索词：用户会以为"怎么只剩两条快捷键了"
  useEffect(() => {
    if (open) {
      setQuery("");
      setRecording(null);
    }
  }, [open]);

  const groups = useMemo(() => filterShortcutDocs(describeShortcuts(specs), query), [specs, query]);

  const beginRecord = (desc: string) => {
    if (!onChangeOverride) {
      message.info("当前面板不支持改键");
      return;
    }
    setRecording(desc);
  };

  const commitCombo = (desc: string, combo: KeyCombo) => {
    setRecording(null);
    if (!onChangeOverride) return;
    const conflict = findConflict(specs, combo, desc);
    onChangeOverride(desc, combo);
    if (conflict) {
      message.warning(`该键位已被「${conflict}」占用，两者会同时触发`);
    } else {
      message.success("已更新键位");
    }
  };

  const resetOne = (desc: string) => {
    if (!onChangeOverride) return;
    onChangeOverride(desc, null);
    message.success("已恢复默认键位");
  };

  return (
    <Modal open={open} onCancel={onClose} footer={null} width={620} title="快捷键">
      <Input
        placeholder="搜索功能或键位"
        allowClear
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        style={{ margin: "8px 0 4px" }}
      />
      {recording && (
        <div
          role="status"
          tabIndex={0}
          autoFocus
          onKeyDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") {
              setRecording(null);
              return;
            }
            const combo = comboFromEvent(e);
            if (combo) commitCombo(recording, combo);
          }}
          style={{
            margin: "4px 0",
            padding: "8px 12px",
            borderRadius: 8,
            border: `1px dashed ${token.colorPrimary}`,
            background: token.colorPrimaryBg,
            textAlign: "center",
            outline: "none",
          }}
        >
          <Text strong>请按下新的组合键</Text>
          <Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
            为「{recording}」录制；Esc 取消
          </Text>
        </div>
      )}
      <div style={{ maxHeight: "60vh", overflow: "auto", paddingRight: 4 }}>
        {groups.length === 0 ? (
          <Empty description={`没有匹配「${query}」的快捷键`} />
        ) : (
          groups.map((g) => (
            <div key={g.group} style={{ marginTop: 14 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {g.group}
              </Text>
              {g.items.map((item) => (
                <div
                  key={`${item.keys}-${item.label}`}
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: 16,
                    padding: "5px 0",
                    borderBottom: `1px solid ${token.colorSplit}`,
                  }}
                >
                  <span>{item.label}</span>
                  <Space size={4} style={{ whiteSpace: "nowrap" }}>
                    {/* 键位不换行：⌥ + ← 拆成两行会比没有面板还难读 */}
                    <Text code style={{ whiteSpace: "nowrap" }}>
                      {item.keys}
                    </Text>
                    {onChangeOverride && (
                      <>
                        <Tooltip title="改键">
                          <Button
                            size="small"
                            type="text"
                            icon={<EditOutlined />}
                            aria-label={`改键：${item.label}`}
                            disabled={!!recording}
                            onClick={() => beginRecord(item.label)}
                          />
                        </Tooltip>
                        {overrides?.[item.label] && (
                          <Tooltip title="恢复默认">
                            <Button
                              size="small"
                              type="text"
                              icon={<UndoOutlined />}
                              aria-label={`恢复默认键位：${item.label}`}
                              onClick={() => resetOne(item.label)}
                            />
                          </Tooltip>
                        )}
                      </>
                    )}
                  </Space>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
      {onChangeOverride && Object.keys(overrides ?? {}).length > 0 && (
        <div style={{ marginTop: 12, textAlign: "right" }}>
          <Button
            size="small"
            onClick={() => {
              modal.confirm({
                title: "恢复全部默认键位？",
                content: `将清掉 ${Object.keys(overrides ?? {}).length} 条自定义键位。`,
                okText: "恢复默认",
                cancelText: "取消",
                onOk: () => {
                  for (const d of Object.keys(overrides ?? {})) onChangeOverride(d, null);
                  message.success("已恢复全部默认键位");
                },
              });
            }}
          >
            恢复全部默认键位
          </Button>
        </div>
      )}
    </Modal>
  );
}
