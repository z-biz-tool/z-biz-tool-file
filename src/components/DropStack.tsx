import { errorText } from "../utils/errorText";
import { useState, useCallback } from "react";
import { Button, List, Tooltip, theme, App as AntdApp } from "antd";
import {
  DeleteOutlined,
  CopyOutlined,
  SwapOutlined,
  ClearOutlined,
  FileOutlined,
  FolderOutlined,
} from "@ant-design/icons";
import { batchToast, placeBatch } from "../utils/conflictChoice";

interface StackItem {
  path: string;
  name: string;
  is_dir: boolean;
}

interface DropStackProps {
  currentPath: string;
  onRefresh: () => void;
}

export default function DropStack({ currentPath, onRefresh }: DropStackProps) {
  const { message, modal } = AntdApp.useApp();
  const [stack, setStack] = useState<StackItem[]>([]);
  const [isOver, setIsOver] = useState(false);
  const [loading, setLoading] = useState(false);
  const { token } = theme.useToken();

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    setIsOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsOver(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsOver(false);

    const pathsData = e.dataTransfer?.getData("application/x-z-tool-paths");
    if (pathsData) {
      try {
        const paths: string[] = JSON.parse(pathsData);
        const newItems: StackItem[] = paths.map((p) => ({
          path: p,
          name: p.split("/").filter(Boolean).pop() || p,
          is_dir: false, // 无法从路径判断，默认 false
        }));
        // 去重
        setStack((prev) => {
          const existing = new Set(prev.map((item) => item.path));
          const unique = newItems.filter((item) => !existing.has(item.path));
          return [...prev, ...unique];
        });
        if (newItems.length > 0) {
          message.success(`已添加 ${newItems.length} 项到暂存栈`);
        }
        return;
      } catch {
        message.error("拖拽数据解析失败");
        return;
      }
    }

    // 兼容旧格式
    const filesData = e.dataTransfer?.getData("application/x-z-tool-files");
    if (filesData) {
      try {
        const items: { path: string; name: string; is_dir: boolean }[] = JSON.parse(filesData);
        setStack((prev) => {
          const existing = new Set(prev.map((s) => s.path));
          const unique = items.filter((item) => !existing.has(item.path));
          return [...prev, ...unique];
        });
        if (items.length > 0) {
          message.success(`已添加 ${items.length} 项到暂存栈`);
        }
      } catch {
        message.error("拖拽数据解析失败");
      }
    }
  }, []);

  const removeItem = useCallback((path: string) => {
    setStack((prev) => prev.filter((item) => item.path !== path));
  }, []);

  const clearStack = useCallback(() => {
    setStack([]);
  }, []);

  const copyToCurrent = useCallback(async () => {
    if (stack.length === 0 || !currentPath) return;
    setLoading(true);
    try {
      const done = await placeBatch(
        currentPath,
        stack.map((item) => ({ src: item.path, mode: "copy" as const })), modal);
      if (!done) return; // 取消：堆里的东西留着，换个目录还能再贴
      const toast = batchToast(done, "已复制", currentPath);
      if (!toast) return;
      message[toast.kind](toast.text);
      if (toast.refresh) onRefresh();
    } catch (err) {
      message.error(`复制失败：${errorText(err)}`);
    } finally {
      setLoading(false);
    }
  }, [stack, currentPath, onRefresh]);

  const moveToCurrent = useCallback(async () => {
    if (stack.length === 0 || !currentPath) return;
    setLoading(true);
    try {
      const done = await placeBatch(
        currentPath,
        stack.map((item) => ({ src: item.path, mode: "move" as const })), modal);
      if (!done) return;
      const toast = batchToast(done, "已移动", currentPath);
      if (!toast) return;
      message[toast.kind](toast.text);
      if (toast.refresh) {
        setStack([]);
        onRefresh();
      }
    } catch (err) {
      message.error(`移动失败：${errorText(err)}`);
    } finally {
      setLoading(false);
    }
  }, [stack, currentPath, onRefresh]);

  return (
    <div style={{ padding: "8px" }}>
      {/* 标题由外层 CollapsiblePanel 渲染；这里只显示操作行（数量 + 清空） */}
      {stack.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 6,
            fontSize: 12,
            color: token.colorTextSecondary,
          }}
        >
          <span>共 {stack.length} 项</span>
          <Button
            size="small"
            type="text"
            icon={<ClearOutlined />}
            onClick={() => setStack([])}
            aria-label="清空暂存栈"
          >
            清空
          </Button>
        </div>
      )}

      {/* 拖放区域 */}
      <div
        onDragOver={handleDragOver}
        onDragEnter={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        style={{
          marginTop: 8,
          minHeight: stack.length === 0 ? 60 : 0,
          border: `1px dashed ${isOver ? token.colorPrimary : token.colorBorderSecondary}`,
          borderRadius: token.borderRadiusSM,
          background: isOver ? "rgba(22, 119, 255, 0.06)" : token.colorBgContainer,
          transition: "all 0.15s",
          display: "flex",
          alignItems: stack.length === 0 ? "center" : "stretch",
          justifyContent: "center",
        }}
      >
        {stack.length === 0 ? (
          <span
            style={{
              color: token.colorTextSecondary,
              fontSize: 12,
              padding: "12px 0",
            }}
          >
            拖拽文件到此处暂存
          </span>
        ) : (
          <List
            size="small"
            split={false}
            dataSource={stack}
            style={{ width: "100%" }}
            renderItem={(item) => (
              <List.Item
                style={{
                  padding: "4px 8px",
                  fontSize: 12,
                }}
                actions={[
                  <Tooltip key="remove" title="移除">
                    <Button aria-label="从暂存栈移除"
                      type="text"
                      size="small"
                      icon={<DeleteOutlined />}
                      onClick={() => removeItem(item.path)}
                      style={{ opacity: 0.4, transition: "opacity 0.2s" }}
                      onMouseEnter={(e) => {
                        (e.currentTarget as HTMLElement).style.opacity = "1";
                      }}
                      onMouseLeave={(e) => {
                        (e.currentTarget as HTMLElement).style.opacity = "0.4";
                      }}
                    />
                  </Tooltip>,
                ]}
              >
                <List.Item.Meta
                  avatar={
                    item.is_dir ? (
                      <FolderOutlined style={{ color: "#faad14", fontSize: 13 }} />
                    ) : (
                      <FileOutlined style={{ color: "#8c8c8c", fontSize: 13 }} />
                    )
                  }
                  title={
                    <Tooltip title={item.path}>
                      <span
                        style={{
                          fontSize: 12,
                          color: token.colorText,
                          maxWidth: 160,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          display: "inline-block",
                        }}
                      >
                        {item.name}
                      </span>
                    </Tooltip>
                  }
                  style={{ margin: 0 }}
                />
              </List.Item>
            )}
          />
        )}
      </div>

      {/* 操作按钮 */}
      {stack.length > 0 && (
        <div
          style={{
            marginTop: 8,
            display: "flex",
            gap: 4,
            flexWrap: "wrap",
          }}
        >
          <Tooltip title="复制所有暂存文件到当前目录">
            <Button
              size="small"
              icon={<CopyOutlined />}
              onClick={copyToCurrent}
              loading={loading}
              style={{ fontSize: 11 }}
            >
              复制到当前
            </Button>
          </Tooltip>
          <Tooltip title="移动所有暂存文件到当前目录">
            <Button
              size="small"
              icon={<SwapOutlined />}
              onClick={moveToCurrent}
              loading={loading}
              style={{ fontSize: 11 }}
            >
              移动到当前
            </Button>
          </Tooltip>
          <Tooltip title="清空暂存栈">
            <Button
              size="small"
              icon={<ClearOutlined />}
              onClick={clearStack}
              danger
              style={{ fontSize: 11 }}
            >
              清空
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
