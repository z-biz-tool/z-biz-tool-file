/**
 * API 调试板块的数据模型。
 *
 * 三条主线：
 * 1. 请求/响应类型 —— 与 src-tauri/src/api_http.rs 的 serde 结构一一对应（camelCase）；
 * 2. {{变量}} 插值 —— 环境 + 全局 + 动态变量（$timestamp/$randomInt/$uuid），
 *    在发送前统一替换，URL / 头 / 体 / 认证全覆盖；
 * 3. Postman v2.1 集合的导入导出 —— 字段映射是对 Postman Schema 的双向翻译。
 */

export interface ApiKV {
  key: string;
  value: string;
  enabled: boolean;
}

export interface ApiFormField {
  key: string;
  value: string;
  isFile: boolean;
  enabled: boolean;
}

export type ApiBody =
  | { kind: "none" }
  | { kind: "raw"; mime: string; content: string }
  | { kind: "formdata"; fields: ApiFormField[] }
  | { kind: "urlencoded"; items: ApiKV[] }
  | { kind: "graphql"; query: string; variables: string }
  | { kind: "binary"; path: string };

export type ApiAuth =
  | { kind: "none" }
  | { kind: "bearer"; token: string }
  | { kind: "basic"; username: string; password: string }
  | { kind: "apikey"; header: string; value: string };

export interface ApiRequestDef {
  method: string;
  url: string;
  headers: ApiKV[];
  queryParams: ApiKV[];
  body: ApiBody;
  auth: ApiAuth;
  timeoutMs: number;
  followRedirects: boolean;
  verifyTls: boolean;
}

export interface ApiResponse {
  status: number;
  reason: string;
  headers: [string, string][];
  bodyBase64: string;
  isText: boolean;
  timeMs: number;
  size: number;
  finalUrl: string;
}

export interface ApiRequestItem {
  id: string;
  name: string;
  request: ApiRequestDef;
}

export interface ApiFolder {
  id: string;
  name: string;
  items: ApiRequestItem[];
}

export interface ApiCollection {
  id: string;
  name: string;
  folders: ApiFolder[];
  items: ApiRequestItem[];
}

export interface ApiEnvironment {
  id: string;
  name: string;
  values: ApiKV[];
}

export interface ApiHistoryEntry {
  id: string;
  at: number;
  method: string;
  url: string;
  status: number;
  timeMs: number;
  request: ApiRequestDef;
}

export const METHODS: { value: string; color: string }[] = [
  { value: "GET", color: "#33d17a" },
  { value: "POST", color: "#ff9f1a" },
  { value: "PUT", color: "#2f88ff" },
  { value: "DELETE", color: "#ff4646" },
  { value: "PATCH", color: "#b37feb" },
  { value: "HEAD", color: "#8c8c8c" },
  { value: "OPTIONS", color: "#8c8c8c" },
];

export function methodColor(method: string): string {
  return METHODS.find((m) => m.value === method.toUpperCase())?.color ?? "#8c8c8c";
}

export const RAW_MIMES: { value: string; label: string }[] = [
  { value: "application/json", label: "JSON" },
  { value: "text/plain", label: "Text" },
  { value: "application/xml", label: "XML" },
  { value: "text/html", label: "HTML" },
  { value: "application/javascript", label: "JavaScript" },
];

export function newKv(key = "", value = ""): ApiKV {
  return { key, value, enabled: true };
}

export function defaultRequest(): ApiRequestDef {
  return {
    method: "GET",
    url: "",
    headers: [],
    queryParams: [],
    body: { kind: "none" },
    auth: { kind: "none" },
    timeoutMs: 30000,
    followRedirects: true,
    verifyTls: true,
  };
}

export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

// ───────────────────────── {{变量}} 插值 ─────────────────────────

export interface DynVars {
  globals: ApiKV[];
  environment: ApiEnvironment | null;
}

/** 动态变量：Postman 同名的三件套 */
function dynamicVar(name: string): string | null {
  switch (name) {
    case "$timestamp":
      return String(Math.floor(Date.now() / 1000));
    case "$randomInt":
      return String(Math.floor(Math.random() * 1000));
    case "$uuid":
      return typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    default:
      return null;
  }
}

