/**
 * 捆绑 node 可执行文件名的**四处契约**：打包脚本、Tauri 资源声明、Rust 运行时、JS 包装器
 * 必须对「Windows 叫 node.exe、其它平台叫 node」达成一致。
 *
 * ## 为什么这道门必须有（v0.2.3~v0.2.5 Windows 构建真实踩坑）
 *
 * 2026-11-18 之前，Windows 构建一直失败，日志报
 *   `resource path 'runtime\bin\node' doesn't exist`
 * 当时被误判为「OCR 的 ONNX Runtime 预编译库不支持 Windows」，于是把 Windows
 * 构建腿整个砍掉、只发 macOS-ARM。但真实根因与 ONNX 无关：
 *
 *   - Rust `node_exe_name()`（cfg(windows)）找的是 `node.exe`
 *   - pi.js `bundledNode()`（win32）找的是 `node.exe`
 *   - 但 `prepare-runtime.sh` 写死拷成无扩展名的 `node`
 *   - `tauri.conf.json` 也写死 `runtime/bin/node`
 *
 * Windows 上 node 真实文件就是 `node.exe`，无扩展名的 `node` 在 Tauri build.rs
 * 校验 resources 时不存在 ⇒ 打包失败。macOS 上 node 本就无扩展名，所以一直没暴露。
 *
 * 这类不一致是**静默的跨平台漂移**：在主力机型（macOS）上全绿，只在次要平台炸。
 * 所以必须把四处的约定从源码抽出来逐字比对，改任何一处而漏改其余就立刻红。
 *
 * ## ⚠️ 推翻旧文（2026-11-23，commit 2fadf23）
 *
 * 「接入 cap-agent 原生 Agent 层，去掉捆绑的 Node 运行时（-108MB）」之后，
 * `tauri.conf.json` 的 `bundle.resources` **删掉了 `runtime/bin/*`** —— 捆绑 node 不再进包，
 * 缺 node 时回退系统 node。本文件原先的第 2 条断言（「resources 必须用 runtime/bin/* glob」）
 * 与新契约**正好相反**，而 main 上没人跟着改，于是 `npm test` 从 2fadf23 起一直是红的。
 *
 * 现在第 2 条改为断言「**不得再打包 node**」，其余三条（脚本 / Rust / pi.js 的文件名口径）
 * 仍然有效 —— 它们描述的是回退到系统 node 时仍要走的那条路径。
 *
 * 变异对照：把 prepare-runtime.sh 的 `node.exe` 改成 `node` ⇒ 第 1 条立刻红；
 * 把 tauri.conf 的 resources 改回 `runtime/bin/*` ⇒ 第 2 条立刻红。
 *
 * 另记（不在本测试范围，未改）：`scripts/prepare-runtime.sh` 仍会拷一份 ~110M 的 node 到
 * `src-tauri/runtime/bin/`，`.github/workflows/build.yml` 也仍在跑它，但既然 resources 已不打包，
 * 这份拷贝在 CI 里是纯浪费。要清理需连带评估 release 链路，本轮只记账不动。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(`${ROOT}${p}`, "utf-8");

describe("捆绑 node 命名：四处契约一致", () => {
  const script = read("scripts/prepare-runtime.sh");
  const conf = JSON.parse(read("src-tauri/tauri.conf.json")) as {
    bundle: { resources: Record<string, string> };
  };
  const rust = read("src-tauri/src/worker_app/agent_proxy.rs");
  const pi = read("src-tauri/agent-proxy-dist/wrappers/pi.js");

  it("prepare-runtime.sh 在 Windows 分支产出 node.exe、其它平台产出 node", () => {
    // case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) NODE_FILENAME="node.exe" ;; *) NODE_FILENAME="node" ;;
    const winBranch = /MINGW\*\|MSYS\*\|CYGWIN\*\)\s*NODE_FILENAME="node\.exe"/.test(script);
    const unixBranch = /\)\s*NODE_FILENAME="node"/.test(script);
    expect(winBranch, "Windows 分支应设 NODE_FILENAME=node.exe").toBe(true);
    expect(unixBranch, "默认分支应设 NODE_FILENAME=node").toBe(true);
    // 拷贝目标必须用变量，不能写死 node（那正是踩过的坑）
    expect(script).toMatch(/cp "\$NODE_BIN" "\$RT\/bin\/\$NODE_FILENAME"/);
  });

  it("tauri.conf 不再打包捆绑 node（2fadf23 起改用 cap-agent 原生层 / 系统 node）", () => {
    const resources = conf.bundle.resources;
    const keys = Object.keys(resources);
    // 捆绑 node 已下线：resources 里不能再出现 runtime/bin 的任何条目，
    // 否则会把 ~110M 的死重量重新塞回安装包。
    expect(keys, "捆绑 node 已下线，resources 不能再有 runtime/bin/*").not.toContain(
      "runtime/bin/*"
    );
    expect(keys, "也不能残留写死的单文件条目").not.toContain("runtime/bin/node");
    expect(keys, "也不能残留写死的 Windows 单文件条目").not.toContain("runtime/bin/node.exe");
    // 另外两块运行时资源不能被误删
    expect(resources["runtime/lib/pi"]).toBe("runtime/lib/pi");
    expect(resources["runtime/agent-proxy/dist"]).toBe("runtime/agent-proxy/dist");
  });

  it("Rust node_exe_name() 在 cfg(windows) 返回 node.exe、否则 node", () => {
    // #[cfg(windows)] fn node_exe_name() -> &'static str { "node.exe" }
    // #[cfg(not(windows))] fn node_exe_name() -> &'static str { "node" }
    expect(rust).toMatch(
      /#\[cfg\(windows\)\]\s*fn node_exe_name\(\)\s*->\s*&'static str\s*\{\s*"node\.exe"\s*\}/
    );
    expect(rust).toMatch(
      /#\[cfg\(not\(windows\)\)\]\s*fn node_exe_name\(\)\s*->\s*&'static str\s*\{\s*"node"\s*\}/
    );
  });

  it("pi.js bundledNode() 在 win32 用 node.exe、否则 node", () => {
    // process.platform === "win32" ? path.join(runtime, "bin", "node.exe") : path.join(runtime, "bin", "node")
    expect(pi).toMatch(/process\.platform\s*===\s*"win32"/);
    expect(pi).toMatch(/path\.join\(runtime,\s*"bin",\s*"node\.exe"\)/);
    expect(pi).toMatch(/path\.join\(runtime,\s*"bin",\s*"node"\)/);
  });
});
