//! FTS5 文件名秒搜：把整块磁盘的文件名倒进一个 SQLite FTS5 虚表，查询走 trigram 子串匹配。
//!
//! 为什么不用已有的 `indexer.rs`（JSON 索引）：那套索引是为「内容搜索」设计的 ——
//! 它把每个文本文件的内容读进内存再倒 JSON，优点是能搜正文，缺点是①构建时要读全部
//! 文件内容（全盘几十 GB，分钟级起步）②每次搜索都要把整个 JSON 读进内存反序列化
//! （几百 MB，秒级抖动）③文件名只是其中一个字段，没法做「路径片段」这种子串查询。
//! 文件名秒搜要的是另一套东西：只要 (path, name, size, mtime) 四元组，查询要能
//! 「敲几个字符就出结果」，中英文混排还得能在路径中间命中。
//!
//! 为什么用 FTS5 + trigram：SQLite 自带的 unicode61 分词器按词切，中文文件名
//! （`年度报告.docx`）会被当成一整个 token，搜「年度」根本查不到；trigram 分词器按
//! 「连续 3 个字符」切词，于是任意 3 字符以上的子串都能命中，中英文一视同仁。
//! 代价是索引体积大（一个 N 字符的文件名要存 N-2 个三元组），以及 3 字符以下的查询
//! 凑不出 trigram、走不了 MATCH —— 所以短查询退回 `files.name LIKE`（走普通 B 树
//! 索引，配合 `idx_files_name` 仍然很快）。
//!
//! 为什么后台线程：全盘遍历是十万级目录、百万级文件的量级，放在 IPC 线程里做会卡死
//! 窗口（Tauri 的同步命令跑在主线程）。所以 `fts_index_start` 只起一条 `std::thread`，
//! 进度通过 `fts-index-progress` 事件推给前端；`fts_index_stop` 置取消位，遍历循环
//! 每处理一个目录就查一次取消位，取消后已入库的数据保留。
//!
//! 跳过的目录（写在 `SKIP_DIR_NAMES` 里，理由逐条注在代码旁）：回收站 / 卷影副本 /
//! `System Volume Information` / `node_modules` / `.git` / `$WinREAgent` / `AppData` /
//! `Program Files` / `ProgramData` —— 这些要么是系统元数据，要么是海量垃圾，扫进去会
//! 指数级拖慢构建，还容易撞权限弹窗。例外：根目录本身就在某个被跳过的目录里面时
//! （比如用户明确要索引 `C:\Users\me\AppData\Roaming`），那个目录不跳。
//!
//! v1 取舍：不做文件系统监听。索引建完之后，磁盘上的新文件 / 改名不会自动进表，
//! 要等下一次 `fts_index_start`（增量：只补变了的）或 `fts_index_rebuild`（全量）。
//! 增量口径是「同一个 path 且 size + mtime 都没变就完全不动」，所以重复索引很便宜；
//! 反过来，磁盘上已经删掉的文件仍会留在索引里，直到下一次 rebuild。

use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Emitter;
use walkdir::WalkDir;

/// 搜索结果条数：默认 200，上限 1000。上限的意义是防止前端一次把整库拖出来。
const DEFAULT_LIMIT: usize = 200;
const MAX_LIMIT: usize = 1000;

/// 批量提交粒度。每条一个事务的话，几百万次 commit/fsync 能把构建拖成几十分钟。
const BATCH_SIZE: usize = 1000;

/// 进度事件的推送间隔（按「处理了多少个目录」计）。
/// 全盘有二十万个目录，逐个 emit 会把前端事件队列打爆。
const PROGRESS_EVENT_EVERY: u64 = 32;

/// 进度事件名。
const PROGRESS_EVENT: &str = "fts-index-progress";

// ---------------------------------------------------------------- 公开数据结构

/// 索引进度快照。字段名保持 serde 默认的 snake_case（前端按这个取）。
#[derive(Debug, Clone, Serialize)]
pub struct FtsStatus {
    /// 后台索引线程是否在跑
    pub running: bool,
    /// 已入库条目数
    pub indexed: u64,
    /// 已入库目录数
    pub dirs: u64,
    /// 索引库路径
    pub db_path: String,
    /// 库文件大小
    pub db_bytes: u64,
    /// 上次完成时刻（毫秒时间戳）
    pub last_built_ms: Option<u64>,
    /// 本次索引的根目录
    pub roots: Vec<String>,
}

/// 一条命中。
#[derive(Debug, Clone, Serialize)]
pub struct FtsHit {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: u64,
    /// 相关度（越大越靠前）
    pub score: f64,
}

// ---------------------------------------------------------------- 模块内全局状态

/// 索引进度。放在进程全局单例里：`fts_index_status` 是无参命令，
/// 后台线程和 IPC 线程要看到同一份进度，只能靠全局态共享。
#[derive(Debug, Clone, Default)]
struct IndexState {
    running: bool,
    indexed: u64,
    dirs: u64,
    roots: Vec<String>,
    last_built_ms: Option<u64>,
    /// 当前统计口径对应的库文件。测试会把它指向临时库，所以放在状态里而不是写死。
    db_path: PathBuf,
    /// 是否已经从库里恢复过进度（避免搜索时打开库把正在跑的进度冲掉）。
    initialized: bool,
}

