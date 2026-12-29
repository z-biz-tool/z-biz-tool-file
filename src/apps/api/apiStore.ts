/**
 * API 调试板块的状态仓。
 *
 * 持久化走 localStorage（collections/environments/history/tabs）——与 Postman
 * 同款「打开就还原上次的工作现场」。令牌等敏感值只落本机 localStorage，
 * 与 Postman Desktop 的做法一致；后续要更严可以换成加密存储（aigen 同款）。
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

import {
  defaultRequest,
  exportPostmanCollection,
  importPostmanCollection,
  interpolateRequest,
  uid,
  type ApiCollection,
  type ApiEnvironment,
  type ApiHistoryEntry,
  type ApiKV,
  type ApiRequestDef,
  type ApiResponse,
  type DynVars,
} from "./model";

export interface ApiTab {
  id: string;
  name: string;
  request: ApiRequestDef;
  response: ApiResponse | null;
  sending: boolean;
  error: string | null;
  /** 来源集合条目：保存时原位更新；null = 未保存草稿 */
  origin: { collectionId: string; folderId: string | null; itemId: string } | null;
}

interface ApiStore {  collections: ApiCollection[];
  environments: ApiEnvironment[];
  globals: ApiKV[];
  activeEnvId: string;
  history: ApiHistoryEntry[];
  tabs: ApiTab[];
  activeTabId: string;
  responseView: "pretty" | "raw";

  newTab: () => void;
  openTabFromRequest: (name: string, request: ApiRequestDef, origin: ApiTab["origin"]) => void;
  closeTab: (id: string) => void;
  setActiveTab: (id: string) => void;
  patchTabRequest: (id: string, patch: Partial<ApiRequestDef>) => void;
  renameTab: (id: string, name: string) => void;

  send: (id: string) => Promise<void>;
  saveResponseToFile: (id: string) => Promise<void>;

  saveTabToCollection: (
    id: string,
    collectionId: string,
    folderId: string | null,
    name: string,
  ) => void;
  addCollection: (name: string) => void;
  renameCollection: (id: string, name: string) => void;
  deleteCollection: (id: string) => void;
  addFolder: (collectionId: string, name: string) => void;
  addRequestItem: (collectionId: string, folderId: string | null, name: string) => void;
  renameFolder: (collectionId: string, folderId: string, name: string) => void;
  deleteFolder: (collectionId: string, folderId: string) => void;
  renameItem: (collectionId: string, folderId: string | null, itemId: string, name: string) => void;
  deleteItem: (collectionId: string, folderId: string | null, itemId: string) => void;
  duplicateItem: (collectionId: string, folderId: string | null, itemId: string) => void;

  addEnvironment: (name: string) => void;
  deleteEnvironment: (id: string) => void;
  patchEnvironment: (id: string, values: ApiKV[]) => void;
  setActiveEnv: (id: string) => void;
  patchGlobals: (values: ApiKV[]) => void;

  clearHistory: () => void;

  importPostman: (text: string) => void;
  exportCollectionToFile: (collectionId: string) => Promise<void>;
  dynVars: () => DynVars;
}

const HISTORY_CAP = 100;