export function interpolate(text: string, vars: DynVars): string {
  if (!text.includes("{{")) return text;
  const table = new Map<string, string>();
  for (const kv of vars.globals) {
    if (kv.enabled && kv.key) table.set(kv.key, kv.value);
  }
  if (vars.environment) {
    for (const kv of vars.environment.values) {
      if (kv.enabled && kv.key) table.set(kv.key, kv.value);
    }
  }
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (whole, name: string) => {
    const hit = table.get(name);
    if (hit !== undefined) return hit;
    const dyn = dynamicVar(name);
    return dyn ?? whole;
  });
}

/** 发送前把queryParams并进 URL（URL 自带 query 保留在前） */
export function buildFinalUrl(req: ApiRequestDef, vars: DynVars): string {
  let url = interpolate(req.url.trim(), vars);
  const extras = req.queryParams.filter((kv) => kv.enabled && kv.key.trim());
  if (extras.length === 0) return url;
  const sep = url.includes("?") ? (url.endsWith("?") || url.endsWith("&") ? "" : "&") : "?";
  const qs = extras
    .map((kv) => `${interpolate(kv.key, vars)}=${interpolate(kv.value, vars)}`)
    .join("&");
  return `${url}${sep}${qs}`;
}

export function interpolateRequest(req: ApiRequestDef, vars: DynVars): ApiRequestDef {
  return {
    ...req,
    url: buildFinalUrl(req, vars),
    headers: req.headers.map((kv) => ({
      ...kv,
      key: interpolate(kv.key, vars),
      value: interpolate(kv.value, vars),
    })),
    body: (() => {
      const b = req.body;
      switch (b.kind) {
        case "raw":
          return { ...b, content: interpolate(b.content, vars) };
        case "urlencoded":
          return {
            ...b,
            items: b.items.map((kv) => ({
              ...kv,
              key: interpolate(kv.key, vars),
              value: interpolate(kv.value, vars),
            })),
          };
        case "graphql":
          return { ...b, query: interpolate(b.query, vars), variables: interpolate(b.variables, vars) };
        default:
          return b;
      }
    })(),
    auth: (() => {
      const a = req.auth;
      switch (a.kind) {
        case "bearer":
          return { ...a, token: interpolate(a.token, vars) };
        case "basic":
          return { ...a, username: interpolate(a.username, vars), password: interpolate(a.password, vars) };
        case "apikey":
          return { ...a, header: interpolate(a.header, vars), value: interpolate(a.value, vars) };
        default:
          return a;
      }
    })(),
  };
}

// ───────────────────────── cURL 生成 ─────────────────────────

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function toCurl(req: ApiRequestDef, vars: DynVars): string {
  const r = interpolateRequest(req, vars);
  const lines: string[] = [`curl -X ${r.method} ${shellQuote(r.url)}`];
  const headers: ApiKV[] = [...r.headers.filter((kv) => kv.enabled && kv.key.trim())];
  switch (r.auth.kind) {
    case "bearer":
      headers.push({ key: "Authorization", value: `Bearer ${r.auth.token}`, enabled: true });
      break;
    case "apikey":
      headers.push({ key: r.auth.header || "X-API-Key", value: r.auth.value, enabled: true });
      break;
    case "basic": {
      const raw = `${r.auth.username}:${r.auth.password}`;
      const encoded = typeof btoa === "function" ? btoa(unescape(encodeURIComponent(raw))) : raw;
      headers.push({ key: "Authorization", value: `Basic ${encoded}`, enabled: true });
      break;
    }
    default:
      break;
  }
  for (const kv of headers) lines.push(`  -H ${shellQuote(`${kv.key}: ${kv.value}`)}`);
  const b = r.body;
  if (b.kind === "raw" && b.content) lines.push(`  --data-raw ${shellQuote(b.content)}`);
  if (b.kind === "urlencoded") {
    const qs = b.items
      .filter((kv) => kv.enabled && kv.key)
      .map((kv) => `${encodeURIComponent(kv.key)}=${encodeURIComponent(kv.value)}`)
      .join("&");
    if (qs) {
      lines.push(`  -H ${shellQuote("Content-Type: application/x-www-form-urlencoded")}`);
      lines.push(`  --data-raw ${shellQuote(qs)}`);
    }
  }
  if (b.kind === "graphql") {
    const payload = JSON.stringify({
      query: b.query,
      variables: b.variables.trim() ? JSON.parse(b.variables) : null,
    });
    lines.push(`  -H ${shellQuote("Content-Type: application/json")}`);
    lines.push(`  --data-raw ${shellQuote(payload)}`);
  }
  if (b.kind === "binary") lines.push(`  --data-binary @${shellQuote(b.path)}`);
  return lines.join(" \\\n");
}