fn state() -> &'static Mutex<IndexState> {
    static STATE: OnceLock<Mutex<IndexState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(IndexState {
            db_path: db_file_path(),
            ..Default::default()
        })
    })
}

/// 锁全局状态。索引跑崩过一次之后 Mutex 会被 poison，这里直接取回内部值，
/// 不让一次 panic 把整个索引功能永久打死。
fn lock_state() -> MutexGuard<'static, IndexState> {
    match state().lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn set_state(f: impl FnOnce(&mut IndexState)) {
    let mut s = lock_state();
    f(&mut s);
}

/// 取消位。`fts_index_stop` 置位，索引循环每处理一个目录查一次。
static CANCEL: AtomicBool = AtomicBool::new(false);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- 库与路径

/// 索引库固定放在本地数据目录，和 indexer.rs 的 JSON 索引并存：
/// JSON 索引管「内容搜索」，FTS5 管「文件名秒搜」，两者互不干扰。
fn db_file_path() -> PathBuf {
    let mut p = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
    p.push("z-biz-tool-file");
    p.push("fts.db");
    p
}

/// 建库。`create=false` 时不新建文件、也不建表（搜索场景用：避免误建空库，
/// 也避免在索引线程正写库时抢写锁）。
fn open_db(path: &Path, create: bool) -> Result<Connection, String> {
    let flags = if create {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| format!("打开索引库失败 ({}): {e}", path.display()))?;
    // busy_timeout：万一撞上写锁，等一下而不是立刻报错。
    conn.execute_batch("PRAGMA busy_timeout=5000;")
        .map_err(|e| format!("设置索引库 PRAGMA 失败: {e}"))?;
    if create {
        // WAL：索引构建期间前端照样能搜，读写不互相阻塞。
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;",
        )
        .map_err(|e| format!("设置索引库 PRAGMA 失败: {e}"))?;
        ensure_schema(&conn)?;
    }
    load_meta(&conn);
    Ok(conn)
}

/// 建表。`files` 是元数据表（路径主键），`files_fts` 是 FTS5 虚表，
/// `idx_files_name` 服务短查询的 LIKE 分支。
fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS files(
             path TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             is_dir INTEGER NOT NULL,
             size INTEGER NOT NULL,
             modified_ms INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_files_name ON files(name);
         CREATE VIRTUAL TABLE IF NOT EXISTS files_fts
             USING fts5(name, path, tokenize='trigram');
         CREATE TABLE IF NOT EXISTS fts_meta(
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );",
    )
    .map_err(|e| format!("初始化索引表失败: {e}"))
}

