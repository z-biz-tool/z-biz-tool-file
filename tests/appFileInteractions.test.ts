// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { App as AntdApp } from "antd";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../src/App";
import { useFileStore, type FileEntry } from "../src/stores/fileStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("z-biz-tool-shared/protocol", () => ({ startDeepLinkReceiver: () => () => {}, ZBIZ_TAKE_PENDING: "pending" }));
vi.mock("../src/utils/homeDir", () => ({ resolveHomeDir: async () => "/root", homeDirSync: () => "/root" }));
vi.mock("../src/_shared/version", () => ({ APP_VERSION: "test", BUILD_TIME: "test", GIT_HASH: "test" }));
vi.mock("../src/_shared/AppShell", () => ({ AppShell: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/_shared/Omnibar", () => ({ default: (props: { onNavigate: (p: string) => void; onBack: () => void; onForward: () => void }) => createElement("nav", {},
  ...["/root", "/a", "/b"].map((path) => createElement("button", { key: path, onClick: () => props.onNavigate(path) }, `navigate ${path}`)),
  createElement("button", { onClick: props.onBack }, "back"),
  createElement("button", { onClick: props.onForward }, "forward")) }));
vi.mock("../src/components/UpdateCenter", () => ({ UpdateCenterProvider: ({ children }: { children: ReactNode }) => children, UpdateLauncher: () => null, UpdateTopButton: () => null }));
vi.mock("../src/components/PreviewPane", () => ({ default: () => null }));
vi.mock("../src/components/FileContentPreview", () => ({ default: () => null }));
vi.mock("../src/components/Bookmarks", () => ({ default: () => null }));
vi.mock("../src/components/DualPanelView", () => ({ default: () => null }));
vi.mock("../src/components/BuiltInTerminal", () => ({ default: () => null }));
vi.mock("../src/components/DropStack", () => ({ default: () => null }));
vi.mock("../src/components/WorkspaceManager", () => ({ default: () => null }));
vi.mock("../src/components/TabsBar", () => ({ default: (props: { trailing?: ReactNode }) => createElement("div", {}, props.trailing ?? null) }));
vi.mock("../src/components/GitStatus", () => ({ default: () => null }));
vi.mock("../src/components/FileTagsPanel", () => ({ default: () => null }));
vi.mock("../src/components/ArchiveJobPanel", () => ({ default: () => null }));
vi.mock("../src/components/TransferQueue", () => ({ default: () => null }));
vi.mock("../src/components/AccountDock", () => ({ default: () => null }));
vi.mock("../src/components/SidebarPanel", () => ({ default: () => null }));
vi.mock("../src/components/DragDropMove", () => ({ DragDropTarget: ({ children }: { children: ReactNode }) => children }));

