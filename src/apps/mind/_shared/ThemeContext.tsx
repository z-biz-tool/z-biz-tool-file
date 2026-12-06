/**
 * 缩放作用域：把 uiStore 的缩放档位挂到 CSS 变量 `--zm-zoom`。
 *
 * 缩放档位挂在 CSS 变量上：画布与字体比例一起走，不会出现字号没变的"假缩放"。
 *
 * ## 主题不在这里（2026-12-07 整改）
 *
 * 这里原本还有一套 `useTheme()` + `<ConfigProvider theme>` + `document.documentElement.dataset.theme`：
 * - 自带的 ConfigProvider 会**嵌套覆盖**仓级 token —— mind 内所有 antd 组件是默认蓝 + 4px 圆角，
 *   与全站「墨青」（#0f766e / 8-12-6 / 14）不是一套；
 * - 板块各自写 `<html data-theme>`：全仓单窗口单入口，谁最后挂载谁说了算。在 mind 里切一次主题，
 *   terminal.css 与 sys/index.css 的暗色分支跟着变，外层 antd 主题却纹丝不动 ⇒ 半深半浅。
 *
 * 现在主题只有仓级 `src/_shared/ThemeContext.tsx` 一个真相源（token + data-theme 都归它写）。
 * 板块只许读：`import { useTheme } from "../../../_shared"`。
 * `tests/themeSingleSource.test.ts` 会扫 `src/apps/**` 守这条（不许 ConfigProvider / 自定义 token /
 * 写 data-theme / 自造 ThemeProvider）。
 */
import { useEffect, type ReactNode } from "react";
import { useUi } from "../stores/uiStore.ts";

export function ZoomScope({ children }: { children: ReactNode }) {
  const zoom = useUi((s) => s.zoom);
  useEffect(() => {
    document.documentElement.style.setProperty("--zm-zoom", String(zoom));
  }, [zoom]);
  return <>{children}</>;
}
