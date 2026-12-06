/**
 * 结构性门禁：主题只能有一个真相源 —— 仓级 `src/_shared/ThemeContext.tsx` + `designTokens.ts`。
 *
 * ## 为什么这道门必须有（2026-12-07 实测）
 *
 * 全仓是**单窗口单入口**（`tauri.conf.json` 只声明一个窗口，仓内只有 `index.html` 与 `src/main.tsx`），
 * 10 个板块都是主壳里的 lazy 组件、渲染在同一个 document 上。于是：
 *
 * - 板块自带的 `<ConfigProvider theme>` 会**嵌套覆盖**外层 token —— 实测 aigen 子树主色是
 *   `#1677ff`、mind 是 `#3a7afe`（圆角 4 / 字号 13），而全站「墨青」是 `#0f766e` / 8-12-6 / 14。
 *   同一个窗口里点进不同标签，按钮颜色、圆角、字号就换一套。
 * - 板块各自写 `<html data-theme>`：mind 用自己的 settingsStore（默认 system）、sys 用自己的
 *   `usePrefs` 键、terminal 自己写一份 —— 谁最后挂载谁说了算。在 mind 里切一次主题，
 *   terminal.css 与 sys/index.css 的暗色分支跟着变，外层 antd 主题却纹丝不动 ⇒ 半深半浅。
 * - 板块自带的 ThemeProvider 还带来第二个 bug：它只在挂载时读一次 localStorage，
 *   用户在主壳切主题时，**已经挂载的板块不会跟着变**。
 *
 * 所以：板块只许读仓级主题（`import { useTheme } from "../../_shared"`），
 * 不许自带 ConfigProvider / 自定义 token / 写 data-theme / 自造 ThemeProvider。
 *
 * 与 `tests/dbThemeContract.test.ts` 的关系：那条只管 db 一个板块，这条管全部板块。
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/+$/, "");
const rel = (p: string) => (p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : p);

/**
 * 白名单：确实需要局部 ConfigProvider 的地方（例如下拉/预览区强制某一套主题）。
 * 目前为空 —— 要加必须写清理由，且不能带自定义 token。
 */
const ALLOW_CONFIG_PROVIDER: { file: string; why: string }[] = [];

type Rule = { re: RegExp; why: string };

const RULES: Rule[] = [
  { re: /<ConfigProvider\b/, why: "板块自带的第二套 ConfigProvider（会嵌套覆盖仓级 token）" },
  { re: /colorPrimary\s*:\s*["'`]#/, why: "硬编码主色（应走 designTokens 的 zToolTheme）" },
  { re: /dataset\.theme\s*=|setAttribute\(\s*["']data-theme/, why: "板块自己写 <html data-theme>（仓级 ThemeContext 是唯一写入者）" },
  { re: /(?:function|const|let)\s+ThemeProvider\b/, why: "板块自造 ThemeProvider（应复用仓级）" },
];

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

export function themeViolations(files: { path: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const { path, text } of files) {
    if (ALLOW_CONFIG_PROVIDER.some((a) => path.endsWith(a.file))) continue;
    const lines = stripComments(text).split("\n");
    lines.forEach((line, i) => {
      for (const { re, why } of RULES) {
        if (re.test(line)) out.push(`${rel(path)}:${i + 1} ${why} → ${line.trim().slice(0, 90)}`);
      }
    });
  }
  return out;
}

function appFiles(): { path: string; text: string }[] {
  return readdirSync(`${ROOT}/src/apps`, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile() && /\.(ts|tsx)$/.test(d.name) && !/\.test\.(ts|tsx)$/.test(d.name))
    .map((d) => `${d.parentPath}/${d.name}`)
    .map((path) => ({ path, text: readFileSync(path, "utf-8") }));
}

describe("主题单一真相源", () => {
  it("扫描本身有效：能抓住四类违规，放过注释", () => {
    const hits = themeViolations([
      { path: "/x/a.tsx", text: "<ConfigProvider theme={{}}>" },
      { path: "/x/b.tsx", text: 'token: { colorPrimary: "#3a7afe" }' },
      { path: "/x/c.tsx", text: "document.documentElement.dataset.theme = actual;" },
      { path: "/x/d.tsx", text: "export function ThemeProvider({ children }) {}" },
      // 注释里提到历史写法不算违规
      { path: "/x/e.tsx", text: "// 原来这里有 <ConfigProvider theme>，已删" },
      // 合法：读仓级主题
      { path: "/x/f.tsx", text: 'import { useTheme } from "../../../_shared";' },
    ]);
    expect(hits.map((h) => h.split(" ")[0])).toEqual([
      "/x/a.tsx:1",
      "/x/b.tsx:1",
      "/x/c.tsx:1",
      "/x/d.tsx:1",
    ]);
  });

  it("src/apps 下没有第二套主题实现", () => {
    expect(themeViolations(appFiles())).toEqual([]);
  });
});
