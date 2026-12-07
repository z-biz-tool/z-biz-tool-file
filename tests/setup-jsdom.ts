/**
 * jsdom 环境下的补齐：antd 的 responsiveObserver / useBreakpoint 一挂载就要 `window.matchMedia`，
 * 而 jsdom 不实现它（jsdom 只实现了 DOM，不实现媒体查询）⇒ 组件测试一 render 就抛
 * `window.matchMedia is not a function`。
 *
 * 只在真的有 window 时才补（vitest 默认 environment 是 node，那条路用不到这个文件）。
 */
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      // antd 只用 addEventListener/removeEventListener，旧的两个 API 留着以防别的库用
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

/** antd 的 Modal/Drawer 与虚拟列表会用到 ResizeObserver，jsdom 同样没有 */
if (typeof window !== "undefined" && typeof (window as unknown as { ResizeObserver?: unknown }).ResizeObserver === "undefined") {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
}
