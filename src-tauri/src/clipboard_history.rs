//! 剪贴板历史（Ctrl+Shift+V 唤起）。
//!
//! 后台线程每 1.2 秒轮询一次系统剪贴板：文本直接存；图片落盘为 PNG
//! （只存 `AppData/Local/z-biz-tool-file/clipboard-history/`），条目元数据
//! 记 JSON。上限 100 条，满则丢最旧。写回（用户点历史条目）也走同一份
//! 指纹去重 —— 自己写回的内容不会当成"新内容"再记一遍。
//!
//! 为什么不用 tauri-plugin-clipboard-manager：它面向"前端主动读写一次"，
//! 没有"持续监听"的形状；arboard 在标准线程里轮询是最省事也最稳的形状
//! （Windows 剪贴板被占用时 `Clipboard::new()` 会失败，按一次跳过处理）。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_ENTRIES: usize = 100;
const POLL_INTERVAL: Duration = Duration::from_millis(1200);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEntry {
    pub id: String,
    /// "text" | "image"
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 图片条目的 PNG 落盘绝对路径
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_path: Option<String>,
    pub size_bytes: u64,
    pub timestamp_ms: i64,
}

#[derive(Default)]
pub struct HistoryState(pub Mutex<Option<Vec<ClipboardEntry>>>);

fn store_file() -> PathBuf {
    let mut p = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    p.push("z-biz-tool-file");
    p.push("clipboard-history.json");
    p
}

