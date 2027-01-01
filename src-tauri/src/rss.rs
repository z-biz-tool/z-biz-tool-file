//! RSS / Atom 自动订阅下载（qBittorrent RSS 自动下载功能面）。
//!
//! 与 `aria2.rs` 的分工：本模块只负责「订阅管理 + 抓取解析 + 去重 + 规则判断」，
//! 真正的下载交给 aria2 JSON-RPC（`aria2.addUri`），复用离线下载板块已有的 daemon。
//!
//! 规则（qBittorrent 的最小可用面）：每个订阅带一个可选的下载过滤规则
//! （标题关键词 / 大小上下限 / 必须包含的类别词），不填即「全部自动下载」。
//! 新条目按 guid（缺省用 link）去重 —— 同一个 item 抓到第二次不会重复入队。
//!
//! 存储：`data_local_dir()/z-biz-tool-file/rss.json`（原子写）。
//! 后台刷新：`spawn_auto_refresh` 启动后延迟 30s 跑一次，之后每 30 分钟一次，
//! 只抓 `auto_download=true` 的订阅（手动刷新走 `rss_refresh` 命令，不限）。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

// ─────────────────────────── 数据模型 ───────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RssSubscription {
    pub id: String,
    pub name: String,
    pub url: String,
    pub auto_download: bool,
    /// 规则：标题必须包含任一关键词（空 = 不限）
    #[serde(default)]
    pub include_keywords: Vec<String>,
    /// 规则：标题命中任一关键词即跳过
    #[serde(default)]
    pub exclude_keywords: Vec<String>,
    /// 规则：小于该字节数的条目不自动下载（0 = 不限）
    #[serde(default)]
    pub min_size: u64,
    /// 规则：大于该字节数的条目不自动下载（0 = 不限）
    #[serde(default)]
    pub max_size: u64,
    /// 上次刷新时间（毫秒），0 = 从未
    #[serde(default)]
    pub last_fetched_ms: u64,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RssItem {
    pub guid: String,
    pub title: String,
    pub link: String,
    /// enclosure 地址（播客/种子直链）；空则退回 link
    #[serde(default)]
    pub enclosure: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub pub_date: String,
    #[serde(default)]
    pub fetched: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RssFeed {
    pub sub_id: String,
    pub items: Vec<RssItem>,
    /// 上次刷新抓到的条目数
    #[serde(default)]
    pub last_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct RssStore {
    pub subs: Vec<RssSubscription>,
    /// sub_id → 最近一次抓到的条目（新的在前，上限 MAX_ITEMS_PER_FEED）
    #[serde(default)]
    pub feeds: Vec<RssFeed>,
}

pub const MAX_ITEMS_PER_FEED: usize = 100;

pub struct RssState(pub Mutex<RssStore>);

impl Default for RssState {
    fn default() -> Self {
        Self(Mutex::new(load_store()))
    }
}

// ─────────────────────────── 存储 ───────────────────────────

fn store_file() -> PathBuf {
    let mut p = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    p.push("z-biz-tool-file");
    p.push("rss.json");
    p
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn load_store_from(path: &Path) -> RssStore {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return RssStore::default();
    };
    match serde_json::from_str::<RssStore>(&raw) {
        Ok(mut s) => {
            // 清洗：空 id / 空 url 直接丢弃，避免坏文件把整个面板拖死
            s.subs.retain(|x| !x.id.is_empty() && !x.url.is_empty());
            s.feeds.retain(|f| s.subs.iter().any(|x| x.id == f.sub_id));
            s
        }
        Err(_) => RssStore::default(),
    }
}

pub fn save_store_at(path: &Path, store: &RssStore) -> Result<(), String> {
    crate::atomic_write::atomic_write_json(path, store)
}

fn load_store() -> RssStore {
    load_store_from(&store_file())
}

fn save_store(store: &RssStore) -> Result<(), String> {
    save_store_at(&store_file(), store)
}

// ─────────────────────────── 解析 ───────────────────────────

/// 解析出的原始条目（未分配馈送归属/已读态）。
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedItem {
    pub guid: String,
    pub title: String,
    pub link: String,
    pub enclosure: String,
    pub size: u64,
    pub pub_date: String,
}

/// 文本事件累积器：Text / CData / GeneralRef 按出现顺序拼回字符串。
/// quick-xml 0.42 默认不展开 &amp; 等实体（单独发 GeneralRef 事件），
/// 这里统一在收集层展开，避免每个字段各写一遍。
struct TextAcc {
    out: String,
}

impl TextAcc {
    fn new() -> Self {
        Self { out: String::new() }
    }
    fn push_text(&mut self, s: &str) {
        self.out.push_str(s);
    }
    fn push_ref(&mut self, r: &quick_xml::events::BytesRef<'_>) {
        if let Ok(Some(ch)) = r.resolve_char_ref() {
            self.out.push(ch);
            return;
        }
        // 常见预定义实体；未知实体原样保留（宁可显示 &foo; 也不吞内容）
        match &**r {
            "amp" => self.out.push('&'),
            "lt" => self.out.push('<'),
            "gt" => self.out.push('>'),
            "quot" => self.out.push('"'),
            "apos" => self.out.push('\''),
            other => {
                self.out.push('&');
                self.out.push_str(other);
                self.out.push(';');
            }
        }
    }
    fn into_string(self) -> String {
        self.out.trim().to_string()
    }
}

/// 读属性值（已做实体展开与换行归一）。
fn attr(e: &quick_xml::events::BytesStart<'_>, name: &str) -> Option<String> {
    let a = e.try_get_attribute(name).ok().flatten()?;
    a.normalized_value(quick_xml::XmlVersion::Implicit1_0)
        .ok()
        .map(|c| c.into_owned())
}

/// RSS2.0 的 <link>url</link> 可能晚于 Atom 式 <link href>。Atom 里只认
/// rel=alternate（或无 rel）的那个当条目链接。
fn note_link(cur: &mut ParsedItem, href: &str, rel: &str) {
    let is_alt = rel.is_empty() || rel.eq_ignore_ascii_case("alternate");
    if is_alt {
        cur.link = href.to_string();
    } else if cur.link.is_empty() {
        cur.link = href.to_string();
    }
}

fn finish_item(cur: &mut ParsedItem, items: &mut Vec<ParsedItem>) {
    if cur.guid.trim().is_empty() {
        cur.guid = if !cur.link.trim().is_empty() {
            cur.link.trim().to_string()
        } else {
            format!("{}|{}", cur.title.trim(), cur.pub_date.trim())
        };
    }
    if cur.title.trim().is_empty() && cur.link.trim().is_empty() {
        return;
    }
    if cur.link.trim().is_empty() && !cur.enclosure.trim().is_empty() {
        cur.link = cur.enclosure.trim().to_string();
    }
    items.push(cur.clone());
}

fn blank_item() -> ParsedItem {
    ParsedItem {
        guid: String::new(),
        title: String::new(),
        link: String::new(),
        enclosure: String::new(),
        size: 0,
        pub_date: String::new(),
    }
}

/// 解析 RSS 2.0 / RSS 1.0（RDF）/ Atom 1.0，返回条目列表（按文件内出现顺序）。
pub fn parse_feed(xml: &str) -> Result<Vec<ParsedItem>, String> {
    use quick_xml::events::Event;
    use quick_xml::reader::Reader;

    let mut reader = Reader::from_str(xml);
    // 不开 trim_text：0.42 会在 GeneralRef 事件边界裁掉实体两侧空格
    // （"26.04 &amp; Friends" → "26.04&Friends"）。空白留到 TextAcc 拼完后统一 trim。
    // 源站 XML 经常不严格（裸 &、不配对的 end 标签），这里只在「能读」的范围内尽量解析
    reader.config_mut().allow_dangling_amp = true;
    reader.config_mut().check_end_names = false;

    let mut items: Vec<ParsedItem> = Vec::new();
    let mut in_item = false;
    // 进入 <item>/<entry> 时的嵌套深度；直接子字段在 item_depth + 1 层
    let mut item_depth: usize = 0;
    // 当前正在收集的字段：title/link/guid/pubDate/size
    let mut field: Option<&'static str> = None;
    let mut acc = TextAcc::new();
    let mut cur = blank_item();
    let mut saw_root = false;
    let mut depth: usize = 0;

    loop {
        let ev = reader
            .read_event()
            .map_err(|e| format!("XML 解析失败（偏移 {}）: {}", reader.buffer_position(), e))?;
        match ev {
            Event::Eof => break,
            Event::Start(e) => {
                saw_root = true;
                depth += 1;
                let lname = e.local_name().as_ref().to_ascii_lowercase();
                match lname.as_str() {
                    "item" | "entry" => {
                        in_item = true;
                        item_depth = depth;
                        cur = blank_item();
                        field = None;
                    }
                    _ if in_item && depth == item_depth + 1 => match lname.as_str() {
                        "title" => {
                            field = Some("title");
                            acc = TextAcc::new();
                        }
                        "link" => {
                            // 带 href 的 <link>（Atom 习惯）；否则走文本收集（RSS 习惯）
                            if let Some(h) = attr(&e, "href") {
                                let rel = attr(&e, "rel").unwrap_or_default();
                                note_link(&mut cur, &h, &rel);
                                field = None;
                            } else {
                                field = Some("link");
                                acc = TextAcc::new();
                            }
                        }
                        "guid" | "id" => {
                            field = Some("guid");
                            acc = TextAcc::new();
                        }
                        "pubdate" | "published" | "updated" | "date" => {
                            field = Some("pub_date");
                            acc = TextAcc::new();
                        }
                        "enclosure" => {
                            if let Some(u) = attr(&e, "url") {
                                cur.enclosure = u;
                            }
                            if let Some(l) = attr(&e, "length") {
                                cur.size = l.parse().unwrap_or(0);
                            }
                            field = None;
                        }
                        "size" | "length" => {
                            field = Some("size");
                            acc = TextAcc::new();
                        }
                        _ => field = None,
                    },
                    _ => {}
                }
            }
            Event::Empty(e) => {
                if !in_item {
                    continue;
                }
                let lname = e.local_name().as_ref().to_ascii_lowercase();
                match lname.as_str() {
                    "link" => {
                        if let Some(h) = attr(&e, "href") {
                            let rel = attr(&e, "rel").unwrap_or_default();
                            note_link(&mut cur, &h, &rel);
                        }
                    }
                    "enclosure" => {
                        if let Some(u) = attr(&e, "url") {
                            cur.enclosure = u;
                        }
                        if let Some(l) = attr(&e, "length") {
                            cur.size = l.parse().unwrap_or(0);
                        }
                    }
                    _ => {}
                }
            }
            Event::End(e) => {
                let lname = e.local_name().as_ref().to_ascii_lowercase();
                if lname == "item" || lname == "entry" {
                    finish_item(&mut cur, &mut items);
                    in_item = false;
                    field = None;
                } else if in_item && depth == item_depth + 1 {
                    if let Some(f) = field.take() {
                        let val = std::mem::replace(&mut acc, TextAcc::new()).into_string();
                        match f {
                            "title" => {
                                if cur.title.is_empty() {
                                    cur.title = val;
                                }
                            }
                            "link" => {
                                if cur.link.is_empty() {
                                    cur.link = val;
                                }
                            }
                            "guid" => {
                                if cur.guid.is_empty() {
                                    cur.guid = val;
                                }
                            }
                            "pub_date" => {
                                if cur.pub_date.is_empty() {
                                    cur.pub_date = val;
                                }
                            }
                            "size" => {
                                if cur.size == 0 {
                                    cur.size = val.parse().unwrap_or(0);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                depth = depth.saturating_sub(1);
            }
            Event::Text(t) => {
                if field.is_some() {
                    acc.push_text(&t.xml10_content());
                }
            }
            Event::CData(c) => {
                if field.is_some() {
                    acc.push_text(&c.xml10_content());
                }
            }
            Event::GeneralRef(r) => {
                if field.is_some() {
                    acc.push_ref(&r);
                }
            }
            _ => {}
        }
    }
    if !saw_root {
        return Err("不是有效的 RSS/Atom（没有找到任何元素）".to_string());
    }
    Ok(items)
}

// ─────────────────────────── 规则 ───────────────────────────

/// 订阅规则是否允许自动下载该条目（qBittorrent「RSS 自动下载规则」的最小面）。
pub fn matches_rule(sub: &RssSubscription, item: &ParsedItem) -> bool {
    let title = item.title.to_lowercase();
    if !sub.include_keywords.is_empty() {
        let hit = sub
            .include_keywords
            .iter()
            .any(|k| !k.trim().is_empty() && title.contains(&k.to_lowercase()));
        if !hit {
            return false;
        }
    }
    if sub
        .exclude_keywords
        .iter()
        .any(|k| !k.trim().is_empty() && title.contains(&k.to_lowercase()))
    {
        return false;
    }
    if item.size > 0 {
        if sub.min_size > 0 && item.size < sub.min_size {
            return false;
        }
        if sub.max_size > 0 && item.size > sub.max_size {
            return false;
        }
    }
    true
}

/// 把新条目并入已有列表：按 guid 去重，新条目前插，截断到 MAX_ITEMS_PER_FEED。
/// 返回（合并后的列表，新增条目）。
pub fn merge_items(existing: &[RssItem], incoming: &[ParsedItem], _sub_id: &str) -> (Vec<RssItem>, Vec<RssItem>) {
    let seen: HashSet<&str> = existing.iter().map(|i| i.guid.as_str()).collect();
    let mut fresh: Vec<RssItem> = Vec::new();
    let mut fresh_guids: HashSet<String> = HashSet::new();
    for p in incoming {
        if p.guid.trim().is_empty() || seen.contains(p.guid.as_str()) || !fresh_guids.insert(p.guid.clone()) {
            continue;
        }
        fresh.push(RssItem {
            guid: p.guid.clone(),
            title: p.title.clone(),
            link: p.link.clone(),
            enclosure: p.enclosure.clone(),
            size: p.size,
            pub_date: p.pub_date.clone(),
            fetched: false,
        });
    }
    let mut merged = fresh.clone();
    merged.extend(existing.iter().cloned());
    merged.truncate(MAX_ITEMS_PER_FEED);
    (merged, fresh)
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

// ─────────────────────────── 抓取 + aria2 ───────────────────────────

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) z-biz-tool-file/rss";

fn http_get(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("只支持 http/https 订阅地址".to_string());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .user_agent(UA)
        .build();
    let resp = agent.get(trimmed).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => format!("订阅源返回 HTTP {}", code),
        ureq::Error::Transport(t) => format!("抓取失败: {}", t.kind()),
    })?;
    let mut buf: Vec<u8> = Vec::new();
    resp.into_reader()
        .take(8 * 1024 * 1024)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取响应失败: {}", e))?;
    String::from_utf8(buf).map_err(|_| "订阅源不是 UTF-8 文本".to_string())
}

/// 发一条 aria2 JSON-RPC `aria2.addUri`，返回 gid。
fn aria2_add_uri(rpc_url: &str, secret: &str, uri: &str) -> Result<String, String> {
    let mut params: Vec<serde_json::Value> = vec![serde_json::json!([uri])];
    if !secret.is_empty() {
        params.insert(0, serde_json::json!(format!("token:{}", secret)));
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.addUri",
        "params": params,
    });
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .build();
    let resp = agent
        .post(rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("aria2 RPC 失败: {}", e))?
        .into_string()
        .map_err(|e| format!("解析 aria2 响应失败: {}", e))?;
    let v: serde_json::Value =
        serde_json::from_str(&resp).map_err(|e| format!("aria2 响应不是 JSON: {}", e))?;
    v.get("result")
        .and_then(|r| r.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("aria2 返回无 result: {}", resp))
}

/// 可下载地址：enclosure 优先（播客/种子直链），否则 entry link。
fn item_uri(p: &ParsedItem) -> &str {
    if !p.enclosure.trim().is_empty() {
        p.enclosure.trim()
    } else {
        p.link.trim()
    }
}

/// 核心刷新（同步）：抓取 → 解析 → 合并 → 按规则自动入队 → 写回 store。
/// `allow_auto=false` 时即使订阅开了 auto_download 也不入队（只看新条目）。
fn refresh_sub_locked(
    store: &mut RssStore,
    id: &str,
    rpc_url: &str,
    rpc_secret: &str,
    allow_auto: bool,
) -> Result<(RssFeed, usize, bool), String> {
    let sub_idx = store
        .subs
        .iter()
        .position(|s| s.id == id)
        .ok_or_else(|| "订阅不存在".to_string())?;
    let url = store.subs[sub_idx].url.clone();
    let xml = match http_get(&url) {
        Ok(x) => x,
        Err(e) => {
            store.subs[sub_idx].last_error = Some(e.clone());
            return Err(e);
        }
    };
    let parsed = match parse_feed(&xml) {
        Ok(p) => p,
        Err(e) => {
            store.subs[sub_idx].last_error = Some(e.clone());
            return Err(e);
        }
    };
    let count = parsed.len();
    let existing_idx = store.feeds.iter().position(|f| f.sub_id == id);
    let existing: Vec<RssItem> = existing_idx
        .map(|i| store.feeds[i].items.clone())
        .unwrap_or_default();
    let (mut merged, _fresh) = merge_items(&existing, &parsed, id);

    let auto = allow_auto && store.subs[sub_idx].auto_download;
    let mut queued_any = false;
    if auto {
        let sub_clone = store.subs[sub_idx].clone();
        let fresh_guids: HashSet<&str> = merged
            .iter()
            .filter(|m| !existing.iter().any(|e| e.guid == m.guid))
            .map(|m| m.guid.as_str())
            .collect();
        let mut queued: HashSet<String> = HashSet::new();
        for p in &parsed {
            if !fresh_guids.contains(p.guid.as_str()) || !matches_rule(&sub_clone, p) {
                continue;
            }
            let uri = item_uri(p);
            if !uri.is_empty() && aria2_add_uri(rpc_url, rpc_secret, uri).is_ok() {
                queued.insert(p.guid.clone());
            }
        }
        if !queued.is_empty() {
            queued_any = true;
            for it in merged.iter_mut() {
                if queued.contains(&it.guid) {
                    it.fetched = true;
                }
            }
        }
    }

    let feed = RssFeed {
        sub_id: id.to_string(),
        items: merged,
        last_count: count,
    };
    if let Some(i) = existing_idx {
        store.feeds[i] = feed.clone();
    } else {
        store.feeds.push(feed.clone());
    }
    store.subs[sub_idx].last_fetched_ms = now_ms();
    store.subs[sub_idx].last_error = None;
    let fresh_count = feed
        .items
        .iter()
        .filter(|m| !existing.iter().any(|e| e.guid == m.guid))
        .count();
    Ok((feed, fresh_count, queued_any))
}

/// 后台自动刷新：启动延迟 30s 后跑一次，之后每 30 分钟一次。
/// 只刷新 `auto_download=true` 的订阅；失败只记 last_error，不打断循环。
pub fn spawn_auto_refresh(app: tauri::AppHandle, rpc_url: String, rpc_secret: String) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::thread::Builder::new()
            .name("zbt-rss-autorefresh".to_string())
            .spawn(move || {
                std::thread::sleep(Duration::from_secs(30));
                loop {
                    let state = app.state::<RssState>();
                    let ids: Vec<String> = {
                        let guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
                        guard
                            .subs
                            .iter()
                            .filter(|s| s.auto_download)
                            .map(|s| s.id.clone())
                            .collect()
                    };
                    if !ids.is_empty() {
                        let mut queued_total = 0usize;
                        {
                            let mut guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
                            for id in &ids {
                                if let Ok((_feed, _fresh, queued)) =
                                    refresh_sub_locked(&mut guard, id, &rpc_url, &rpc_secret, true)
                                {
                                    if queued {
                                        queued_total += 1;
                                    }
                                }
                            }
                            let _ = save_store(&guard);
                        }
                        if queued_total > 0 {
                            use tauri::Emitter;
                            let _ = app.emit(
                                "rss-auto-downloaded",
                                serde_json::json!({ "feeds": queued_total }),
                            );
                        }
                    }
                    std::thread::sleep(Duration::from_secs(30 * 60));
                }
            })
            .ok();
    });
}

// ─────────────────────────── Tauri 命令 ───────────────────────────

#[tauri::command]
pub fn rss_list(state: tauri::State<RssState>) -> RssStore {
    let g = state.0.lock().unwrap_or_else(|e| e.into_inner());
    RssStore {
        subs: g.subs.clone(),
        feeds: g.feeds.clone(),
    }
}

#[tauri::command]
pub fn rss_add(
    url: String,
    name: Option<String>,
    auto_download: Option<bool>,
    state: tauri::State<RssState>,
) -> Result<RssSubscription, String> {
    let u = url.trim().to_string();
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("只支持 http/https 订阅地址".to_string());
    }
    let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if g.subs.iter().any(|s| s.url == u) {
        return Err("该订阅地址已在列表中".to_string());
    }
    let sub = RssSubscription {
        id: new_id(),
        name: name
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| default_name(&u)),
        url: u,
        auto_download: auto_download.unwrap_or(false),
        include_keywords: Vec::new(),
        exclude_keywords: Vec::new(),
        min_size: 0,
        max_size: 0,
        last_fetched_ms: 0,
        last_error: None,
    };
    g.subs.push(sub.clone());
    save_store(&g)?;
    Ok(sub)
}