/// 库里现有的条目数与目录数。增量模式下最终口径取自库（而不是本次写了多少），
/// 否则增量跑完 `indexed` 会退回「本次新增数」，看着像被清空了。
fn counts(conn: &Connection) -> Result<(u64, u64), String> {
    let mut stmt = conn
        .prepare("SELECT COUNT(*), COALESCE(SUM(is_dir), 0) FROM files")
        .map_err(|e| format!("统计索引条目失败: {e}"))?;
    let (total, dirs) = stmt
        .query_row([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
        .map_err(|e| format!("统计索引条目失败: {e}"))?;
    Ok((total.max(0) as u64, dirs.max(0) as u64))
}

/// 库里有没有建过表。搜索前先问一句，免得对着空文件报「no such table」。
fn has_schema(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('files', 'files_fts')",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n >= 2)
    .unwrap_or(false)
}

/// 把进度元信息落到库里：App 重启后状态不丢。
fn persist_meta(conn: &Connection, indexed: u64, dirs: u64) -> Result<(), String> {
    let ms = now_ms();
    let mut stmt = conn
        .prepare(
            "INSERT INTO fts_meta(key, value) VALUES(?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .map_err(|e| format!("写入索引进度失败: {e}"))?;
    for (k, v) in [
        ("last_built_ms", ms.to_string()),
        ("indexed", indexed.to_string()),
        ("dirs", dirs.to_string()),
    ] {
        stmt.execute(params![k, v])
            .map_err(|e| format!("写入索引进度失败: {e}"))?;
    }
    Ok(())
}

/// 首次打开库时把上次的进度读回全局状态。
fn load_meta(conn: &Connection) {
    if lock_state().initialized {
        return;
    }
    // 无论读没读到（表不存在 / 是空库），都算「已经尝试过」，
    // 不然每次查状态都要去开一次库。
    set_state(|s| s.initialized = true);
    let mut stmt = match conn.prepare("SELECT key, value FROM fts_meta") {
        Ok(s) => s,
        Err(_) => return,
    };
    let rows = match stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut map: HashMap<String, String> = HashMap::new();
    for r in rows.flatten() {
        map.insert(r.0, r.1);
    }
    set_state(|s| {
        s.indexed = map.get("indexed").and_then(|v| v.parse().ok()).unwrap_or(0);
        s.dirs = map.get("dirs").and_then(|v| v.parse().ok()).unwrap_or(0);
        s.last_built_ms = map.get("last_built_ms").and_then(|v| v.parse().ok());
    });
}

// ---------------------------------------------------------------- 跳过规则

/// 不扫的目录名（大小写不敏感）。
const SKIP_DIR_NAMES: &[&str] = &[
    "$recycle.bin",              // 回收站：已删除文件的残骸，搜到也没意义
    "system volume information", // 卷影副本：系统还原点，纯系统元数据
    "$winreagent",               // WinRE 升级残留
    "node_modules",              // 依赖目录，几十万个小文件，纯噪音
    ".git",                      // 仓库对象库，全是哈希文件名
    "appdata",                   // 用户应用数据：量最大，且容易撞权限弹窗
    "program files",             // 装好的软件，几万文件且大多无意义
    "program files (x86)",
    "programdata",               // 系统级应用数据
];

fn is_skipped_dir_name(name: &str) -> bool {
    SKIP_DIR_NAMES
        .iter()
        .any(|s| name.eq_ignore_ascii_case(s))
}

// ---------------------------------------------------------------- 索引核心

/// 一条待入库的记录。
struct PendingRow {
    path: String,
    name: String,
    is_dir: bool,
    size: u64,
    modified_ms: u64,
}

/// 已入库条目的快照：path -> (rowid, size, modified_ms)。
/// rowid 用来和 `files_fts` 的 rowid 对齐（FTS5 虚表没有 OR REPLACE，
/// 只能先 delete 再 insert，两边 rowid 必须一致才谈得上「同一条」）。
///
/// 代价：全盘几百万条目时这是一份不小的常驻内存。v1 接受这个代价 ——
/// 换来的是增量索引时能一次判断「这个文件变了没」，不必回查磁盘。
type ExistingIndex = HashMap<String, (i64, i64, i64)>;

/// 扫描根目录并入库。可被单测直接调用（不联网、不扫真实磁盘：根目录由调用方给）。
///
/// - `db_path`：索引库路径（单测传临时库，不碰用户数据目录）。
/// - `roots`：要扫的根目录。
/// - `cancel`：取消位，每处理一个目录查一次。
/// - `on_progress`：进度回调，参数是 (已入库条目数, 已处理目录数)。
pub(crate) fn index_roots(
    db_path: &Path,
    roots: &[PathBuf],
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建索引目录失败: {e}"))?;
    }
    let conn = open_db(db_path, true)?;

    // 一次性把已有条目读进内存：增量口径靠它判断「这个文件变了没」。
    // path 上有主键索引，这是一次顺序扫描。
    let mut existing = load_existing(&conn)?;

    let mut batch: Vec<PendingRow> = Vec::with_capacity(BATCH_SIZE);
    let mut dirs_seen: u64 = 0;

    for root in roots {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let root_abs = absolutize(root);
        for entry in WalkDir::new(&root_abs)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                // 只裁剪目录；根目录本身永远不裁（哪怕它叫 AppData）。
                if e.depth() == 0 {
                    return true;
                }
                if !e.file_type().is_dir() {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                if !is_skipped_dir_name(&name) {
                    return true;
                }
                // 例外：根目录就在这个被跳过的目录里面（用户显式要扫它）→ 不裁。
                // starts_with 比的是路径段，所以 C:\Users\me\AppData\Roaming
                // 命中 C:\Users\me\AppData 这条。
                root_abs.starts_with(e.path())
            })
            .filter_map(|e| e.ok())
        {
            if cancel.load(Ordering::Relaxed) {
                break;
            }

            let path = entry.path();
            let is_dir = entry.file_type().is_dir();
            if is_dir {
                dirs_seen += 1;
            }

            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue, // 权限/竞态导致的读不到，跳过即可
            };
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let name = entry.file_name().to_string_lossy().to_string();
            let path_str = path.to_string_lossy().to_string();

            batch.push(PendingRow {
                path: path_str,
                name,
                is_dir,
                size: meta.len(),
                modified_ms,
            });

            if batch.len() >= BATCH_SIZE {
                flush_batch(&conn, &mut batch, &mut existing)?;
                on_progress(existing.len() as u64, dirs_seen);
            }
        }
        if cancel.load(Ordering::Relaxed) {
            break;
        }
    }

    // 收尾批次
    flush_batch(&conn, &mut batch, &mut existing)?;
    on_progress(existing.len() as u64, dirs_seen);

    // 增量口径：最终数字取自库
    let (total, dir_total) = counts(&conn)?;
    persist_meta(&conn, total, dir_total)?;
    Ok(())
}

