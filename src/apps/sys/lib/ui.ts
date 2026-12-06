import type { ProcessSort } from "../ipc_contract";

/**
 * 品牌色只有一个出处：仓级 `src/_shared/designTokens.ts` 的「墨青」。
 * 这里以前写着第二套紫色（#667eea → #764ba2），于是同一个窗口里顶栏、卡片标题
 * 是紫的、按钮却是青的。改成直接读 antd 的 token 变量 —— 亮暗两套主色由仓级
 * ConfigProvider 注入，板块不复制一份色值，也不会跟着自己的开关走。
 */
export const cardBgGradient =
  "linear-gradient(135deg, var(--ant-color-primary-bg) 0%, var(--ant-color-bg-container) 100%)";

/**
 * 标题/图标的高亮字。`background-clip: text` 会让文字用背景上色，
 * 所以这里给的必须是**随主题走**的颜色（不能写死亮色下的墨青 hex，
 * 否则暗色底上对比度不够，而 antd 的 primary 正是仓级按亮暗各挑过一遍的值）。
 */
export const gradientText = {
  background: "var(--ant-color-primary)",
  WebkitBackgroundClip: "text",
  WebkitTextFillColor: "transparent",
} as const;

export const monitorCardStyle = {
  borderRadius: 12,
  background: cardBgGradient,
  transition: "all 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
};

/** 用户偏好存储前缀（doc/优化方案/05 兼容性承诺约定的 key 命名） */
export const PREF = "z-biz-sys:v1:";

export const INTERVAL_OPTIONS = [
  { value: 500, label: "0.5 秒" },
  { value: 1000, label: "1 秒" },
  { value: 2000, label: "2 秒" },
  { value: 5000, label: "5 秒" },
];

/** 进程表默认每页行数；分页由后端执行 */
export const PROCESS_PAGE_SIZE = 20;
/**
 * 可选页容量。上限对齐后端 `monitor::MAX_PROCESSES_PER_PAGE`（300），**刻意不超过它**：
 * 后端会把越界的 `limit` 夹回来，前端给出一个会被夹的选项就等于允许"界面显示 500、实际按 300 取"。
 * 超过 300 个进程靠分页翻，不靠一次塞满一次 IPC 帧。
 */
export const PROCESS_PAGE_SIZE_OPTIONS = [20, 50, 100, 200, 300];
/** 超过这个行数就开虚拟滚动：再往下铺 DOM 只是把成本从一帧摊到下一次滚动 */
export const PROCESS_VIRTUAL_THRESHOLD = 50;

export const PROCESS_SORT_LABELS: Record<ProcessSort, string> = {
  cpu: "CPU",
  memory: "内存",
  pid: "PID",
  name: "进程名",
};

export const RISK_LABELS: Record<string, string> = {
  safe: "安全",
  moderate: "中等",
  risky: "高风险",
};

export function riskColor(level: string): string {
  if (level === "safe") return "green";
  if (level === "moderate") return "orange";
  if (level === "risky") return "red";
  return "default";
}