fn default_name(url: &str) -> String {
    url.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty() && !s.contains('?'))
        .map(|s| s.to_string())
        .unwrap_or_else(|| url.to_string())
}

#[tauri::command]
pub fn rss_remove(id: String, state: tauri::State<RssState>) -> Result<(), String> {
    let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let before = g.subs.len();
    g.subs.retain(|s| s.id != id);
    g.feeds.retain(|f| f.sub_id != id);
    if g.subs.len() == before {
        return Err("订阅不存在".to_string());
    }
    save_store(&g)
}

#[tauri::command]
pub fn rss_update(sub: RssSubscription, state: tauri::State<RssState>) -> Result<RssSubscription, String> {
    let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let idx = g
        .subs
        .iter()
        .position(|s| s.id == sub.id)
        .ok_or_else(|| "订阅不存在".to_string())?;
    g.subs[idx] = sub.clone();
    save_store(&g)?;
    Ok(sub)
}

/// 刷新单个订阅（抓取 + 合并；订阅开了 auto_download 时新条目按规则自动入队 aria2）。
#[tauri::command]
pub async fn rss_refresh(id: String, app: tauri::AppHandle) -> Result<RssFeed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RssState>();
        let aria = app.state::<crate::aria2::Aria2State>();
        let rpc_url = aria.rpc_url.clone();
        let rpc_secret = aria.rpc_secret.clone();
        let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
        let res = refresh_sub_locked(&mut g, &id, &rpc_url, &rpc_secret, true);
        let _ = save_store(&g);
        res.map(|(feed, _, _)| feed)
    })
    .await
    .map_err(|e| format!("刷新任务中断: {}", e))?
}

