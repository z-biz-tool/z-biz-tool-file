/**
 * Postman 集合导入 / 导出。
 * 导入：选 JSON 文件或直接粘贴，解析 v2.x 集合并落成新集合。
 * 导出：任选一个集合 → Postman v2.1 格式 JSON 落盘。
 */
import { useState } from "react";
import { Button, Input, Modal, Select, Space, Upload } from "antd";

interface Props {
  open: boolean;
  onClose: () => void;
  collections: { id: string; name: string }[];
  onImport: (text: string) => void;
  onExport: (collectionId: string) => void;
  onError: (message: string) => void;
}

export default function ImportExportDialog({
  open,
  onClose,
  collections,
  onImport,
  onExport,
  onError,
}: Props) {
  const [pasted, setPasted] = useState("");
  const [exportId, setExportId] = useState<string | null>(null);

  const doImport = () => {
    const text = pasted.trim();
    if (!text) {
      onError("先选文件或粘贴集合 JSON");
      return;
    }
    try {
      onImport(text);
      setPasted("");
    } catch (err) {
      onError(`导入失败：${String(err)}`);
    }
  };

  return (
    <Modal
      title="导入 / 导出"
      open={open}
      onCancel={onClose}
      footer={<Button type="primary" onClick={onClose}>完成</Button>}
      width={640}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        <div>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>导入 Postman 集合（v2.x JSON）</div>
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Upload
              accept=".json,application/json"
              maxCount={1}
              showUploadList={false}
              beforeUpload={(file) => {
                const reader = new FileReader();
                reader.onload = () => {
                  try {
                    onImport(String(reader.result));
                  } catch (err) {
                    onError(`导入失败：${String(err)}`);
                  }
                };
                reader.readAsText(file);
                return false;
              }}
            >
              <Button>选择 postman_collection.json 文件</Button>
            </Upload>
            <Input.TextArea
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder="…或把集合 JSON 粘进来"
              autoSize={{ minRows: 4, maxRows: 10 }}
              style={{ fontFamily: "Consolas, monospace", fontSize: 12 }}
            />
            <Button type="primary" disabled={!pasted.trim()} onClick={doImport}>
              粘贴内容导入
            </Button>
          </Space>
        </div>
        <div>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>导出集合（Postman v2.1 兼容格式）</div>
          <Space size={8}>
            <Select
              style={{ width: 280 }}
              placeholder="选择集合"
              value={exportId ?? undefined}
              onChange={setExportId}
              options={collections.map((c) => ({ value: c.id, label: c.name }))}
            />
            <Button
              disabled={!exportId}
              onClick={() => {
                if (exportId) onExport(exportId);
              }}
            >
              导出到文件
            </Button>
          </Space>
        </div>
      </div>
    </Modal>
  );
}
