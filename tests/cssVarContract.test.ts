/**
 * 结构性门禁：CSS 里不许引用「没人定义」的自定义属性，板块 CSS 不许写全局选择器。
 *
 * ## 为什么这道门必须有（2026-12-07 实测）
 *
 * `src/index.css` 里原本有 13 处 `var(--tool-*)`，而全仓只有
 * `src/apps/terminal/terminal.css` 在 `.terminal-container / .tree-compact` 作用域下定义过它们
 * ⇒ 主壳里这些声明**整条失效**：多选行高亮（`.z-tool-row-selected`，App.tsx 用 rowClassName
 * 手动打 class，没走 antd rowSelection，没有任何兜底）、文本预览内边距、分栏滚动条颜色全是空的。
 * 表现就是「⌘/Shift 选中了一堆文件，界面一点反馈都没有」——而这种失效**不报任何错**，
 * 浏览器只是把整条声明丢掉，所以只能靠门禁挡。
 *
 * 第二个坑（同样静默）：在 `:root` 里写 `--tool-bg-hover: var(--ant-color-fill-quaternary)`
 * 也无效 —— antd 的 `--ant-*` 只挂在 ConfigProvider 渲染出的那层 wrapper（`.css-var-*`）上，
 * `:root` 取不到，自定义属性在 :root 处被算成空值并一路继承下去。
 * 所以颜色要在规则里**直接**写 `var(--ant-color-*)`，不要在 :root 里做二次引用。
 *
 * 第三个坑：板块自带的 CSS（mind/sys/terminal）一旦被 import 就是全局的
 * （全仓单窗口单入口，CSS chunk 懒加载但同 document、不卸载），
 * 它们写 `body` / `#root` / `*` / 裸 `::-webkit-scrollbar` 会永久改掉整个窗口的排版与滚动条。
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/+$/, "");

/** 仓内路径显示成相对路径；自测用的合成路径原样返回 */
const rel = (p: string) => (p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : p);

/**
 * antd 真实注入的 CSS 变量名清单（381 个）。
 *
 * 来源：2026-12-07 在真实渲染里读 ConfigProvider 那层 wrapper（`[class*=css-var]`）的
 * `getComputedStyle` 全部 `--ant-*` 声明，不是从文档抄的。
 * 重新生成的命令见本文件末尾的注释。
 *
 * 为什么要这份清单：不能因为变量名以 `--ant-` 开头就放行 ——
 * `src/components/SearchBar.tsx` 曾写 `var(--ant-colorPrimaryBg)`（驼峰），
 * antd 实际注入的是 `--ant-color-primary-bg`，于是关键词高亮的底色与字色整条失效、且不报错。
 */
const ANTD_VARS = new Set<string>(
  JSON.parse(readFileSync(`${ROOT}/tests/fixtures/antd-css-vars.json`, "utf-8")) as string[]
);

/** 注释里的 var(--tool-*) 是在讲历史，不能算引用 —— 先把注释剥掉 */
export function stripComments(text: string, isCss: boolean): string {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, "");
  if (!isCss) out = out.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  return out;
}

export function listFiles(dir: string, exts: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile() && exts.test(d.name))
    .map((d) => `${d.parentPath}/${d.name}`);
}