// ───────────────────────── Postman v2.1 导入导出 ─────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface PostmanNode {
  name?: string;
  item?: PostmanNode[];
  request?: {
    method?: string;
    url?: string | { raw?: string; query?: { key?: string; value?: string; disabled?: boolean }[] };
    header?: { key?: string; value?: string; disabled?: boolean }[];
    body?: {
      mode?: string;
      raw?: string;
      options?: { raw?: { language?: string } };
      urlencoded?: { key?: string; value?: string; disabled?: boolean }[];
      formdata?: { key?: string; value?: string; type?: string; disabled?: boolean; src?: string[] | string }[];
      file?: { src?: string };
      graphql?: { query?: string; variables?: string };
    };
    auth?: { type?: string; bearer?: { token?: string }[]; basic?: { username?: string; password?: string }[]; apikey?: { key?: string; value?: string; in?: string }[] };
  };
}

function langToMime(lang: string | undefined): string {
  switch (lang) {
    case "json":
      return "application/json";
    case "xml":
      return "application/xml";
    case "html":
      return "text/html";
    case "javascript":
      return "application/javascript";
    default:
      return "text/plain";
  }
}

function importRequest(node: PostmanNode): ApiRequestItem {
  const pr = node.request!;
  const urlRaw = typeof pr.url === "string" ? pr.url : pr.url?.raw ?? "";
  const urlQuery =
    typeof pr.url === "object" && pr.url?.query
      ? pr.url.query.map((q) => ({ key: q.key ?? "", value: q.value ?? "", enabled: !q.disabled }))
      : [];
  const headers: ApiKV[] = (pr.header ?? []).map((h) => ({
    key: h.key ?? "",
    value: h.value ?? "",
    enabled: !h.disabled,
  }));
  const b = pr.body;
  let body: ApiBody = { kind: "none" };
  if (b) {
    if (b.mode === "raw") {
      body = {
        kind: "raw",
        mime: langToMime(b.options?.raw?.language),
        content: b.raw ?? "",
      };
    } else if (b.mode === "urlencoded") {
      body = {
        kind: "urlencoded",
        items: (b.urlencoded ?? []).map((kv) => ({
          key: kv.key ?? "",
          value: kv.value ?? "",
          enabled: !kv.disabled,
        })),
      };
    } else if (b.mode === "formdata") {
      body = {
        kind: "formdata",
        fields: (b.formdata ?? []).map((f) => ({
          key: f.key ?? "",
          value: f.type === "file" ? (Array.isArray(f.src) ? f.src[0] ?? "" : f.src ?? "") : f.value ?? "",
          isFile: f.type === "file",
          enabled: !f.disabled,
        })),
      };
    } else if (b.mode === "file") {
      body = { kind: "binary", path: b.file?.src ?? "" };
    } else if (b.mode === "graphql") {
      body = {
        kind: "graphql",
        query: b.graphql?.query ?? "",
        variables:
          typeof b.graphql?.variables === "string"
            ? b.graphql.variables
            : JSON.stringify(b.graphql?.variables ?? {}),
      };
    }
  }
  let auth: ApiAuth = { kind: "none" };
  const pa = pr.auth;
  if (pa?.type === "bearer") {
    auth = { kind: "bearer", token: pa.bearer?.[0]?.token ?? "" };
  } else if (pa?.type === "basic") {
    auth = { kind: "basic", username: pa.basic?.[0]?.username ?? "", password: pa.basic?.[0]?.password ?? "" };
  } else if (pa?.type === "apikey") {
    auth = { kind: "apikey", header: pa.apikey?.[0]?.key ?? "X-API-Key", value: pa.apikey?.[0]?.value ?? "" };
  }
  return {
    id: uid(),
    name: node.name ?? "未命名请求",
    request: {
      method: (pr.method ?? "GET").toUpperCase(),
      url: urlRaw,
      headers,
      queryParams: urlQuery,
      body,
      auth,
      timeoutMs: 30000,
      followRedirects: true,
      verifyTls: true,
    },
  };
}