/// 读出库里已有条目。path 主键上建了索引，这里是顺序扫描。
fn load_existing(conn: &Connection) -> Result<ExistingIndex, String> {
    let mut stmt = conn
        .prepare("SELECT path, rowid, size, modified_ms FROM files")
        .map_err(|e| format!("读取已有索引失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| format!("读取已有索引失败: {e}"))?;
    let mut map = ExistingIndex::new();
    for r in rows {
        let (path, rowid, size, mtime) = r.map_err(|e| format!("读取已有索引失败: {e}"))?;
        map.insert(path, (rowid, size, mtime));
    }
    Ok(map)
}

/// 把一批记录写进库。
///
/// 增量口径：path 已存在且 size + mtime 都没变 → 一行都不写（连 FTS 都不碰）。
/// 变了 → UPDATE 保留 rowid，FTS 侧先 DELETE 再 INSERT。
/// 新增 → INSERT 取 last_insert_rowid 作为 FTS 的 rowid，保证两边对齐。
fn flush_batch(
    conn: &Connection,
    batch: &mut Vec<PendingRow>,
    existing: &mut ExistingIndex,
) -> Result<(), String> {
    if batch.is_empty() {
        return Ok(());
    }

    // 语句用 prepare_cached：全盘几百万条，每次现场 prepare 解析 SQL 太贵。
    let mut ins_file = conn
        .prepare_cached(
            "INSERT INTO files(path, name, is_dir, size, modified_ms)
             VALUES(?1, ?2, ?3, ?4, ?5)",
        )
        .map_err(|e| format!("准备索引写入失败: {e}"))?;
    let mut upd_file = conn
        .prepare_cached(
            "UPDATE files SET name = ?2, is_dir = ?3, size = ?4, modified_ms = ?5
             WHERE rowid = ?1",
        )
        .map_err(|e| format!("准备索引更新失败: {e}"))?;
    let mut del_fts = conn
        .prepare_cached("DELETE FROM files_fts WHERE rowid = ?1")
        .map_err(|e| format!("准备全文索引更新失败: {e}"))?;
    let mut ins_fts = conn
        .prepare_cached("INSERT INTO files_fts(rowid, name, path) VALUES(?1, ?2, ?3)")
        .map_err(|e| format!("准备全文索引写入失败: {e}"))?;

    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| format!("开启索引事务失败: {e}"))?;
    let result = (|| -> Result<(), String> {
        for row in batch.drain(..) {
            match existing.get(&row.path).copied() {
                Some((rowid, old_size, old_mtime)) => {
                    let new_size = row.size as i64;
                    let new_mtime = row.modified_ms as i64;
                    if old_size == new_size && old_mtime == new_mtime {
                        continue; // 没变：完全跳过，这是增量索引省时间的关键
                    }
                    upd_file
                        .execute(params![
                            rowid,
                            row.name,
                            row.is_dir as i64,
                            new_size,
                            new_mtime
                        ])
                        .map_err(|e| format!("更新索引条目失败: {e}"))?;
                    // FTS5 虚表没有 OR REPLACE，只能显式删掉旧 token 再插新的。
                    del_fts
                        .execute(params![rowid])
                        .map_err(|e| format!("更新全文索引失败: {e}"))?;
                    ins_fts
                        .execute(params![rowid, row.name, row.path])
                        .map_err(|e| format!("写入全文索引失败: {e}"))?;
                    existing.insert(row.path.clone(), (rowid, new_size, new_mtime));
                }
                None => {
                    ins_file
                        .execute(params![
                            row.path,
                            row.name,
                            row.is_dir as i64,
                            row.size as i64,
                            row.modified_ms as i64
                        ])
                        .map_err(|e| format!("写入索引条目失败: {e}"))?;
                    let rowid = conn.last_insert_rowid();
                    ins_fts
                        .execute(params![rowid, row.name, row.path])
                        .map_err(|e| format!("写入全文索引失败: {e}"))?;
                    existing.insert(
                        row.path.clone(),
                        (rowid, row.size as i64, row.modified_ms as i64),
                    );
                }
            }
        }
        Ok(())
    })();

    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT")
                .map_err(|e| format!("提交索引事务失败: {e}"))?;
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(e);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 搜索

/// LIKE 模式里 % _ \ 需要转义，否则用户搜 `a_b` 会变成通配。
fn like_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// 把用户查询拼成 FTS5 的 MATCH 表达式。
///
/// 空格分成若干词，词之间是 AND：`annual report` → `"annual" AND "report"`，
/// 这样空格分隔的多词查询也能命中（trigram 不切词，整句当一个短语反而搜不到）。
/// 少于 3 字符的词被丢掉 —— trigram 凑不出词，硬留着只会让整条查询空结果。
fn fts_pattern(q: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    for t in q.split_whitespace() {
        if t.chars().count() < 3 {
            continue;
        }
        // 引号包成字符串字面量：用户输入里的引号/星号不该被当成 FTS5 语法。
        terms.push(format!("\"{}\"", t.replace('"', "\"\"")));
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

/// 在指定库里搜索。`fts_search` 命令和单测共用这一份逻辑。
pub(crate) fn search_db(
    db_path: &Path,
    query: &str,
    limit: Option<usize>,
) -> Result<Vec<FtsHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new()); // 空查询不返回全表
    }
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT);
    if limit == 0 {
        return Ok(Vec::new());
    }
    if !db_path.exists() {
        return Ok(Vec::new()); // 还没建过索引
    }
    let conn = open_db(db_path, false)?;
    if !has_schema(&conn) {
        return Ok(Vec::new());
    }

    // 字符数（不是字节数）决定走哪条路：中文 3 个字就有 9 个字节，
    // 但 trigram 是按「字符」凑词的，2 个字永远凑不出 trigram。
    match fts_pattern(q) {
        Some(pattern) => match search_fts(&conn, &pattern, limit) {
            Ok(hits) => Ok(hits),
            // FTS5 对某些怪输入会直接报错，这时退回 LIKE 至少还能给点结果。
            Err(_) => search_like(&conn, q, limit),
        },
        None => search_like(&conn, q, limit),
    }
}

