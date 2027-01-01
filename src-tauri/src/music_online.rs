//! 在线音乐板块后端：网易云 + 酷我 两个音源。
//!
//! 对标 lx-music-desktop 的多源思路（搜索 / 播放直链 / 歌词 / 榜单），
//! 但所有 HTTP 都在 Rust 侧走 reqwest（WebView 的 fetch 有 CORS，且需要自定义
//! UA / Referer），前端只调 `music_online_*` 命令。
//!
//! 取舍说明：
//! - 网易云走公开的 `/api/cloudsearch/pc`、`/api/song/enhance/player/url`、
//!   `/api/song/lyric`、`/api/toplist`、`/api/playlist/detail`（无需 eapi 加密）；
//! - 酷我走 `search.kuwo.cn/r.s`、`antiserver.kuwo.cn/anti.s`、
//!   `mlyric.kuwo.cn`（zlib + base64 + XOR "yeelion" 的私有歌词格式）、
//!   `kbangserver.kuwo.cn/ksong.s`；
//! - 播放直链统一升成 https（网易云会回 http CDN，webview 里 https 同样可播）。

use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::io::Read as _;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(UA)
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicSong {
    pub source: String,
    pub id: String,
    pub name: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
    pub duration_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicSearchResult {
    pub songs: Vec<MusicSong>,
    pub total: u64,
    pub page: u32,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicLyric {
    pub lyric: String,
    pub tlyric: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicBoard {
    pub source: String,
    pub id: String,
    pub name: String,
    pub cover: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicBoardDetail {
    pub name: String,
    pub cover: String,
    pub description: String,
    pub songs: Vec<MusicSong>,
}

// ─────────────────────────── 通用小工具 ───────────────────────────

fn to_https(u: &str) -> String {
    if let Some(rest) = u.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        u.to_string()
    }
}

fn decode_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn join_names(v: &serde_json::Value, key: &str, name_key: &str) -> String {
    v.get(key)
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.get(name_key).and_then(|n| n.as_str()))
                .collect::<Vec<_>>()
                .join(" / ")
        })
        .unwrap_or_default()
}

// ─────────────────────────── 网易云 ───────────────────────────