/// 刷新全部订阅；单个失败不影响其它，返回成功/失败计数。
#[tauri::command]
pub async fn rss_refresh_all(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RssState>();
        let aria = app.state::<crate::aria2::Aria2State>();
        let rpc_url = aria.rpc_url.clone();
        let rpc_secret = aria.rpc_secret.clone();
        let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
        let ids: Vec<String> = g.subs.iter().map(|s| s.id.clone()).collect();
        let mut ok = 0usize;
        let mut errs: Vec<String> = Vec::new();
        for id in ids {
            match refresh_sub_locked(&mut g, &id, &rpc_url, &rpc_secret, true) {
                Ok(_) => ok += 1,
                Err(e) => errs.push(e),
            }
        }
        let _ = save_store(&g);
        Ok(serde_json::json!({ "ok": ok, "errors": errs }))
    })
    .await
    .map_err(|e| format!("刷新任务中断: {}", e))?
}

/// 手动把某条目送到 aria2 下载（走同一套 rpc）。
#[tauri::command]
pub fn rss_download_item(
    sub_id: String,
    guid: String,
    state: tauri::State<RssState>,
    aria: tauri::State<crate::aria2::Aria2State>,
) -> Result<String, String> {
    let mut g = state.0.lock().unwrap_or_else(|e| e.into_inner());
    // 先取地址，避免持有可变借用时再借 g 做保存
    let uri = {
        let feed = g
            .feeds
            .iter()
            .find(|f| f.sub_id == sub_id)
            .ok_or_else(|| "该订阅还没刷新过".to_string())?;
        let item = feed
            .items
            .iter()
            .find(|i| i.guid == guid)
            .ok_or_else(|| "条目不存在".to_string())?;
        let uri = if !item.enclosure.trim().is_empty() {
            item.enclosure.trim().to_string()
        } else {
            item.link.trim().to_string()
        };
        if uri.is_empty() {
            return Err("该条目没有可下载的链接".to_string());
        }
        uri
    };
    let gid = aria2_add_uri(&aria.rpc_url, &aria.rpc_secret, &uri)?;
    if let Some(feed) = g.feeds.iter_mut().find(|f| f.sub_id == sub_id) {
        if let Some(it) = feed.items.iter_mut().find(|i| i.guid == guid) {
            it.fetched = true;
        }
    }
    save_store(&g)?;
    Ok(gid)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RSS2: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>测试源</title>
  <link>https://example.com/</link>
  <item>
    <title>Ubuntu 26.04 &amp; Friends</title>
    <link>https://example.com/post/1</link>
    <guid isPermaLink="false">post-1</guid>
    <pubDate>Tue, 30 Dec 2026 08:00:00 +0000</pubDate>
    <enclosure url="https://example.com/files/ubuntu.iso" length="123456" type="application/x-bittorrent" />
  </item>
  <item>
    <title><![CDATA[第二篇 <嵌入> 标签]]></title>
    <link>https://example.com/post/2</link>
    <pubDate>Mon, 29 Dec 2026 08:00:00 +0000</pubDate>
  </item>
</channel></rss>"#;

    const ATOM: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom 源</title>
  <entry>
    <id>urn:uuid:1111</id>
    <title>Atom 第一条</title>
    <link rel="alternate" href="https://atom.example.com/a/1"/>
    <link rel="enclosure" href="https://atom.example.com/a/1.torrent"/>
    <updated>2026-12-30T10:00:00Z</updated>
  </entry>
  <entry>
    <id>urn:uuid:2222</id>
    <title type="html">Atom &lt;b&gt;第二条&lt;/b&gt;</title>
    <link href="https://atom.example.com/a/2"/>
    <updated>2026-12-29T10:00:00Z</updated>
  </entry>
</feed>"#;

    #[test]
    fn parse_rss2_items_with_entities_cdata_and_enclosure() {
        let items = parse_feed(RSS2).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].guid, "post-1");
        assert_eq!(items[0].title, "Ubuntu 26.04 & Friends");
        assert_eq!(items[0].link, "https://example.com/post/1");
        assert_eq!(items[0].enclosure, "https://example.com/files/ubuntu.iso");
        assert_eq!(items[0].size, 123456);
        assert!(items[0].pub_date.starts_with("Tue"));
        // CDATA 原样保留、guid 缺省回退 link
        assert_eq!(items[1].title, "第二篇 <嵌入> 标签");
        assert_eq!(items[1].guid, "https://example.com/post/2");
        assert_eq!(items[1].enclosure, "");
    }

    #[test]
    fn parse_atom_entries_prefer_alternate_and_unescape_html_title() {
        let items = parse_feed(ATOM).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].guid, "urn:uuid:1111");
        assert_eq!(items[0].title, "Atom 第一条");
        // alternate 优先于 rel=enclosure（后者不是条目页面）
        assert_eq!(items[0].link, "https://atom.example.com/a/1");
        assert_eq!(items[0].pub_date, "2026-12-30T10:00:00Z");
        assert_eq!(items[1].title, "Atom <b>第二条</b>");
        assert_eq!(items[1].link, "https://atom.example.com/a/2");
    }

    #[test]
    fn parse_rejects_non_xml() {
        assert!(parse_feed("").is_err());
        assert!(parse_feed("not xml at all").is_err());
    }

    #[test]
    fn merge_dedupes_by_guid_and_prepends_fresh() {
        let existing = vec![RssItem {
            guid: "g1".into(),
            title: "旧".into(),
            link: "https://e/1".into(),
            enclosure: String::new(),
            size: 0,
            pub_date: String::new(),
            fetched: true,
        }];
        let incoming = vec![
            ParsedItem {
                guid: "g2".into(),
                title: "新".into(),
                link: "https://e/2".into(),
                enclosure: String::new(),
                size: 0,
                pub_date: String::new(),
            },
            ParsedItem {
                guid: "g1".into(),
                title: "旧".into(),
                link: "https://e/1".into(),
                enclosure: String::new(),
                size: 0,
                pub_date: String::new(),
            },
        ];
        let (merged, fresh) = merge_items(&existing, &incoming, "s1");
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].guid, "g2");
        assert_eq!(merged.iter().map(|i| i.guid.as_str()).collect::<Vec<_>>(), vec!["g2", "g1"]);
        // 旧条目的 fetched 态保留
        assert!(merged[1].fetched);
    }

    #[test]
    fn merge_truncates_to_max_items() {
        let existing: Vec<RssItem> = (0..MAX_ITEMS_PER_FEED)
            .map(|i| RssItem {
                guid: format!("old-{i}"),
                title: "x".into(),
                link: String::new(),
                enclosure: String::new(),
                size: 0,
                pub_date: String::new(),
                fetched: false,
            })
            .collect();
        let incoming = vec![ParsedItem {
            guid: "new-1".into(),
            title: "y".into(),
            link: String::new(),
            enclosure: String::new(),
            size: 0,
            pub_date: String::new(),
        }];
        let (merged, _fresh) = merge_items(&existing, &incoming, "s1");
        assert_eq!(merged.len(), MAX_ITEMS_PER_FEED);
        assert_eq!(merged[0].guid, "new-1");
    }

    #[test]
    fn rule_keywords_and_size_bounds() {
        let mut sub = RssSubscription {
            id: "s".into(),
            name: "n".into(),
            url: "https://e/rss".into(),
            auto_download: true,
            include_keywords: vec!["ubuntu".into()],
            exclude_keywords: vec!["beta".into()],
            min_size: 1000,
            max_size: 10_000,
            last_fetched_ms: 0,
            last_error: None,
        };
        let item = |title: &str, size: u64| ParsedItem {
            guid: title.into(),
            title: title.into(),
            link: "https://e/1".into(),
            enclosure: String::new(),
            size,
            pub_date: String::new(),
        };
        assert!(!matches_rule(&sub, &item("Fedora 41", 5000)));
        assert!(matches_rule(&sub, &item("Ubuntu 26.04 LTS", 5000)));
        assert!(!matches_rule(&sub, &item("Ubuntu beta", 5000)));
        assert!(!matches_rule(&sub, &item("Ubuntu tiny", 10)));
        assert!(!matches_rule(&sub, &item("Ubuntu huge", 50_000)));
        // 大小未知（0）不受上下限约束
        assert!(matches_rule(&sub, &item("Ubuntu unknown size", 0)));
        // 空规则 = 全部放行
        sub.include_keywords.clear();
        sub.exclude_keywords.clear();
        assert!(matches_rule(&sub, &item("any", 5000)));
    }

    #[test]
    fn store_roundtrip_and_sanitize() {
        let dir = std::env::temp_dir().join(format!("zbt-rss-test-{}", new_id()));
        let path = dir.join("rss.json");
        let mut store = RssStore::default();
        store.subs.push(RssSubscription {
            id: "s1".into(),
            name: "源".into(),
            url: "https://example.com/rss".into(),
            auto_download: false,
            include_keywords: vec![],
            exclude_keywords: vec![],
            min_size: 0,
            max_size: 0,
            last_fetched_ms: 123,
            last_error: None,
        });
        store.feeds.push(RssFeed {
            sub_id: "s1".into(),
            items: vec![],
            last_count: 3,
        });
        save_store_at(&path, &store).unwrap();
        let back = load_store_from(&path);
        assert_eq!(back, store);
        // 孤儿 feed 被清掉
        let mut dirty = back.clone();
        dirty.feeds.push(RssFeed {
            sub_id: "不存在".into(),
            items: vec![],
            last_count: 0,
        });
        save_store_at(&path, &dirty).unwrap();
        let cleaned = load_store_from(&path);
        assert_eq!(cleaned.feeds.len(), 1);
        assert_eq!(cleaned.feeds[0].sub_id, "s1");
        // 坏 JSON 回退空库
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(load_store_from(&path), RssStore::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn http_get_rejects_non_http_scheme() {
        for bad in ["file:///etc/passwd", "ftp://x/y", "javascript:alert(1)", ""] {
            let err = http_get(bad).unwrap_err();
            assert!(err.contains("http"), "bad input {bad:?} → {err}");
        }
    }

    #[test]
    fn default_name_from_url() {
        assert_eq!(default_name("https://example.com/feeds/linux/"), "linux");
        assert_eq!(default_name("https://example.com/rss?x=1"), "https://example.com/rss?x=1");
    }
}
