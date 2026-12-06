import type { ReactNode } from "react";
import { Button } from "antd";

/**
 * 三种"没有内容"的状态。
 *
 * 分开写是因为它们对应的用户动作完全不同：空是"去创建"，加载是"等一等"，
 * 错误是"重试或看日志"。用一个组件加 message 参数糊在一起，最后界面里
 * 所有失败都长成一个灰色小字，用户学不会区分。
 *
 * 可访问性口径与仓级 `src/_shared/States.tsx` 一致：三种状态都是"内容变了"这件事的播报，
 * 所以容器带 `role="status"` + `aria-live="polite"`；重试按钮用 antd Button（自带键盘与焦点行为），
 * 不再用手写 `.zm-btn` —— 那颗裸按钮没有 loading、没有禁用态，也没有和全站一致的圆角与主色。
 */

interface EmptyProps {
  title?: string;
  description?: string;
  action?: ReactNode;
}

export function EmptyState({ title = "暂无内容", description, action }: EmptyProps) {
  return (
    <div className="zm-state" role="status" aria-live="polite">
      <div className="zm-state-title">{title}</div>
      {description && <div className="zm-state-desc">{description}</div>}
      {action}
    </div>
  );
}

export function LoadingState({ tip = "加载中…" }: { tip?: string }) {
  return (
    <div className="zm-state" role="status" aria-live="polite" aria-busy="true">
      <div className="zm-spinner" aria-hidden />
      <div className="zm-state-desc">{tip}</div>
    </div>
  );
}

interface ErrorProps {
  message: string;
  onRetry?: () => void;
  hint?: string;
}

export function ErrorState({ message, onRetry, hint }: ErrorProps) {
  return (
    <div className="zm-state zm-state-error" role="alert" aria-live="assertive">
      <div className="zm-state-title">出错了</div>
      <div className="zm-state-desc">{message}</div>
      {hint && <div className="zm-state-desc">{hint}</div>}
      {onRetry && (
        <Button size="small" onClick={onRetry}>
          重试
        </Button>
      )}
    </div>
  );
}

/**
 * 骨架屏的行数由调用方给：列表类面板（最近文件、历史版本）如果只转一个圈，
 * 用户无法预判马上要出现的行数，读秒之后还得重新适应整块版面。
 */
export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div
      style={{ padding: 12, display: "grid", gap: 10 }}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="正在加载列表"
    >
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="zm-skeleton-row" aria-hidden />
      ))}
    </div>
  );
}
