/**
 * 提示通道的统一出口（对齐仓级「全站只有一条提示通道」的门禁）。
 *
 * ## 为什么是「注入」而不是「静态 API」
 *
 * antd 的静态 `message.xxx` / `Modal.confirm` 走的是**模块级默认配置**，
 * 读不到 ConfigProvider 的主题与 locale（仓级 `src/_shared/ThemeContext.tsx` 的注释已写明）：
 * 深色界面上会浮出一块白底黑字的提示。正确做法是 `App.useApp()` ——
 * aigen 渲染在 file 外层那个 `<AntdApp>` 里（`src/App.tsx`），拿到的实例跟着全站主题走。
 *
 * 所以这个文件**不引入任何静态 antd API**。它只做两件事：
 * 1. 组件里用 `useFeedback()`：优先取 context 实例；
 * 2. 非组件的调用方（`_shared/export.ts`、`_shared/clipboard.ts`）用 `bindFeedback()` 拿同一份实例。
 *
 * ## 关于「没绑上」的情况
 *
 * `App.useApp()` 在没被 `<App>` 包住时拿到的是 `{ message: {}, modal: {} }`
 * （antd 6 `app/context.js` 的 createContext 默认值），直接调 `.success()` 会抛
 * `TypeError: message.success is not a function`。单测是**裸 render**（没有 `<AntdApp>` 包裹），
 * 所以单测里由测试自己 `bindFeedback(替身)`；生产里由 `App.tsx` 挂载时 bind 一次。
 * 两边都拿不到时（既没 context 也没 bind）退回一个**不抛异常**的替身：
 * 提示条消失不该让整条业务流程崩掉，但会在控制台留痕，便于发现注入漏了。
 */

import { useMemo } from "react";
import { App as AntdApp } from "antd";

type AppApi = ReturnType<typeof AntdApp.useApp>;

export interface Feedback {
  message: AppApi["message"];
  modal: AppApi["modal"];
}

const hasFn = (o: unknown, name: string): boolean =>
  typeof (o as Record<string, unknown> | null | undefined)?.[name] === "function";

/**
 * 注入通道还没就绪时的替身。
 *
 * 刻意**不抛异常**：提示条只是反馈通道，它缺席不该让导出/复制这类业务流程崩掉。
 * 但也不能静默 —— 每条路都留一条 warn，真出问题时控制台能看见。
 */
function inertFeedback(): Feedback {
  const warn = (channel: string) =>
    console.warn(`[aigen] 提示通道未就绪（${channel}），这条反馈没有显示出来`);
  const message = {
    success: () => warn("message.success"),
    error: () => warn("message.error"),
    warning: () => warn("message.warning"),
    info: () => warn("message.info"),
  } as unknown as AppApi["message"];
  const modal = {
    confirm: () => {
      warn("modal.confirm");
      return { destroy: () => {} };
    },
  } as unknown as AppApi["modal"];
  return { message, modal };
}

const INERT = inertFeedback();

/**
 * 模块级实例：给**不是组件**的调用方用（`_shared/export.ts`、`_shared/clipboard.ts`
 * 是普通函数，调不了 hook）。由 `App.tsx` 挂载时 bind 一次。
 */
let bound: Feedback | null = null;

/** 由 `App.tsx` 挂载时调用：把 context 实例交给非组件的调用方。 */
export function bindFeedback(f: Feedback): void {
  bound = f;
}

/** 非组件调用方的入口：拿不到就退到 inert 替身（不抛异常，控制台留痕）。 */
export function getFeedback(): Feedback {
  return bound ?? INERT;
}

/** 组件里用：`const { message, modal } = useFeedback()` */
export function useFeedback(): Feedback {
  const ctx = AntdApp.useApp() as Partial<Feedback> | undefined;
  const ctxOk = hasFn(ctx?.message, "success");
  // 用 useMemo 保住引用稳定：aigen 的 App.tsx 依赖这个对象做 effect 依赖
  // （bindFeedback），每次渲染都换新对象会让那个 effect 每次都重跑。
  return useMemo(
    () => {
      if (ctxOk) return { message: ctx!.message, modal: ctx!.modal } as Feedback;
      // 单测里没有 <AntdApp> 包裹，但可以由测试自己 bind 一份替身
      if (bound) return bound;
      return INERT;
    },
    // ctx 本身是 context 的值，antd 内部已 memo 化；这里只跟"有没有拿到实例"绑定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ctxOk, ctx?.message, ctx?.modal],
  );
}