export const useApiStore = create<ApiStore>()(
  persist(
    (set, get) => ({
      collections: [],
      environments: [],
      globals: [],
      activeEnvId: "",
      history: [],
      tabs: [],
      activeTabId: "",
      responseView: "pretty",

      newTab: () => {
        const tab: ApiTab = {
          id: uid(),
          name: "未命名",
          request: defaultRequest(),
          response: null,
          sending: false,
          error: null,
          origin: null,
        };
        set((s) => ({ tabs: [...s.tabs, tab], activeTabId: tab.id }));
      },

      openTabFromRequest: (name, request, origin) => {
        const s = get();
        // 同一条集合请求复用已开的 tab
        const existing = s.tabs.find(
          (t) => t.origin && t.origin.itemId === origin?.itemId,
        );
        if (existing) {
          set({ activeTabId: existing.id });
          return;
        }
        const tab: ApiTab = {
          id: uid(),
          name,
          request: structuredClone(request),
          response: null,
          sending: false,
          error: null,
          origin,
        };
        set((st) => ({ tabs: [...st.tabs, tab], activeTabId: tab.id }));
      },

      closeTab: (id) => {
        set((s) => {
          const tabs = s.tabs.filter((t) => t.id !== id);
          const activeTabId =
            s.activeTabId === id ? (tabs[tabs.length - 1]?.id ?? "") : s.activeTabId;
          return { tabs, activeTabId };
        });
      },

      setActiveTab: (id) => set({ activeTabId: id }),

      patchTabRequest: (id, patch) =>
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === id ? { ...t, request: { ...t.request, ...patch } } : t,
          ),
        })),

      renameTab: (id, name) =>
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, name } : t)) })),

      dynVars: () => {
        const s = get();
        return {
          globals: s.globals,
          environment: s.environments.find((e) => e.id === s.activeEnvId) ?? null,
        };
      },

      send: async (id) => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return;
        const spec = interpolateRequest(tab.request, get().dynVars());
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === id ? { ...t, sending: true, error: null } : t)),
        }));
        try {
          const resp = await invoke<ApiResponse>("api_request_send", { spec });
          set((s) => ({
            tabs: s.tabs.map((t) =>
              t.id === id ? { ...t, sending: false, response: resp, error: null } : t,
            ),
            history: [
              {
                id: uid(),
                at: Date.now(),
                method: tab.request.method,
                url: spec.url,
                status: resp.status,
                timeMs: resp.timeMs,
                request: tab.request,
              },
              ...s.history,
            ].slice(0, HISTORY_CAP),
          }));
        } catch (err) {
          set((s) => ({
            tabs: s.tabs.map((t) =>
              t.id === id ? { ...t, sending: false, error: String(err) } : t,
            ),
          }));
        }
      },

      saveResponseToFile: async (id) => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab?.response) return;
        const dest = await save({
          title: "保存响应体",
          defaultPath: "response.bin",
        });
        if (!dest) return;
        await invoke("api_response_save", { path: dest, bodyBase64: tab.response.bodyBase64 });
      },

      saveTabToCollection: (id, collectionId, folderId, name) => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return;
        const request = structuredClone(tab.request);
        let itemId = tab.origin?.itemId ?? null;
        let collections = get().collections;
        const upsert = (pool: { id: string; name: string; request: ApiRequestDef }[]) => {
          if (itemId) {
            return pool.map((it) => (it.id === itemId ? { ...it, name, request } : it));
          }
          const created = { id: uid(), name, request };
          itemId = created.id;
          return [...pool, created];
        };
        collections = collections.map((c) => {
          if (c.id !== collectionId) return c;
          if (folderId) {
            return {
              ...c,
              folders: c.folders.map((f) => (f.id === folderId ? { ...f, items: upsert(f.items) } : f)),
            };
          }
          return { ...c, items: upsert(c.items) };
        });
        set((s) => ({
          collections,
          tabs: s.tabs.map((t) =>
            t.id === id
              ? { ...t, name, origin: { collectionId, folderId, itemId: itemId! } }
              : t,
          ),
        }));
      },

      addCollection: (name) =>
        set((s) => ({
          collections: [...s.collections, { id: uid(), name, folders: [], items: [] }],
        })),

      renameCollection: (id, name) =>
        set((s) => ({
          collections: s.collections.map((c) => (c.id === id ? { ...c, name } : c)),
        })),

      deleteCollection: (id) =>
        set((s) => ({ collections: s.collections.filter((c) => c.id !== id) })),

      addFolder: (collectionId, name) =>
        set((s) => ({
          collections: s.collections.map((c) =>
            c.id === collectionId
              ? { ...c, folders: [...c.folders, { id: uid(), name, items: [] }] }
              : c,
          ),
        })),

      /** 集合（或文件夹）里新建一条空白请求，并直接开成工作 tab */
      addRequestItem: (collectionId, folderId, name) => {
        const request = defaultRequest();
        const itemId = uid();
        const tabId = uid();
        set((s) => ({
          collections: s.collections.map((c) => {
            if (c.id !== collectionId) return c;
            if (folderId) {
              return {
                ...c,
                folders: c.folders.map((f) =>
                  f.id === folderId ? { ...f, items: [...f.items, { id: itemId, name, request }] } : f,
                ),
              };
            }
            return { ...c, items: [...c.items, { id: itemId, name, request }] };
          }),
          tabs: [
            ...s.tabs,
            {
              id: tabId,
              name,
              request: structuredClone(request),
              response: null,
              sending: false,
              error: null,
              origin: { collectionId, folderId, itemId },
            },
          ],
          activeTabId: tabId,
        }));
      },

      renameFolder: (collectionId, folderId, name) =>
        set((s) => ({
          collections: s.collections.map((c) =>
            c.id === collectionId
              ? {
                  ...c,
                  folders: c.folders.map((f) => (f.id === folderId ? { ...f, name } : f)),
                }
              : c,
          ),
        })),

      deleteFolder: (collectionId, folderId) =>
        set((s) => ({
          collections: s.collections.map((c) =>
            c.id === collectionId
              ? { ...c, folders: c.folders.filter((f) => f.id !== folderId) }
              : c,
          ),
        })),

      renameItem: (collectionId, folderId, itemId, name) =>
        set((s) => ({
          collections: s.collections.map((c) => {
            if (c.id !== collectionId) return c;
            if (folderId) {
              return {
                ...c,
                folders: c.folders.map((f) =>
                  f.id === folderId
                    ? {
                        ...f,
                        items: f.items.map((it) => (it.id === itemId ? { ...it, name } : it)),
                      }
                    : f,
                ),
              };
            }
            return {
              ...c,
              items: c.items.map((it) => (it.id === itemId ? { ...it, name } : it)),
            };
          }),
        })),

      deleteItem: (collectionId, folderId, itemId) =>
        set((s) => {
          // 已打开的同源 tab 一并关掉
          const tabs = s.tabs.filter(
            (t) => !(t.origin && t.origin.itemId === itemId),
          );
          return {
            tabs,
            activeTabId: tabs.some((t) => t.id === s.activeTabId)
              ? s.activeTabId
              : (tabs[tabs.length - 1]?.id ?? ""),
            collections: s.collections.map((c) => {
              if (c.id !== collectionId) return c;
              if (folderId) {
                return {
                  ...c,
                  folders: c.folders.map((f) =>
                    f.id === folderId
                      ? { ...f, items: f.items.filter((it) => it.id !== itemId) }
                      : f,
                  ),
                };
              }
              return { ...c, items: c.items.filter((it) => it.id !== itemId) };
            }),
          };
        }),

      duplicateItem: (collectionId, folderId, itemId) =>
        set((s) => ({
          collections: s.collections.map((c) => {
            if (c.id !== collectionId) return c;
            const dup = <T extends { id: string; name: string }>(it: T): T =>
              ({ ...it, id: uid(), name: `${it.name} 副本` }) as T;
            if (folderId) {
              return {
                ...c,
                folders: c.folders.map((f) => {
                  if (f.id !== folderId) return f;
                  const idx = f.items.findIndex((it) => it.id === itemId);
                  if (idx === -1) return f;
                  const copy = dup(f.items[idx]);
                  const items = [...f.items];
                  items.splice(idx + 1, 0, copy);
                  return { ...f, items };
                }),
              };
            }
            const idx = c.items.findIndex((it) => it.id === itemId);
            if (idx === -1) return c;
            const copy = dup(c.items[idx]);
            const items = [...c.items];
            items.splice(idx + 1, 0, copy);
            return { ...c, items };
          }),
        })),

      addEnvironment: (name) => {
        const env: ApiEnvironment = { id: uid(), name, values: [] };
        set((s) => ({
          environments: [...s.environments, env],
          activeEnvId: s.activeEnvId || env.id,
        }));
      },

      deleteEnvironment: (id) =>
        set((s) => ({
          environments: s.environments.filter((e) => e.id !== id),
          activeEnvId: s.activeEnvId === id ? "" : s.activeEnvId,
        })),

      patchEnvironment: (id, values) =>
        set((s) => ({
          environments: s.environments.map((e) => (e.id === id ? { ...e, values } : e)),
        })),

      setActiveEnv: (id) => set({ activeEnvId: id }),

      patchGlobals: (values) => set({ globals: values }),

      clearHistory: () => set({ history: [] }),

      importPostman: (text) => {
        const collection = importPostmanCollection(text);
        set((s) => ({ collections: [...s.collections, collection] }));
      },

      exportCollectionToFile: async (collectionId) => {
        const c = get().collections.find((x) => x.id === collectionId);
        if (!c) return;
        const dest = await save({
          title: "导出 Postman 集合",
          defaultPath: `${c.name}.postman_collection.json`,
        });
        if (!dest) return;
        const { writeTextFile } = await import("@tauri-apps/plugin-fs");
        await writeTextFile(dest, exportPostmanCollection(c));
      },
    }),
    {
      name: "zbt-api-store-v1",
      partialize: (s) => ({
        collections: s.collections,
        environments: s.environments,
        globals: s.globals,
        activeEnvId: s.activeEnvId,
        history: s.history,
        tabs: s.tabs.map((t) => ({ ...t, sending: false })),
        activeTabId: s.activeTabId,
      }),
    },
  ),
);
