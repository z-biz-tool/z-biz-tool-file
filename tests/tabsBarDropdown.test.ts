// @vitest-environment jsdom
/**
 * 顶栏标签收进下拉（2026-12-28 用户要求"做成下拉的"）：
 * 标题栏只露当前标签的触发按钮，点开后列出全部标签，可切换、可关闭。
 */
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TabsBar from "../src/components/TabsBar";
import { useFileStore } from "../src/stores/fileStore";

vi.mock("../src/utils/homeDir", () => ({
  shortenHome: (p: string) => p,
  homeDirSync: () => "/root",
  resolveHomeDir: async () => "/root",
}));

beforeEach(() => {
  localStorage.clear();
  useFileStore.setState({
    tabs: [
      { id: "t1", path: "/root/a", kind: "directory" },
      { id: "t2", path: "/root/b", kind: "directory" },
    ],
    activeTabId: "t1",
    currentPath: "/root/a",
  });
});
afterEach(() => cleanup());

async function openMenu(onSwitchTo = vi.fn()) {
  render(createElement(TabsBar, { onOpenNewTab: vi.fn(), onSwitchTo }));
  const trigger = screen.getByRole("button", { name: /切换标签页/ });
  await act(async () => {
    fireEvent.click(trigger);
  });
  return { onSwitchTo, trigger };
}

describe("TabsBar 标签下拉", () => {
  it("触发器显示当前标签，点开列出全部标签", async () => {
    const { trigger } = await openMenu();
    expect(trigger.textContent).toContain("/root/a");
    expect(screen.getByText("/root/b")).toBeTruthy();
  });

  it("点另一条标签切换并触发目录切换", async () => {
    const { onSwitchTo } = await openMenu();
    await act(async () => {
      fireEvent.click(screen.getByText("/root/b"));
    });
    expect(useFileStore.getState().activeTabId).toBe("t2");
    expect(onSwitchTo).toHaveBeenCalledWith("/root/b");
  });

  it("点关闭按钮关掉该标签且不切换", async () => {
    const { onSwitchTo } = await openMenu();
    const close = screen.getByLabelText("关闭 tab /root/b");
    await act(async () => {
      fireEvent.click(close);
    });
    expect(useFileStore.getState().tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(onSwitchTo).not.toHaveBeenCalled();
  });
});