/// FTS5 分支：trigram 子串匹配，`bm25` 算相关度。
/// name 列权重 10、path 列权重 1 —— 文件名命中比路径片段命中更值钱。
fn search_fts(conn: &Connection, pattern: &str, limit: usize) -> Result<Vec<FtsHit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT f.path, f.name, f.is_dir, f.size, f.modified_ms,
                    (-bm25(files_fts, 10.0, 1.0)) AS score
             FROM files_fts
             JOIN files f ON f.rowid = files_fts.rowid
             WHERE files_fts MATCH ?1
             ORDER BY score DESC, LENGTH(f.name) ASC
             LIMIT ?2",
        )
        .map_err(|e| format!("准备全文检索失败: {e}"))?;
    let rows = stmt
        .query_map(params![pattern, limit as i64], |r| {
            Ok(FtsHit {
                path: r.get(0)?,
                name: r.get(1)?,
                is_dir: r.get::<_, i64>(2)? != 0,
                size: r.get::<_, i64>(3)?.max(0) as u64,
                modified_ms: r.get::<_, i64>(4)?.max(0) as u64,
                score: r.get(5)?,
            })
        })
        .map_err(|e| format!("全文检索失败: {e}"))?;
    let mut hits = Vec::new();
    for r in rows {
        hits.push(r.map_err(|e| format!("全文检索失败: {e}"))?);
    }
    Ok(hits)
}

/// LIKE 分支：查询太短（< 3 字符）时 trigram 凑不出词，退回前缀/子串匹配。
///
/// ESCAPE 字符用绑定参数传（`?4`），不写死在 SQL 文本里：
/// SQL 文本里的 `'\'` 会被 SQLite 当成不完整的转义，报
/// 「ESCAPE expression must be a single character」。
fn search_like(conn: &Connection, q: &str, limit: usize) -> Result<Vec<FtsHit>, String> {
    const ESC: char = '\\';
    let esc = like_escape(q);
    let contains = format!("%{esc}%");
    let prefix = format!("{esc}%");
    let mut stmt = conn
        .prepare(
            "SELECT path, name, is_dir, size, modified_ms,
                    CASE WHEN name LIKE ?2 ESCAPE ?4 THEN 1.0 ELSE 0.5 END AS score
             FROM files
             WHERE name LIKE ?1 ESCAPE ?4 OR name LIKE ?2 ESCAPE ?4
             ORDER BY score DESC, LENGTH(name) ASC
             LIMIT ?3",
        )
        .map_err(|e| format!("准备模糊检索失败: {e}"))?;
    let rows = stmt
        .query_map(params![contains, prefix, limit as i64, ESC.to_string()], |r| {
            Ok(FtsHit {
                path: r.get(0)?,
                name: r.get(1)?,
                is_dir: r.get::<_, i64>(2)? != 0,
                size: r.get::<_, i64>(3)?.max(0) as u64,
                modified_ms: r.get::<_, i64>(4)?.max(0) as u64,
                score: r.get(5)?,
            })
        })
        .map_err(|e| format!("模糊检索失败: {e}"))?;
    let mut hits = Vec::new();
    for r in rows {
        hits.push(r.map_err(|e| format!("模糊检索失败: {e}"))?);
    }
    Ok(hits)
}

// ---------------------------------------------------------------- 根目录枚举

/// 相对路径转绝对（不做 canonicalize：Windows 上 canonicalize 会返回
/// `\\?\C:\...` 这种带前缀的路径，展示和传参都别扭）。
fn absolutize(p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|c| c.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    }
}

/// 默认根目录：Windows 上枚举 A-Z 盘符（存在且能列目录的），
/// 其它平台用 `/`。
///
/// 取不到「是不是固定盘」的精确信息（GetDriveTypeW 需要额外的 windows-sys
/// feature，而依赖表这次不许动），所以用「存在 + 可访问」当判据；
/// 移动盘也会被扫进来，属于已知取舍。
fn default_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut roots = Vec::new();
        for c in b'A'..=b'Z' {
            let p = PathBuf::from(format!("{}:\\", c as char));
            if p.is_dir() && fs::read_dir(&p).is_ok() {
                roots.push(p);
            }
        }
        roots
    }
    #[cfg(not(windows))]
    {
        vec![PathBuf::from("/")]
    }
}

// ---------------------------------------------------------------- 后台索引流程

