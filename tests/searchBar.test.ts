// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import SearchBar from "../src/components/SearchBar";
import { searchContent, searchFiles } from "../src/services/indexService";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.setConfig({ testTimeout: 20000 });
const ipc = vi.mocked(invoke);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const contentResult = (name: string) => ({ results: [{ path: `/root/${name}.txt`, snippet: name, line_number: 1, word: name }] });
const filenameResult = (name: string) => ({ results: [{ name, path: `/root/${name}`, is_dir: false, size: 1, modified: 0, ext: "" }] });
const searchInput = () => screen.getByPlaceholderText("全盘搜索文件名或内容...");
async function query(value: string) {
  fireEvent.change(searchInput(), { target: { value } });
  await act(async () => { vi.advanceTimersByTime(500); });
}
async function mount(content = true) {
  const view = render(createElement(SearchBar, { rootPath: "/root" }));
  await act(async () => {});
  if (content) fireEvent.click(screen.getByText("内容"));
  return view;
}
beforeEach(() => {
  vi.useFakeTimers();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  ipc.mockReset().mockImplementation(async (cmd) => {
    if (cmd === "indexer_get_stats") return { stats: { total_files: 0, total_size: 0, version: 0, built_at: 0 } };
    return { results: [] };
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("SearchBar 请求隔离与失败态", () => {
  it("内容 IPC 错误透传；filename 保持原有静默降级契约", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ipc.mockRejectedValue(new Error("offline"));
    await expect(searchContent("word")).rejects.toThrow("offline");
    await expect(searchFiles("word")).resolves.toEqual([]);
  });

  it("显示失败而非无结果，点击重试可以成功", async () => {
    await mount();
    ipc.mockRejectedValueOnce(new Error("content unavailable"));
    await query("hello");
    expect(screen.getByRole("alert").textContent).toContain("content unavailable");
    expect(screen.queryByText("未找到匹配文件")).toBeNull();
    ipc.mockResolvedValueOnce(contentResult("hello"));
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("找到 1 个结果")).toBeTruthy();
  });

  it("filename 索引失败仍调用传统搜索，传统搜索失败可见且可重试", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount(false);
    ipc.mockRejectedValueOnce("index offline").mockRejectedValueOnce("disk denied");
    await query("hello");
    expect(ipc).toHaveBeenCalledWith("full_disk_search", { rootPath: "/root", query: "hello", maxResults: 200 });
    expect(screen.getByRole("alert").textContent).toContain("disk denied");
    ipc.mockRejectedValueOnce("index offline").mockResolvedValueOnce([{ name: "hello", path: "/root/hello", is_dir: false, size: 1 }]);
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    await act(async () => {});
    expect(screen.getByText("找到 1 个结果")).toBeTruthy();
  });

  it.each(["success", "failure"])("清空后迟到的 %s 不恢复结果、错误或 loading", async (outcome) => {
    await mount();
    const pending = deferred<unknown>();
    ipc.mockReturnValueOnce(pending.promise);
    await query("old");
    fireEvent.change(searchInput(), { target: { value: "" } });
    await act(async () => {
      if (outcome === "success") pending.resolve(contentResult("old"));
      else pending.reject("old failure");
    });
    expect(screen.queryByText(/找到 .* 个结果/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("搜索中...")).toBeNull();
    expect(screen.queryByText("未找到匹配文件")).toBeNull();
  });

  it.each(["success", "failure"])("换关键词乱序 %s 不覆盖新结果", async (outcome) => {
    await mount();
    const old = deferred<unknown>();
    ipc.mockReturnValueOnce(old.promise);
    await query("old");
    ipc.mockResolvedValueOnce(contentResult("new"));
    await query("new");
    await act(async () => {
      if (outcome === "success") old.resolve(contentResult("old"));
      else old.reject("old failure");
    });
    const item = screen.getByRole("button", { name: /打开 new\.txt/ });
    expect(item.textContent).toContain("new.txt");
    expect(screen.queryByText(/old\.txt/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("新请求仍在 loading 时旧请求完成不能收掉 loading", async () => {
    await mount();
    const old = deferred<unknown>();
    const latest = deferred<unknown>();
    ipc.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    await query("old");
    await query("new");
    await act(async () => { old.reject("late failure"); });
    expect(screen.getByText("搜索中...")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { latest.resolve(contentResult("new")); });
    expect(screen.queryByText("搜索中...")).toBeNull();
  });

  it("根路径变化的防抖间隙中旧结果无效", async () => {
    const view = await mount(false);
    const old = deferred<unknown>();
    ipc.mockReturnValueOnce(old.promise);
    await query("old");
    view.rerender(createElement(SearchBar, { rootPath: "/other" }));
    await act(async () => { old.resolve(filenameResult("old")); });
    expect(screen.queryByText(/找到 .* 个结果/)).toBeNull();
    ipc.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce([]);
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(ipc).toHaveBeenCalledWith("full_disk_search", { rootPath: "/other", query: "old", maxResults: 200 });
  });

  it("模式切换使旧错误失效；关闭取消防抖和待处理搜索", async () => {
    const view = await mount();
    const old = deferred<unknown>();
    ipc.mockReturnValueOnce(old.promise);
    await query("word");
    fireEvent.click(screen.getByText("文件名"));
    await act(async () => { old.reject("old mode failure"); });
    expect(screen.queryByRole("alert")).toBeNull();
    const calls = ipc.mock.calls.length;
    view.unmount();
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(ipc.mock.calls).toHaveLength(calls);
    const reopened = await mount();
    const closing = deferred<unknown>();
    ipc.mockReturnValueOnce(closing.promise);
    await query("closing");
    reopened.unmount();
    await mount();
    await act(async () => { closing.reject("closed failure"); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("搜索中...")).toBeNull();
  });
});