vi.setConfig({ testTimeout: 20000 });
const ipc = vi.mocked(invoke);
const file = (path: string, is_dir = false): FileEntry => ({ path, name: path.split("/").pop()!, is_dir, size: 1, modified: 0 });
const entries = [file("/root/first.txt"), file("/root/second.txt"), file("/root/folder", true)];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let pending: Record<string, ReturnType<typeof deferred<FileEntry[]>>[]>;
const message = { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() };
const modal = { confirm: vi.fn() };
const appContext = { message, modal, notification: {} } as unknown as ReturnType<typeof AntdApp.useApp>;
const listCalls = (path: string) => ipc.mock.calls.filter(([cmd, args]) => cmd.startsWith("list_directory") && (args as { path: string }).path === path);
const region = () => within(screen.getByRole("region", { name: "文件列表" }));
const clickFile = (name: string, options = {}) => fireEvent.click(region().getByText(name), options);
const key = (key: string, options = {}) => fireEvent.keyDown(window, { key, ...options });
async function flush() { await act(async () => {}); }
async function mount(mode: "grid" | "list" | "table" | "column" = "grid") {
  useFileStore.setState({ viewMode: mode });
  const view = render(createElement(App));
  await screen.findByText("first.txt", {}, { timeout: 10000 });
  await flush();
  return view;
}
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("z-tool-preview-visible", "0");
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useFileStore.setState({ currentPath: "", fileList: [], selectedFile: null, clipboard: [], tabs: [], activeTabId: null, showHidden: false, indexEpoch: 0 });
  vi.spyOn(AntdApp, "useApp").mockReturnValue(appContext);
  message.error.mockClear(); message.success.mockClear(); modal.confirm.mockClear();
  pending = {};
  ipc.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd.startsWith("list_directory")) {
      const path = (args as { path: string }).path;
      const request = pending[path]?.shift();
      return request ? request.promise : path === "/root" ? entries : [];
    }
    if (cmd === "get_ai_config_status") return { configured: false };
    if (cmd === "indexer_sync_dir") return { dropped: 0, refreshed: 0, unchanged: 0 };
    if (cmd === "get_all_tags") return {};
    return [];
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("目录请求生命周期", () => {
  it.each(["success", "failure"])("导航一次只请求一次；旧目录乱序 %s 不覆盖新目录或 toast", async (outcome) => {
    await mount();
    expect(listCalls("/root")).toHaveLength(1);
    const old = deferred<FileEntry[]>();
    const latest = deferred<FileEntry[]>();
    pending["/a"] = [old]; pending["/b"] = [latest];
    fireEvent.click(screen.getByText("navigate /a"));
    fireEvent.click(screen.getByText("navigate /b"));
    await act(async () => { latest.resolve([file("/b/new.txt")]); });
    clickFile("new.txt");
    await act(async () => {
      if (outcome === "success") old.resolve([file("/a/old.txt")]);
      else old.reject("old directory denied");
    });
    expect(listCalls("/a")).toHaveLength(1); expect(listCalls("/b")).toHaveLength(1);
    expect(useFileStore.getState().fileList).toEqual([file("/b/new.txt")]);
    expect(useFileStore.getState().selectedFile?.path).toBe("/b/new.txt");
    expect(region().queryByRole("alert")).toBeNull();
    expect(message.error).not.toHaveBeenCalled();
    expect(ipc.mock.calls.filter(([cmd, args]) => cmd === "indexer_sync_dir" && (args as { dir: string }).dir === "/a")).toHaveLength(0);
  });

  it("旧失败不能结束新目录的 loading；隐藏设置也使旧请求失效", async () => {
    await mount("table");
    const old = deferred<FileEntry[]>(); const latest = deferred<FileEntry[]>();
    pending["/a"] = [old]; pending["/b"] = [latest];
    fireEvent.click(screen.getByText("navigate /a"));
    fireEvent.click(screen.getByText("navigate /b"));
    await act(async () => { old.reject("late denied"); });
    expect(screen.getByRole("region", { name: "文件列表" }).querySelector(".ant-skeleton")).toBeTruthy();
    expect(region().queryByRole("alert")).toBeNull();
    expect(message.error).not.toHaveBeenCalled();
    act(() => useFileStore.getState().setShowHidden(true));
    await flush();
    await act(async () => { latest.resolve([file("/b/stale.txt")]); });
    expect(useFileStore.getState().fileList).toEqual([]);
    expect(ipc).toHaveBeenCalledWith("list_directory_with_hidden", { path: "/b", showHidden: true });
  });

  it("标签先更新 store 再导航同一路径也只加载一次", async () => {
    await mount();
    act(() => {
      useFileStore.getState().setCurrentPath("/a");
      fireEvent.click(screen.getByText("navigate /a"));
    });
    await flush();
    expect(listCalls("/a")).toHaveLength(1);
  });

  it("同路径刷新乱序和错误重试仍以最新请求为准", async () => {
    await mount();
    const old = deferred<FileEntry[]>(); const latest = deferred<FileEntry[]>();
    pending["/root"] = [old, latest];
    key("r", { metaKey: true });
    key("r", { metaKey: true });
    await act(async () => { latest.reject("current denied"); });
    expect(region().getByRole("alert").textContent).toContain("current denied");
    await act(async () => { old.resolve([file("/root/stale.txt")]); });
    expect(region().getByRole("alert").textContent).toContain("current denied");
    fireEvent.click(region().getByRole("button", { name: /重\s*试/ }));
    await flush();
    expect(region().queryByRole("alert")).toBeNull();
    expect(region().getByText("first.txt")).toBeTruthy();
    expect(listCalls("/root")).toHaveLength(4);
  });

  it("前进后退不重复请求，同目录导航可刷新；路径切换清空选择", async () => {
    await mount();
    clickFile("first.txt");
    fireEvent.click(screen.getByText("navigate /a")); await flush();
    expect(useFileStore.getState().selectedFile).toBeNull();
    fireEvent.click(screen.getByText("back")); await flush();
    fireEvent.click(screen.getByText("forward")); await flush();
    fireEvent.click(screen.getByText("navigate /a")); await flush();
    expect(listCalls("/root")).toHaveLength(2);
    expect(listCalls("/a")).toHaveLength(3);
  });

  it("store 改路径在 effect 前同步失效，即使同一帧返回原路径", async () => {
    await mount();
    const old = deferred<FileEntry[]>(); pending["/root"] = [old];
    key("r", { metaKey: true });
    await act(async () => {
      useFileStore.getState().setCurrentPath("/a");
      useFileStore.getState().setCurrentPath("/root");
      old.reject("invalidated before render");
    });
    expect(message.error).not.toHaveBeenCalled();
    expect(region().getByText("first.txt")).toBeTruthy();
    expect(listCalls("/root")).toHaveLength(3);
  });

  it.each(["success", "failure"])("卸载后 %s 不写回 store 或提示", async (outcome) => {
    const view = await mount();
    const old = deferred<FileEntry[]>(); pending["/root"] = [old];
    key("r", { metaKey: true });
    view.unmount();
    const list = useFileStore.getState().fileList;
    await act(async () => {
      if (outcome === "success") old.resolve([file("/root/late.txt")]);
      else old.reject("unmounted failure");
    });
    expect(useFileStore.getState().fileList).toBe(list);
    expect(message.error).not.toHaveBeenCalled();
  });
});