fn image_dir() -> PathBuf {
    let mut p = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    p.push("z-biz-tool-file");
    p.push("clipboard-history");
    p
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn fingerprint(bytes: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// 剪贴板序列号：系统级、每次内容变更自增。读取它**不需要打开剪贴板**，
/// 是「内容变了才去开」的闸门 —— 轮询线程靠它与 WebView2 写剪贴板互不干扰。
#[cfg(windows)]
fn clipboard_sequence() -> u32 {
    // GetClipboardSequenceNumber 无需 OpenClipboard，永不阻塞
    unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

#[cfg(not(windows))]
fn clipboard_sequence() -> u32 {
    // 非 Windows 没有 cheap 的序列号：退回无条件轮询（让闸门恒"变"）
    let mut hasher = DefaultHasher::new();
    now_ms().hash(&mut hasher);
    hasher.finish() as u32
}

fn load() -> Vec<ClipboardEntry> {
    let Ok(text) = std::fs::read_to_string(store_file()) else {
        return Vec::new();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save(entries: &[ClipboardEntry]) {
    if let Ok(json) = serde_json::to_string(entries) {
        let _ = std::fs::write(store_file(), json);
    }
}

/// 顶部插入新条目；与队首指纹相同视为重复（含我们自己写回的内容）。
fn push_new(entries: &mut Vec<ClipboardEntry>, entry: ClipboardEntry, fp: &str) -> bool {
    if let Some(top) = entries.first() {
        let top_fp = if top.kind == "text" {
            fingerprint(top.text.as_deref().unwrap_or_default().as_bytes())
        } else {
            top.id.trim_start_matches("img-").to_string()
        };
        if top_fp == fp {
            return false;
        }
    }
    entries.insert(0, entry);
    entries.truncate(MAX_ENTRIES);
    // 被挤出界外的图片文件顺手清掉，避免 clip-history 目录无限涨
    if let Ok(dir) = std::fs::read_dir(image_dir()) {
        let live: Vec<String> = entries
            .iter()
            .filter_map(|e| e.image_path.clone())
            .collect();
        for f in dir.filter_map(Result::ok) {
            let p = f.path();
            let Some(ps) = p.to_str() else { continue };
            if !live.iter().any(|l| l == ps) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
    true
}

/// 轮询线程主体：从 app 启动跑到进程退出。
pub fn spawn_watcher() {
    std::thread::spawn(|| {
        let mut last_fp = String::new();
        let mut last_seq: u32 = 0;
        // 复用同一个 Clipboard：Windows 上它内部有自己的消息窗口，
        // 反复 new/丢弃既浪费又放大「打开剪贴板」的窗口期
        let mut clipboard: Option<arboard::Clipboard> = arboard::Clipboard::new().ok();
        loop {
            std::thread::sleep(POLL_INTERVAL);
            // 剪贴板没变就绝不打开。GetClipboardSequenceNumber 不需要打开剪贴板，
            // 不会和 WebView2 写剪贴板（截图「复制」）互斥 —— 曾经无脑每 1.2s
            // new 一次，撞上用户点复制就把人家的写掐掉了。
            let seq = clipboard_sequence();
            if seq == last_seq {
                continue;
            }
            last_seq = seq;
            if clipboard.is_none() {
                // 上次没建起来（剪贴板被占用等），这个周期再试一次
                clipboard = arboard::Clipboard::new().ok();
            }
            let Some(cl) = clipboard.as_mut() else {
                continue;
            };
            // 文本优先
            if let Ok(text) = cl.get_text() {
                let text = text.trim_end_matches(['\r', '\n']).to_string();
                if text.is_empty() {
                    continue;
                }
                let fp = fingerprint(text.as_bytes());
                if fp == last_fp {
                    continue;
                }
                last_fp = fp.clone();
                let mut entries = load();
                let id = format!("txt-{}", now_ms());
                let accepted = push_new(
                    &mut entries,
                    ClipboardEntry {
                        id: id.clone(),
                        kind: "text".to_string(),
                        text: Some(text.clone()),
                        image_path: None,
                        size_bytes: text.len() as u64,
                        timestamp_ms: now_ms(),
                    },
                    &fp,
                );
                if accepted {
                    save(&entries);
                }
                continue;
            }
            // 图片次之：落盘 PNG，条目只存路径
            if let Ok(img) = cl.get_image() {
                let (w, h) = (img.width as usize, img.height as usize);
                if w == 0 || h == 0 || w * h > 4096 * 4096 {
                    continue;
                }
                let rgba = image::RgbaImage::from_fn(w as u32, h as u32, |x, y| {
                    let i = (y as usize * w + x as usize) * 4;
                    image::Rgba([
                        img.bytes.get(i).copied().unwrap_or(0),
                        img.bytes.get(i + 1).copied().unwrap_or(0),
                        img.bytes.get(i + 2).copied().unwrap_or(0),
                        img.bytes.get(i + 3).copied().unwrap_or(255),
                    ])
                });
                let fp = fingerprint(&img.bytes);
                if fp == last_fp {
                    continue;
                }
                let dir = image_dir();
                let _ = std::fs::create_dir_all(&dir);
                let ts = now_ms();
                let path = dir.join(format!("{ts}.png"));
                if image::DynamicImage::ImageRgba8(rgba)
                    .save_with_format(&path, image::ImageFormat::Png)
                    .is_err()
                {
                    continue;
                }
                last_fp = fp.clone();
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let mut entries = load();
                let accepted = push_new(
                    &mut entries,
                    ClipboardEntry {
                        id: format!("img-{}", fp),
                        kind: "image".to_string(),
                        text: None,
                        image_path: Some(path.to_string_lossy().into_owned()),
                        size_bytes: size,
                        timestamp_ms: ts,
                    },
                    &fp,
                );
                if accepted {
                    save(&entries);
                }
            }
        }
    });
}

/// 把历史条目写回剪贴板（文本直接写；图片从 PNG 解码后写）。
pub fn write_back(entry: &ClipboardEntry) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败: {e}"))?;
    match entry.kind.as_str() {
        "text" => {
            let text = entry
                .text
                .clone()
                .ok_or_else(|| "条目缺少文本内容".to_string())?;
            clipboard
                .set_text(text)
                .map_err(|e| format!("写回文本失败: {e}"))
        }
        "image" => {
            let path = entry
                .image_path
                .clone()
                .ok_or_else(|| "条目缺少图片路径".to_string())?;
            let raw = std::fs::read(&path).map_err(|e| format!("读取图片失败: {e}"))?;
            let img = image::load_from_memory(&raw).map_err(|e| format!("解码图片失败: {e}"))?;
            let rgba = img.to_rgba8();
            let (w, h) = (rgba.width() as usize, rgba.height() as usize);
            clipboard
                .set_image(arboard::ImageData {
                    width: w,
                    height: h,
                    bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                })
                .map_err(|e| format!("写回图片失败: {e}"))
        }
        other => Err(format!("未知条目类型: {other}")),
    }
}

/// 删除条目（图片条目连文件一起删）。
pub fn remove_entry(id: &str) {
    let mut entries = load();
    if let Some(pos) = entries.iter().position(|e| e.id == id) {
        let entry = entries.remove(pos);
        if let Some(p) = &entry.image_path {
            let _ = std::fs::remove_file(p);
        }
        save(&entries);
    }
}

/// 全库大小（图片落盘的总量，给面板底栏展示）。
pub fn total_size() -> u64 {
    load().iter().map(|e| e.size_bytes).sum()
}

/// 全部清空（含图片文件）。
pub fn clear_all() {
    let _ = std::fs::remove_file(store_file());
    let _ = std::fs::remove_dir_all(image_dir());
}

/// 把图片条目转成 dataURL 给前端 <img> 直接显示。
pub fn entry_image_data_url(entry: &ClipboardEntry) -> Option<String> {
    let path = entry.image_path.as_ref()?;
    let raw = std::fs::read(path).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_new_dedupes_by_fingerprint_and_caps() {
        let mut entries: Vec<ClipboardEntry> = Vec::new();
        let mk = |i: usize| ClipboardEntry {
            id: format!("txt-{i}"),
            kind: "text".to_string(),
            text: Some(format!("内容{i}")),
            image_path: None,
            size_bytes: 4,
            timestamp_ms: i as i64,
        };
        let fp1 = fingerprint("内容1".as_bytes());
        assert!(push_new(&mut entries, mk(1), &fp1));
        // 同指纹不重复
        assert!(!push_new(&mut entries, mk(1), &fp1));
        assert_eq!(entries.len(), 1);
        for i in 2..=150 {
            push_new(&mut entries, mk(i), &fingerprint(format!("内容{i}").as_bytes()));
        }
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries[0].id, "txt-150", "最新的在前");
    }
}

// ───────────────────────── Tauri 命令 ─────────────────────────

/// 列出剪贴板历史（新→旧）。
#[tauri::command]
pub fn clipboard_history_list(state: tauri::State<'_, HistoryState>) -> Vec<ClipboardEntry> {
    let entries = load();
    if let Ok(mut slot) = state.0.lock() {
        *slot = Some(entries.clone());
    }
    entries
}

/// 把指定条目写回剪贴板。
#[tauri::command]
pub fn clipboard_history_write(id: String) -> Result<(), String> {
    let entry = load()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("条目不存在: {id}"))?;
    write_back(&entry)
}

/// 删除一条历史。
#[tauri::command]
pub fn clipboard_history_remove(id: String) -> Result<(), String> {
    remove_entry(&id);
    Ok(())
}

/// 清空全部历史。
#[tauri::command]
pub fn clipboard_history_clear() -> Result<(), String> {
    clear_all();
    Ok(())
}

/// 图片条目的 dataURL（前端 <img> 直接显示）。
#[tauri::command]
pub fn clipboard_history_image(id: String) -> Result<Option<String>, String> {
    let entry = load()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("条目不存在: {id}"))?;
    Ok(entry_image_data_url(&entry))
}