fn map_wy_search_song(s: &serde_json::Value) -> Option<MusicSong> {
    let id = s.get("id")?.as_i64()?;
    Some(MusicSong {
        source: "wy".into(),
        id: id.to_string(),
        name: s.get("name")?.as_str().unwrap_or("").to_string(),
        artist: join_names(s, "ar", "name"),
        album: s
            .pointer("/al/name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        cover: s
            .pointer("/al/picUrl")
            .and_then(|x| x.as_str())
            .map(to_https)
            .unwrap_or_default(),
        duration_sec: s.get("dt").and_then(|x| x.as_u64()).unwrap_or(0) / 1000,
    })
}

fn map_wy_detail_song(t: &serde_json::Value) -> Option<MusicSong> {
    let id = t.get("id")?.as_i64()?;
    Some(MusicSong {
        source: "wy".into(),
        id: id.to_string(),
        name: t.get("name")?.as_str().unwrap_or("").to_string(),
        artist: join_names(t, "artists", "name"),
        album: t
            .pointer("/album/name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        cover: t
            .pointer("/album/picUrl")
            .and_then(|x| x.as_str())
            .map(to_https)
            .unwrap_or_default(),
        duration_sec: t.get("duration").and_then(|x| x.as_u64()).unwrap_or(0) / 1000,
    })
}

async fn wy_search(keyword: &str, page: u32, limit: u32) -> Result<MusicSearchResult, String> {
    let client = client()?;
    let offset = (page.saturating_sub(1)) * limit;
    let mut url = reqwest::Url::parse("https://music.163.com/api/cloudsearch/pc")
        .map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("s", keyword)
        .append_pair("type", "1")
        .append_pair("limit", &limit.to_string())
        .append_pair("offset", &offset.to_string());
    let v: serde_json::Value = client
        .get(url)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| format!("网易云搜索请求失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("网易云搜索响应解析失败: {e}"))?;
    if v.get("code").and_then(|c| c.as_i64()) != Some(200) {
        return Err(format!(
            "网易云搜索失败: code={}",
            v.get("code").and_then(|c| c.as_i64()).unwrap_or(-1)
        ));
    }
    let songs: Vec<MusicSong> = v
        .pointer("/result/songs")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(map_wy_search_song).collect())
        .unwrap_or_default();
    let total = v
        .pointer("/result/songCount")
        .and_then(|x| x.as_u64())
        .unwrap_or(songs.len() as u64);
    Ok(MusicSearchResult {
        has_more: (offset as u64 + songs.len() as u64) < total && !songs.is_empty(),
        songs,
        total,
        page,
    })
}

async fn wy_song_url(id: &str) -> Result<String, String> {
    let client = client()?;
    for br in ["320000", "128000"] {
        let url = format!(
            "https://music.163.com/api/song/enhance/player/url?ids=%5B{}%5D&br={}",
            id, br
        );
        let v: serde_json::Value = client
            .get(&url)
            .header("Referer", "https://music.163.com/")
            .send()
            .await
            .map_err(|e| format!("网易云取播放地址失败: {e}"))?
            .json()
            .await
            .map_err(|e| format!("网易云播放地址响应解析失败: {e}"))?;
        if let Some(u) = v
            .pointer("/data/0/url")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
        {
            return Ok(to_https(u));
        }
    }
    Err("该歌曲暂无可用播放地址（可能为会员/版权受限）".into())
}

async fn wy_lyric(id: &str) -> Result<MusicLyric, String> {
    let client = client()?;
    let url = format!(
        "https://music.163.com/api/song/lyric?id={}&lv=1&kv=1&tv=-1",
        id
    );
    let v: serde_json::Value = client
        .get(&url)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| format!("网易云歌词请求失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("网易云歌词响应解析失败: {e}"))?;
    let lyric = v
        .pointer("/lrc/lyric")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let tlyric = v
        .pointer("/tlyric/lyric")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    Ok(MusicLyric { lyric, tlyric })
}

async fn wy_boards() -> Result<Vec<MusicBoard>, String> {
    let client = client()?;
    let v: serde_json::Value = client
        .get("https://music.163.com/api/toplist")
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| format!("网易云榜单请求失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("网易云榜单响应解析失败: {e}"))?;
    let list = v
        .get("list")
        .and_then(|x| x.as_array())
        .ok_or("网易云榜单响应缺少 list")?;
    let boards = list
        .iter()
        .take(16)
        .filter_map(|b| {
            Some(MusicBoard {
                source: "wy".into(),
                id: b.get("id")?.as_i64()?.to_string(),
                name: b.get("name")?.as_str()?.to_string(),
                cover: b
                    .get("coverImgUrl")
                    .and_then(|x| x.as_str())
                    .map(to_https)
                    .unwrap_or_default(),
                description: b
                    .get("description")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect();
    Ok(boards)
}

async fn wy_board_detail(board_id: &str) -> Result<MusicBoardDetail, String> {
    let client = client()?;
    let url = format!("https://music.163.com/api/playlist/detail?id={}", board_id);
    let v: serde_json::Value = client
        .get(&url)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| format!("网易云榜单详情请求失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("网易云榜单详情响应解析失败: {e}"))?;
    let r = v.get("result").ok_or("网易云榜单详情缺少 result")?;
    let songs: Vec<MusicSong> = r
        .get("tracks")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(map_wy_detail_song).collect())
        .unwrap_or_default();
    Ok(MusicBoardDetail {
        name: r
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        cover: r
            .get("coverImgUrl")
            .and_then(|x| x.as_str())
            .map(to_https)
            .unwrap_or_default(),
        description: r
            .get("description")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        songs,
    })
}

// ─────────────────────────── 酷我 ───────────────────────────

/// 酷我搜索响应：正常是双引号 JSON，个别环境会混单引号 —— 先按 JSON 试，失败再替换。
fn parse_kw_json(text: &str) -> Result<serde_json::Value, String> {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
        return Ok(v);
    }
    let fixed = text.replace('\'', "\"");
    serde_json::from_str::<serde_json::Value>(&fixed).map_err(|e| format!("酷我响应解析失败: {e}"))
}

fn map_kw_search_song(item: &serde_json::Value) -> Option<MusicSong> {
    let rid = item.get("MUSICRID")?.as_str()?.replace("MUSIC_", "");
    let pic_short = item
        .get("web_albumpic_short")
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let cover = if pic_short.is_empty() {
        String::new()
    } else {
        format!("https://img1.kuwo.cn/star/albumcover/{}", pic_short)
    };
    let artist_raw = decode_entities(item.get("ARTIST").and_then(|x| x.as_str()).unwrap_or(""));
    Some(MusicSong {
        source: "kw".into(),
        id: rid,
        name: decode_entities(item.get("SONGNAME").and_then(|x| x.as_str()).unwrap_or("")),
        artist: artist_raw.replace('&', "、"),
        album: decode_entities(item.get("ALBUM").and_then(|x| x.as_str()).unwrap_or("")),
        cover,
        duration_sec: item
            .get("DURATION")
            .and_then(|x| x.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
    })
}

async fn kw_search(keyword: &str, page: u32, limit: u32) -> Result<MusicSearchResult, String> {
    let client = client()?;
    let mut url = reqwest::Url::parse("https://search.kuwo.cn/r.s").map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("client", "kt")
        .append_pair("all", keyword)
        .append_pair("pn", &page.saturating_sub(1).to_string())
        .append_pair("rn", &limit.to_string())
        .append_pair("uid", "794762570")
        .append_pair("ver", "kwplayer_ar_9.2.2.1")
        .append_pair("vipver", "1")
        .append_pair("show_copyright_off", "1")
        .append_pair("newver", "1")
        .append_pair("ft", "music")
        .append_pair("cluster", "0")
        .append_pair("strategy", "2012")
        .append_pair("encoding", "utf8")
        .append_pair("rformat", "json")
        .append_pair("vermerge", "1")
        .append_pair("mobi", "1")
        .append_pair("issubtitle", "1");
    let text = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("酷我搜索请求失败: {e}"))?
        .text()
        .await
        .map_err(|e| format!("酷我搜索响应读取失败: {e}"))?;
    let v = parse_kw_json(&text)?;
    let songs: Vec<MusicSong> = v
        .get("abslist")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(map_kw_search_song).collect())
        .unwrap_or_default();
    let total = v
        .get("TOTAL")
        .and_then(|x| {
            x.as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .or_else(|| x.as_u64())
        })
        .unwrap_or(songs.len() as u64);
    let offset = (page.saturating_sub(1) as u64) * limit as u64;
    Ok(MusicSearchResult {
        has_more: (offset + songs.len() as u64) < total && !songs.is_empty(),
        songs,
        total,
        page,
    })
}

async fn kw_song_url(id: &str) -> Result<String, String> {
    let client = client()?;
    for br in ["320kmp3", ""] {
        let mut url =
            reqwest::Url::parse("https://antiserver.kuwo.cn/anti.s").map_err(|e| e.to_string())?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("type", "convert_url")
                .append_pair("format", "mp3")
                .append_pair("response", "url")
                .append_pair("rid", &format!("MUSIC_{id}"));
            if !br.is_empty() {
                q.append_pair("br", br);
            }
        }
        let text = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("酷我取播放地址失败: {e}"))?
            .text()
            .await
            .map_err(|e| format!("酷我播放地址响应读取失败: {e}"))?;
        let t = text.trim();
        if t.starts_with("http") {
            return Ok(t.to_string());
        }
    }
    Err("该歌曲暂无可用播放地址".into())
}

/// 酷我私有歌词：`TP=content\r\nlrcx=1\r\n\r\n` + zlib( base64( XOR("yeelion") ) )
fn decode_kw_lyric(raw: &[u8]) -> Result<String, String> {
    let head = String::from_utf8_lossy(&raw[..raw.len().min(16)]);
    if !head.starts_with("TP=content") {
        return Err("酷我歌词响应格式异常".into());
    }
    let sep = b"\r\n\r\n";
    let pos = raw
        .windows(sep.len())
        .position(|w| w == sep)
        .ok_or("酷我歌词响应缺少头部结束符")?;
    let payload = &raw[pos + sep.len()..];
    let mut dec = flate2::read::ZlibDecoder::new(payload);
    let mut inflated = Vec::new();
    dec.read_to_end(&mut inflated)
        .map_err(|e| format!("酷我歌词解压失败: {e}"))?;
    let b64 = String::from_utf8_lossy(&inflated);
    let data = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("酷我歌词 base64 解码失败: {e}"))?;
    let key = b"yeelion";
    let out: Vec<u8> = data
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ key[i % key.len()])
        .collect();
    String::from_utf8(out).map_err(|e| format!("酷我歌词 UTF-8 解码失败: {e}"))
}

fn format_ts(sec: f64) -> String {
    let m = (sec / 60.0).floor() as u64;
    let s = sec - (m as f64) * 60.0;
    format!("{:02}:{:06.3}", m, s)
}

/// 解析酷我 LRC：去掉行内逐字时间标签 `<123,456>`，重复时间戳的第二行作为翻译。
fn parse_kw_lrc(text: &str) -> MusicLyric {
    let word_tag = Regex::new(r"<(-?\d+),(-?\d+)(?:,-?\d+)?>").unwrap();
    let line_ts = Regex::new(r"^\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]\s*(.*)$").unwrap();
    let mut tags: Vec<String> = Vec::new();
    let mut lyric_lines: Vec<(f64, String)> = Vec::new();
    let mut trans_lines: Vec<(f64, String)> = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(c) = line_ts.captures(line) {
            let m: f64 = c[1].parse().unwrap_or(0.0);
            let s: f64 = c[2].parse().unwrap_or(0.0);
            let frac_str = c.get(3).map(|x| x.as_str()).unwrap_or("");
            let frac: f64 = match frac_str.len() {
                0 => 0.0,
                1 => frac_str.parse::<f64>().unwrap_or(0.0) / 10.0,
                2 => frac_str.parse::<f64>().unwrap_or(0.0) / 100.0,
                _ => frac_str.parse::<f64>().unwrap_or(0.0) / 1000.0,
            };
            let ts = m * 60.0 + s + frac;
            let body = word_tag.replace_all(&c[4], "").trim().to_string();
            if body.is_empty() {
                continue;
            }
            if lyric_lines.iter().any(|(t, _)| (*t - ts).abs() < 0.001) {
                trans_lines.push((ts, body));
            } else {
                lyric_lines.push((ts, body));
            }
        } else if line.starts_with('[') && line.contains(':') && line.ends_with(']') {
            tags.push(line.to_string());
        }
    }
    let mut lyric = String::new();
    for t in &tags {
        lyric.push_str(t);
        lyric.push('\n');
    }
    for (t, body) in &lyric_lines {
        lyric.push_str(&format!("[{}]{}\n", format_ts(*t), body));
    }
    let mut tlyric = String::new();
    for (t, body) in &trans_lines {
        tlyric.push_str(&format!("[{}]{}\n", format_ts(*t), body));
    }
    MusicLyric { lyric, tlyric }
}

async fn kw_lyric(id: &str) -> Result<MusicLyric, String> {
    let client = client()?;
    let url = format!(
        "https://mlyric.kuwo.cn/mobi.s?f=web&type=lyric&lrcx=1&rid={}&encode=utf8",
        id
    );
    let bytes = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("酷我歌词请求失败: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("酷我歌词响应读取失败: {e}"))?;
    let text = decode_kw_lyric(&bytes)?;
    Ok(parse_kw_lrc(&text))
}

const KW_BOARDS: &[(&str, &str, &str)] = &[
    ("93", "飙升榜", "一周内播放次数涨幅最高的歌曲"),
    ("16", "热歌榜", "酷我最热门的歌曲"),
    ("17", "新歌榜", "最新发行的热门单曲"),
    ("158", "抖音热歌榜", "抖音热门歌曲"),
    ("284", "热评榜", "评论热度最高的歌曲"),
    ("104", "华语榜", "华语流行金曲"),
    ("182", "粤语榜", "粤语流行金曲"),
    ("22", "欧美榜", "欧美流行金曲"),
    ("184", "韩语榜", "韩语流行金曲"),
    ("183", "日语榜", "日语流行金曲"),
    ("26", "经典怀旧榜", "经典老歌"),
    ("242", "电音榜", "电音热歌"),
    ("278", "古风音乐榜", "古风音乐精选"),
    ("290", "ACG新歌榜", "二次元新歌"),
    ("64", "影视金曲榜", "影视剧原声"),
    ("176", "DJ嗨歌榜", "DJ 热歌"),
    ("255", "KTV点唱榜", "KTV 热门点唱"),
    ("292", "铃声榜", "热门铃声"),
];

async fn kw_boards() -> Result<Vec<MusicBoard>, String> {
    Ok(KW_BOARDS
        .iter()
        .map(|(id, name, desc)| MusicBoard {
            source: "kw".into(),
            id: id.to_string(),
            name: name.to_string(),
            cover: format!(
                "https://img1.kuwo.cn/star/mboxAlbum/BangPic/small/au_{}_30.jpg",
                id
            ),
            description: desc.to_string(),
        })
        .collect())
}

async fn kw_board_detail(board_id: &str, limit: u32) -> Result<MusicBoardDetail, String> {
    let client = client()?;
    let url = format!(
        "https://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=0&rn={}&type=bang&data=content&id={}&show_copyright_off=0&pcmp4=1&isbang=1",
        limit, board_id
    );
    let v: serde_json::Value = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("酷我榜单请求失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("酷我榜单响应解析失败: {e}"))?;
    let songs: Vec<MusicSong> = v
        .get("musiclist")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| {
                    let id = s.get("id")?.as_str()?.to_string();
                    Some(MusicSong {
                        source: "kw".into(),
                        id,
                        name: decode_entities(s.get("name")?.as_str().unwrap_or("")),
                        artist: decode_entities(
                            s.get("artist").and_then(|x| x.as_str()).unwrap_or(""),
                        )
                        .replace('&', "、"),
                        album: decode_entities(
                            s.get("album").and_then(|x| x.as_str()).unwrap_or(""),
                        ),
                        cover: String::new(),
                        duration_sec: s
                            .get("song_duration")
                            .and_then(|x| x.as_str())
                            .and_then(|x| x.parse().ok())
                            .unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(MusicBoardDetail {
        name: v
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        cover: v
            .get("pic")
            .and_then(|x| x.as_str())
            .map(to_https)
            .unwrap_or_default(),
        description: v
            .get("info")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        songs,
    })
}

// ─────────────────────────── 命令层 ───────────────────────────

#[tauri::command]
pub async fn music_online_search(
    source: String,
    keyword: String,
    page: Option<u32>,
    limit: Option<u32>,
) -> Result<MusicSearchResult, String> {
    let page = page.unwrap_or(1).max(1);
    let limit = limit.unwrap_or(30).clamp(1, 100);
    let kw = keyword.trim();
    if kw.is_empty() {
        return Err("请输入搜索关键词".into());
    }
    match source.as_str() {
        "wy" => wy_search(kw, page, limit).await,
        "kw" => kw_search(kw, page, limit).await,
        other => Err(format!("未知音源: {other}")),
    }
}

#[tauri::command]
pub async fn music_online_url(source: String, song_id: String) -> Result<String, String> {
    match source.as_str() {
        "wy" => wy_song_url(&song_id).await,
        "kw" => kw_song_url(&song_id).await,
        other => Err(format!("未知音源: {other}")),
    }
}

#[tauri::command]
pub async fn music_online_lyric(source: String, song_id: String) -> Result<MusicLyric, String> {
    match source.as_str() {
        "wy" => wy_lyric(&song_id).await,
        "kw" => kw_lyric(&song_id).await,
        other => Err(format!("未知音源: {other}")),
    }
}

#[tauri::command]
pub async fn music_online_boards(source: String) -> Result<Vec<MusicBoard>, String> {
    match source.as_str() {
        "wy" => wy_boards().await,
        "kw" => kw_boards().await,
        other => Err(format!("未知音源: {other}")),
    }
}

#[tauri::command]
pub async fn music_online_board_songs(
    source: String,
    board_id: String,
    limit: Option<u32>,
) -> Result<MusicBoardDetail, String> {
    let limit = limit.unwrap_or(50).clamp(1, 100);
    match source.as_str() {
        "wy" => wy_board_detail(&board_id).await,
        "kw" => kw_board_detail(&board_id, limit).await,
        other => Err(format!("未知音源: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_upgrade_works() {
        assert_eq!(
            to_https("http://m801.music.126.net/a.mp3"),
            "https://m801.music.126.net/a.mp3"
        );
        assert_eq!(to_https("https://x/y"), "https://x/y");
    }

    #[test]
    fn entities_decode() {
        assert_eq!(decode_entities("A&nbsp;B &amp; C&amp;D"), "A B & C&D");
    }

    #[test]
    fn kw_lrc_strips_word_timings_and_splits_translation() {
        let raw = "[kuwo:127]\n[ti:晴天]\n[ar:周杰伦]\n[00:00.000]<1120,-1120>晴<2400,160>天<3680,1440>\n[00:02.250]<3150,-3150>词<6750,450>：\n[00:02.250]translation\n";
        let out = parse_kw_lrc(raw);
        assert!(out.lyric.contains("[00:00.000]晴天"), "{}", out.lyric);
        assert!(out.lyric.contains("[00:02.250]词："), "{}", out.lyric);
        assert!(
            out.tlyric.contains("[00:02.250]translation"),
            "{}",
            out.tlyric
        );
        // 逐字时间标签必须被清掉
        assert!(!out.lyric.contains("<1120"));
    }

    #[test]
    fn map_wy_search_song_reads_fields() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"id":123,"name":"晴天","ar":[{"name":"周杰伦"}],"al":{"name":"叶惠美","picUrl":"http://p1.music.126.net/a.jpg"},"dt":269000}"#,
        )
        .unwrap();
        let s = map_wy_search_song(&v).unwrap();
        assert_eq!(s.id, "123");
        assert_eq!(s.artist, "周杰伦");
        assert_eq!(s.album, "叶惠美");
        assert_eq!(s.duration_sec, 269);
        assert!(s.cover.starts_with("https://"));
    }

    #[test]
    fn map_kw_search_song_reads_fields() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"MUSICRID":"MUSIC_228908","SONGNAME":"晴天","ARTIST":"周杰伦","ALBUM":"叶惠美","DURATION":"269","web_albumpic_short":"120/s4s86/18/x.jpg"}"#,
        )
        .unwrap();
        let s = map_kw_search_song(&v).unwrap();
        assert_eq!(s.id, "228908");
        assert_eq!(s.name, "晴天");
        assert_eq!(s.duration_sec, 269);
        assert!(s.cover.starts_with("https://img1.kuwo.cn/"));
    }
}