describe("各视图实际操作对象", () => {
  it.each(["grid", "list", "table"] as const)("%s 文件→目录的复制、删除和 Enter 都针对目录", async (mode) => {
    await mount(mode);
    clickFile("first.txt"); clickFile("folder");
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard.map((f) => f.path)).toEqual(["/root/folder"]);
    key("Delete");
    expect(modal.confirm).toHaveBeenCalledOnce();
    await act(async () => { await modal.confirm.mock.calls[0][0].onOk(); });
    expect(ipc).toHaveBeenCalledWith("delete_to_trash", { path: "/root/folder" });
    clickFile("first.txt"); clickFile("folder");
    key("Enter"); await flush();
    expect(useFileStore.getState().currentPath).toBe("/root/folder");
    expect(ipc.mock.calls.some(([cmd]) => cmd === "open_with_default_app")).toBe(false);
  });

  it.each(["grid", "list", "table"] as const)("%s 右键未选项同步选择，右键多选成员不收缩选择", async (mode) => {
    await mount(mode);
    clickFile("first.txt");
    fireEvent.contextMenu(region().getByText("folder"));
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard.map((f) => f.path)).toEqual(["/root/folder"]);
    key("Escape");
    key("a", { metaKey: true });
    fireEvent.contextMenu(region().getByText("first.txt"));
    expect(useFileStore.getState().selectedFile?.path).toBe("/root/first.txt");
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard).toHaveLength(3);
  });

  it("网格单击和右键的锚点在切回表格后用于 Shift 区间选择", async () => {
    await mount();
    clickFile("first.txt");
    clickFile("folder");
    act(() => useFileStore.getState().setViewMode("table"));
    clickFile("second.txt", { shiftKey: true });
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard.map((f) => f.path)).toEqual(["/root/second.txt", "/root/folder"]);
    act(() => useFileStore.getState().setViewMode("grid"));
    fireEvent.contextMenu(region().getByText("first.txt"));
    act(() => useFileStore.getState().setViewMode("table"));
    clickFile("second.txt", { shiftKey: true });
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard.map((f) => f.path)).toEqual(["/root/first.txt", "/root/second.txt"]);
  });

  it("分栏点目录清空旧选择，祖先列文件也可复制", async () => {
    await mount("column");
    clickFile("first.txt");
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard[0].path).toBe("/root/first.txt");
    clickFile("folder"); await flush();
    expect(useFileStore.getState().selectedFile).toBeNull();
    expect(useFileStore.getState().currentPath).toBe("/root/folder");
    clickFile("second.txt");
    key("c", { metaKey: true });
    expect(useFileStore.getState().clipboard.map((f) => f.path)).toEqual(["/root/second.txt"]);
  });
});