/** 返回「被引用但没人定义」的变量名（antd 变量必须命中真实清单，排除带 fallback 的） */
export function undefinedVarRefs(sources: { path: string; text: string; isCss: boolean }[]): string[] {
  const defined = new Set<string>();
  const refs = new Map<string, { files: Set<string>; hasFallback: boolean }>();
  for (const { path, text, isCss } of sources) {
    const clean = stripComments(text, isCss);
    for (const m of clean.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) defined.add(m[1]);
    for (const m of clean.matchAll(/setProperty\(\s*["'](--[a-zA-Z0-9-]+)/g)) defined.add(m[1]);
    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(,)?/g)) {
      const cur = refs.get(m[1]) ?? { files: new Set<string>(), hasFallback: false };
      cur.files.add(path);
      if (m[2]) cur.hasFallback = true;
      refs.set(m[1], cur);
    }
  }
  const bad: string[] = [];
  for (const [name, info] of refs) {
    if (info.hasFallback) continue; // 写了 fallback 就是「允许不存在」
    if (name.startsWith("--ant-")) {
      // antd 的 token 变量由 ConfigProvider 注入，仓内 CSS 不定义它 —— 但名字必须真实存在
      if (!ANTD_VARS.has(name)) bad.push(`${name}（antd 未注入这个变量名，疑似驼峰/拼写错误）← ${[...info.files].map(rel).join(", ")}`);
      continue;
    }
    if (defined.has(name)) continue;
    bad.push(`${name} ← ${[...info.files].map(rel).join(", ")}`);
  }
  return bad.sort();
}

/** 板块 CSS 里的全局选择器：body / html / #root / * / 裸 ::-webkit-scrollbar */
export function globalSelectorsInCss(css: string): string[] {
  const clean = stripComments(css, true);
  const out: string[] = [];
  // 粗粒度：按 `}` 切规则，取 `{` 前的选择器部分；@media 块内部的规则同样会被扫到（正是要的）
  for (const chunk of clean.split("}")) {
    const brace = chunk.indexOf("{");
    if (brace < 0) continue;
    const selectorPart = chunk.slice(0, brace);
    // 丢掉 @media/@supports 前缀与上一步残留的声明（形如 `color:red;`）
    const selectors = selectorPart
      .split(/[;{]/)
      .pop()!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sel of selectors) {
      const bare = sel.replace(/^\s*@(media|supports)[^{]*\{?\s*/, "").trim();
      if (!bare) continue;
      const isReset = /(^|[\s>+~])(body|html|#root|\*)$/.test(bare) || /^(body|html|#root|\*)$/.test(bare);
      const isBareScrollbar = /^::?-webkit-scrollbar/.test(bare);
      if (isReset || isBareScrollbar) out.push(bare);
    }
  }
  return out;
}

describe("CSS 变量与作用域契约", () => {
  it("扫描本身有效：能抓住未定义引用与全局 reset，放过 antd 变量、fallback 与注释", () => {
    const bad = undefinedVarRefs([
      { path: "/x/a.css", isCss: true, text: ".a{color:var(--nope)}" },
      { path: "/x/b.css", isCss: true, text: ":root{--ok:1px}.b{width:var(--ok)}" },
      { path: "/x/c.css", isCss: true, text: ".c{color:var(--ant-color-primary)}" },
      { path: "/x/d.css", isCss: true, text: ".d{color:var(--maybe, #fff)}" },
      { path: "/x/e.css", isCss: true, text: "/* 历史：原来写 var(--tool-bg-hover) */ .e{color:red}" },
      // antd 变量名写错（驼峰）也必须抓住 —— 真实注入的是 kebab
      { path: "/x/f.css", isCss: true, text: ".f{background:var(--ant-colorPrimaryBg)}" },
    ]);
    expect(bad).toEqual([
      "--ant-colorPrimaryBg（antd 未注入这个变量名，疑似驼峰/拼写错误）← /x/f.css",
      "--nope ← /x/a.css",
    ]);

    expect(globalSelectorsInCss("body{font-size:13px}")).toEqual(["body"]);
    expect(globalSelectorsInCss('* { margin:0 }')).toEqual(["*"]);
    expect(globalSelectorsInCss("::-webkit-scrollbar{width:10px}")).toEqual(["::-webkit-scrollbar"]);
    expect(globalSelectorsInCss('[data-theme="dark"] body{background:#111}')).toEqual([
      '[data-theme="dark"] body',
    ]);
    // 作用域化的写法必须放过
    expect(globalSelectorsInCss(".zm-shell{font-size:13px}")).toEqual([]);
    expect(globalSelectorsInCss(".zm-shell ::-webkit-scrollbar{width:10px}")).toEqual([]);
    expect(globalSelectorsInCss("@media (max-width:900px){.a{color:red}}")).toEqual([]);
  });

  it("全仓 CSS/TSX 不引用未定义的自定义属性", () => {
    const files = listFiles(`${ROOT}/src`, /\.(css|ts|tsx)$/);
    const sources = files.map((p) => ({
      path: p,
      isCss: p.endsWith(".css"),
      text: readFileSync(p, "utf-8"),
    }));
    expect(undefinedVarRefs(sources)).toEqual([]);
  });

  it("板块自带 CSS 不写全局 reset 与裸滚动条", () => {
    const cssFiles = listFiles(`${ROOT}/src/apps`, /\.css$/);
    const hits: string[] = [];
    for (const file of cssFiles) {
      for (const sel of globalSelectorsInCss(readFileSync(file, "utf-8"))) {
        hits.push(`${rel(file)} → ${sel}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

/*
 * 重新生成 `tests/fixtures/antd-css-vars.json`（升级 antd 或换主题后需要）：
 *
 *   npm run dev            # 起 vite（5173）
 *   # 用 headless Chrome CDP 打开 http://localhost:5173，等渲染完成后在页面里执行：
 *   const w = document.querySelector("[class*=css-var]");
 *   const cs = getComputedStyle(w);
 *   [...Array(cs.length).keys()].map((i) => cs[i]).filter((p) => p.startsWith("--ant-")).sort()
 *
 * 注意：这些变量只挂在 ConfigProvider 渲染出的那层 wrapper 上，`:root` / `body` 上读不到。
 */
