/**
 * 批量图片处理（多选右键「批量图片处理」）。
 *
 * 后端单图命令都是现成的（export_image / resize_image / get_image_info），
 * 这里只是排队循环 + 进度 + 失败清单，不引入新命令。产物统一落在
 * 「选中文件所在目录/zbt-batch-output/」，绝不覆盖原图。
 */
import { useEffect, useRef, useState } from "react";
import { App as AntdApp, InputNumber, Modal, Progress, Radio, Slider, Space, Typography } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../utils/errorText";

const { Text } = Typography;

interface ImgFile {
  path: string;
  name: string;
}

type Op = "convert" | "resize";

interface Props {
  open: boolean;
  onClose: () => void;
  files: ImgFile[];
}

function parentOf(p: string): string {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i > 0 ? p.slice(0, i) : p;
}

export default function BatchImageModal({ open, onClose, files }: Props) {
  const { message } = AntdApp.useApp();
  const [op, setOp] = useState<Op>("convert");
  const [format, setFormat] = useState<"png" | "jpg" | "webp">("webp");
  const [quality, setQuality] = useState(85);
  const [width, setWidth] = useState(1280);
  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const [failures, setFailures] = useState<string[]>([]);
  const stopRef = useRef(false);

  useEffect(() => {
    if (!open) {
      setProgress(null);
      setFailures([]);
      stopRef.current = false;
    }
  }, [open]);

  const run = async () => {
    if (files.length === 0) return;
    const destDir = `${parentOf(files[0].path)}\\zbt-batch-output`;
    stopRef.current = false;
    setFailures([]);
    setProgress({ done: 0, total: files.length, current: files[0].name });
    let ok = 0;
    const failed: string[] = [];
    for (let i = 0; i < files.length; i++) {
      if (stopRef.current) break;
      const f = files[i];
      setProgress({ done: i, total: files.length, current: f.name });
      // 产物名：原名 + 动作后缀，两轮批处理互不覆盖
      const stem = f.name.replace(/\.[^.]+$/, "");
      const dest =
        op === "convert"
          ? `${destDir}\\${stem}.${format === "jpg" ? "jpg" : format}`
          : `${destDir}\\${stem}-${width}w.${format === "png" ? "png" : "jpg"}`;
      try {
        if (op === "convert") {
          await invoke("export_image", { path: f.path, destPath: dest, format, quality });
        } else {
          // 只给目标宽，高等比：先问后端原图尺寸
          const info = await invoke<{ width?: number; height?: number }>("get_image_info", { path: f.path });
          const iw = Number(info?.width) || 0;
          const ih = Number(info?.height) || 0;
          const h = iw > 0 && ih > 0 ? Math.max(1, Math.round((width / iw) * ih)) : width;
          await invoke("resize_image", { path: f.path, destPath: dest, width, height: h });
        }
        ok++;
      } catch (e) {
        failed.push(`${f.name}：${errorText(e)}`);
      }
    }
    setProgress({ done: files.length, total: files.length, current: "" });
    if (failed.length > 0) setFailures(failed);
    const skipped = stopRef.current ? `，取消后剩余 ${files.length - ok - failed.length} 张未处理` : "";
    message.success(`完成：成功 ${ok} 张，失败 ${failed.length} 张${skipped}。产物在 ${destDir}`);
  };

  const running = progress !== null && progress.done < progress.total;

  return (
    <Modal
      title={`批量图片处理（${files.length} 张）`}
      open={open}
      onCancel={() => {
        if (running) stopRef.current = true;
        else onClose();
      }}
      okText={running ? "停止" : "开始处理"}
      okButtonProps={running ? { danger: true } : undefined}
      onOk={() => (running ? (stopRef.current = true) : void run())}
      cancelText="关闭"
      width={520}
      destroyOnHidden
    >
      <Space direction="vertical" style={{ width: "100%" }} size={12}>
        <div>
          <Text style={{ display: "block", marginBottom: 6 }}>操作</Text>
          <Radio.Group
            value={op}
            onChange={(e) => setOp(e.target.value as Op)}
            disabled={running}
            options={[
              { value: "convert", label: "转格式" },
              { value: "resize", label: "缩放" },
            ]}
            optionType="button"
          />
        </div>
        {op === "convert" ? (
          <>
            <div>
              <Text style={{ display: "block", marginBottom: 6 }}>目标格式</Text>
              <Radio.Group
                value={format}
                onChange={(e) => setFormat(e.target.value)}
                disabled={running}
                options={[
                  { value: "webp", label: "WebP（最小）" },
                  { value: "jpg", label: "JPG" },
                  { value: "png", label: "PNG（无损）" },
                ]}
                optionType="button"
              />
            </div>
            {format !== "png" && (
              <div>
                <Text style={{ display: "block", marginBottom: 2 }}>质量 {quality}</Text>
                <Slider min={1} max={100} value={quality} onChange={setQuality} disabled={running} />
              </div>
            )}
          </>
        ) : (
          <div>
            <Text style={{ display: "block", marginBottom: 6 }}>目标宽度（高等比）</Text>
            <InputNumber
              min={16}
              max={8192}
              value={width}
              onChange={(v) => setWidth(Number(v) || 1280)}
              disabled={running}
              addonAfter="px"
            />
          </div>
        )}
        <Text type="secondary" style={{ fontSize: 12 }}>
          产物统一放在选中文件所在目录的 zbt-batch-output 子文件夹，不会覆盖原图。
        </Text>
        {progress && (
          <div>
            <Progress
              percent={Math.round((progress.done / Math.max(1, progress.total)) * 100)}
              size="small"
              status={running ? "active" : "normal"}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              {running ? `正在处理：${progress.current}（${progress.done}/${progress.total}）` : "已结束"}
            </Text>
          </div>
        )}
        {failures.length > 0 && (
          <div style={{ maxHeight: 120, overflow: "auto" }}>
            {failures.map((f, i) => (
              <Text key={i} type="danger" style={{ fontSize: 12, display: "block" }}>
                {f}
              </Text>
            ))}
          </div>
        )}
      </Space>
    </Modal>
  );
}