/// 跑一轮索引：更新全局状态 + 回调进度。这是 `fts_index_start` 起的线程里
/// 真正干活的部分，单测也直接调它来验证「状态字段对不对」。
///
/// `on_progress` 由调用方给：后台线程版用它更新状态并发事件，单测版用它收集进度。
fn run_index(
    db_path: &Path,
    roots: &[PathBuf],
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    set_state(|s| {
        s.running = true;
        s.initialized = true;
        s.db_path = db_path.to_path_buf();
        s.roots = roots
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
    });

    let res = index_roots(db_path, roots, cancel, on_progress);

    // 无论成功、失败还是被取消，running 都得归零，否则这个索引就再也起不来了。
    set_state(|s| s.running = false);

    if res.is_ok() && !cancel.load(Ordering::Relaxed) {
        // 增量口径的最终数字取自库。
        if let Ok(conn) = open_db(db_path, false) {
            if let Ok((total, dir_total)) = counts(&conn) {
                set_state(|s| {
                    s.indexed = total;
                    s.dirs = dir_total;
                });
            }
        }
        // 只有「完整跑完」才算完成时刻；取消掉的部分不算。
        set_state(|s| s.last_built_ms = Some(now_ms()));
    }
    res
}

// ---------------------------------------------------------------- Tauri 命令

/// 索引进度快照。
#[tauri::command]
pub fn fts_index_status() -> FtsStatus {
    restore_state_from_disk();
    status_snapshot(&lock_state().clone())
}

/// App 刚启动时全局状态是空的：先从库里的 meta 恢复一次，
/// 否则用户看到的 indexed 永远是 0（库明明是满的）。
fn restore_state_from_disk() {
    if lock_state().initialized {
        return;
    }
    let db_path = {
        let s = lock_state();
        if s.db_path.as_os_str().is_empty() {
            db_file_path()
        } else {
            s.db_path.clone()
        }
    };
    if !db_path.exists() {
        set_state(|s| s.initialized = true);
        return;
    }
    // open_db 内部会调 load_meta，把 meta 表里的进度读回全局状态。
    if open_db(&db_path, false).is_err() {
        set_state(|s| s.initialized = true);
    }
}

/// 由状态算出一份可序列化的快照。
fn status_snapshot(st: &IndexState) -> FtsStatus {
    let db_path = if st.db_path.as_os_str().is_empty() {
        db_file_path()
    } else {
        st.db_path.clone()
    };
    // WAL 模式下主体数据可能还在 -wal 里，三个文件一起算才看得出真实体量。
    let db_bytes = [db_path.clone(), wal_path(&db_path), shm_path(&db_path)]
        .iter()
        .filter_map(|p| fs::metadata(p).ok())
        .map(|m| m.len())
        .sum();
    FtsStatus {
        running: st.running,
        indexed: st.indexed,
        dirs: st.dirs,
        db_path: db_path.to_string_lossy().to_string(),
        db_bytes,
        last_built_ms: st.last_built_ms,
        roots: st.roots.clone(),
    }
}

fn wal_path(db: &Path) -> PathBuf {
    db.with_extension("db-wal")
}

fn shm_path(db: &Path) -> PathBuf {
    db.with_extension("db-shm")
}

/// 开始建索引。`roots` 为空时用默认根目录（Windows 上是所有盘符根）。
///
/// 只起线程就返回，绝不在 IPC 线程里扫盘。
#[tauri::command]
pub fn fts_index_start(app: tauri::AppHandle, roots: Option<Vec<String>>) -> Result<(), String> {
    // 先把上次建索引留下的进度读回来（重启 App 后 indexed 不该显示 0）。
    restore_state_from_disk();

    let db_path = db_file_path();
    let root_paths: Vec<PathBuf> = {
        let mut s = lock_state();
        if s.running {
            return Err("索引正在构建中".to_string());
        }
        let root_paths: Vec<PathBuf> = match roots {
            Some(list) if !list.is_empty() => list
                .iter()
                .map(|p| absolutize(&PathBuf::from(p)))
                .collect(),
            _ => default_roots(),
        };
        if root_paths.is_empty() {
            return Err("没有可索引的根目录".to_string());
        }
        // running 的检查和置位必须在同一次持锁里完成，否则两次并发的 start
        // 会双双通过检查，起两条线程扫同一个盘。
        s.running = true;
        s.db_path = db_path.clone();
        s.roots = root_paths
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        root_paths
    };

    // 取消位复位：上一次 stop 留下的 true 会让这一轮立刻退出。
    CANCEL.store(false, Ordering::Relaxed);

    std::thread::spawn(move || {
        let app_evt = app.clone();
        let mut ticks: u64 = 0;
        let mut on_progress = |indexed: u64, dirs: u64| {
            ticks += 1;
            set_state(|s| {
                s.indexed = indexed;
                s.dirs = dirs;
            });
            // 节流：全盘二十万目录，逐个 emit 会把前端打爆。
            if ticks % PROGRESS_EVENT_EVERY == 0 {
                // 事件发失败绝不能影响索引本身（窗口可能已经关了）。
                let _ = app_evt.emit(
                    PROGRESS_EVENT,
                    json!({ "indexed": indexed, "dirs": dirs, "running": true }),
                );
            }
        };
        let res = run_index(&db_path, &root_paths, &CANCEL, &mut on_progress);
        if let Err(e) = &res {
            eprintln!("[fts] 索引失败: {e}");
        }
        // 收尾事件：让前端把进度条收掉。
        let st = lock_state().clone();
        let _ = app.emit(
            PROGRESS_EVENT,
            json!({ "indexed": st.indexed, "dirs": st.dirs, "running": false }),
        );
    });

    Ok(())
}

