/**
 * 提示通道的统一出口（对齐仓级「全站只有一条提示通道」的门禁）。
 *
 * ## 为什么不用静态 `message` / `Modal.confirm`
 *
 * 那两条走的是 antd 的**模块级默认配置**，读不到 ConfigProvider 的主题与 locale
 * （仓级 `src/_shared/ThemeContext.tsx` 的注释已写明）。正确做法是 `App.useApp()` ——
 * aigen 渲染在 file 外层那个 `<AntdApp>` 里（`src/App.tsx`），拿到的实例跟着全站主题走。
 *
 * ## 为什么还要一层兜底
 *
 * `App.useApp()` 在没被 `<App>` 包住时拿到的是 `{ message: {}, modal: {} }`
 * （antd 6 `app/context.js` 的 createContext 默认值），直接调 `.success()` 会抛
 * `TypeError: message.success is not a function`。aigen 的面板组件测试是**裸 render** 的
 * （没有 `<AntdApp>` 包裹），所以这里做一次能力探测：拿不到实例就退回静态 API，
 * 生产走主题实例、测试走原来的静态通道，两边都不炸。
 */

import { App as AntdApp, Modal, message as staticMessage } from "antd";

type AppApi = ReturnType<typeof AntdApp.useApp>;

export interface Feedback {
  message: AppApi["message"];
  modal: AppApi["modal"];
}

const hasFn = (o: unknown, name: string): boolean =>
  typeof (o as Record<string, unknown> | null | undefined)?.[name] === "function";

/** 静态兜底：包一层箭头函数，避免把方法从对象上摘下来时丢 `this` */
const fallbackModal = {
  confirm: (config: Parameters<typeof Modal.confirm>[0]) => Modal.confirm(config),
  info: (config: Parameters<typeof Modal.info>[0]) => Modal.info(config),
  warning: (config: Parameters<typeof Modal.warning>[0]) => Modal.warning(config),
  error: (config: Parameters<typeof Modal.error>[0]) => Modal.error(config),
} as unknown as AppApi["modal"];

const fallback: Feedback = {
  message: staticMessage,
  modal: fallbackModal,
};

/** 组件里用：`const { message, modal } = useFeedback()` */
export function useFeedback(): Feedback {
  const ctx = AntdApp.useApp() as Partial<Feedback> | undefined;
  return {
    message: hasFn(ctx?.message, "success") ? (ctx!.message as AppApi["message"]) : fallback.message,
    modal: hasFn(ctx?.modal, "confirm") ? (ctx!.modal as AppApi["modal"]) : fallback.modal,
  };
}

/**
 * 模块级实例：给**不是组件**的调用方用（`_shared/export.ts` 是普通函数，调不了 hook）。
 * 由 `App.tsx` 挂载时 bind 一次；没 bind 过就退回静态通道。
 */
let bound: Feedback | null = null;

export function bindFeedback(f: Feedback): void {
  bound = f;
}

export function getFeedback(): Feedback {
  return bound ?? fallback;
}
