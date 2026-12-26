import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { runSearch, type Row } from "../src/components/UnifiedSearchModal";

beforeEach(() => {
  invokeMock.mockReset();
});

/** 按命令名配置一次并行检索里各路的返回（没配的命令按真实后端形状给空） */
function mockCommands(map: Record<string, unknown>) {
  const defaults: Record<string, unknown> = {
    indexer_search_files: { results: [] },
    indexer_search_content: { results: [] },
  };
  invokeMock.mockImplementation((cmd: string) => {
    if (cmd in map) {
      const v = map[cmd];
      if (v instanceof Error) return Promise.reject(v);
      return Promise.resolve(v);
    }
    return Promise.resolve(defaults[cmd] ?? []);
  });
}

describe("runSearch（统一搜索的五路并行分组）", () => {
  it("五组按 文件→全文→图书→词库→认知库 的顺序平铺", async () => {
    mockCommands({
      indexer_search_files: {
        results: [{ path: "/a.txt", name: "a.txt", is_dir: false, size: 1, ext: "txt" }],
      },
      indexer_search_content: {
        results: [{ path: "/a.txt", word: "关键词", line_number: 3, snippet: "…关键词…" }],
      },
      library_query: [{ id: "bk1", kind: "book", title: "关键词之书", author: "某人", path: "/b.epub" }],
      glossary_search: [{ id: "t1", term: "关键词", content: "词条解释", tags: [] }],
      kb_base_list: [{ id: "kb1", name: "工作库", material_count: 2 }],
      kb_search: [
        { material_id: "m1", title: "关键文档", category_path: [], snippet: "命中片段", score: 0.9 },
      ],
    });

    const rows = await runSearch("关键词");
    expect(rows.map((r: Row) => r.g)).toEqual(["files", "content", "books", "glossary", "kb"]);
    // 认知库命中要带上库名前缀，多库结果才分得清来源
    expect(rows[4].sub).toContain("【工作库】");
  });

  it("单路挂了只少一组，其余照常返回", async () => {
    mockCommands({
      indexer_search_files: new Error("索引坏了"),
      glossary_search: [{ id: "t1", term: "兜底", content: "词条", tags: [] }],
      kb_base_list: new Error("认知库坏了"),
    });
    const rows = await runSearch("兜底");
    expect(rows.map((r: Row) => r.g)).toEqual(["glossary"]);
  });

  it("每组各自截断，多库认知结果合并后也不超上限", async () => {
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: `/f${i}.txt`,
      name: `f${i}.txt`,
      is_dir: false,
      size: 1,
      ext: "txt",
    }));
    const bases = Array.from({ length: 4 }, (_, i) => ({ id: `kb${i}`, name: `库${i}` }));
    mockCommands({
      indexer_search_files: { results: files },
      kb_base_list: bases,
      kb_search: [
        { material_id: "m", title: "命中", category_path: [], snippet: "片段", score: 1 },
      ],
    });
    const rows = await runSearch("批量");
    const fileRows = rows.filter((r: Row) => r.g === "files");
    const kbRows = rows.filter((r: Row) => r.g === "kb");
    expect(fileRows.length).toBe(12);
    // 4 库 × 每库 1 条，合并后低于总上限，一条不少
    expect(kbRows.length).toBe(4);
    expect(invokeMock).toHaveBeenCalledWith("kb_search", expect.objectContaining({ kbId: "kb0" }));
  });
});