/// 停止索引（异步生效：后台线程在下一个目录边界退出）。
#[tauri::command]
pub fn fts_index_stop() -> Result<(), String> {
    CANCEL.store(true, Ordering::Relaxed);
    Ok(())
}

/// 删库重建：全量重来，不复用旧条目。
#[tauri::command]
pub fn fts_index_rebuild(app: tauri::AppHandle) -> Result<(), String> {
    let roots: Vec<String> = {
        let s = lock_state();
        if s.running {
            return Err("索引正在构建中".to_string());
        }
        // 记住上次的根目录：重建不该把用户选的目录悄悄换掉。
        s.roots.clone()
    };

    let db_path = db_file_path();
    for p in [db_path.clone(), wal_path(&db_path), shm_path(&db_path)] {
        let _ = fs::remove_file(p);
    }
    set_state(|s| {
        s.indexed = 0;
        s.dirs = 0;
        s.last_built_ms = None;
        s.initialized = true;
    });

    if roots.is_empty() {
        fts_index_start(app, None)
    } else {
        fts_index_start(app, Some(roots))
    }
}

/// 文件名秒搜。查询 ≥ 3 字符走 FTS5 trigram，更短的退回 LIKE。
#[tauri::command]
pub fn fts_search(query: String, limit: Option<usize>) -> Result<Vec<FtsHit>, String> {
    search_db(&db_file_path(), &query, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 单测之间共享全局状态（索引状态 + 取消位），串行跑才不会互相踩。
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let base = std::env::temp_dir().join(format!(
                "zbt-fts-{tag}-{}-{}",
                std::process::id(),
                now_ms()
            ));
            fs::create_dir_all(&base).expect("创建临时目录");
            TempDir(base)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(dir: &Path, name: &str, content: &str) {
        let p = dir.join(name);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("建父目录");
        }
        fs::write(p, content).expect("写文件");
    }

    /// 建库 + 塞几条样例，返回库路径。
    /// 库放在独立的临时目录里：不放在被扫的目录里，免得库文件自己被索引进去。
    fn seeded_db(db_dir: &TempDir) -> PathBuf {
        let db = db_dir.path().join("fts.db");
        let conn = open_db(&db, true).expect("建库");
        let rows: Vec<(&str, &str, bool, i64)> = vec![
            ("D:\\docs\\年度报告.docx", "年度报告.docx", false, 100),
            ("D:\\docs\\annual_report.pdf", "annual_report.pdf", false, 200),
            ("D:\\docs\\报告 汇总.txt", "报告 汇总.txt", false, 300),
            ("D:\\docs\\readme.md", "readme.md", false, 5),
            ("D:\\docs\\sub", "sub", true, 0),
        ];
        for (path, name, is_dir, size) in &rows {
            conn.execute(
                "INSERT INTO files(path, name, is_dir, size, modified_ms) VALUES(?1,?2,?3,?4,?5)",
                params![path, name, *is_dir as i64, *size, 111i64],
            )
            .expect("写元数据");
            let rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO files_fts(rowid, name, path) VALUES(?1,?2,?3)",
                params![rowid, name, path],
            )
            .expect("写全文索引");
        }
        db
    }

    #[test]
    fn 中文名能被搜到() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("cn-db");
        let db = seeded_db(&dbdir);
        // 「报告」两个字凑不出 trigram，走 LIKE 回退照样命中中文名文件。
        let hits = search_db(&db, "报告", None).expect("搜索");
        assert!(!hits.is_empty(), "中文名应该能被搜到");
        assert!(hits.iter().any(|h| h.name == "年度报告.docx"));
    }

    #[test]
    fn 三个字以上走trigram命中中文名() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("cn3-db");
        let db = seeded_db(&dbdir);
        let hits = search_db(&db, "年度报", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "年度报告.docx"));
    }

    #[test]
    fn 英文与混合名能按子串搜到() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("en-db");
        let db = seeded_db(&dbdir);
        let hits = search_db(&db, "report", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "annual_report.pdf"));
        // 大小写不敏感（trigram 默认折叠大小写）
        let hits = search_db(&db, "REPORT", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "annual_report.pdf"));
        // 空格分隔的多词查询：两个词都要命中
        let hits = search_db(&db, "annual report", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "annual_report.pdf"));
    }

    #[test]
    fn 短查询走like分支也能命中() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("short-db");
        let db = seeded_db(&dbdir);
        // 「汇」只有一个字
        let hits = search_db(&db, "汇", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "报告 汇总.txt"));
        // 「read」四个字，走 FTS
        let hits = search_db(&db, "read", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "readme.md"));
    }

    #[test]
    fn 空查询返回空数组() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("empty-db");
        let db = seeded_db(&dbdir);
        assert!(search_db(&db, "", None).expect("搜索").is_empty());
        assert!(search_db(&db, "   ", None).expect("搜索").is_empty());
    }

    #[test]
    fn limit生效() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dbdir = TempDir::new("limit-db");
        let db = seeded_db(&dbdir);
        let all = search_db(&db, "报告", None).expect("搜索");
        assert!(all.len() >= 2, "样例里至少两条含「报告」");
        let one = search_db(&db, "报告", Some(1)).expect("搜索");
        assert_eq!(one.len(), 1);
        // 上限保护
        let capped = search_db(&db, "报告", Some(999_999)).expect("搜索");
        assert!(capped.len() <= MAX_LIMIT);
    }

    #[test]
    fn 索引临时目录后能搜到里面的文件() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let src = TempDir::new("idx-src");
        let dbdir = TempDir::new("idx-db");
        write_file(src.path(), "季度报告.pdf", "x");
        write_file(src.path(), "notes/readme.md", "y");
        let db = dbdir.path().join("fts.db");

        let cancel = AtomicBool::new(false);
        let mut progress = |_i: u64, _d: u64| {};
        index_roots(&db, &[src.path().to_path_buf()], &cancel, &mut progress).expect("建索引");

        let hits = search_db(&db, "季度报告", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "季度报告.pdf"));
        let hits = search_db(&db, "readme", None).expect("搜索");
        assert!(hits.iter().any(|h| h.name == "readme.md"));
    }

    #[test]
    fn 重复索引不产生重复条目() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let src = TempDir::new("idem-src");
        let dbdir = TempDir::new("idem-db");
        write_file(src.path(), "a_report.pdf", "x");
        let db = dbdir.path().join("fts.db");

        let cancel = AtomicBool::new(false);
        let mut p1 = |_i: u64, _d: u64| {};
        index_roots(&db, &[src.path().to_path_buf()], &cancel, &mut p1).expect("首次");
        let mut p2 = |_i: u64, _d: u64| {};
        index_roots(&db, &[src.path().to_path_buf()], &cancel, &mut p2).expect("再次");

        let conn = open_db(&db, false).expect("开库");
        let (total, _) = counts(&conn).expect("统计");
        assert_eq!(total, 2, "一个文件 + 一个目录，不该翻倍");
        let hits = search_db(&db, "report", None).expect("搜索");
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn status字段正确() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let src = TempDir::new("status-src");
        let dbdir = TempDir::new("status-db");
        write_file(src.path(), "status_probe.txt", "x");
        let db = dbdir.path().join("fts.db");

        let cancel = AtomicBool::new(false);
        let mut p = |_i: u64, _d: u64| {};
        run_index(
            &db,
            &[src.path().to_path_buf()],
            &cancel,
            &mut p,
        )
        .expect("建索引");

        let st = fts_index_status();
        assert!(!st.running, "跑完之后 running 必须归零");
        assert!(st.indexed >= 2, "文件 + 目录都该入库，实际 {}", st.indexed);
        assert!(st.dirs >= 1, "目录数应该 ≥ 1，实际 {}", st.dirs);
        assert!(st.db_bytes > 0, "库文件应该已经落盘");
        assert_eq!(st.db_path, db.to_string_lossy());
        assert!(st.last_built_ms.is_some(), "跑完应该有完成时刻");
    }

    #[test]
    fn 取消位能中断索引() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let src = TempDir::new("cancel-src");
        let dbdir = TempDir::new("cancel-db");
        write_file(src.path(), "c1.txt", "x");
        write_file(src.path(), "c2.txt", "y");
        let db = dbdir.path().join("fts.db");

        let cancel = AtomicBool::new(true); // 一开始就取消
        let mut p = |_i: u64, _d: u64| {};
        index_roots(&db, &[src.path().to_path_buf()], &cancel, &mut p).expect("取消也要正常返回");
        // 已入库的数据保留
        let conn = open_db(&db, false).expect("开库");
        let (total, _) = counts(&conn).expect("统计");
        assert!(total <= 2);
    }

    #[test]
    fn 跳过目录不入库() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let src = TempDir::new("skip-src");
        let dbdir = TempDir::new("skip-db");
        write_file(src.path(), "keep.txt", "x");
        write_file(src.path(), "node_modules/junk.js", "x");
        write_file(src.path(), ".git/objects/aa", "x");
        let db = dbdir.path().join("fts.db");

        let cancel = AtomicBool::new(false);
        let mut p = |_i: u64, _d: u64| {};
        index_roots(&db, &[src.path().to_path_buf()], &cancel, &mut p).expect("建索引");

        let hits = search_db(&db, "junk", None).expect("搜索");
        assert!(hits.is_empty(), "node_modules 不该被索引");
        let hits = search_db(&db, "keep", None).expect("搜索");
        assert_eq!(hits.len(), 1);
    }
}