/**
 * 递归摊平 Postman 的层级树：请求进 items；文件夹建一层目录（本板块的树
 * 只支持一层文件夹），更深的层级把请求全部摊进最近的一层文件夹。
 */
function importWalk(node: PostmanNode, into: ApiFolder | null, collection: ApiCollection): void {
  if (node.request) {
    (into ? into.items : collection.items).push(importRequest(node));
  } else if (node.item) {
    const folder: ApiFolder = { id: uid(), name: node.name ?? "文件夹", items: [] };
    collection.folders.push(folder);
    for (const child of node.item) importWalk(child, folder, collection);
  }
}

/** 解析 Postman collection JSON（v2.x），失败抛出可读错误 */
export function importPostmanCollection(text: string): ApiCollection {
  const root = JSON.parse(text) as { info?: { name?: string }; item?: PostmanNode[] };
  if (!root.item) throw new Error("不是 Postman 集合文件（缺 item 字段）");
  const collection: ApiCollection = {
    id: uid(),
    name: root.info?.name ?? "导入的集合",
    folders: [],
    items: [],
  };
  for (const child of root.item) importWalk(child, null, collection);
  return collection;
}

function exportNode(item: ApiRequestItem): PostmanNode {
  const r = item.request;
  const node: PostmanNode = { name: item.name, request: { method: r.method } };
  const pr = node.request!;
  pr.url = {
    raw: r.url,
    query: r.queryParams.map((kv) => ({ key: kv.key, value: kv.value, disabled: !kv.enabled })),
  };
  pr.header = r.headers.map((kv) => ({ key: kv.key, value: kv.value, disabled: !kv.enabled }));
  const b = r.body;
  if (b.kind === "raw") {
    pr.body = {
      mode: "raw",
      raw: b.content,
      options: {
        raw: {
          language:
            b.mime.includes("json") ? "json" : b.mime.includes("xml") ? "xml" : b.mime.includes("html") ? "html" : b.mime.includes("javascript") ? "javascript" : "text",
        },
      },
    };
  } else if (b.kind === "urlencoded") {
    pr.body = {
      mode: "urlencoded",
      urlencoded: b.items.map((kv) => ({ key: kv.key, value: kv.value, disabled: !kv.enabled })),
    };
  } else if (b.kind === "formdata") {
    pr.body = {
      mode: "formdata",
      formdata: b.fields.map((f) => ({
        key: f.key,
        value: f.isFile ? "" : f.value,
        type: f.isFile ? "file" : "text",
        disabled: !f.enabled,
        src: f.isFile ? f.value : undefined,
      })),
    };
  } else if (b.kind === "binary") {
    pr.body = { mode: "file", file: { src: b.path } };
  } else if (b.kind === "graphql") {
    pr.body = {
      mode: "graphql",
      graphql: {
        query: b.query,
        variables: (() => {
          try {
            return b.variables.trim() ? JSON.parse(b.variables) : {};
          } catch {
            return {};
          }
        })(),
      },
    };
  }
  const a = r.auth;
  if (a.kind === "bearer") pr.auth = { type: "bearer", bearer: [{ token: a.token }] };
  if (a.kind === "basic") pr.auth = { type: "basic", basic: [{ username: a.username, password: a.password }] };
  if (a.kind === "apikey") pr.auth = { type: "apikey", apikey: [{ key: a.header, value: a.value }] };
  return node;
}

export function exportPostmanCollection(collection: ApiCollection): string {
  return JSON.stringify(
    {
      info: {
        name: collection.name,
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
      },
      item: [
        ...collection.folders.map((f) => ({ name: f.name, item: f.items.map(exportNode) })),
        ...collection.items.map(exportNode),
      ],
    },
    null,
    2,
  );
}
