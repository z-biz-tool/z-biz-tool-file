/**
 * 区域重复截图任务（ShareX 式「区域截图 + 定时重复保存」）。
 *
 * 流程：点「框选区域」→ 全屏遮罩（screenshot.html?mode=region）拖选一块 →
 * 松手即确认（Rust emit repeat-shot-region 回来）→ 设置间隔 / 张数上限 / 保存目录 →
 * 「开始」后后台每间隔抓一次该区域存 PNG，进度走 repeat-shot-progress 事件。
 */
import { errorText } from "../utils/errorText";
import { useCallback, useEffect, useState } from "react";
import {
  App as AntdApp,
  Button,
  Input,
  InputNumber,
  Modal,
  Space,
  Statistic,
  Tag,
  Typography,
} from "antd";
import {
  BorderOuterOutlined,
  FolderOpenOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const { Text } = Typography;

interface RegionInfo {
  x: number;
  y: number;
  w: number;
  h: number;
  logicalW: number;
  logicalH: number;
}

interface RepeatStatus {
  running: boolean;
  shots: number;
  lastPath: string | null;
  lastError: string | null;
  region: RegionInfo | null;
  destDir: string | null;
  intervalSecs: number;
  maxShots: number;
}

export default function RepeatShotModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { message } = AntdApp.useApp();
  const [region, setRegion] = useState<RegionInfo | null>(null);
  const [destDir, setDestDir] = useState("");
  const [intervalSecs, setIntervalSecs] = useState<number>(5);
  const [maxShots, setMaxShots] = useState<number>(12);
  const [running, setRunning] = useState(false);
  const [shots, setShots] = useState(0);
  const [lastPath, setLastPath] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  const applyStatus = useCallback((s: RepeatStatus) => {
    setRunning(s.running);
    setShots(s.shots);
    setLastPath(s.lastPath);
    setLastError(s.lastError);
    if (s.region) setRegion(s.region);
    if (s.destDir) setDestDir((prev) => prev || s.destDir || "");
    if (s.intervalSecs) setIntervalSecs(s.intervalSecs);
    if (s.maxShots) setMaxShots(s.maxShots);
  }, []);

  useEffect(() => {
    if (!open) return;
    void invoke<RepeatStatus>("repeat_shot_status").then(applyStatus).catch(() => undefined);
  }, [open, applyStatus]);

  useEffect(() => {
    if (!open) return;
    const unRegion = listen<RegionInfo>("repeat-shot-region", (ev) => {
      setRegion(ev.payload);
      setPicking(false);
      message.success(`已选定区域 ${ev.payload.logicalW} × ${ev.payload.logicalH}`);
    });
    const unProg = listen<{ shots?: number; lastPath?: string; error?: string }>("repeat-shot-progress", (ev) => {
      if (typeof ev.payload.shots === "number") setShots(ev.payload.shots);
      if (ev.payload.lastPath) setLastPath(ev.payload.lastPath);
      if (ev.payload.error) setLastError(ev.payload.error);
    });
    const unDone = listen<{ shots: number }>("repeat-shot-done", (ev) => {
      setRunning(false);
      setShots(ev.payload.shots);
      message.success(`重复截图结束：共 ${ev.payload.shots} 张`);
    });
    return () => {
      void unRegion.then((f) => f());
      void unProg.then((f) => f());
      void unDone.then((f) => f());
    };
  }, [open, message]);

  const pickRegion = async () => {
    setPicking(true);
    try {
      await invoke("repeat_shot_pick_region");
    } catch (e) {
      setPicking(false);
      message.error(`打开框选失败：${errorText(e)}`);
    }
  };

  const pickDir = async () => {
    try {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const sel = await openDialog({ directory: true, multiple: false, title: "选择保存目录" });
      if (sel && typeof sel === "string") setDestDir(sel);
    } catch (e) {
      message.error(`选择目录失败：${errorText(e)}`);
    }
  };

  const start = async () => {
    if (!region) {
      message.warning("请先框选区域");
      return;
    }
    try {
      const st = await invoke<RepeatStatus>("repeat_shot_start", {
        destDir: destDir.trim(),
        intervalSecs: Number(intervalSecs) || 5,
        maxShots: Number(maxShots) || 0,
      });
      applyStatus(st);
      message.success(`已开始：每 ${st.intervalSecs}s 截一次`);
    } catch (e) {
      message.error(`启动失败：${errorText(e)}`);
    }
  };

  const stop = async () => {
    try {
      await invoke("repeat_shot_stop");
    } catch (e) {
      message.error(`停止失败：${errorText(e)}`);
    }
  };

  const refresh = async () => {
    try {
      applyStatus(await invoke<RepeatStatus>("repeat_shot_status"));
    } catch (e) {
      message.error(`刷新失败：${errorText(e)}`);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title="区域重复截图（ShareX 式定时区域截图）"
      width={560}
      footer={null}
      destroyOnHidden
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          框选一块屏幕区域，按固定间隔反复抓取并存成 PNG（默认存到「图片/zbt-repeat-shots」）。
          适合盯盘、盯日志、看监控面板这类「同一块区域定时留档」的场景。
        </Text>

        {/* 区域 */}
        <Space wrap>
          <Button
            type={region ? "default" : "primary"}
            icon={<BorderOuterOutlined />}
            loading={picking}
            onClick={pickRegion}
            disabled={running}
          >
            {region ? "重新框选区域" : "框选区域"}
          </Button>
          {region ? (
            <Tag color="blue">
              区域 {region.logicalW} × {region.logicalH}（物理 {region.w}×{region.h} @ ({region.x},{region.y})）
            </Tag>
          ) : (
            <Tag>未选择区域</Tag>
          )}
        </Space>

        {/* 参数 */}
        <Space wrap>
          <span style={{ fontSize: 13 }}>间隔</span>
          <InputNumber
            min={1}
            max={86400}
            value={intervalSecs}
            onChange={(v) => setIntervalSecs(Number(v) || 1)}
            addonAfter="秒"
            style={{ width: 130 }}
            disabled={running}
            aria-label="截图间隔（秒）"
          />
          <span style={{ fontSize: 13 }}>张数上限</span>
          <InputNumber
            min={0}
            max={100000}
            value={maxShots}
            onChange={(v) => setMaxShots(Number(v) ?? 0)}
            addonAfter="张（0=不限）"
            style={{ width: 180 }}
            disabled={running}
            aria-label="张数上限"
          />
        </Space>

        <Space wrap>
          <span style={{ fontSize: 13 }}>保存到</span>
          <Input
            style={{ width: 330 }}
            value={destDir}
            placeholder="留空 → 图片/zbt-repeat-shots"
            onChange={(e) => setDestDir(e.target.value)}
            disabled={running}
            aria-label="保存目录"
          />
          <Button icon={<FolderOpenOutlined />} onClick={pickDir} disabled={running}>
            选择…
          </Button>
        </Space>

        {/* 控制 */}
        <Space wrap>
          {running ? (
            <Button danger icon={<PauseOutlined />} onClick={stop}>
              停止
            </Button>
          ) : (
            <Button type="primary" icon={<PlayCircleOutlined />} onClick={start} disabled={!region}>
              开始
            </Button>
          )}
          <Button icon={<ReloadOutlined />} onClick={refresh}>
            刷新状态
          </Button>
        </Space>

        {/* 进度 */}
        <Space size={24} wrap>
          <Statistic title="状态" value={running ? "进行中" : "空闲"} valueStyle={{ fontSize: 16 }} />
          <Statistic title="已截图" value={shots} />
        </Space>
        {lastError && (
          <Text type="danger" style={{ fontSize: 12 }}>
            上次错误：{lastError}
          </Text>
        )}
        {lastPath && (
          <Space>
            <Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: lastPath }}>
              最新一张：{lastPath}
            </Text>
            <Button
              size="small"
              onClick={() =>
                invoke("reveal_in_finder", { path: lastPath }).catch((e) =>
                  message.error(`打开位置失败：${errorText(e)}`),
                )
              }
            >
              在资源管理器中显示
            </Button>
          </Space>
        )}
      </div>
    </Modal>
  );
}
