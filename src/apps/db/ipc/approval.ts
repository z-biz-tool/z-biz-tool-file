// T-045 兼容层：审批 Modal 状态与生产逻辑
// 与 src-tauri/src/security.rs 配对；本文件保持前端无任何 Tauri/Mock 副作用。

import { digestSql } from "./db";
import type { ApprovalGrant } from "./db";

export type { ApprovalGrant };

/** T-054：扫描 SQL 中可能含敏感字面量片段；只提示，不阻断 */
export function scanSensitiveLiterals(sql: string): string[] {
    const concerns: string[] = [];
    const lower = sql.toLowerCase();
    if (/password\s*=\s*'[^']{4,}'/i.test(lower)) concerns.push("内嵌 password= 字符串");
    if (/(token|api[_-]?key|secret)\s*=\s*'[^']{8,}'/i.test(lower)) concerns.push("可能的 token / api_key");
    // 裸 long token：连续 24+ 个 base64-ish 字符
    if (/['"][A-Za-z0-9+/=_-]{24,}['"]/.test(sql)) concerns.push("长 base64-like 字面量");
    return concerns;
}

/** T-054：检测 SQL 中的简单参数占位标记（:name 或 $1），返回参数名列表 */
export function extractParameterNames(sql: string): string[] {
    const names = new Set<string>();
    const re = /(?:[:?]([a-zA-Z_][a-zA-Z0-9_]*)|\$\{?([a-zA-Z_][a-zA-Z0-9_]*)\}?)/g;
    let m;
    while ((m = re.exec(sql))) {
        const n = m[1] || m[2];
        if (n && n.toLowerCase() !== "select") names.add(n);
    }
    return [...names];
}

export interface PendingApproval {
  /**
   * **要被摘要绑定的那段文本**。
   *
   * 多数时候是一条 SQL 全文；CSV 导入是「表 + 行数」的规范串
   * （由后端 csv_import_plan 给出，前端不自己拼）。
   */
  sql: string;
  environment: string;
  issuedAt: number;
  ttlSec: number;
  /** 给人看的说明（标题 + 细节）；**不参与摘要**，可空 */
  display?: { title: string; detail: string };
}

export function buildGrant(p: PendingApproval): ApprovalGrant {
  return {
    approval_id: makeUuidV4(),
    sql_digest: digestSql(p.sql),
    environment: p.environment,
    issued_at: p.issuedAt,
    expires_at: p.issuedAt + p.ttlSec,
    consumed: false,
  };
}

// 极简 UUID v4 生成（足够防碰撞，未做加密随机性保证）
export function makeUuidV4(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // v4 标识位 + variant
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h: string[] = [];
  for (let i = 0; i < 16; i++) h.push(bytes[i].toString(16).padStart(2, "0"));
  return `${h.slice(0, 4).join("")}-${h.slice(4, 6).join("")}-${h.slice(6, 8).join("")}-${h.slice(8, 10).join("")}-${h
    .slice(10, 16)
    .join("")}`;
}

// 极简 SQL 分类器：与后端 db::sql_classify 保持同步词法边界
// 仅用于前端在执行前判断是否需要审批（与后端校验最终一致）
export function isLikelyWriteSql(sql: string): boolean {
  // 剥字符串与注释后看首关键字
  const stripped = stripStringsAndComments(sql).trimStart();
  // 取首 token
  const first = stripped.split(/\s|\(|\;/)[0]?.toUpperCase() ?? "";
  if (
    first === "INSERT" ||
    first === "UPDATE" ||
    first === "DELETE" ||
    first === "REPLACE" ||
    first === "MERGE" ||
    first === "CREATE" ||
    first === "DROP" ||
    first === "ALTER" ||
    first === "TRUNCATE" ||
    first === "RENAME" ||
    first === "GRANT" ||
    first === "REVOKE" ||
    first === "BEGIN" ||
    first === "COMMIT" ||
    first === "ROLLBACK" ||
    first === "SAVEPOINT" ||
    first === "SET"
  ) {
    return true;
  }
  // SELECT FOR UPDATE / SELECT FOR SHARE 视为带锁只读，应拒绝只读通道
  const upper = stripped.toUpperCase();
  if (
    (first === "SELECT" || first === "WITH") &&
    (upper.includes("FOR UPDATE") || upper.includes("FOR SHARE"))
  ) {
    return true;
  }
  return false;
}

/**
 * 给审批弹窗生成「人话」标题与正文：说清这条语句动的是**哪个对象**、**后果是什么**。
 *
 * 以前不管 `DROP TABLE orders` 还是 `UPDATE users SET a=1`，审批框给的都是同一句
 * 「此 SQL 包含写入/危险子句」—— 用户看不出自己正要删掉哪张表、会不会波及全表。
 * 破坏性操作的确认必须点名对象与后果，所以这里按首关键字 + 有没有 WHERE 生成。
 *
 * 词法口径与 {@link isLikelyWriteSql} 完全一致（同一套剥字符串/注释），
 * 这里**只负责展示**，拦不拦仍然由后端分类器说了算。
 */
export function describeWriteSql(sql: string): { title: string; detail: string } {
  const stripped = stripStringsAndComments(sql).trimStart();
  const first = (stripped.split(/\s|\(|\;/)[0] ?? "").toUpperCase();
  // 括号里的子查询不参与「有没有 WHERE」的判断：`UPDATE t SET a=(SELECT max(b) FROM u WHERE …)`
  // 外层并没有 WHERE，不能因为子查询里有就把它当成收口过的语句。
  let noParens = stripped;
  for (let i = 0; i < 8; i += 1) {
    const next = noParens.replace(/\([^()]*\)/g, " ");
    if (next === noParens) break;
    noParens = next;
  }
  const hasWhere = /\bWHERE\b/i.test(noParens);
  // 一条语句里塞了多条时，说明只按第一条写 —— 不说清楚用户会以为整批都只是第一条那样
  const multi = /;\s*\S/.test(stripped) ? "（语句里还有后续语句，本说明只按第一条写）" : "";

  const drop = stripped.match(
    /^DROP\s+(?:TEMPORARY\s+)?(TABLE|INDEX|VIEW|TRIGGER|DATABASE|SCHEMA|FUNCTION|PROCEDURE|SEQUENCE)\s+(?:IF\s+EXISTS\s+)?([^\s(;,]+)/i
  );
  if (first === "DROP" && drop) {
    const kind = drop[1].toUpperCase();
    const name = drop[2];
    if (kind === "TABLE") {
      return {
        title: `确认删除表 ${name}`,
        detail: `将删除表 ${name} 及其全部数据，执行后不可恢复${multi}。`,
      };
    }
    return {
      title: `确认删除${KIND_CN[kind] ?? kind} ${name}`,
      detail: `将删除${KIND_CN[kind] ?? kind} ${name}，执行后不可恢复${multi}。`,
    };
  }

  const truncate = stripped.match(/^TRUNCATE\s+(?:TABLE\s+)?([^\s(;,]+)/i);
  if (first === "TRUNCATE" && truncate) {
    return {
      title: `确认清空表 ${truncate[1]}`,
      detail: `将清空表 ${truncate[1]} 的全部数据（表结构保留），执行后不可恢复${multi}。`,
    };
  }

  const del = stripped.match(/^DELETE\s+FROM\s+([^\s(;,]+)/i);
  if (first === "DELETE" && del) {
    return {
      title: `确认删除 ${del[1]} 的数据`,
      detail: hasWhere
        ? `将删除表 ${del[1]} 中满足 WHERE 条件的那些行，执行后不可撤销${multi}。`
        : `这条 DELETE 没有 WHERE 条件，将删除表 ${del[1]} 的全部行，执行后不可恢复${multi}。`,
    };
  }

  const upd = stripped.match(/^UPDATE\s+([^\s(;,]+)/i);
  if (first === "UPDATE" && upd) {
    return {
      title: `确认更新 ${upd[1]} 的数据`,
      detail: hasWhere
        ? `将改写表 ${upd[1]} 中满足 WHERE 条件的那些行，执行后不可撤销${multi}。`
        : `这条 UPDATE 没有 WHERE 条件，将改写表 ${upd[1]} 的全部行，执行后不可恢复${multi}。`,
    };
  }

  // 其余写语句（INSERT / CREATE / ALTER / GRANT / 事务控制 …）：至少点名是哪一族，
  // 比一句「包含写入/危险子句」多一个可核对的抓手。
  return {
    title: `确认执行 ${first || "写入"} 语句`,
    detail: `这条语句会改动数据库（${first || "写入"}），多数情况下不可撤销；执行前请确认对象无误${multi}。`,
  };
}

const KIND_CN: Record<string, string> = {
  INDEX: "索引",
  VIEW: "视图",
  TRIGGER: "触发器",
  DATABASE: "数据库",
  SCHEMA: "模式",
  FUNCTION: "函数",
  PROCEDURE: "存储过程",
  SEQUENCE: "序列",
};

function stripStringsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    // 行注释
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    // 块注释
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = Math.min(i + 2, sql.length);
      continue;
    }
    // 单引号字符串
    if (c === "'") {
      out += "'";
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += "''";
            i += 2;
            continue;
          }
          out += "'";
          i++;
          break;
        }
        out += sql[i];
        i++;
      }
      continue;
    }
    // 双引号
    if (c === '"') {
      out += '"';
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            out += '""';
            i += 2;
            continue;
          }
          out += '"';
          i++;
          break;
        }
        out += sql[i];
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
