/**
 * 把后端/运行时抛出来的东西变成**能给人看的一句话**。
 *
 * ## 为什么需要它
 *
 * Tauri v2 的 `invoke` 拒绝值就是 Rust 侧 `Err` 的序列化结果：
 * `Result<T, String>` 给字符串，结构化错误给对象。全仓过去大量写
 * `message.error("X失败: " + err)`，于是对象一律变成 `[object Object]`，
 * 用户看到的是一句废话；`err` 为 null/undefined 时还会变成字面量 "undefined"。
 *
 * 契约第六条要求「面向用户的错误必须翻译成『发生了什么 + 我能做什么』」——
 * 这里只解决「不甩 [object Object] / 不甩 undefined」这一半，
 * 「我能做什么」得由调用方按场景补（`describeArchiveError` 就是个好例子：
 * 把「要密码」翻成「打开归档浏览器」这个下一步）。
 *
 * 用法：`message.error(\`删除「${name}」失败：${errorText(err)}\`)`
 */
export function errorText(err: unknown): string {
  if (err === null || err === undefined) return "未知错误";
  if (typeof err === "string") return err.trim() || "未知错误";
  if (err instanceof Error) return err.message.trim() || err.name || "未知错误";
  if (typeof err === "object") {
    const o = err as Record<string, unknown>;
    // Tauri 的结构化错误常见字段名，按可靠性排序
    for (const key of ["message", "error", "detail", "reason", "description"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim()) return v;
    }
    try {
      const json = JSON.stringify(err);
      // 别把 "{}" 这种空对象也当成有效信息
      if (json && json !== "{}" && json !== "null") return json;
    } catch {
      // 循环引用等：落到下面的兜底
    }
    return "未知错误";
  }
  return String(err);
}
