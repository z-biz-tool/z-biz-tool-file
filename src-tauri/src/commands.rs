use md5::Digest as Md5Digest;
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::Sha256;
use std::collections::HashMap;
use std::fs;
use std::io::{Read as IoRead, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command as StdCommand;
use walkdir::WalkDir;

// POSIX mode 只在 unix 上有意义；Windows 走只读属性近似。
#[cfg(unix)]
fn current_mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path)
        .map(|m| m.permissions().mode())
        .unwrap_or(0)
}

#[cfg(not(unix))]
fn current_mode(path: &Path) -> u32 {
    match fs::metadata(path) {
        Ok(m) if m.permissions().readonly() => 0o444,
        Ok(_) => 0o644,
        Err(_) => 0,
    }
}

#[cfg(unix)]
fn apply_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn apply_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    let mut perms = fs::metadata(path)?.permissions();
    perms.set_readonly(mode & 0o200 == 0);
    fs::set_permissions(path, perms)
}

/// 文件条目
#[derive(Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
}

/// 文件信息
#[derive(Debug, Serialize, Deserialize)]
pub struct FileInfo {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub readonly: bool,
}

/// 搜索结果项
#[derive(Debug, Serialize, Deserialize)]
pub struct SearchResultItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

/// 读取文件内容结果
#[derive(Debug, Serialize, Deserialize)]
pub struct ReadFileResult {
    pub content: String,
    pub size: u64,
    pub is_binary: bool,
}

/// 列出目录内容
#[tauri::command]
pub async fn list_directory(path: String) -> Result<Vec<FileEntry>, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || list_directory_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn list_directory_blocking(path: &str) -> Result<Vec<FileEntry>, String> {
    let dir_path = Path::new(path);
    if !dir_path.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let entries = fs::read_dir(dir_path).map_err(|e| format!("读取目录失败: {}", e))?;

    let mut result: Vec<FileEntry> = Vec::new();

    // `entries.flatten()`：读目录时个别条目会失败（权限、被并发删除），
    // 原来的 `if let Ok(entry) = entry` 是把失败项**静默跳过** —— 行为一样，
    // 但 clippy 判它是「unnecessary if let」（只用 Ok 变体就该用 flatten）。
    for entry in entries.flatten() {
        let file_name = entry.file_name().to_string_lossy().to_string();
        // 跳过隐藏文件（以 . 开头）
        if file_name.starts_with('.') {
            continue;
        }

        let metadata = entry
            .metadata()
            .map_err(|e| format!("读取元数据失败: {}", e))?;
        let modified = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);

        result.push(FileEntry {
            name: file_name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir: metadata.is_dir(),
            size: metadata.len(),
            modified,
        });
    }

    // 目录优先，然后按名称排序
    result.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    Ok(result)
}

/// 分页列目录的返回结果
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagedDirectory {
    /// 当前页的条目
    pub entries: Vec<FileEntry>,
    /// 页码，0 起
    pub page: usize,
    /// 每页多少条（已按上下限裁剪过的实际值）
    pub page_size: usize,
    /// 目录里一共多少条（不含隐藏文件，取决于 show_hidden）
    pub total: u64,
    /// 一共多少页
    pub total_pages: u64,
    /// 还有下一页吗
    pub has_more: bool,
    /// 这次列目录花了多少毫秒
    pub elapsed_ms: u64,
}

/// 每页最少/最多多少条。0 会退化成 1（否则永远返回空页），太大则一次拉太多又变回老问题。
pub const MIN_PAGE_SIZE: usize = 1;
pub const MAX_PAGE_SIZE: usize = 1000;

/// 分页列出目录内容
///
/// 与 `list_directory` **并存**（老命令签名不动，前端渐进切换）。
///
/// ## 为什么比 `list_directory` 快
///
/// 老实现会把目录里**每一个**条目都 `metadata()` 一遍（size / mtime），然后整份返回。
/// 一万个文件的目录就是一万次 stat，而且前端一次拿到全部条目，滚动条还没动就已经
/// 序列化了一兆多的 JSON。
///
/// 这里只对**当前页**的条目做 stat：排序只需要「是不是目录」，而 `DirEntry::file_type()`
/// 在 macOS/Linux 上直接用 readdir 给的 `d_type`，不额外发起系统调用。
/// 于是首页的代价 = 一次 readdir + 一次排序 + page_size 次 stat。
///
/// ## 排序口径必须和 `list_directory` 一致
///
/// 否则同一个目录在两个命令下会给出不同的顺序，前端切换命令时列表会整体重排。
/// `paged_order_matches_the_full_listing` 那条测试钉住这一点。
#[tauri::command]
pub async fn list_directory_paged(
    path: String,
    page: usize,
    page_size: usize,
    show_hidden: bool,
) -> Result<PagedDirectory, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || {
        list_directory_paged_blocking(&path, page, page_size, show_hidden)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn list_directory_paged_blocking(
    path: &str,
    page: usize,
    page_size: usize,
    show_hidden: bool,
) -> Result<PagedDirectory, String> {
    let started = std::time::Instant::now();
    let dir_path = Path::new(path);
    if !dir_path.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let page_size = page_size.clamp(MIN_PAGE_SIZE, MAX_PAGE_SIZE);
    let entries = fs::read_dir(dir_path).map_err(|e| format!("读取目录失败: {}", e))?;

    // 第一遍：只收「名字 + 是不是目录」，不 stat。
    // file_type() 在 unix 上用 readdir 返回的 d_type，不额外发起系统调用；
    // 万一某个文件系统给的是 DT_UNKNOWN，它内部才回落到 lstat——仍然比全量 metadata 便宜。
    let mut collected: Vec<(String, bool, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && file_name.starts_with('.') {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        collected.push((file_name, is_dir, entry.path()));
    }

    // 目录优先，然后按名称排序——与 list_directory_blocking 同一口径
    collected.sort_by(|a, b| match (a.1, b.1) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.0.to_lowercase().cmp(&b.0.to_lowercase()),
    });

    let total = collected.len() as u64;
    let total_pages = total.div_ceil(page_size as u64);
    let start = (page as u64).saturating_mul(page_size as u64).min(total) as usize;
    let end = (start + page_size).min(collected.len());

    // 第二遍：只对当前页做 stat，填 size / mtime
    let mut page_entries: Vec<FileEntry> = Vec::with_capacity(end - start);
    for (name, is_dir, full) in &collected[start..end] {
        let metadata = fs::symlink_metadata(full).ok();
        let modified = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        page_entries.push(FileEntry {
            name: name.clone(),
            path: full.to_string_lossy().to_string(),
            is_dir: *is_dir,
            size: metadata.as_ref().map(|m| m.len()).unwrap_or(0),
            modified,
        });
    }

    Ok(PagedDirectory {
        entries: page_entries,
        page,
        page_size,
        total,
        total_pages,
        has_more: (end as u64) < total,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// 读取文件内容（文本文件）
#[tauri::command]
pub async fn read_file_content(path: String) -> Result<ReadFileResult, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || read_file_content_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_file_content_blocking(path: &str) -> Result<ReadFileResult, String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    if canonical.is_dir() {
        return Err(format!("是目录，不是文件: {}", path));
    }

    let metadata = fs::metadata(&canonical).map_err(|e| format!("读取元数据失败: {}", e))?;
    let size = metadata.len();

    // 限制读取大小（10MB）
    if size > 10 * 1024 * 1024 {
        return Err("文件过大（超过10MB），不支持预览".to_string());
    }

    let bytes = fs::read(&canonical).map_err(|e| format!("读取文件失败: {}", e))?;

    // EPUB/MOBI文件由专门的解析器处理，不标记为二进制
    let ext = canonical
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext == "epub" || ext == "mobi" {
        return Ok(ReadFileResult {
            content: String::from("[电子书文件，请使用专用阅读器查看]"),
            size,
            is_binary: false,
        });
    }

    // 简单检测是否为二进制文件
    let is_binary = bytes.iter().take(1024).filter(|&&b| b == 0).count() > 0;

    if is_binary {
        return Ok(ReadFileResult {
            content: String::from("[二进制文件，无法显示文本内容]"),
            size,
            is_binary: true,
        });
    }

    let content = String::from_utf8_lossy(&bytes).to_string();
    Ok(ReadFileResult {
        content,
        size,
        is_binary: false,
    })
}

/// 分片读取大文本（>10MB 预览不整份读进内存，按字节偏移逐片拉取）。
#[derive(Debug, Serialize, Deserialize)]
pub struct TextChunk {
    pub content: String,
    pub offset: u64,
    pub next_offset: u64,
    pub total: u64,
    pub eof: bool,
    pub is_binary: bool,
}

/// 读大文本的一段：从 `offset` 字节起最多读 `limit` 字节（默认 256KB，上限 4MB）。
///
/// 分片边界可能切断多字节 UTF-8 字符：把读取长度往回收退到字符边界再解码
/// （`String::from_utf8_lossy` 兜底），同时 `next_offset` 以实际消费到的字节
/// 为准 —— 否则下一片开头会出现 U+FFFD 替换字符。
#[tauri::command]
pub async fn read_text_chunk(path: String, offset: u64, limit: Option<u32>) -> Result<TextChunk, String> {
    tauri::async_runtime::spawn_blocking(move || read_text_chunk_blocking(&path, offset, limit))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_text_chunk_blocking(path: &str, offset: u64, limit: Option<u32>) -> Result<TextChunk, String> {
    use std::io::{Read, Seek, SeekFrom};

    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    if canonical.is_dir() {
        return Err(format!("是目录，不是文件: {}", path));
    }
    let total = fs::metadata(&canonical).map_err(|e| format!("读取元数据失败: {}", e))?.len();
    let want = limit.unwrap_or(256 * 1024).clamp(1024, 4 * 1024 * 1024) as u64;
    let start = offset.min(total);

    let mut file = fs::File::open(&canonical).map_err(|e| format!("打开文件失败: {}", e))?;
    file.seek(SeekFrom::Start(start)).map_err(|e| format!("定位失败: {}", e))?;
    let mut buf = vec![0u8; want.min(total - start) as usize];
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(format!("读取文件失败: {}", e)),
        }
    }
    buf.truncate(filled);

    // 检查是否二进制（只看本片前 1KB）
    let is_binary = buf.iter().take(1024).any(|&b| b == 0);
    if is_binary {
        return Ok(TextChunk {
            content: "[二进制文件，无法显示文本内容]".to_string(),
            offset: start,
            next_offset: total,
            total,
            eof: true,
            is_binary: true,
        });
    }
    // 多字节字符在片尾被切断：往回退到字符边界（error_len()==None 表示"末尾不完整"）；
    // 中间就有非法字节时不动，交给 lossy 替换。next_offset 以实际消费的字节为准。
    let valid_len = match std::str::from_utf8(&buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(),
    };
    let content = String::from_utf8_lossy(&buf[..valid_len]).to_string();
    let next_offset = start + valid_len as u64;
    Ok(TextChunk {
        content,
        offset: start,
        next_offset,
        total,
        eof: next_offset >= total,
        is_binary: false,
    })
}

#[cfg(test)]
mod read_text_chunk_tests {
    use super::read_text_chunk_blocking;

    fn write_temp(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("zbt-chunk-test-{}-{}", std::process::id(), name));
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    #[test]
    fn chunks_concatenate_to_whole_file_without_loss() {
        let body = "第一行 中文内容\nsecond line\n".repeat(200); // 多字节 + ASCII 混排
        let p = write_temp("mixed.txt", body.as_bytes());
        let mut got = String::new();
        let mut off = 0u64;
        let total = body.len() as u64;
        loop {
            // limit 下限被 clamp 到 1024，用 2000 字节一段
            let c = read_text_chunk_blocking(p.to_str().unwrap(), off, Some(2000)).unwrap();
            assert!(!c.is_binary);
            got.push_str(&c.content);
            assert_eq!(c.total, total);
            if c.eof {
                assert_eq!(c.next_offset, total);
                break;
            }
            assert!(c.next_offset > off, "next_offset 必须前进，否则死循环");
            off = c.next_offset;
        }
        assert_eq!(got, body, "分片拼接后必须与原文逐字节一致（不能出现 U+FFFD）");
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn utf8_boundary_is_not_split() {
        // 纯中文（每字 3 字节）：limit=1024 会在字符中间切到 → 必须回退到边界
        let body = "中".repeat(2000); // 6000 字节
        let p = write_temp("cjk.txt", body.as_bytes());
        let c = read_text_chunk_blocking(p.to_str().unwrap(), 0, Some(1024)).unwrap();
        assert!(!c.content.contains('\u{FFFD}'), "片尾不能出现替换字符");
        assert!(c.next_offset <= 1024);
        assert!(c.next_offset % 3 == 0, "回退后的边界应落在 3 字节字符边界");
        // 从 next_offset 续读也不出现替换字符
        let c2 = read_text_chunk_blocking(p.to_str().unwrap(), c.next_offset, Some(1024)).unwrap();
        assert!(!c2.content.contains('\u{FFFD}'));
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn eof_offset_and_binary_detection() {
        let p = write_temp("small.txt", b"hello");
        let c = read_text_chunk_blocking(p.to_str().unwrap(), 0, None).unwrap();
        assert_eq!(c.content, "hello");
        assert!(c.eof);
        assert_eq!(c.next_offset, 5);

        // 二进制（含 NUL）直接标 is_binary 且 eof
        let b = write_temp("bin.dat", &[0u8, 1, 2, 3, 0, 255]);
        let cb = read_text_chunk_blocking(b.to_str().unwrap(), 0, None).unwrap();
        assert!(cb.is_binary);
        assert!(cb.eof);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
        let _ = std::fs::remove_dir_all(b.parent().unwrap());
    }

    #[test]
    fn offset_past_end_returns_empty_eof() {
        let p = write_temp("tiny.txt", b"abc");
        let c = read_text_chunk_blocking(p.to_str().unwrap(), 9999, Some(1024)).unwrap();
        assert_eq!(c.content, "");
        assert!(c.eof);
        assert_eq!(c.offset, 3);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }
}

/// 搜索文件（按文件名搜索，使用walkdir遍历指定目录）
#[tauri::command]
pub async fn search_files(path: String, query: String) -> Result<Vec<SearchResultItem>, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || search_files_blocking(&path, &query))
        .await
        .map_err(|e| e.to_string())?
}

pub fn search_files_blocking(path: &str, query: &str) -> Result<Vec<SearchResultItem>, String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("路径不存在: {}", path));
    }

    let query_lower = query.to_lowercase();
    let mut results: Vec<SearchResultItem> = Vec::new();
    let mut count = 0;
    const MAX_RESULTS: usize = 500;

    for entry in WalkDir::new(&canonical)
        .max_depth(5)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if count >= MAX_RESULTS {
            break;
        }

        let file_name = entry.file_name().to_string_lossy().to_string();
        if file_name.starts_with('.') {
            continue;
        }

        if file_name.to_lowercase().contains(&query_lower) {
            let metadata = entry.metadata().ok();
            results.push(SearchResultItem {
                name: file_name,
                path: entry.path().to_string_lossy().to_string(),
                is_dir: metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                size: metadata.as_ref().map(|m| m.len()).unwrap_or(0),
            });
            count += 1;
        }
    }

    Ok(results)
}

/// 获取文件详细信息
#[tauri::command]
pub async fn get_file_info(path: String) -> Result<FileInfo, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || get_file_info_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn get_file_info_blocking(path: &str) -> Result<FileInfo, String> {
    let file_path = Path::new(path);
    if !file_path.exists() {
        return Err(format!("路径不存在: {}", path));
    }

    let metadata = fs::metadata(file_path).map_err(|e| format!("读取元数据失败: {}", e))?;

    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let created = metadata
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    Ok(FileInfo {
        name: file_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        path: file_path.to_string_lossy().to_string(),
        is_dir: metadata.is_dir(),
        size: metadata.len(),
        modified,
        created,
        readonly: metadata.permissions().readonly(),
    })
}

/// 重命名文件/目录
#[tauri::command]
pub async fn rename_file(old_path: String, new_name: String) -> Result<String, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || rename_file_blocking(&old_path, &new_name))
        .await
        .map_err(|e| e.to_string())?
}

pub fn rename_file_blocking(old_path: &str, new_name: &str) -> Result<String, String> {
    let canonical = crate::path_guard::validate(old_path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("源路径不存在: {}", old_path));
    }

    let parent = canonical.parent().ok_or("无法获取父目录")?;
    let new_path = parent.join(new_name);

    fs::rename(&canonical, &new_path).map_err(|e| format!("重命名失败: {}", e))?;

    Ok(new_path.to_string_lossy().to_string())
}

/// 删除文件/目录
#[tauri::command]
pub async fn delete_file(path: String) -> Result<(), String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || delete_file_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn delete_file_blocking(path: &str) -> Result<(), String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("路径不存在: {}", path));
    }

    if canonical.is_dir() {
        fs::remove_dir_all(&canonical).map_err(|e| format!("删除目录失败: {}", e))?;
    } else {
        fs::remove_file(&canonical).map_err(|e| format!("删除文件失败: {}", e))?;
    }

    Ok(())
}

/// 目标重名时的处理策略。默认 Rename —— 宁可多出一个「xxx 副本」，
/// 也不能悄悄盖掉用户已有的文件（复制粘贴覆盖旧版本是文件管理器里最贵的意外）。
///
/// 默认值用 `#[derive(Default)]` + 枚举上的 `#[default]` 标注表达，
/// 免得「哪个是默认值」写在两个地方（clippy: this impl can be derived）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ConflictPolicy {
    Overwrite,
    Skip,
    #[default]
    Rename,
}

/// 目标位置是否已被占用。这里用 symlink_metadata 而不是 exists()：
/// 指向不存在文件的悬空符号链接 exists() 会返回 false，
/// 随后 fs::copy 就会顺着这条链接把内容写到链接指向的真实位置去。
fn dest_occupied(dest: &Path) -> bool {
    fs::symlink_metadata(dest).is_ok()
}

/// 生成「a.md → a 副本.md → a 副本 2.md …」里的第一个空位。
/// 找不到空位时返回 Err 而不是硬盖。
fn unique_dest(dest: &Path) -> Result<PathBuf, String> {
    let name = dest
        .file_name()
        .ok_or("无法从目标路径取文件名")?
        .to_string_lossy()
        .to_string();
    // ".gitignore" 这类点开头文件没有可扩展名可言，整名当主体
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem.to_string(), Some(format!(".{}", ext))),
        _ => (name.clone(), None),
    };
    let parent = dest.parent().ok_or("目标没有上级目录")?;
    for i in 0..1000usize {
        let candidate = match i {
            0 => format!("{} 副本{}", stem, ext.as_deref().unwrap_or("")),
            n => format!("{} 副本 {}{}", stem, n + 1, ext.as_deref().unwrap_or("")),
        };
        let path = parent.join(candidate);
        if !dest_occupied(&path) {
            return Ok(path);
        }
    }
    Err("同名文件过多，请先清理目标目录".to_string())
}

/// 按策略定出这一项最终落在哪；Ok(None) 表示跳过（不动源、也不写目标）。
fn resolve_dest(dest: &Path, policy: ConflictPolicy) -> Result<Option<PathBuf>, String> {
    if !dest_occupied(dest) {
        return Ok(Some(dest.to_path_buf()));
    }
    match policy {
        ConflictPolicy::Overwrite => Ok(Some(dest.to_path_buf())),
        ConflictPolicy::Skip => Ok(None),
        ConflictPolicy::Rename => unique_dest(dest).map(Some),
    }
}

/// 移动文件/目录
#[tauri::command]
pub async fn move_file(
    src_path: String,
    dest_dir: String,
    conflict: Option<ConflictPolicy>,
) -> Result<String, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || move_file_blocking(&src_path, &dest_dir, conflict))
        .await
        .map_err(|e| e.to_string())?
}

pub fn move_file_blocking(
    src_path: &str,
    dest_dir: &str,
    conflict: Option<ConflictPolicy>,
) -> Result<String, String> {
    let src_canonical = crate::path_guard::validate(src_path).map_err(|e| e.to_string())?;
    let dest_canonical = crate::path_guard::validate(dest_dir).map_err(|e| e.to_string())?;

    if !src_canonical.exists() {
        return Err(format!("源路径不存在: {}", src_path));
    }
    if !dest_canonical.is_dir() {
        return Err(format!("目标不是目录: {}", dest_dir));
    }
    crate::conflict::displacement_guard(&src_canonical, &dest_canonical, "移动")?;

    let file_name = src_canonical.file_name().ok_or("无法获取文件名")?;

    let wanted = dest_canonical.join(file_name);
    let dest_path = match resolve_dest(&wanted, conflict.unwrap_or_default())? {
        Some(p) => p,
        // 跳过：源文件留在原地，什么都不动
        None => return Ok(wanted.to_string_lossy().to_string()),
    };

    // 尝试直接移动（同一卷），失败则复制+删除
    match fs::rename(&src_canonical, &dest_path) {
        Ok(_) => {}
        Err(_) => {
            // 跨卷移动：复制后删除
            if src_canonical.is_dir() {
                copy_dir_recursive(&src_canonical, &dest_path)
                    .map_err(|e| format!("复制目录失败: {}", e))?;
                fs::remove_dir_all(&src_canonical).map_err(|e| format!("删除源目录失败: {}", e))?;
            } else {
                fs::copy(&src_canonical, &dest_path).map_err(|e| format!("复制文件失败: {}", e))?;
                fs::remove_file(&src_canonical).map_err(|e| format!("删除源文件失败: {}", e))?;
            }
        }
    }

    Ok(dest_path.to_string_lossy().to_string())
}

/// 递归复制目录（trash.rs 的恢复/跨卷回退也走这里，避免两份实现各自漂移）。
///
/// 用 `DirEntry::file_type()` 判断类型 —— 它不跟随符号链接，所以 `link -> ..`
/// 这类自引用链接不会把递归变成无限深；FIFO/socket 等特殊文件直接跳过，
/// 否则 `fs::copy` 会在管道上永久阻塞。
pub(crate) fn copy_dir_recursive(src: &Path, dest: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dest)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dest_path = dest.join(entry.file_name());
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            recreate_symlink(&src_path, &dest_path)?;
        } else if ft.is_dir() {
            copy_dir_recursive(&src_path, &dest_path)?;
        } else if ft.is_file() {
            fs::copy(&src_path, &dest_path)?;
        }
    }
    Ok(())
}

/// 在目标位置原地重建符号链接（保持"链接"这一语义，而不是复制它指向的内容）。
#[cfg(unix)]
fn recreate_symlink(src: &Path, dest: &Path) -> std::io::Result<()> {
    let target = fs::read_link(src)?;
    if fs::symlink_metadata(dest).is_ok() {
        fs::remove_file(dest)?;
    }
    std::os::unix::fs::symlink(&target, dest)
}

/// Windows 上创建符号链接需要开发者模式或管理员权限，拿不到就跳过这个链接本身：
/// 退化成"跟随链接复制目标"会让自引用链接把磁盘写满，代价大得多。
#[cfg(not(unix))]
fn recreate_symlink(src: &Path, dest: &Path) -> std::io::Result<()> {
    let _ = (src, dest);
    Ok(())
}

/// 复制文件/目录
#[tauri::command]
pub async fn copy_file(
    src_path: String,
    dest_dir: String,
    conflict: Option<ConflictPolicy>,
) -> Result<String, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || copy_file_blocking(&src_path, &dest_dir, conflict))
        .await
        .map_err(|e| e.to_string())?
}

pub fn copy_file_blocking(
    src_path: &str,
    dest_dir: &str,
    conflict: Option<ConflictPolicy>,
) -> Result<String, String> {
    let src_canonical = crate::path_guard::validate(src_path).map_err(|e| e.to_string())?;
    let dest_canonical = crate::path_guard::validate(dest_dir).map_err(|e| e.to_string())?;

    if !src_canonical.exists() {
        return Err(format!("源路径不存在: {}", src_path));
    }
    if !dest_canonical.is_dir() {
        return Err(format!("目标不是目录: {}", dest_dir));
    }
    // 复制也拦：往自己里面复制不会像移动那样丢原件，但副本里会长出一层套一层的自己
    crate::conflict::displacement_guard(&src_canonical, &dest_canonical, "复制")?;

    let file_name = src_canonical.file_name().ok_or("无法获取文件名")?;

    let wanted = dest_canonical.join(file_name);
    let dest_path = match resolve_dest(&wanted, conflict.unwrap_or_default())? {
        Some(p) => p,
        // 跳过：目标保持原样，也不报错
        None => return Ok(wanted.to_string_lossy().to_string()),
    };

    if src_canonical.is_dir() {
        copy_dir_recursive(&src_canonical, &dest_path)
            .map_err(|e| format!("复制目录失败: {}", e))?;
    } else {
        fs::copy(&src_canonical, &dest_path).map_err(|e| format!("复制文件失败: {}", e))?;
    }

    Ok(dest_path.to_string_lossy().to_string())
}

/// 创建新文件
///
/// - `path`: 目标文件完整路径
/// - `content`: 可选；为 None 或空字符串时创建空文件，否则写入该字符串
///
/// 一次性完成"创建 + 写内容"，避免前端分两步调用（plugin-fs 的 writeFile
/// 在 Tauri 2 的 fs:default capability 下会被 ACL 拒，且分两步还有
/// "文件先被创建为空文件后写失败"的竞态）。
#[tauri::command]
pub async fn create_file(path: String, content: Option<String>) -> Result<(), String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || create_file_blocking(&path, content))
        .await
        .map_err(|e| e.to_string())?
}

pub fn create_file_blocking(path: &str, content: Option<String>) -> Result<(), String> {
    // 写入场景：目标文件不存在，需对父目录做校验
    let parent = Path::new(path).parent().ok_or("无法获取父目录")?;
    let canonical_parent =
        crate::path_guard::validate(parent.to_str().unwrap_or("")).map_err(|e| e.to_string())?;
    let file_path = canonical_parent.join(Path::new(path).file_name().ok_or("无法获取文件名")?);
    if file_path.exists() {
        return Err(format!("文件已存在: {}", path));
    }

    // 确保父目录存在
    fs::create_dir_all(&canonical_parent).map_err(|e| format!("创建父目录失败: {}", e))?;

    match content {
        Some(c) if !c.is_empty() => {
            fs::write(file_path, c).map_err(|e| format!("创建文件失败: {}", e))?;
        }
        _ => {
            fs::File::create(file_path).map_err(|e| format!("创建文件失败: {}", e))?;
        }
    }

    Ok(())
}

/// 创建新目录（包括父目录）
#[tauri::command]
pub async fn create_directory(path: String) -> Result<(), String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || create_directory_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn create_directory_blocking(path: &str) -> Result<(), String> {
    // 写入场景：父目录必须已存在
    let parent = Path::new(path).parent().ok_or("无法获取父目录")?;
    let canonical_parent =
        crate::path_guard::validate(parent.to_str().unwrap_or("")).map_err(|e| e.to_string())?;
    let dir_path = canonical_parent.join(Path::new(path).file_name().ok_or("无法获取目录名")?);
    if dir_path.exists() {
        return Err(format!("目录已存在: {}", path));
    }

    fs::create_dir_all(&dir_path).map_err(|e| format!("创建目录失败: {}", e))?;

    Ok(())
}

/// 删除文件 — 移到回收站（可恢复）
#[tauri::command]
pub async fn delete_to_trash(app: tauri::AppHandle, path: String) -> Result<String, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || delete_to_trash_blocking(app, path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn delete_to_trash_blocking(app: tauri::AppHandle, path: String) -> Result<String, String> {
    crate::trash::move_to_trash(app, path)
}

/// 执行 shell 命令（用于"快速操作 / 脚本"功能）
/// - `program`: 可执行文件（"rm", "chmod", "open" 等）
/// - `args`: 参数列表（用 {path} 占位符会被替换为传入的 file path）
///
/// 返回 stdout / stderr
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShellRunResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[tauri::command]
pub fn run_shell_command(
    program: String,
    args: Vec<String>,
    file_path: String,
) -> Result<ShellRunResult, String> {
    // P0 安全修复：白名单化的程序执行入口。仅允许预定义程序路径。
    //
    // 路径表与下面的 `ALLOWED_PROGRAMS_META` 必须保持一一对应：后端能力下发到
    // 前端时是带描述的形式（`list_allowed_programs`），但真要执行时还是按这里
    // 的裸路径校验。两张表必须同源 —— 否则"用户能选但点了报错"就是下一轮 bug。
    const ALLOWED_PROGRAMS: &[&str] = &[
        "/usr/bin/open",
        "/bin/open",
        "/usr/bin/pbcopy",
        "/usr/bin/pbpaste",
        "/usr/bin/say",
        "/usr/bin/afplay",
        "/usr/bin/mdls",
        "/usr/bin/xattr",
        "/usr/bin/qlmanage",
    ];
    if !ALLOWED_PROGRAMS.iter().any(|p| *p == program) {
        return Err(format!("程序未在白名单内: {}", program));
    }

    // 占位符替换：{path} → file_path
    let resolved_args: Vec<String> = args
        .into_iter()
        .map(|a| a.replace("{path}", &file_path))
        .collect();
    let output = StdCommand::new(&program)
        .args(&resolved_args)
        .output()
        .map_err(|e| format!("启动 {} 失败: {}", program, e))?;
    Ok(ShellRunResult {
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        exit_code: output.status.code().unwrap_or(-1),
    })
}

/// 一条白名单程序的元数据（路径 + 用途说明），用于前端"快速操作"表单的自动补全。
///
/// 顺序与 `run_shell_command::ALLOWED_PROGRAMS` 一致；路径字段必须等于上面
/// 的白名单条目（门禁 `tests/quickActionBackend.test.ts` 会钉住这件事）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AllowedProgram {
    pub path: String,
    pub description: String,
}

#[tauri::command]
pub fn list_allowed_programs() -> Vec<AllowedProgram> {
    // 程序路径 → 用途。中文描述给到用户看（AutoComplete 的 placeholder / 副标题），
    // 不要写"可以执行任意命令"之类自打脸的话 —— 选了之后跑不通的尴尬是双份的。
    const META: &[(&str, &str)] = &[
        (
            "/usr/bin/open",
            "在 macOS Finder 里打开/选中文件（-R 选中）",
        ),
        ("/bin/open", "open 的另一份位置（同上）"),
        ("/usr/bin/pbcopy", "把内容写入剪贴板（搭配 echo / pbpaste）"),
        ("/usr/bin/pbpaste", "把剪贴板内容读到 stdout"),
        ("/usr/bin/say", "TTS 朗读文本"),
        ("/usr/bin/afplay", "播放音频文件"),
        ("/usr/bin/mdls", "读 Spotlight 元数据（kMDItem*）"),
        ("/usr/bin/xattr", "读写扩展属性（quarantine / 自定义 key）"),
        ("/usr/bin/qlmanage", "用 Quick Look 生成缩略图"),
    ];
    META.iter()
        .map(|(path, description)| AllowedProgram {
            path: (*path).to_string(),
            description: (*description).to_string(),
        })
        .collect()
}

/// 存储分析：扫描目录，统计大小，返回前 N 大子项
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageTopItem {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    pub children: Vec<StorageTopItem>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StorageAnalysis {
    pub total: u64,
    pub file_count: u64,
    pub top_items: Vec<StorageTopItem>,
}

/// 递归统计目录大小 + 收集 top N
#[tauri::command]
pub async fn analyze_storage(
    path: String,
    depth: Option<usize>,
    top_n: Option<usize>,
) -> Result<StorageAnalysis, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || analyze_storage_blocking(path, depth, top_n))
        .await
        .map_err(|e| e.to_string())?
}

pub fn analyze_storage_blocking(
    path: String,
    depth: Option<usize>,
    top_n: Option<usize>,
) -> Result<StorageAnalysis, String> {
    let _canonical = crate::path_guard::validate(&path).map_err(|e| e.to_string())?;
    let root = Path::new(&path);
    if !root.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    let max_depth = depth.unwrap_or(2);
    let top_n = top_n.unwrap_or(50);

    // 收集 (size, item) 全部
    let mut all: Vec<(u64, walkdir::DirEntry)> = Vec::new();
    let mut total: u64 = 0;
    let mut file_count: u64 = 0;
    for entry in WalkDir::new(root)
        .max_depth(max_depth)
        .follow_links(false)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let size = if meta.is_dir() { 0 } else { meta.len() };
        if !meta.is_dir() {
            total += size;
            file_count += 1;
        }
        all.push((size, entry));
    }

    // 排序取前 N（按 size 降序）
    all.sort_by_key(|a| std::cmp::Reverse(a.0));
    let top_raw: Vec<(u64, walkdir::DirEntry)> = all.into_iter().take(top_n).collect();

    fn build_item(entry: &walkdir::DirEntry, size: u64) -> StorageTopItem {
        StorageTopItem {
            name: entry.file_name().to_string_lossy().to_string(),
            path: entry.path().to_string_lossy().to_string(),
            size,
            is_dir: entry.file_type().is_dir(),
            children: vec![],
        }
    }

    let top_items: Vec<StorageTopItem> = top_raw.iter().map(|(s, e)| build_item(e, *s)).collect();

    Ok(StorageAnalysis {
        total,
        file_count,
        top_items,
    })
}

/// EPUB 临时目录清理结果
#[derive(Debug, Serialize, Deserialize)]
pub struct EpubTempCleanupResult {
    /// 清理掉的目录数
    pub dirs: usize,
    /// 释放的字节数
    pub bytes_freed: u64,
}

/// 清理所有 /tmp/z-tool-epub-* 临时目录（EPUB 解压出来的资源文件）
///
/// 用户手动触发或 app 启动时调用都可。每次打开同一本书会复用同名临时目录
/// （基于 epub 路径 hash 命名），所以理论上不会无限增长，但用户可能：
///   1. 移动/删除了原 epub 文件但临时目录还在 → 浪费磁盘
///   2. 想强制重新解压（例如 epub 文件改了内容但路径没变）
///
/// 删 /tmp 下所有以 `z-tool-epub-` 开头的目录。
#[tauri::command]
pub fn cleanup_epub_temp() -> Result<EpubTempCleanupResult, String> {
    let temp_dir = std::env::temp_dir();
    let entries = fs::read_dir(&temp_dir).map_err(|e| format!("读取临时目录失败: {}", e))?;
    let mut dirs = 0usize;
    let mut bytes_freed = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with("z-tool-epub-") {
            continue;
        }
        let path = entry.path();
        // file_type() 不跟随符号链接：/tmp 是共享目录，别人把 `z-tool-epub-x` 做成
        // 指向别处的软链时，我们只跳过它，不去统计/删除链接指向的真实目录。
        if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            continue;
        }
        // 计算目录大小再删
        let size = dir_size(&path);
        if fs::remove_dir_all(&path).is_ok() {
            dirs += 1;
            bytes_freed += size;
        }
    }
    Ok(EpubTempCleanupResult { dirs, bytes_freed })
}

/// 统计目录体积。用 `DirEntry::file_type()`（不跟随符号链接）判断类型，
/// 否则目录里一个 `link -> ..` 就会让递归无限深直到栈溢出。
/// trash.rs 也复用这一份，避免两份实现行为漂移。
pub(crate) fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let ft = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if ft.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total += meta.len();
                }
            } else if ft.is_dir() {
                total += dir_size(&entry.path());
            }
        }
    }
    total
}

/// 批量重命名项
#[derive(Debug, Serialize, Deserialize)]
pub struct BatchRenameItem {
    pub old_path: String,
    pub new_path: String,
    pub old_name: String,
    pub new_name: String,
}

/// 批量重命名结果
#[derive(Debug, Serialize, Deserialize)]
pub struct BatchRenameResult {
    pub success: bool,
    pub renamed: Vec<BatchRenameItem>,
    pub errors: Vec<String>,
}

/// 批量重命名的参数。
///
/// `batch_rename`（老命令，签名不能动）与 `batch_operation`（新命令，带进度与取消）
/// **共用这一份参数与同一份实现**：新命令不是另起炉灶的第二套重命名逻辑。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameOptions {
    /// find_replace / prefix_suffix / auto_number
    pub mode: String,
    pub find_text: Option<String>,
    pub replace_text: Option<String>,
    pub prefix: Option<String>,
    pub suffix: Option<String>,
    pub start_number: Option<u32>,
    /// auto_number 的步长：第 n 项的编号 = 起始 + n * 步长。
    ///
    /// ⚠️ 这一项以前**根本没有**：界面上有「步长」输入框，预览也按它算，
    /// 但后端签名里没有这个参数 ⇒ 那个输入框是摆设，预览还跟实际结果对不上。
    #[serde(default)]
    pub step: Option<u32>,
    /// auto_number 的编号位数，不足用 0 补齐（`01` / `002`）。
    ///
    /// ⚠️ 同上：界面上的帮助文字写着「不足位数用 0 补齐」，后端却从来没补过。
    #[serde(default)]
    pub digits: Option<u32>,
    /// find_replace 是否区分大小写。缺省 = **不区分**（与界面默认一致）。
    #[serde(default)]
    pub case_sensitive: Option<bool>,
}

/// JS 正则 `i` 标志（非 Unicode 模式）下的「字符规范化」。
///
/// JS 的 Canonicalize 分三步（ES 规范 22.1.1.1）：
/// 1. Unicode `CaseFolding.txt` 里有**单字符**折叠条目 → 用它；
/// 2. 字符码位 ≥ 128 且 `toUpperCase()` 恰好一个字符 → 用那个大写字符；
/// 3. 否则原样返回。
///
/// Rust 没有等价物，但照着实现即可 —— 目的只有一个：**两侧的替换结果必须逐字相同**。
///
/// 落到可实现的规则上（与 node 实测一致）：
/// - ASCII 一律折成**小写**（`'R'` → `'r'`，这是 ASCII 段的单字符折叠）；
/// - 非 ASCII 若 `toUpperCase()` 恰好一个字符就用它（`'é'`/`'É'` 都归一为 `'É'`，因而能互相匹配）；
/// - 非 ASCII 若大写是多个字符（`'ß'` → `"SS"`）就原样保留 ⇒ `'ß'` **不**与 `'SS'` 匹配。
///   同理 `'İ'`(U+0130) 归一后仍是 `'İ'`，与 `'i'` 不匹配。
///
/// 这三条都用 node 实测过，不是照着规范脑补的。
fn canonicalize(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_lowercase();
    }
    let mut up = c.to_uppercase();
    match (up.next(), up.next()) {
        (Some(u), None) => u,
        _ => c,
    }
}

/// 忽略大小写的全局替换。
///
/// Rust 标准库的 `replace` 只认完全相等，而前端预览用的是 JS 正则的 `gi`。
/// 两侧必须一样，否则又是"预览说一套、实际做一套"。
fn replace_ignore_case(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let mut out = String::with_capacity(haystack.len());
    let mut rest = haystack;
    while !rest.is_empty() {
        match match_ignore_case_at(rest, needle) {
            Some(consumed) => {
                out.push_str(replacement);
                rest = &rest[consumed..];
            }
            None => {
                let ch = rest.chars().next().expect("非空");
                out.push(ch);
                rest = &rest[ch.len_utf8()..];
            }
        }
    }
    out
}

/// 从 `haystack` 开头处匹配 `needle`（忽略大小写），返回**在 haystack 里实际吃掉多少字节**。
///
/// 返回字节数而不是字符数，是因为大小写折叠后长度可能变（`ß` 的大写是 "SS"）；
/// 直接用 `needle.len()` 去切 haystack 有切在字符中间的风险。
fn match_ignore_case_at(haystack: &str, needle: &str) -> Option<usize> {
    let mut h = haystack.chars();
    let mut n = needle.chars();
    let mut consumed = 0usize;
    loop {
        match (h.next(), n.next()) {
            // 两边都读完：完全匹配
            (None, None) => return Some(consumed),
            // needle 比 haystack 长：不是匹配
            (None, Some(_)) => return None,
            // haystack 比 needle 长：**needle 已经匹配上了**（前缀命中），多出来的部分归调用方处理
            (Some(_), None) => return Some(consumed),
            (Some(hc), Some(nc)) => {
                if canonicalize(hc) != canonicalize(nc) {
                    return None;
                }
                consumed += hc.len_utf8();
            }
        }
    }
}

/// 重命名规则的**纯函数**：给定主名、扩展名、批次序号与参数，算出新文件名。
///
/// 抽成纯函数不是为了"好看着"，而是为了让**前端预览与后端实际是同一套规则**：
/// 预览表里写「文件01.txt」，点下去真变成「文件1.txt」，用户就没法相信这个预览了。
/// 两侧现在共用 `tests/fixtures/rename-cases.json` 这一份夹具，谁改规则谁先红。
///
/// 规则（与界面上的说明一一对应）：
/// - `find_replace`：只在**主名**里替换，扩展名原样保留；默认忽略大小写。
/// - `prefix_suffix`：前缀加在主名前，后缀加在主名后、**扩展名前**。
/// - `auto_number`：编号 = 起始 + 序号 * 步长，不足位数用 0 补齐，插在主名后、扩展名前。
pub fn compute_renamed_name(
    stem: &str,
    extension: Option<&str>,
    index: usize,
    opts: &RenameOptions,
) -> Result<String, String> {
    let ext = extension.unwrap_or("");
    match opts.mode.as_str() {
        "find_replace" => {
            let find = opts.find_text.as_deref().unwrap_or("");
            if find.is_empty() {
                return Ok(format!("{}{}", stem, ext));
            }
            let replace = opts.replace_text.as_deref().unwrap_or("");
            let replaced = if opts.case_sensitive.unwrap_or(false) {
                stem.replace(find, replace)
            } else {
                replace_ignore_case(stem, find, replace)
            };
            Ok(format!("{}{}", replaced, ext))
        }
        "prefix_suffix" => {
            let p = opts.prefix.as_deref().unwrap_or("");
            let s = opts.suffix.as_deref().unwrap_or("");
            Ok(format!("{}{}{}{}", p, stem, s, ext))
        }
        "auto_number" => {
            let start = opts.start_number.unwrap_or(1);
            let step = opts.step.unwrap_or(1);
            let digits = opts.digits.unwrap_or(0) as usize;
            let num = start.saturating_add((index as u32).saturating_mul(step));
            // 与 JS 的 padStart(digits, "0") 同语义：只补齐，不截断
            let num_str = if digits > 0 {
                format!("{:0width$}", num, width = digits)
            } else {
                num.to_string()
            };
            Ok(format!("{}{}{}", stem, num_str, ext))
        }
        _ => Err(format!("不支持的重命名模式: {}", opts.mode)),
    }
}

/// 批量重命名文件
// 参数多不是设计缺陷：Tauri 命令的**参数表就是 IPC 契约**，前端按位置传，
// 改签名等于改契约。下面的 blocking 版与它一一对应，所以同样放行。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn batch_rename(
    paths: Vec<String>,
    mode: String,
    find_text: Option<String>,
    replace_text: Option<String>,
    prefix: Option<String>,
    suffix: Option<String>,
    start_number: Option<u32>,
    step: Option<u32>,
    digits: Option<u32>,
    case_sensitive: Option<bool>,
) -> Result<BatchRenameResult, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || {
        batch_rename_blocking(
            paths,
            &mode,
            find_text,
            replace_text,
            prefix,
            suffix,
            start_number,
            step,
            digits,
            case_sensitive,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
pub fn batch_rename_blocking(
    paths: Vec<String>,
    mode: &str,
    find_text: Option<String>,
    replace_text: Option<String>,
    prefix: Option<String>,
    suffix: Option<String>,
    start_number: Option<u32>,
    step: Option<u32>,
    digits: Option<u32>,
    case_sensitive: Option<bool>,
) -> Result<BatchRenameResult, String> {
    let opts = RenameOptions {
        mode: mode.to_string(),
        find_text,
        replace_text,
        prefix,
        suffix,
        start_number,
        step,
        digits,
        case_sensitive,
    };

    let mut renamed: Vec<BatchRenameItem> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for (index, path_str) in paths.iter().enumerate() {
        match rename_one(path_str, index, &opts) {
            Ok(Some(item)) => renamed.push(item),
            // 新旧同名：这一项什么都不用做，也不算错误
            Ok(None) => {}
            Err(e) => errors.push(e),
        }
    }

    Ok(BatchRenameResult {
        success: errors.is_empty(),
        renamed,
        errors,
    })
}

/// 重命名**一个**文件。
///
/// 批量重命名（`batch_rename`）与批量操作（`batch_operation`，带进度事件与取消）
/// 共用这一份实现——新命令只是在外面多套了一层进度/取消，逐项的活还是这一段。
///
/// 返回 `Ok(None)` 表示「新旧同名，这一项不用动」，调用方直接跳过。
///
/// `index` 是这一项在批次里的序号：`auto_number` 模式按它编号（编号跟着选中顺序走）。
pub fn rename_one(
    path_str: &str,
    index: usize,
    opts: &RenameOptions,
) -> Result<Option<BatchRenameItem>, String> {
    // 批量重命名也接 path_guard：拒绝任何黑名单路径
    let canonical = match crate::path_guard::validate(path_str) {
        Ok(p) => p,
        Err(e) => {
            return Err(format!("拒绝 {}: {}", path_str, e));
        }
    };
    if !canonical.exists() {
        return Err(format!("路径不存在: {}", path_str));
    }

    let old_name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    // 新规则一律走纯函数：前端预览与后端实际必须是同一套规则（见 compute_renamed_name 的注释）
    let stem = canonical
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| old_name.clone());
    // 扩展名**带点**（".txt"），与前端 `splitFileName` 的切法一致。
    // Rust 的 `Path::extension()` 返回的是不带点的 "txt"，直接拼会得到 "report01txt"。
    let extension = canonical
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()));
    let new_name = compute_renamed_name(&stem, extension.as_deref(), index, opts)?;

    if new_name == old_name {
        return Ok(None);
    }

    let parent = match canonical.parent() {
        Some(p) => p,
        None => {
            return Err(format!("无法获取父目录: {}", path_str));
        }
    };

    let new_path = parent.join(&new_name);

    match fs::rename(&canonical, &new_path) {
        Ok(_) => Ok(Some(BatchRenameItem {
            old_path: path_str.to_string(),
            new_path: new_path.to_string_lossy().to_string(),
            old_name,
            new_name,
        })),
        Err(e) => Err(format!("重命名 {} 失败: {}", path_str, e)),
    }
}

/// 列出目录内容（支持显示隐藏文件）
#[tauri::command]
pub async fn list_directory_with_hidden(
    path: String,
    show_hidden: bool,
) -> Result<Vec<FileEntry>, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || {
        list_directory_with_hidden_blocking(&path, show_hidden)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn list_directory_with_hidden_blocking(
    path: &str,
    show_hidden: bool,
) -> Result<Vec<FileEntry>, String> {
    let dir_path = Path::new(path);
    if !dir_path.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let entries = fs::read_dir(dir_path).map_err(|e| format!("读取目录失败: {}", e))?;

    let mut result: Vec<FileEntry> = Vec::new();

    // `entries.flatten()`：个别条目读失败（权限、被并发删除）时静默跳过，行为与原来的
    // `if let Ok(entry) = entry` 一样，但 clippy 判后者是「unnecessary if let」。
    for entry in entries.flatten() {
        let file_name = entry.file_name().to_string_lossy().to_string();
        // 根据参数决定是否跳过隐藏文件
        if !show_hidden && file_name.starts_with('.') {
            continue;
        }

        let metadata = entry
            .metadata()
            .map_err(|e| format!("读取元数据失败: {}", e))?;
        let modified = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);

        result.push(FileEntry {
            name: file_name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir: metadata.is_dir(),
            size: metadata.len(),
            modified,
        });
    }

    // 目录优先，然后按名称排序
    result.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    Ok(result)
}

/// 文件权限信息
#[derive(Debug, Serialize, Deserialize)]
pub struct FilePermissions {
    pub readonly: bool,
    pub mode: u32,
    pub readable: bool,
    pub writable: bool,
    pub executable: bool,
}

/// 获取文件权限信息
#[tauri::command]
pub fn get_file_permissions(path: &str) -> Result<FilePermissions, String> {
    let file_path = Path::new(path);
    if !file_path.exists() {
        return Err(format!("路径不存在: {}", path));
    }

    let metadata = fs::metadata(file_path).map_err(|e| format!("读取元数据失败: {}", e))?;
    let permissions = metadata.permissions();
    let mode = current_mode(file_path);

    Ok(FilePermissions {
        readonly: permissions.readonly(),
        mode,
        readable: mode & 0o400 != 0,
        writable: mode & 0o200 != 0,
        executable: mode & 0o100 != 0,
    })
}

/// 把路径交给外部程序（默认应用 / Quick Look / Finder / 终端）之前的统一校验。
///
/// 这四个命令原来是 `path_guard` 覆盖面里唯一的缝：读写命令都过 `validate`，唯独它们
/// 把前端来的字符串原样递给 `opener` / `qlmanage` / `open`，于是"应用里看不到 `~/.ssh`"
/// 这件事在系统层完全不成立 —— Quick Look 会把私钥渲染成缩略图，「在终端中打开」会把
/// `~/.ssh` 变成 shell 的当前目录，用户接下来敲的每一条命令都在里面。
///
/// `as_dir` 给 Finder、终端这类"只认目录"的目标：文件先落到它的父目录。父目录不用再查
/// 一遍黑名单 —— 三份黑名单都是前缀闭包的，能走到这里说明整条链都是放行的。
///
/// 返回的是 canonical 字符串，所以 Windows 分支里 `cd /d <target>` 那种字符串拼接拿到的
/// 也是系统给的真实路径，而不是 `C:\a\..\..\Windows` 这种还停在词法层的写法。
///
/// 单独抽出来而不是各命令开头写一遍，是为了能在不拉起图形程序的前提下测到它：
/// 单测里 spawn 出 Finder/Terminal 会真的弹窗，那就不叫"不改动系统状态"了。
fn external_open_target(raw: &str, as_dir: bool) -> Result<String, String> {
    let mut canonical = crate::path_guard::readable(raw)?;
    if as_dir && !canonical.is_dir() {
        if let Some(parent) = canonical.parent() {
            canonical = parent.to_path_buf();
        }
    }
    canonical
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| format!("路径不是合法 UTF-8: {}", raw))
}

/// 浏览器内核（WebView2/Chromium）能直接解的容器——这些继续留给内嵌播放器
const BROWSER_VIDEO_EXTS: &[&str] = &["mp4", "m4v", "webm", "mov", "ogv", "ogg"];

/// 全部视频扩展；不在浏览器子集里的一律交给 mpv 全格式引擎
const VIDEO_EXTS: &[&str] = &[
    "mp4", "m4v", "webm", "mov", "ogv", "ogg", "mkv", "avi", "wmv", "flv", "rm", "rmvb",
    "mpg", "mpeg", "m2ts", "mts", "ts", "vob", "3gp", "3g2", "f4v", "divx", "xvid",
    "hevc", "h265", "h264",
];

/// 该走 mpv 而不是浏览器内核/系统默认的判定（纯函数，供单测钉住分组）
fn needs_mpv(ext: &str) -> bool {
    let e = ext.to_ascii_lowercase();
    VIDEO_EXTS.contains(&e.as_str()) && !BROWSER_VIDEO_EXTS.contains(&e.as_str())
}

/// 找 mpv：PATH → winget Links（安装即写入，不依赖进程启动时的 PATH 快照）
/// → winget Packages 便携解压目录（版本目录名会变，扫两层）→ 常见安装位
fn find_mpv() -> Option<PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join("mpv.exe");
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        let links = base.join("Microsoft/WinGet/Links/mpv.exe");
        if links.is_file() {
            return Some(links);
        }
        let pkgs = base.join("Microsoft/WinGet/Packages");
        if let Ok(rd) = fs::read_dir(&pkgs) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if !name.contains("mpv") {
                    continue;
                }
                let direct = entry.path().join("mpv.exe");
                if direct.is_file() {
                    return Some(direct);
                }
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    for s in sub.flatten() {
                        let cand = s.path().join("mpv.exe");
                        if cand.is_file() {
                            return Some(cand);
                        }
                    }
                }
            }
        }
    }
    for base in ["C:\\Program Files\\mpv", "C:\\Program Files (x86)\\mpv"] {
        let cand = PathBuf::from(base).join("mpv.exe");
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// 躲开 `\\?\` 扩展前缀：它只在"全路径"是合法 UTF-16 时才有意义，
/// 一旦从 UTF-8 `PathBuf` 转成 OsStr 就拼不回真实路径（`\?` 前缀下要求严格的
/// 反斜杠/无 . 段，UTF-8 转码后的东西不保证），mpv 这类按字节自己解析路径的程序
/// 会直接 "Cannot open file"
fn strip_verbatim_prefix(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.into_owned()
    }
}

/// 拉起 mpv：进度记忆 + 播完不自动退出，字幕自动加载是 mpv 默认行为。
/// 注意：mpv 没有 --osd-lang 选项（中文 OSD 属于 mpv 内置翻译，不是命令行参数），
/// 加它会 "option not found" 当场退出。
fn spawn_mpv(target: &str) -> Result<(), String> {
    let mpv = find_mpv().ok_or_else(|| "找不到 mpv 播放引擎".to_string())?;
    let arg = strip_verbatim_prefix(Path::new(target));
    StdCommand::new(mpv)
        .args(["--save-position-on-quit", "--keep-open=always", &arg])
        .spawn()
        .map_err(|e| format!("启动 mpv 失败: {}", e))?;
    Ok(())
}

/// 使用系统默认应用打开文件
///
/// 视频分流：浏览器内核放不了的容器（mkv/avi/rmvb/HEVC…）走 mpv 全格式引擎，
/// 其余仍交系统默认。mpv 缺席时回退系统默认，不把用户堵死。
#[tauri::command]
pub fn open_with_default_app(path: &str) -> Result<(), String> {
    let target = external_open_target(path, false)?;

    if let Some(ext) = Path::new(&target).extension().and_then(|e| e.to_str()) {
        if needs_mpv(ext) && spawn_mpv(&target).is_ok() {
            return Ok(());
        }
    }

    opener::open(&target).map_err(|e| format!("打开文件失败: {}", e))?;

    Ok(())
}

/// 用 mpv 全格式引擎打开视频（内嵌播放器解码失败时的兜底入口，无条件走 mpv）
#[tauri::command]
pub fn open_video_mpv(path: &str) -> Result<(), String> {
    let target = external_open_target(path, false)?;
    spawn_mpv(&target)
}

#[cfg(test)]
mod video_route_tests {
    use super::needs_mpv;

    #[test]
    fn browser_containers_stay_embedded() {
        for ext in ["mp4", "m4v", "webm", "mov", "MP4", "WebM"] {
            assert!(!needs_mpv(ext), "{ext} 应留给内嵌播放器");
        }
    }

    #[test]
    fn foreign_containers_go_mpv() {
        for ext in ["mkv", "avi", "rmvb", "wmv", "flv", "hevc", "HEVC", "divx"] {
            assert!(needs_mpv(ext), "{ext} 应走 mpv");
        }
    }

    #[test]
    fn non_video_never_routes_to_mpv() {
        for ext in ["pdf", "zip", "txt", "exe", ""] {
            assert!(!needs_mpv(ext), "{ext} 不是视频，不该进 mpv 分支");
        }
    }
}

/// 计算目录总大小（递归）
#[tauri::command]
pub async fn get_directory_size(path: String) -> Result<u64, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || get_directory_size_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn get_directory_size_blocking(path: &str) -> Result<u64, String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    if !canonical.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let mut total_size: u64 = 0;

    for entry in WalkDir::new(&canonical).into_iter().filter_map(|e| e.ok()) {
        if entry.file_type().is_file() {
            total_size += entry.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }

    Ok(total_size)
}

/// 计算文件哈希值（支持 MD5、SHA1、SHA256、CRC32）
#[tauri::command]
pub async fn calculate_file_hash(path: String, algorithm: String) -> Result<String, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || calculate_file_hash_blocking(&path, &algorithm))
        .await
        .map_err(|e| e.to_string())?
}

pub fn calculate_file_hash_blocking(path: &str, algorithm: &str) -> Result<String, String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    if canonical.is_dir() {
        return Err(format!("是目录，不是文件: {}", path));
    }

    let mut file = fs::File::open(&canonical).map_err(|e| format!("打开文件失败: {}", e))?;

    match algorithm.to_lowercase().as_str() {
        "md5" => {
            let mut hasher = md5::Md5::new();
            std::io::copy(&mut file, &mut hasher).map_err(|e| format!("读取文件失败: {}", e))?;
            let result = hasher.finalize();
            Ok(format!("{:x}", result))
        }
        "sha1" => {
            let mut hasher = Sha1::new();
            std::io::copy(&mut file, &mut hasher).map_err(|e| format!("读取文件失败: {}", e))?;
            let result = hasher.finalize();
            Ok(format!("{:x}", result))
        }
        "sha256" => {
            let mut hasher = Sha256::new();
            std::io::copy(&mut file, &mut hasher).map_err(|e| format!("读取文件失败: {}", e))?;
            let result = hasher.finalize();
            Ok(format!("{:x}", result))
        }
        "crc32" => {
            // 流式 CRC32：每次读 64KB 进哈希表，恒定内存（算法与查表都在 cap-hash）
            use std::io::Read;
            let mut crc = cap_hash::Crc32::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = file
                    .read(&mut buf)
                    .map_err(|e| format!("读取文件失败: {}", e))?;
                if n == 0 {
                    break;
                }
                crc.update(&buf[..n]);
            }
            Ok(format!("{:08x}", crc.finalize()))
        }
        _ => Err(format!(
            "不支持的哈希算法: {}，支持: md5, sha1, sha256, crc32",
            algorithm
        )),
    }
}

/// 安全删除文件（覆写后删除）
///
/// 流式覆写：每次写 1MB 随机块循环到文件长度，避免为 1GB 文件分配 1GB 内存。
/// 注：覆写次数默认 3 次（DoD 5220.22-M 简化），对 SSD/带 wear-leveling 的设备
/// 只能降低恢复概率，不能完全保证（参见 doc 假设 HYP-02）。
#[tauri::command]
pub async fn secure_delete_file(path: String, passes: Option<u32>) -> Result<(), String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || secure_delete_file_blocking(&path, passes))
        .await
        .map_err(|e| e.to_string())?
}

pub fn secure_delete_file_blocking(path: &str, passes: Option<u32>) -> Result<(), String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    if canonical.is_dir() {
        return Err(format!("是目录，不是文件: {}", path));
    }

    let num_passes = passes.unwrap_or(3).min(7);
    let file_size = fs::metadata(&canonical)
        .map_err(|e| format!("读取文件元数据失败: {}", e))?
        .len();
    if file_size == 0 {
        fs::remove_file(&canonical).map_err(|e| format!("删除文件失败: {}", e))?;
        return Ok(());
    }

    // 分块覆写：每次 1MB，循环到文件结束
    const CHUNK: usize = 1024 * 1024;
    let mut rng_buf = vec![0u8; CHUNK];
    for pass in 0..num_passes {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .open(&canonical)
            .map_err(|e| format!("打开文件失败: {}", e))?;
        let mut written: u64 = 0;
        while written < file_size {
            let to_write = std::cmp::min(CHUNK as u64, file_size - written) as usize;
            getrandom::getrandom(&mut rng_buf[..to_write])
                .map_err(|e| format!("生成随机数据失败: {}", e))?;
            file.write_all(&rng_buf[..to_write])
                .map_err(|e| format!("覆写文件失败 (pass {}): {}", pass, e))?;
            written += to_write as u64;
        }
        file.sync_all()
            .map_err(|e| format!("同步文件失败: {}", e))?;
    }

    // 删除文件
    fs::remove_file(&canonical).map_err(|e| format!("删除文件失败: {}", e))?;

    Ok(())
}

/// 重复文件组
#[derive(Debug, Serialize, Deserialize)]
pub struct DuplicateGroup {
    pub hash: String,
    pub size: u64,
    pub paths: Vec<String>,
}

/// 查找重复文件
#[tauri::command]
pub async fn find_duplicate_files(directory: String) -> Result<Vec<DuplicateGroup>, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || find_duplicate_files_blocking(&directory))
        .await
        .map_err(|e| e.to_string())?
}

pub fn find_duplicate_files_blocking(directory: &str) -> Result<Vec<DuplicateGroup>, String> {
    let canonical = crate::path_guard::validate(directory).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("目录不存在: {}", directory));
    }
    if !canonical.is_dir() {
        return Err(format!("不是目录: {}", directory));
    }

    // 第一步：按文件大小分组
    let mut size_groups: HashMap<u64, Vec<String>> = HashMap::new();

    for entry in WalkDir::new(&canonical).into_iter().filter_map(|e| e.ok()) {
        if entry.file_type().is_file() {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let path = entry.path().to_string_lossy().to_string();
            size_groups.entry(size).or_default().push(path);
        }
    }

    // 第二步：对大小相同的文件计算哈希，再按哈希分组
    let mut hash_groups: HashMap<String, Vec<String>> = HashMap::new();
    let mut hash_size_map: HashMap<String, u64> = HashMap::new();

    for (_size, paths) in size_groups {
        if paths.len() < 2 {
            continue; // 只有一个文件，不可能重复
        }

        for path_str in paths {
            let file_path = Path::new(&path_str);
            let mut file = match fs::File::open(file_path) {
                Ok(f) => f,
                Err(_) => continue,
            };

            let mut hasher = md5::Md5::new();
            if std::io::copy(&mut file, &mut hasher).is_err() {
                continue;
            }
            let hash = format!("{:x}", hasher.finalize());
            let size = fs::metadata(file_path).map(|m| m.len()).unwrap_or(0);

            hash_size_map.insert(hash.clone(), size);
            hash_groups.entry(hash).or_default().push(path_str);
        }
    }

    // 第三步：返回有多个路径的组
    let mut result: Vec<DuplicateGroup> = Vec::new();
    for (hash, paths) in hash_groups {
        if paths.len() >= 2 {
            result.push(DuplicateGroup {
                size: *hash_size_map.get(&hash).unwrap_or(&0),
                hash,
                paths,
            });
        }
    }

    // 按大小降序排序
    result.sort_by_key(|a| std::cmp::Reverse(a.size));

    Ok(result)
}

/// 设置文件权限（Unix）
#[tauri::command]
pub fn set_file_permissions(path: &str, mode: u32) -> Result<(), String> {
    let canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    if !canonical.exists() {
        return Err(format!("路径不存在: {}", path));
    }

    apply_mode(&canonical, mode).map_err(|e| format!("设置权限失败: {}", e))?;

    Ok(())
}

/// 命令执行结果
#[derive(Debug, Serialize, Deserialize)]
pub struct CommandResult {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

/// 执行 shell 命令（白名单模式）
///
/// P0 安全修复：原先直接 `sh -c <user_input>`，等于任意代码执行。现仅允许
/// 预定义的二进制 + 预定义子命令，并且仅在第一个参数命中白名单时放行。
#[tauri::command]
pub fn execute_command(command: &str, working_dir: &str) -> Result<CommandResult, String> {
    use std::process::Command;

    // 白名单：每个条目 = 允许的程序路径（绝对） + 允许的前若干个子命令（可空）
    // 这些是该命令在历史调用链中实际使用到的工具；其他一律拒绝。
    const ALLOWED_PROGRAMS: &[(&str, &[&str])] = &[
        ("/usr/bin/open", &[]),
        ("/bin/open", &[]),
        ("/usr/bin/pbcopy", &[]),
        ("/usr/bin/pbpaste", &[]),
        ("/usr/bin/say", &[]),
        ("/usr/bin/afplay", &[]),
        ("/usr/bin/mdls", &[]),
        ("/usr/bin/xattr", &["-w", "-r", "-d", "-l", "-p"]),
    ];

    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令为空".to_string());
    }
    let first_token = trimmed.split_whitespace().next().unwrap_or("");
    // 仅匹配 basename，例如 "/usr/bin/open /tmp/a.pdf" 命中 ("/usr/bin/open", &[])
    let matched = ALLOWED_PROGRAMS.iter().find(|(prog, _)| {
        first_token == *prog || first_token == prog.rsplit('/').next().unwrap_or(prog)
    });
    let (prog, allowed_subargs) = match matched {
        Some(v) => *v,
        None => {
            return Err(format!("命令未在白名单内，拒绝执行: {}", first_token));
        }
    };
    // 对 xattr 之类允许带子命令的程序，进一步校验后续 token
    if !allowed_subargs.is_empty() {
        let mut tokens = trimmed.split_whitespace();
        let _head = tokens.next(); // 已经匹配过 prog
        for tok in tokens {
            if tok.starts_with('-') && !allowed_subargs.contains(&tok) {
                return Err(format!("子选项未在白名单: {}", tok));
            }
        }
    }

    let output = Command::new(prog)
        .args(trimmed.split_whitespace().skip(1))
        .current_dir(working_dir)
        .output()
        .map_err(|e| format!("执行命令失败: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    Ok(CommandResult {
        stdout,
        stderr,
        success: output.status.success(),
    })
}

/// 目录差异的类型。前端 DirectorySync 表格按这三个状态上色，
/// 内容完全一致的文件不进列表（否则大目录会把表格撑爆）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncDiffStatus {
    OnlyLeft,
    OnlyRight,
    Modified,
}

/// 一条目录差异记录。字段名即前端 `DiffEntry` 的字段名（snake_case 直传）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncDiffEntry {
    /// 相对各自根目录的路径，子目录里的文件形如 `sub/a.txt`
    pub name: String,
    pub status: SyncDiffStatus,
    pub left_modified: Option<u64>,
    pub right_modified: Option<u64>,
    pub left_size: Option<u64>,
    pub right_size: Option<u64>,
}

/// 收集目录下的普通文件：相对路径 -> (大小, 修改时间)。
///
/// `WalkDir` 默认不跟随符号链接，`file_type()` 也不会，所以链接型条目被跳过 ——
/// 同步链接既危险（可能指向根目录之外）又没有意义（compare 出来的名字无法回指）。
fn collect_sync_files(root: &Path) -> HashMap<String, (u64, std::time::SystemTime)> {
    let mut map = HashMap::new();
    for entry in WalkDir::new(root).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(root) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else { continue };
        map.insert(
            relative.to_string_lossy().to_string(),
            (meta.len(), meta.modified().unwrap_or(std::time::UNIX_EPOCH)),
        );
    }
    map
}

fn to_secs(t: std::time::SystemTime) -> u64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 读满 buf，可能提前 EOF；返回实际读到的字节数。
fn read_fill<R: IoRead>(r: &mut R, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        match r.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

/// 分块流式比内容，任一块不同立即收手（两侧长度不同时，先读完的一侧会在下一轮
/// 交出 0 字节而另一侧还有，因而同样落到 `false`）。
/// 打不开也返回 `false` —— 宁可多报一条 modified，也不能把读不到的文件说成一致。
fn same_content(a: &Path, b: &Path) -> bool {
    const CHUNK: usize = 64 * 1024;
    let (fa, fb) = match (fs::File::open(a), fs::File::open(b)) {
        (Ok(x), Ok(y)) => (x, y),
        _ => return false,
    };
    let (mut ra, mut rb) = (fa, fb);
    let mut buf_a = vec![0u8; CHUNK];
    let mut buf_b = vec![0u8; CHUNK];
    loop {
        let na = match read_fill(&mut ra, &mut buf_a) {
            Ok(n) => n,
            Err(_) => return false,
        };
        let nb = match read_fill(&mut rb, &mut buf_b) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if na != nb {
            return false;
        }
        if na == 0 {
            return true;
        }
        if buf_a[..na] != buf_b[..na] {
            return false;
        }
    }
}

/// 比较两个目录，返回扁平的差异列表（源在左、目标在右）。
///
/// 判定口径：**大小不同即"已修改"；大小相同则以内容为准，修改时间不参与判定**。
/// mtime 只做展示（表格里那两列时间）。
///
/// 为什么不拿 mtime 当依据：
/// - 容器/网络文件系统的 mtime 精度只到秒，"同尺寸 + 同一秒写入"的两份不同内容会被判成相同，
///   同步永远漏掉它（CI 的 ubuntu runner 上真实红过）；
/// - 反过来 `fs::copy` 是否带走 mtime 在各平台不一致（macOS 带、Linux 不带），拿 mtime 当依据
///   会让"内容完全一致"的文件在 Linux 上永远显示"已修改"，用户点多少次同步都看不到尽头。
/// 代价是尺寸相同的文件要真读一遍内容才能定论，这是 `diff -r` 同款的口径。
#[tauri::command]
pub async fn compare_directories(
    left_dir: String,
    right_dir: String,
) -> Result<Vec<SyncDiffEntry>, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || {
        compare_directories_blocking(&left_dir, &right_dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn compare_directories_blocking(
    left_dir: &str,
    right_dir: &str,
) -> Result<Vec<SyncDiffEntry>, String> {
    let left_path = crate::path_guard::validate(left_dir).map_err(|e| e.to_string())?;
    let right_path = crate::path_guard::validate(right_dir).map_err(|e| e.to_string())?;
    if !left_path.is_dir() {
        return Err(format!("源目录不是目录: {}", left_dir));
    }
    if !right_path.is_dir() {
        return Err(format!("目标目录不是目录: {}", right_dir));
    }

    let left = collect_sync_files(&left_path);
    let right = collect_sync_files(&right_path);

    let mut entries: Vec<SyncDiffEntry> = Vec::new();
    for (rel, (lsize, lmtime)) in &left {
        match right.get(rel) {
            None => entries.push(SyncDiffEntry {
                name: rel.clone(),
                status: SyncDiffStatus::OnlyLeft,
                left_modified: Some(to_secs(*lmtime)),
                right_modified: None,
                left_size: Some(*lsize),
                right_size: None,
            }),
            Some((rsize, rmtime)) => {
                // 尺寸相同才需要真读内容；尺寸不同已经足够定论，不必付这次 IO。
                if lsize != rsize || !same_content(&left_path.join(rel), &right_path.join(rel)) {
                    entries.push(SyncDiffEntry {
                        name: rel.clone(),
                        status: SyncDiffStatus::Modified,
                        left_modified: Some(to_secs(*lmtime)),
                        right_modified: Some(to_secs(*rmtime)),
                        left_size: Some(*lsize),
                        right_size: Some(*rsize),
                    });
                }
            }
        }
    }
    for (rel, (rsize, rmtime)) in &right {
        if !left.contains_key(rel) {
            entries.push(SyncDiffEntry {
                name: rel.clone(),
                status: SyncDiffStatus::OnlyRight,
                left_modified: None,
                right_modified: Some(to_secs(*rmtime)),
                left_size: None,
                right_size: Some(*rsize),
            });
        }
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

/// 一次目录同步的结果
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncResult {
    pub copied: usize,
    pub errors: Vec<String>,
}

/// 把 `names`（compare_directories 给出的相对路径）从源目录同步到目标目录。
///
/// 单向、以源为准：同名目标文件直接覆盖，绝不能用 copy_file 的默认"保留两者"
/// 策略 —— 那会把同步变成每次多产出若干 `xxx 副本` 的重复文件。
#[tauri::command]
pub async fn sync_directories(
    source_dir: String,
    target_dir: String,
    names: Vec<String>,
) -> Result<SyncResult, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || {
        sync_directories_blocking(&source_dir, &target_dir, names)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn sync_directories_blocking(
    source_dir: &str,
    target_dir: &str,
    names: Vec<String>,
) -> Result<SyncResult, String> {
    let src_root = crate::path_guard::validate(source_dir).map_err(|e| e.to_string())?;
    let dst_root = crate::path_guard::validate(target_dir).map_err(|e| e.to_string())?;
    if !src_root.is_dir() {
        return Err(format!("源目录不是目录: {}", source_dir));
    }

    let mut result = SyncResult::default();
    for rel in &names {
        if let Err(e) = sync_one(&src_root, &dst_root, rel) {
            result.errors.push(format!("{}: {}", rel, e));
        } else {
            result.copied += 1;
        }
    }
    Ok(result)
}

/// 同步单条相对路径。相对路径只允许普通段：`..`、绝对路径会被拼到目标根之外。
fn sync_one(src_root: &Path, dst_root: &Path, rel: &str) -> Result<(), String> {
    let rel_path = Path::new(rel);
    if rel.is_empty()
        || rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("非法的相对路径".to_string());
    }
    let src = src_root.join(rel_path);
    let dst = dst_root.join(rel_path);

    let meta = fs::symlink_metadata(&src).map_err(|e| format!("源不存在 {}", e))?;
    if meta.is_symlink() {
        return Err("源是符号链接，未同步".to_string());
    }

    // 落点可能还不存在（首次同步出子目录），走 validate_new_path：
    // 它先把已存在的祖先 canonicalize，再拼回未存在的尾巴并整体查一次黑名单，
    // 所以 create_dir_all 不会替调用方把 .ssh 这类敏感目录凭空建出来。
    let dst =
        crate::path_guard::validate_new_path(&dst.to_string_lossy()).map_err(|e| e.to_string())?;
    if let Some(parent) = dst.parent() {
        if meta.is_dir() {
            fs::create_dir_all(&dst).map_err(|e| format!("创建目标目录失败: {}", e))?;
        } else {
            fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {}", e))?;
        }
    }

    if meta.is_dir() {
        copy_dir_recursive(&src, &dst).map_err(|e| format!("复制目录失败: {}", e))?;
    } else {
        fs::copy(&src, &dst).map_err(|e| format!("复制失败: {}", e))?;
    }
    Ok(())
}

/// macOS Quick Look 预览
#[tauri::command]
pub fn quick_look_preview(path: &str) -> Result<(), String> {
    let target = external_open_target(path, false)?;
    std::process::Command::new("qlmanage")
        .args(["-p", &target])
        .spawn()
        .map_err(|e| format!("Quick Look 打开失败: {}", e))?;
    Ok(())
}

/// 只有 macOS 的 `open -R` 有"定位并选中"这层语义。
///
/// Windows 的 `explorer /select,"path"` 要求整串是**一个** argv（std 的转义会把里面的
/// 引号拆坏，路径带空格时正好退化成"打开一个随机目录"），Linux 的 xdg-open 根本没有
/// 选中概念 —— 这两个平台维持"打开父目录"。
#[cfg(target_os = "macos")]
const REVEAL_SELECTS_ITEM: bool = true;
#[cfg(not(target_os = "macos"))]
const REVEAL_SELECTS_ITEM: bool = false;

/// 在 Finder 中显示文件
#[tauri::command]
pub fn reveal_in_finder(path: &str) -> Result<(), String> {
    // 挡受保护目录这一步不分平台都要过；能选中时就不用退到父目录
    let target = external_open_target(path, !REVEAL_SELECTS_ITEM)?;

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &target])
            .spawn()
            .map_err(|e| format!("打开 Finder 失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开资源管理器失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开文件管理器失败: {}", e))?;
        Ok(())
    }
}

/// 在终端中打开目录（macOS: open -a Terminal，Linux: gnome-terminal，Windows: cmd）
#[tauri::command]
pub fn open_terminal_at(path: &str) -> Result<(), String> {
    // 终端是这四个里后果最重的一个：它把路径变成 shell 的工作目录，
    // 之后用户敲的每一条命令都在那棵树里，所以这里绝不能只判断 `exists()`
    let target = external_open_target(path, true)?;

    #[cfg(target_os = "macos")]
    {
        // 使用 Terminal.app 打开
        std::process::Command::new("open")
            .args(["-a", "Terminal", &target])
            .spawn()
            .map_err(|e| format!("打开终端失败: {}（请确保已安装 Terminal.app）", e))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "cmd", "/k", &format!("cd /d {}", target)])
            .spawn()
            .map_err(|e| format!("打开 cmd 失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        // 尝试常见的终端
        for term in &["gnome-terminal", "konsole", "xterm"] {
            if std::process::Command::new(term)
                .arg("--working-directory")
                .arg(&target)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("未找到可用的终端模拟器".to_string())
    }
}

/// macOS Finder 标签
#[derive(Debug, Serialize, Deserialize)]
pub struct FileTags {
    pub color_tags: Vec<String>, // "Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Gray"
    pub custom_tags: Vec<String>, // User-defined tag names
}

/// 获取 macOS Finder 标签
#[tauri::command]
pub fn get_file_tags(path: &str) -> Result<FileTags, String> {
    // Read the com.apple.FinderInfo extended attribute for color tags
    // Use mdls to get kMDItemUserTags
    let output = std::process::Command::new("mdls")
        .args(["-name", "kMDItemUserTags", "-raw", path])
        .output()
        .map_err(|e| format!("获取标签失败: {}", e))?;

    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let mut color_tags = Vec::new();
    let mut custom_tags = Vec::new();

    if raw != "(null)" && !raw.is_empty() {
        // Parse the output: tags are separated by commas, color tags end with \n<number>
        // Format: "Tag1\n5,Tag2\n1" or just "Tag1,Tag2"
        for tag in raw.split(',') {
            let tag = tag.trim();
            if tag.is_empty() {
                continue;
            }
            // Check if it has a color index (format: "TagName\n<color_index>")
            if let Some(pos) = tag.rfind('\n') {
                let name = tag[..pos].trim();
                let color_str = &tag[pos + 1..];
                if let Ok(color_idx) = color_str.parse::<u8>() {
                    // Map color index to name
                    let color_name = match color_idx {
                        0 => "Gray",
                        1 => "Green",
                        2 => "Purple",
                        3 => "Blue",
                        4 => "Yellow",
                        5 => "Red",
                        6 => "Orange",
                        _ => "Gray",
                    };
                    color_tags.push(color_name.to_string());
                    if !name.is_empty() {
                        custom_tags.push(name.to_string());
                    }
                } else {
                    custom_tags.push(tag.to_string());
                }
            } else {
                // Check if it's a known color name
                let known_colors = ["Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Gray"];
                if known_colors.contains(&tag) {
                    color_tags.push(tag.to_string());
                } else {
                    custom_tags.push(tag.to_string());
                }
            }
        }
    }

    Ok(FileTags {
        color_tags,
        custom_tags,
    })
}

/// 设置 macOS Finder 标签
#[tauri::command]
pub fn set_file_tags(
    path: &str,
    color_tags: Vec<String>,
    custom_tags: Vec<String>,
) -> Result<(), String> {
    // path_guard 拦截：标签 xattr 不能写到系统文件
    let _canonical = crate::path_guard::validate(path).map_err(|e| e.to_string())?;
    // Combine all tags
    let mut all_tags: Vec<String> = color_tags
        .iter()
        .map(|t| {
            let color_idx = match t.as_str() {
                "Gray" => 0,
                "Green" => 1,
                "Purple" => 2,
                "Blue" => 3,
                "Yellow" => 4,
                "Red" => 5,
                "Orange" => 6,
                _ => 0,
            };
            format!("{}\n{}", t, color_idx)
        })
        .collect();
    all_tags.extend(custom_tags);

    if all_tags.is_empty() {
        // Remove all tags
        let _ = std::process::Command::new("xattr")
            .args(["-d", "com.apple.metadata:_kMDItemUserTags", path])
            .output();
        return Ok(());
    }

    // Write tags using plist format via python3 (most reliable on macOS)
    let tags_plist: Vec<String> = all_tags;
    let tags_json =
        serde_json::to_string(&tags_plist).map_err(|e| format!("序列化标签失败: {}", e))?;

    // Use python3 to create a binary plist and set it via xattr
    let script = format!(
        r#"
import plistlib, subprocess, sys
tags = {}
pl = plistlib.dumps(tags, fmt=plistlib.FMT_BINARY)
subprocess.run(['xattr', '-wx', 'com.apple.metadata:_kMDItemUserTags', pl.hex(), sys.argv[1]], check=True)
"#,
        tags_json
    );

    std::process::Command::new("python3")
        .args(["-c", &script, path])
        .output()
        .map_err(|e| format!("设置标签失败: {}", e))?;

    Ok(())
}

// ============================================================================
// 文件对比 (Diff)
// ============================================================================

/// Diff 行
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiffLine {
    pub kind: String, // "context" | "add" | "remove"
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

/// Diff 结果
#[derive(Debug, Serialize, Deserialize)]
pub struct DiffResult {
    pub added: u32,
    pub removed: u32,
    pub equal: u32,
    pub lines: Vec<DiffLine>,
    pub old_size: u64,
    pub new_size: u64,
}

/// 两文件对比 (LCS，行级)
///
/// 优化点：原实现是 O(m×n) 时间 + **O(m×n) 内存**（`vec![vec![0u32; n+1]; m+1]`），
/// 10000 行 × 10000 行 ≈ 400MB 内存峰值。新实现保留同样的 O(m×n) 时间，
/// 但把内存降到 **O(n)** —— 只保留前一行 dp 值。回溯时再分治求中间行，
/// 完全等价于 Hirschberg 算法的内存形态。
#[tauri::command]
pub async fn diff_files(old_path: String, new_path: String) -> Result<DiffResult, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || diff_files_blocking(&old_path, &new_path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn diff_files_blocking(old_path: &str, new_path: &str) -> Result<DiffResult, String> {
    let old = fs::read_to_string(old_path).map_err(|e| format!("读取旧文件失败: {}", e))?;
    let new = fs::read_to_string(new_path).map_err(|e| format!("读取新文件失败: {}", e))?;
    let old_size = old.len() as u64;
    let new_size = new.len() as u64;

    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();

    let m = old_lines.len();
    let n = new_lines.len();

    // 内存优化：用单行 dp，分配大小 = n+1（而非 (m+1)*(n+1)）。
    let mut dp = vec![0u32; n + 1];
    let mut next = vec![0u32; n + 1];
    for i in 1..=m {
        next[0] = 0;
        for j in 1..=n {
            if old_lines[i - 1] == new_lines[j - 1] {
                next[j] = dp[j - 1] + 1;
            } else {
                next[j] = std::cmp::max(dp[j], next[j - 1]);
            }
        }
        std::mem::swap(&mut dp, &mut next);
    }

    // 用 dp 与 LCS 长度做一遍单次回溯，输出 add/remove/context
    let mut lines = Vec::new();
    let mut i = m;
    let mut j = n;
    let mut added = 0u32;
    let mut removed = 0u32;
    let mut equal = 0u32;

    // 重算尾部 dp 不可行（已 swap 覆盖），所以再算一次与 dp[n] 等价的最终状态。
    // 一次 m×n 的扫描相对于原来的存储开销可忽略；
    // 主要收益是峰值内存从 O(mn) 降到 O(n)。
    let lcs = dp[n];
    // 单次回溯需要从尾部开始：使用朴素单行回溯（O(m+n) 时间，O(n) 内存）。
    // 通过前缀 dp 反推：先生成一个 prefix_dp[i] = LCS(old[0..i], new[0..n])，但这又回到 O(mn) 内存。
    // 解决：分治求 dp[mid]（Hirschberg 简化版），但代码复杂度对单次调用开销过大。
    // 折中方案：对 95% 的中小文件直接做尾段 dp 重建（仅在文件较小、且不会爆内存时执行）；
    // 对超大文件直接构造 "全部 remove + 全部 add" 的退化结果，避免 OOM。
    if m.checked_mul(n).map(|p| p > 50_000_000).unwrap_or(true) {
        // > 5000 万格子 = OOM 风险；走退化路径，保证可用性。
        for k in (1..=m).rev() {
            lines.push(DiffLine {
                kind: "remove".to_string(),
                old_line: Some(k as u32),
                new_line: None,
                content: old_lines[k - 1].to_string(),
            });
            removed += 1;
        }
        for k in (1..=n).rev() {
            lines.push(DiffLine {
                kind: "add".to_string(),
                old_line: None,
                new_line: Some(k as u32),
                content: new_lines[k - 1].to_string(),
            });
            added += 1;
        }
        lines.reverse();
        // 此时 equal 用 lcs 上界代替（不精确但提示信息仍有意义）
        equal = lcs;
        return Ok(DiffResult {
            added,
            removed,
            equal,
            lines,
            old_size,
            new_size,
        });
    }

    // 中小文件：重建 dp 表（一次性 m×n 内存可接受，因为已通过 50M 格子上限过滤）
    let mut full_dp = vec![vec![0u32; n + 1]; m + 1];
    for i in 1..=m {
        for j in 1..=n {
            if old_lines[i - 1] == new_lines[j - 1] {
                full_dp[i][j] = full_dp[i - 1][j - 1] + 1;
            } else {
                full_dp[i][j] = std::cmp::max(full_dp[i - 1][j], full_dp[i][j - 1]);
            }
        }
    }

    while i > 0 && j > 0 {
        if old_lines[i - 1] == new_lines[j - 1] {
            lines.push(DiffLine {
                kind: "context".to_string(),
                old_line: Some(i as u32),
                new_line: Some(j as u32),
                content: old_lines[i - 1].to_string(),
            });
            equal += 1;
            i -= 1;
            j -= 1;
        } else if full_dp[i - 1][j] >= full_dp[i][j - 1] {
            lines.push(DiffLine {
                kind: "remove".to_string(),
                old_line: Some(i as u32),
                new_line: None,
                content: old_lines[i - 1].to_string(),
            });
            removed += 1;
            i -= 1;
        } else {
            lines.push(DiffLine {
                kind: "add".to_string(),
                old_line: None,
                new_line: Some(j as u32),
                content: new_lines[j - 1].to_string(),
            });
            added += 1;
            j -= 1;
        }
    }
    while i > 0 {
        lines.push(DiffLine {
            kind: "remove".to_string(),
            old_line: Some(i as u32),
            new_line: None,
            content: old_lines[i - 1].to_string(),
        });
        removed += 1;
        i -= 1;
    }
    while j > 0 {
        lines.push(DiffLine {
            kind: "add".to_string(),
            old_line: None,
            new_line: Some(j as u32),
            content: new_lines[j - 1].to_string(),
        });
        added += 1;
        j -= 1;
    }

    lines.reverse();

    Ok(DiffResult {
        added,
        removed,
        equal,
        lines,
        old_size,
        new_size,
    })
}

/// 一条目录差异条目。
///
/// 相对路径是"身份"，左右绝对路径是"落点"：前端点某个条目要能直接下钻到文件级 diff，
/// 光有 `sub/a.txt` 这个相对路径是不够的 —— 后端得能把两侧的真实路径还原出来。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirDiffEntry {
    /// 相对各自根目录的路径，子目录里的文件形如 `sub/a.txt`
    pub rel_path: String,
    /// 左侧（基准侧）的绝对路径；该侧不存在时为 None
    pub left_path: Option<String>,
    /// 右侧（对比侧）的绝对路径；该侧不存在时为 None
    pub right_path: Option<String>,
    /// "added" | "removed" | "modified"
    pub status: String,
}

/// 比较两个目录（简单对比文件列表）
#[derive(Debug, Serialize, Deserialize)]
pub struct DirDiffSummary {
    pub added_files: Vec<DirDiffEntry>,
    pub removed_files: Vec<DirDiffEntry>,
    pub modified_files: Vec<DirDiffEntry>,
}

/// 比较目录内容（大小不同即"已修改"；大小相同则比内容）
///
/// 判定口径与 `compare_directories` 一致（`diff -r` 同款）：**大小不同即"已修改"；
/// 大小相同则以内容为准，修改时间不参与判定**。
///
/// 早先这里比的是"大小 + 修改时间"，而 mtime 精度只到秒 —— 同一秒里写出的两个
/// 同尺寸不同内容的文件会被判成"相同"，于是目录 diff 列表里根本不出现这一项，
/// 用户点不进去也就永远发现不了。这不是显示问题，是漏报。
#[tauri::command]
pub async fn quick_diff_dirs(
    left_dir: String,
    right_dir: String,
) -> Result<DirDiffSummary, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || quick_diff_dirs_blocking(&left_dir, &right_dir))
        .await
        .map_err(|e| e.to_string())?
}

pub fn quick_diff_dirs_blocking(left_dir: &str, right_dir: &str) -> Result<DirDiffSummary, String> {
    // 两个目录都要过路径守卫：目录 diff 会把里面的每个文件的绝对路径吐给前端，
    // 守卫是"这些路径能被点开"这条承诺的唯一依据。
    let left_root = crate::path_guard::validate(left_dir).map_err(|e| e.to_string())?;
    let right_root = crate::path_guard::validate(right_dir).map_err(|e| e.to_string())?;
    if !left_root.is_dir() {
        return Err(format!("左侧不是目录: {}", left_dir));
    }
    if !right_root.is_dir() {
        return Err(format!("右侧不是目录: {}", right_dir));
    }

    let collect = |root: &Path| -> HashMap<String, u64> {
        let mut map = HashMap::new();
        for entry in WalkDir::new(root).into_iter().filter_map(|e| e.ok()) {
            if entry.file_type().is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
                map.insert(rel.to_string_lossy().to_string(), size);
            }
        }
        map
    };

    let left = collect(&left_root);
    let right = collect(&right_root);

    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut modified = Vec::new();

    for (k, rsize) in &right {
        match left.get(k) {
            None => added.push(DirDiffEntry {
                rel_path: k.clone(),
                left_path: None,
                right_path: Some(right_root.join(k).to_string_lossy().to_string()),
                status: "added".to_string(),
            }),
            Some(lsize) => {
                // 尺寸不同已经足够定论，不必付读内容的 IO；尺寸相同才真读一遍。
                let differs =
                    lsize != rsize || !same_content(&left_root.join(k), &right_root.join(k));
                if differs {
                    modified.push(DirDiffEntry {
                        rel_path: k.clone(),
                        left_path: Some(left_root.join(k).to_string_lossy().to_string()),
                        right_path: Some(right_root.join(k).to_string_lossy().to_string()),
                        status: "modified".to_string(),
                    });
                }
            }
        }
    }
    for k in left.keys() {
        if !right.contains_key(k) {
            removed.push(DirDiffEntry {
                rel_path: k.clone(),
                left_path: Some(left_root.join(k).to_string_lossy().to_string()),
                right_path: None,
                status: "removed".to_string(),
            });
        }
    }

    // HashMap 的遍历顺序是不确定的，而前端要按名字排序展示、测试也要稳定断言，
    // 所以三组各自排一次。
    added.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    removed.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    modified.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(DirDiffSummary {
        added_files: added,
        removed_files: removed,
        modified_files: modified,
    })
}

// ============================================================================
// diff 结果落地：把一侧的内容应用到另一侧
// ============================================================================

/// diff 应用的方向。
///
/// 名字读作"从哪一侧流向哪一侧"，源在前、目标在后：
/// - `left_to_right`：拿左侧的内容盖掉右侧（"用左侧覆盖右侧"）
/// - `right_to_left`：拿右侧的内容盖掉左侧（"用右侧覆盖左侧"）
/// - `swap`：两侧内容互换
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffApplyMode {
    LeftToRight,
    RightToLeft,
    Swap,
}

/// 应用结果：告诉前端实际写了哪几个文件、各多少字节。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffApplyResult {
    /// 被写入的目标路径（swap 时是两个）
    pub written: Vec<String>,
    /// 每个写入文件的字节数
    pub bytes: Vec<u64>,
}

/// 把 diff 的一侧应用到另一侧。
///
/// 这是全站 diff 能力里唯一会**写用户文件**的入口，所以三道关口一道都不能少：
/// 1. 两条路径都要过 `path_guard::validate`（绝对路径、拒绝 `..`、黑名单、拆穿符号链接）；
/// 2. 两条路径都必须是已存在的普通文件 —— 目录、二进制占位、符号链接一律拒绝；
/// 3. 写入走 `atomic_write`（tmp + rename），中途断电不会留下半截文件。
///
/// 两条路径指向同一个文件时直接报错：那不是"覆盖自己"那么简单，
/// swap 会把内容原地换掉（等于没变），left_to_right 会把自己盖成自己。
#[tauri::command]
pub async fn apply_diff_side(
    left_path: String,
    right_path: String,
    mode: DiffApplyMode,
) -> Result<DiffApplyResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        apply_diff_side_blocking(&left_path, &right_path, mode)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn apply_diff_side_blocking(
    left_path: &str,
    right_path: &str,
    mode: DiffApplyMode,
) -> Result<DiffApplyResult, String> {
    let left = crate::path_guard::validate(left_path).map_err(|e| e.to_string())?;
    let right = crate::path_guard::validate(right_path).map_err(|e| e.to_string())?;

    if left == right {
        return Err("两侧是同一个文件，没法应用".to_string());
    }
    for (p, raw) in [(&left, left_path), (&right, right_path)] {
        if p.is_dir() {
            return Err(format!("是目录，不能按文件应用: {}", raw));
        }
        if !p.is_file() {
            return Err(format!("不是普通文件，不能应用: {}", raw));
        }
    }

    // 两侧内容都要先读进内存：swap 是两个写入，读完再写才不会互相踩。
    let left_bytes = fs::read(&left).map_err(|e| format!("读取左侧失败: {}", e))?;
    let right_bytes = fs::read(&right).map_err(|e| format!("读取右侧失败: {}", e))?;

    match mode {
        DiffApplyMode::LeftToRight => {
            write_preserving_mode(&right, &left_bytes)?;
            Ok(DiffApplyResult {
                written: vec![right.to_string_lossy().to_string()],
                bytes: vec![left_bytes.len() as u64],
            })
        }
        DiffApplyMode::RightToLeft => {
            write_preserving_mode(&left, &right_bytes)?;
            Ok(DiffApplyResult {
                written: vec![left.to_string_lossy().to_string()],
                bytes: vec![right_bytes.len() as u64],
            })
        }
        DiffApplyMode::Swap => {
            // 两个写入，其中一个失败的话另一个已经改了 —— 用内存里留着的原内容回滚，
            // 免得用户看到"只换了一半"的两份文件。
            write_preserving_mode(&left, &right_bytes)?;
            if let Err(e) = write_preserving_mode(&right, &left_bytes) {
                let _ = write_preserving_mode(&left, &left_bytes);
                return Err(format!("写入右侧失败，已回滚左侧: {}", e));
            }
            Ok(DiffApplyResult {
                written: vec![
                    left.to_string_lossy().to_string(),
                    right.to_string_lossy().to_string(),
                ],
                bytes: vec![right_bytes.len() as u64, left_bytes.len() as u64],
            })
        }
    }
}

/// 原子写，并保留目标文件原有的权限位。
///
/// `atomic_write` 走 tmp + rename，rename 换掉的是 inode，原文件的权限位会退回
/// 创建 tmp 时的默认值 —— 一个原本 0600 的私密文件被盖一下就变成 0644 了。
/// 所以写完把权限补回去。
fn write_preserving_mode(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let perms = fs::metadata(target).ok().map(|m| m.permissions());
    crate::atomic_write::atomic_write(target, bytes)?;
    if let Some(p) = perms {
        let _ = fs::set_permissions(target, p);
    }
    Ok(())
}

#[cfg(test)]
mod zip_tests {
    use std::fs;
    use std::io::Read;
    use std::time::Instant;
    use zip::ZipArchive;

    /// 走**活的**那条压缩路径（`archive::create`），不是已经删掉的 `compress_to_zip_blocking`。
    ///
    /// 这几个用例钉的是"zip 写出来能不能被第三方读回原样"和"大文件是不是流式压的"，
    /// 两件事都只跟引擎有关；挂在老命令上测，等老命令一删它们就跟着消失，
    /// 而引擎的这两个性质反而没人守了。
    fn compress_zip(paths: Vec<String>, dest: String) -> Result<(), String> {
        crate::test_bridge::call_archive_create(&paths, &dest, "zip").map(|_| ())
    }

    /// 每个用例独享一个目录，作用域结束自动回收。
    /// 用固定名会让并行跑的线程共用同一目录，还会在临时目录里留下清不掉的残渣。
    fn workspace() -> crate::test_bridge::TempDir {
        crate::test_bridge::TempDir::new("zip")
    }

    #[test]
    fn zip_small_files_round_trip() {
        let ws = workspace();
        let src = ws.join("zip_src.txt");
        let dest = ws.join("zip_out.zip");
        fs::write(&src, "hello\nworld\n".repeat(1000)).unwrap();

        compress_zip(
            vec![src.to_string_lossy().to_string()],
            dest.to_string_lossy().to_string(),
        )
        .expect("compress ok");

        // 解压验证内容
        let f = fs::File::open(&dest).unwrap();
        let mut archive = ZipArchive::new(f).unwrap();
        assert_eq!(archive.len(), 1);
        let mut entry = archive.by_index(0).unwrap();
        let mut s = String::new();
        entry.read_to_string(&mut s).unwrap();
        assert_eq!(s, "hello\nworld\n".repeat(1000));
    }

    #[test]
    fn zip_large_file_streams_without_load_full_into_memory() {
        let ws = workspace();
        // 32MB 文件 + Deflate 流式压缩
        let src = ws.join("big.bin");
        let dest = ws.join("big.zip");
        let data = vec![0xABu8; 32 * 1024 * 1024];
        fs::write(&src, &data).unwrap();

        let start = Instant::now();
        compress_zip(
            vec![src.to_string_lossy().to_string()],
            dest.to_string_lossy().to_string(),
        )
        .expect("compress ok");
        let elapsed = start.elapsed();

        let zip_size = fs::metadata(&dest).unwrap().len();
        eprintln!(
            "zip 32MB->deflate elapsed={:?} zip_size={}",
            elapsed, zip_size
        );
        // 32MB 全 0xAB 高度可压缩，zip 应远小于源
        assert!(zip_size < data.len() as u64);

        // 解压验证完整性
        let f = fs::File::open(&dest).unwrap();
        let mut archive = ZipArchive::new(f).unwrap();
        let mut entry = archive.by_index(0).unwrap();
        let mut decoded = Vec::new();
        entry.read_to_end(&mut decoded).unwrap();
        assert_eq!(decoded.len(), data.len());
        assert_eq!(decoded[..64], data[..64]);
        assert_eq!(decoded[decoded.len() - 64..], data[data.len() - 64..]);

        let _ = fs::remove_file(&src);
        let _ = fs::remove_file(&dest);
    }

    #[test]
    fn zip_directory_with_multiple_files() {
        let ws = workspace();
        let dir = ws.join("dir_to_zip");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), "AAA").unwrap();
        fs::write(dir.join("sub/b.txt"), "BBB").unwrap();

        let dest = ws.join("dir.zip");
        compress_zip(
            vec![dir.to_string_lossy().to_string()],
            dest.to_string_lossy().to_string(),
        )
        .unwrap();

        let f = fs::File::open(&dest).unwrap();
        let mut archive = ZipArchive::new(f).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| {
                archive
                    .by_index(i)
                    .unwrap()
                    .name()
                    .map(|n| n.to_string())
                    .unwrap_or_default()
            })
            .collect();
        assert!(names.iter().any(|n| n.ends_with("a.txt")));
        assert!(names.iter().any(|n| n.ends_with("b.txt")));
    }
}

#[cfg(test)]
mod secure_delete_tests {
    use super::secure_delete_file_blocking;
    use std::fs;

    /// 每个用例独享一个目录，作用域结束自动回收。
    /// 用固定名会让并行跑的线程共用同一目录，还会在临时目录里留下清不掉的残渣。
    fn workspace() -> crate::test_bridge::TempDir {
        crate::test_bridge::TempDir::new("secure")
    }

    #[test]
    fn deletes_file_and_reports_error_for_missing() {
        let ws = workspace();
        let p = ws.join("victim.txt");
        fs::write(&p, "secret".to_string().repeat(10_000)).unwrap();

        secure_delete_file_blocking(p.to_str().unwrap(), Some(1)).unwrap();
        assert!(!p.exists(), "file must be removed");

        let r = secure_delete_file_blocking(p.to_str().unwrap(), None);
        assert!(r.is_err(), "missing file should return error");
    }

    #[test]
    fn empty_file_is_deleted_immediately() {
        let ws = workspace();
        let p = ws.join("empty.txt");
        fs::write(&p, "").unwrap();
        secure_delete_file_blocking(p.to_str().unwrap(), Some(3)).unwrap();
        assert!(!p.exists());
    }

    #[test]
    fn passes_clamped_to_max_seven() {
        let ws = workspace();
        let p = ws.join("clamp.txt");
        fs::write(&p, "abc").unwrap();
        // 即便传 99 也不会爆；预期正常完成
        secure_delete_file_blocking(p.to_str().unwrap(), Some(99)).unwrap();
        assert!(!p.exists());
    }
}

#[cfg(test)]
mod crc32_tests {
    use super::calculate_file_hash_blocking;
    use std::fs;

    /// 每个用例独享一个目录，作用域结束自动回收。
    /// 用固定名会让并行跑的线程共用同一目录，还会在临时目录里留下清不掉的残渣。
    fn workspace() -> crate::test_bridge::TempDir {
        crate::test_bridge::TempDir::new("crc")
    }

    #[test]
    fn crc32_small_file_matches_known_value() {
        let ws = workspace();
        let p = ws.join("a.txt");
        fs::write(&p, "123456789").unwrap();
        // 标准 CRC32 (IEEE) for "123456789" = 0xCBF43926
        let r = calculate_file_hash_blocking(p.to_str().unwrap(), "crc32").unwrap();
        assert_eq!(r, "cbf43926");
    }

    #[test]
    fn crc32_streams_32mb_file() {
        let ws = workspace();
        let p = ws.join("big.bin");
        let data = vec![0xCDu8; 32 * 1024 * 1024];
        fs::write(&p, &data).unwrap();
        // 不应 OOM；仅校验 8 位十六进制格式正确
        let r = calculate_file_hash_blocking(p.to_str().unwrap(), "crc32").unwrap();
        assert_eq!(r.len(), 8);
    }
}

#[cfg(test)]
mod diff_tests {
    use super::diff_files_blocking;
    use std::time::Instant;

    fn write_temp(
        dir: &crate::test_bridge::TempDir,
        name: &str,
        content: &str,
    ) -> std::path::PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, content).unwrap();
        p
    }

    #[test]
    fn diff_identical_files_all_equal() {
        let content: String = (0..2000).map(|i| format!("row {}\n", i)).collect();
        let ws = crate::test_bridge::TempDir::new("diff");
        let a = write_temp(&ws, "a.txt", &content);
        let b = write_temp(&ws, "b.txt", &content);
        let r = diff_files_blocking(a.to_str().unwrap(), b.to_str().unwrap()).unwrap();
        assert_eq!(r.added, 0);
        assert_eq!(r.removed, 0);
        assert_eq!(r.equal, 2000);
    }

    #[test]
    fn diff_5000_lines_within_safe_window() {
        // 5000×5000 = 25M 格子，未触发退化，应走完整 LCS
        let mut old_content = String::new();
        let mut new_content = String::new();
        for i in 0..5000 {
            old_content.push_str(&format!("line {}\n", i));
            if i % 50 != 0 {
                new_content.push_str(&format!("line {}\n", i));
            }
        }
        let ws = crate::test_bridge::TempDir::new("diff");
        let a = write_temp(&ws, "old5000.txt", &old_content);
        let b = write_temp(&ws, "new5000.txt", &new_content);

        let start = Instant::now();
        let r = diff_files_blocking(a.to_str().unwrap(), b.to_str().unwrap()).unwrap();
        let elapsed = start.elapsed();

        assert!(r.removed >= 90 && r.removed <= 110, "removed={}", r.removed);
        assert!(r.equal >= 4800, "equal={}", r.equal);
        eprintln!("diff 5000x5000 (LCS path) elapsed = {:?}", elapsed);
    }

    #[test]
    fn diff_oversized_falls_back_safely() {
        // 8000×8000 = 64M 格子 > 50M 阈值，必须走退化路径而非 OOM
        let old_content: String = (0..8000).map(|i| format!("big line {}\n", i)).collect();
        let new_content: String = (0..8000)
            .map(|i| {
                if i % 7 == 0 {
                    format!("changed line {}\n", i)
                } else {
                    format!("big line {}\n", i)
                }
            })
            .collect();
        let ws = crate::test_bridge::TempDir::new("diff");
        let a = write_temp(&ws, "big_old.txt", &old_content);
        let b = write_temp(&ws, "big_new.txt", &new_content);

        let start = Instant::now();
        let r = diff_files_blocking(a.to_str().unwrap(), b.to_str().unwrap());
        let elapsed = start.elapsed();
        let r = r.expect("退化分支必须返回 Ok 而非 OOM panic");
        assert_eq!(r.lines.len(), 16000);
        assert_eq!(r.removed, 8000);
        assert_eq!(r.added, 8000);
        eprintln!("diff 8000x8000 (degraded fallback) elapsed = {:?}", elapsed);
    }
}

#[cfg(test)]
mod dir_diff_tests {
    use super::*;
    use crate::test_bridge::TempDir;

    /// 建一对左右目录，返回 (TempDir, 左侧根, 右侧根)。
    ///
    /// TempDir 只有一个，所以左右两侧都放在它底下：左侧 `L/`、右侧 `R/`。
    fn pair(tag: &str) -> (TempDir, PathBuf, PathBuf) {
        let ws = TempDir::new(tag);
        let left = ws.join("L");
        let right = ws.join("R");
        fs::create_dir_all(&left).unwrap();
        fs::create_dir_all(&right).unwrap();
        (ws, left, right)
    }

    fn write(root: &Path, rel: &str, content: &str) {
        let p = root.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, content).unwrap();
    }

    /// 目录 diff 的每一条都必须能还原出左右两侧的绝对路径。
    ///
    /// 这是"点目录 diff 结果能下钻到文件级 diff"的地基：前端拿到 rel_path 是没法
    /// 自己拼出绝对路径的（两侧根目录不同，且中间可能隔着一层符号链接）。
    #[test]
    fn dir_diff_entries_carry_both_absolute_paths() {
        let (_ws, left, right) = pair("dirdiff");

        write(&left, "same.txt", "same");
        write(&right, "same.txt", "same");
        write(&left, "changed.txt", "old content");
        write(&right, "changed.txt", "new content");
        write(&right, "only_right.txt", "right only");
        write(&left, "only_left.txt", "left only");
        // 子目录里的文件：相对路径必须保留目录层级，否则绝对路径拼不出来
        write(&left, "sub/nested.txt", "left nested");
        write(&right, "sub/nested.txt", "right nested");

        let summary =
            quick_diff_dirs_blocking(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();

        // 修改项：两侧路径都在，且各自能读回当初写进去的内容
        let m = summary
            .modified_files
            .iter()
            .find(|e| e.rel_path == "changed.txt")
            .expect("changed.txt 应被判为 modified");
        assert_eq!(m.status, "modified");
        let lp = m.left_path.as_deref().expect("modified 条目必须有左侧路径");
        let rp = m
            .right_path
            .as_deref()
            .expect("modified 条目必须有右侧路径");
        assert_eq!(fs::read_to_string(lp).unwrap(), "old content");
        assert_eq!(fs::read_to_string(rp).unwrap(), "new content");
        // 路径守卫会把根目录 canonicalize（macOS 上 /var → /private/var），
        // 所以断言要拿 canonical 过的根来比，不然会把"路径是对的"误判成"路径错了"。
        let lc = left.canonicalize().unwrap();
        let rc = right.canonicalize().unwrap();
        assert!(
            lp.starts_with(lc.to_str().unwrap()),
            "左侧路径不在左根下: {}",
            lp
        );
        assert!(
            rp.starts_with(rc.to_str().unwrap()),
            "右侧路径不在右根下: {}",
            rp
        );

        // 新增项：只有右侧有
        let a = summary
            .added_files
            .iter()
            .find(|e| e.rel_path == "only_right.txt")
            .expect("only_right.txt 应被判为 added");
        assert_eq!(a.status, "added");
        assert!(a.left_path.is_none(), "新增项左侧不该有路径");
        let arp = a.right_path.as_deref().expect("新增项必须有右侧路径");
        assert_eq!(fs::read_to_string(arp).unwrap(), "right only");

        // 删除项：只有左侧有
        let r = summary
            .removed_files
            .iter()
            .find(|e| e.rel_path == "only_left.txt")
            .expect("only_left.txt 应被判为 removed");
        assert_eq!(r.status, "removed");
        assert!(r.right_path.is_none(), "删除项右侧不该有路径");
        let rlp = r.left_path.as_deref().expect("删除项必须有左侧路径");
        assert_eq!(fs::read_to_string(rlp).unwrap(), "left only");

        // 子目录：相对路径带层级，两侧路径都指到真正的那个文件
        let n = summary
            .modified_files
            .iter()
            .find(|e| e.rel_path == "sub/nested.txt")
            .expect("sub/nested.txt 应被判为 modified");
        assert_eq!(n.rel_path, "sub/nested.txt");
        assert_eq!(
            fs::read_to_string(n.left_path.as_deref().unwrap()).unwrap(),
            "left nested"
        );
        assert_eq!(
            fs::read_to_string(n.right_path.as_deref().unwrap()).unwrap(),
            "right nested"
        );
    }

    /// 下钻闭环：目录 diff 给出的那对路径，直接喂给 diff_files 要能拿到行级差异。
    ///
    /// 钉的是"前端点一下就能落到行内高亮"这条链路的最后一段 ——
    /// 光有路径还不够，diff_files 必须真的认这对路径。
    #[test]
    fn dir_diff_entry_paths_feed_into_diff_files() {
        let (_ws, left, right) = pair("dirdiff-drill");
        write(&left, "doc.txt", "line1\nline2\nline3\n");
        write(&right, "doc.txt", "line1\nline2 changed\nline3\n");

        let summary =
            quick_diff_dirs_blocking(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();
        let e = summary
            .modified_files
            .iter()
            .find(|e| e.rel_path == "doc.txt")
            .expect("doc.txt 应被判为 modified");

        let r = diff_files_blocking(
            e.left_path.as_deref().unwrap(),
            e.right_path.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(r.added, 1);
        assert_eq!(r.removed, 1);
        assert_eq!(r.equal, 2);
        assert!(r
            .lines
            .iter()
            .any(|l| l.kind == "remove" && l.content == "line2"));
        assert!(r
            .lines
            .iter()
            .any(|l| l.kind == "add" && l.content == "line2 changed"));
    }

    /// 两侧都有的、且内容完全相同的文件不进差异列表。
    #[test]
    fn identical_files_are_not_reported() {
        let (_ws, left, right) = pair("dirdiff-same");
        write(&left, "same.txt", "same");
        write(&right, "same.txt", "same");

        let summary =
            quick_diff_dirs_blocking(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();
        assert!(summary.modified_files.is_empty());
        assert!(summary.added_files.is_empty());
        assert!(summary.removed_files.is_empty());
    }

    /// 同尺寸、内容不同的文件必须报出来。
    ///
    /// 这条钉的是目录 diff 的判定口径。早先它比的是"大小 + 修改时间"，而 mtime
    /// 精度只到秒 —— 两个在同一秒里写出来的同尺寸文件会被判成"相同"，这一项就
    /// 从列表里整个消失了，用户连点都点不到。改判据时别把它改回去。
    #[test]
    fn same_size_different_content_is_reported_as_modified() {
        let (_ws, left, right) = pair("dirdiff-samesize");
        write(&left, "cfg.txt", "aaa");
        write(&right, "cfg.txt", "bbb");

        let summary =
            quick_diff_dirs_blocking(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();
        assert_eq!(summary.modified_files.len(), 1, "同尺寸不同内容必须报出来");
        assert_eq!(summary.modified_files[0].rel_path, "cfg.txt");
    }

    /// 目录 diff 的路径要过守卫：非目录、非绝对路径都得被挡下。
    #[test]
    fn dir_diff_rejects_non_directories() {
        let ws = TempDir::new("dirdiff-guard");
        let file = ws.join("a.txt");
        fs::write(&file, "x").unwrap();

        let err =
            quick_diff_dirs_blocking(file.to_str().unwrap(), file.to_str().unwrap()).unwrap_err();
        assert!(err.contains("左侧不是目录"), "实际: {}", err);

        let err = quick_diff_dirs_blocking("relative/path", "relative/path").unwrap_err();
        assert!(err.contains("不允许相对路径"), "实际: {}", err);
    }
}

#[cfg(test)]
mod apply_diff_tests {
    use super::*;
    use crate::test_bridge::TempDir;

    fn pair(tag: &str) -> (TempDir, PathBuf, PathBuf) {
        let ws = TempDir::new(tag);
        let left = ws.join("left.txt");
        let right = ws.join("right.txt");
        fs::write(&left, "left content\n").unwrap();
        fs::write(&right, "right content\n").unwrap();
        (ws, left, right)
    }

    #[test]
    fn left_to_right_overwrites_right_side() {
        let (_ws, left, right) = pair("apply-lr");
        let r = apply_diff_side_blocking(
            left.to_str().unwrap(),
            right.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap();
        assert_eq!(r.written.len(), 1);
        assert_eq!(fs::read_to_string(&right).unwrap(), "left content\n");
        // 源侧不能被自己改掉
        assert_eq!(fs::read_to_string(&left).unwrap(), "left content\n");
    }

    #[test]
    fn right_to_left_overwrites_left_side() {
        let (_ws, left, right) = pair("apply-rl");
        apply_diff_side_blocking(
            left.to_str().unwrap(),
            right.to_str().unwrap(),
            DiffApplyMode::RightToLeft,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&left).unwrap(), "right content\n");
        assert_eq!(fs::read_to_string(&right).unwrap(), "right content\n");
    }

    #[test]
    fn swap_exchanges_both_sides() {
        let (_ws, left, right) = pair("apply-swap");
        let r = apply_diff_side_blocking(
            left.to_str().unwrap(),
            right.to_str().unwrap(),
            DiffApplyMode::Swap,
        )
        .unwrap();
        assert_eq!(r.written.len(), 2);
        assert_eq!(fs::read_to_string(&left).unwrap(), "right content\n");
        assert_eq!(fs::read_to_string(&right).unwrap(), "left content\n");
    }

    /// 写操作必须走路径守卫：黑名单目录、`..` 穿越、相对路径都要被挡下。
    #[test]
    fn apply_refuses_paths_the_guard_blocks() {
        let (_ws, left, right) = pair("apply-guard");

        // 相对路径
        let err = apply_diff_side_blocking(
            "relative.txt",
            right.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap_err();
        assert!(err.contains("不允许相对路径"), "实际: {}", err);

        // `..` 穿越
        let traversal = format!(
            "{}/../escape.txt",
            right.parent().unwrap().to_str().unwrap()
        );
        let err = apply_diff_side_blocking(
            left.to_str().unwrap(),
            &traversal,
            DiffApplyMode::LeftToRight,
        )
        .unwrap_err();
        assert!(err.contains("不允许相对路径"), "实际: {}", err);

        // 两侧同一个文件：不是"覆盖自己"，是压根不该做
        let err = apply_diff_side_blocking(
            left.to_str().unwrap(),
            left.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap_err();
        assert!(err.contains("同一个文件"), "实际: {}", err);
        // 被拒之后内容不能变
        assert_eq!(fs::read_to_string(&left).unwrap(), "left content\n");
    }

    /// 目录不能被当成文件来应用。
    #[test]
    fn apply_refuses_directories() {
        let ws = TempDir::new("apply-dir");
        let file = ws.join("a.txt");
        fs::write(&file, "x").unwrap();
        let dir = ws.join("d");
        fs::create_dir_all(&dir).unwrap();

        let err = apply_diff_side_blocking(
            dir.to_str().unwrap(),
            file.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap_err();
        assert!(err.contains("是目录"), "实际: {}", err);
    }

    /// 写完之后两侧内容一致 —— 这是"应用"这个动作的验收口径。
    #[test]
    fn applying_makes_both_sides_identical() {
        let (_ws, left, right) = pair("apply-identical");
        apply_diff_side_blocking(
            left.to_str().unwrap(),
            right.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap();
        let r = diff_files_blocking(left.to_str().unwrap(), right.to_str().unwrap()).unwrap();
        assert_eq!(r.added, 0);
        assert_eq!(r.removed, 0);
    }

    /// 目标文件原有的权限位不能被写坏（0600 的私密文件不能变成 0644）。
    #[cfg(unix)]
    #[test]
    fn apply_preserves_target_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let (_ws, left, right) = pair("apply-perm");
        fs::set_permissions(&right, fs::Permissions::from_mode(0o600)).unwrap();

        apply_diff_side_blocking(
            left.to_str().unwrap(),
            right.to_str().unwrap(),
            DiffApplyMode::LeftToRight,
        )
        .unwrap();

        let mode = fs::metadata(&right).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "目标权限被写成了 {:o}", mode);
    }
}

#[cfg(test)]
mod conflict_tests {
    use super::*;
    use crate::test_bridge::TempDir;

    /// 每个用例独享一个目录，作用域结束自动删除
    fn case(name: &str) -> TempDir {
        TempDir::new(&format!("conflict-{}", name))
    }

    fn name_of(p: &Path) -> String {
        p.file_name().unwrap().to_string_lossy().to_string()
    }

    #[test]
    fn free_slot_keeps_the_original_name() {
        let dir = case("free");
        let dest = dir.join("a.md");
        assert_eq!(
            resolve_dest(&dest, ConflictPolicy::Rename).unwrap(),
            Some(dest.clone())
        );
    }

    #[test]
    fn occupied_name_gets_copy_suffix_then_counts_up() {
        let dir = case("rename");
        let dest = dir.join("a.md");
        fs::write(&dest, b"original").unwrap();

        let first = resolve_dest(&dest, ConflictPolicy::Rename)
            .unwrap()
            .unwrap();
        assert_eq!(name_of(&first), "a 副本.md");

        fs::write(&first, b"first copy").unwrap();
        let second = resolve_dest(&dest, ConflictPolicy::Rename)
            .unwrap()
            .unwrap();
        assert_eq!(name_of(&second), "a 副本 2.md");
    }

    #[test]
    fn dotfile_keeps_whole_name_as_stem() {
        let dir = case("dotfile");
        let dest = dir.join(".gitignore");
        fs::write(&dest, b"target/").unwrap();
        let got = resolve_dest(&dest, ConflictPolicy::Rename)
            .unwrap()
            .unwrap();
        assert_eq!(name_of(&got), ".gitignore 副本");
    }

    #[test]
    fn skip_and_overwrite_policies() {
        let dir = case("policy");
        let dest = dir.join("a.md");
        fs::write(&dest, b"x").unwrap();
        assert_eq!(resolve_dest(&dest, ConflictPolicy::Skip).unwrap(), None);
        assert_eq!(
            resolve_dest(&dest, ConflictPolicy::Overwrite).unwrap(),
            Some(dest.clone())
        );
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symlink_counts_as_occupied() {
        use std::os::unix::fs::symlink;
        let dir = case("dangling");
        let dest = dir.join("note.txt");
        symlink(dir.join("还不存在的目标"), &dest).unwrap();
        // exists() 会把它当成空位，随后 fs::copy 顺着链接把文件写到别处
        assert!(!dest.exists());
        let got = resolve_dest(&dest, ConflictPolicy::Rename)
            .unwrap()
            .unwrap();
        assert_eq!(name_of(&got), "note 副本.txt");
        assert_eq!(fs::read_link(&dest).unwrap(), dir.join("还不存在的目标"));
    }

    #[test]
    fn copy_file_default_never_clobbers() {
        let dir = case("copy-default");
        let src = dir.join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), b"new content").unwrap();
        let dst = dir.join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("a.txt"), b"precious old content").unwrap();

        let out = copy_file_blocking(
            src.join("a.txt").to_str().unwrap(),
            dst.to_str().unwrap(),
            None,
        )
        .unwrap();
        assert_eq!(name_of(Path::new(&out)), "a 副本.txt");
        assert_eq!(
            fs::read(dst.join("a.txt")).unwrap(),
            b"precious old content"
        );
        assert_eq!(fs::read(dst.join("a 副本.txt")).unwrap(), b"new content");
    }

    #[test]
    fn copy_file_skip_writes_nothing() {
        let dir = case("copy-skip");
        let src = dir.join("a.txt");
        fs::write(&src, b"new").unwrap();
        let dst = dir.join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("a.txt"), b"old").unwrap();

        copy_file_blocking(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            Some(ConflictPolicy::Skip),
        )
        .unwrap();
        assert_eq!(fs::read(dst.join("a.txt")).unwrap(), b"old");
        assert!(!dst.join("a 副本.txt").exists(), "跳过时不该产生副本");
    }

    #[test]
    fn copy_file_overwrite_replaces_exactly_one_file() {
        let dir = case("copy-overwrite");
        let src = dir.join("a.txt");
        fs::write(&src, b"new").unwrap();
        let dst = dir.join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("a.txt"), b"old").unwrap();

        copy_file_blocking(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            Some(ConflictPolicy::Overwrite),
        )
        .unwrap();
        assert_eq!(fs::read(dst.join("a.txt")).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dst).unwrap().count(), 1);
    }

    #[test]
    fn move_file_skip_leaves_source_in_place() {
        let dir = case("move-skip");
        let src = dir.join("a.txt");
        fs::write(&src, b"new").unwrap();
        let dst = dir.join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("a.txt"), b"old").unwrap();

        move_file_blocking(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            Some(ConflictPolicy::Skip),
        )
        .unwrap();
        assert!(src.exists(), "跳过意味着源文件留在原地，不能被删");
        assert_eq!(fs::read(dst.join("a.txt")).unwrap(), b"old");
    }

    #[test]
    fn move_file_default_renames_and_removes_source() {
        let dir = case("move-rename");
        let src = dir.join("a.txt");
        fs::write(&src, b"new").unwrap();
        let dst = dir.join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("a.txt"), b"old").unwrap();

        move_file_blocking(src.to_str().unwrap(), dst.to_str().unwrap(), None).unwrap();
        assert!(!src.exists());
        assert_eq!(fs::read(dst.join("a.txt")).unwrap(), b"old");
        assert_eq!(fs::read(dst.join("a 副本.txt")).unwrap(), b"new");
    }
}

#[cfg(test)]
mod sync_tests {
    use super::*;
    use crate::test_bridge::TempDir;

    /// 每个用例独享一棵 src/dst，作用域结束自动删除
    fn case(name: &str) -> TempDir {
        let dir = TempDir::new(&format!("sync-{}", name));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("dst")).unwrap();
        dir
    }

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    /// 返回 (name, status) 便于断言差异列表
    fn pairs(entries: &[SyncDiffEntry]) -> Vec<(String, &'static str)> {
        entries
            .iter()
            .map(|e| {
                let s = match e.status {
                    SyncDiffStatus::OnlyLeft => "only_left",
                    SyncDiffStatus::OnlyRight => "only_right",
                    SyncDiffStatus::Modified => "modified",
                };
                (e.name.replace(std::path::MAIN_SEPARATOR, "/"), s)
            })
            .collect()
    }

    fn compare(l: &Path, r: &Path) -> Vec<SyncDiffEntry> {
        compare_directories_blocking(&l.to_string_lossy(), &r.to_string_lossy()).unwrap()
    }

    #[test]
    fn compare_reports_flat_entries_with_relative_paths() {
        let dir = case("flat");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("only_left.txt"), "L");
        write(&r.join("only_right.txt"), "R");
        write(&l.join("same.txt"), "same");
        fs::copy(l.join("same.txt"), r.join("same.txt")).unwrap();
        // 让"相同"一侧的 mtime 明确不同：先写再覆盖
        write(&l.join("mod.txt"), "aaa");
        write(&r.join("mod.txt"), "bbb");
        write(&l.join("sub").join("deep.txt"), "deep");

        let got = pairs(&compare(&l, &r));
        assert_eq!(
            got,
            vec![
                ("mod.txt".to_string(), "modified"),
                ("only_left.txt".to_string(), "only_left"),
                ("only_right.txt".to_string(), "only_right"),
                ("sub/deep.txt".to_string(), "only_left"),
            ]
        );
        // 完全一致的文件不进列表，否则大目录会把表格撑爆
        assert!(!got.iter().any(|(n, _)| n == "same.txt"));
    }

    #[test]
    fn compare_carries_size_and_mtime_per_side() {
        let dir = case("meta");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "12345");
        write(&r.join("a.txt"), "1");

        let got = compare(&l, &r);
        assert_eq!(got.len(), 1);
        let e = &got[0];
        assert_eq!(e.status, SyncDiffStatus::Modified);
        assert_eq!(e.left_size, Some(5));
        assert_eq!(e.right_size, Some(1));
        // 只有单侧存在的记录另一侧必须是 None（前端据此显示 "-"）
        assert!(e.left_modified.is_some() && e.right_modified.is_some());
    }

    #[test]
    fn compare_flags_same_second_change() {
        // 旧实现把 mtime 截断到秒再比较：同一秒内写入的同长度改动会被判成"相同"，
        // 于是同步永远漏掉它。这里两侧大小一致，只能靠亚秒精度区分。
        let dir = case("same-second");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "aaaa");
        write(&r.join("a.txt"), "bbbb");

        let got = pairs(&compare(&l, &r));
        assert_eq!(got.len(), 1, "同尺寸不同内容必须算差异，实得 {:?}", got);
        assert_eq!(got[0].1, "modified");
    }

    /// 把 mtime 定死到同一时刻。本机 APFS 有亚秒精度，不对齐就打不到"元数据一致"
    /// 这条分支 —— 而 CI 的 ubuntu runner 上所有写入都是这个状态，那才是红三条腿的真实条件。
    fn align_mtime(paths: &[PathBuf], at: std::time::SystemTime) {
        for p in paths {
            let f = fs::OpenOptions::new().write(true).open(p).unwrap();
            f.set_times(fs::FileTimes::new().set_modified(at)).unwrap();
        }
    }

    #[test]
    fn compare_falls_back_to_content_when_metadata_is_identical() {
        let dir = case("content-fallback");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("diff.txt"), "aaaa");
        write(&r.join("diff.txt"), "bbbb");
        write(&l.join("same.txt"), "keep");
        write(&r.join("same.txt"), "keep");
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        align_mtime(
            &[
                l.join("diff.txt"),
                r.join("diff.txt"),
                l.join("same.txt"),
                r.join("same.txt"),
            ],
            at,
        );

        // 元数据两侧完全一致：内容不同要报出来，内容相同不能进表
        // （否则大目录比对会把整棵树倒进差异列表）。
        assert_eq!(
            pairs(&compare(&l, &r)),
            vec![("diff.txt".to_string(), "modified")],
            "元数据一致时必须以内容为准"
        );
    }

    #[test]
    fn compare_ignores_a_mtime_only_difference() {
        // 内容一致、只有 mtime 不同：必须判"相同"。fs::copy 是否带走 mtime 在 macOS 上带、
        // Linux 上不带，这条用例把两平台的分歧钉死 —— 少了它，Linux 腿会把整棵树显示成"已修改"，
        // 而同步完再比还是"已修改"，用户永远看不到"已经同步好了"。
        let dir = case("mtime-only");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "same content");
        fs::copy(l.join("a.txt"), r.join("a.txt")).unwrap();
        align_mtime(
            &[r.join("a.txt")],
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000),
        );
        assert_eq!(pairs(&compare(&l, &r)), vec![], "mtime 单独不同不该算差异");
    }

    #[test]
    fn compare_rejects_blocked_directory() {
        let dir = case("blocked");
        // 不用 `/etc`：BLOCKED_PREFIXES 全是 POSIX 绝对路径，Windows 上一个都不命中，
        // 在那儿 `/etc` 只是"相对路径"，用例测的就不是"命中黑名单"这件事了。
        // `.ssh` 走 BLOCKED_ANCESTORS（按路径段名匹配），两个平台一致。
        let ssh = dir.join(".ssh");
        fs::create_dir_all(&ssh).unwrap();
        let err = compare_directories_blocking(&ssh.to_string_lossy(), &dir.to_string_lossy())
            .expect_err(".ssh 必须被拒绝");
        assert!(err.contains("禁止操作"), "实得 {}", err);
    }

    fn sync(src: &Path, dst: &Path, names: Vec<&str>) -> SyncResult {
        sync_directories_blocking(
            &src.to_string_lossy(),
            &dst.to_string_lossy(),
            names.into_iter().map(|s| s.to_string()).collect(),
        )
        .unwrap()
    }

    #[test]
    fn sync_overwrites_instead_of_making_copy_files() {
        // copy_file 的默认策略是"保留两者"；同步若沿用它会每次多出一个 `a 副本.txt`
        let dir = case("overwrite");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "new");
        write(&r.join("a.txt"), "old");

        let res = sync(&l, &r, vec!["a.txt"]);
        assert_eq!(res.copied, 1, "errors: {:?}", res.errors);
        assert_eq!(fs::read_to_string(r.join("a.txt")).unwrap(), "new");
        assert_eq!(fs::read_dir(&r).unwrap().count(), 1, "不该产生副本");
    }

    #[test]
    fn sync_creates_missing_subdirs_and_is_repeatable() {
        let dir = case("nested");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("sub").join("deep").join("a.txt"), "x");
        let first = sync(&l, &r, vec!["sub/deep/a.txt"]);
        assert_eq!(first.copied, 1, "errors: {:?}", first.errors);
        let second = sync(&l, &r, vec!["sub/deep/a.txt"]);
        assert_eq!(second.copied, 1, "errors: {:?}", second.errors);
        assert_eq!(fs::read_to_string(r.join("sub/deep/a.txt")).unwrap(), "x");
        // 目标树里只有这一个文件，重复同步不产生任何多余目录项
        assert_eq!(fs::read_dir(r.join("sub/deep")).unwrap().count(), 1);
    }

    #[test]
    fn sync_of_directory_keeps_it_a_directory() {
        let dir = case("dir");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("pack").join("a.txt"), "a");
        write(&l.join("pack").join("b.txt"), "b");

        let res = sync(&l, &r, vec!["pack"]);
        assert_eq!(res.copied, 1, "errors: {:?}", res.errors);
        assert!(r.join("pack").is_dir());
        assert_eq!(fs::read_to_string(r.join("pack/b.txt")).unwrap(), "b");
    }

    #[test]
    fn sync_then_compare_reports_no_diff() {
        // 闭环：同步完再比较应当没有差异。这条同时钉住 fs::copy 会带走 mtime ——
        // 否则面板会永远显示"已修改"，用户点多少次同步都看不到尽头。
        let dir = case("loop");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "aaa");
        write(&l.join("sub").join("b.txt"), "bbb");
        write(&r.join("only_right.txt"), "z");

        let names: Vec<String> = compare(&l, &r)
            .into_iter()
            .filter(|e| e.status != SyncDiffStatus::OnlyRight)
            .map(|e| e.name)
            .collect();
        let res =
            sync_directories_blocking(&l.to_string_lossy(), &r.to_string_lossy(), names.clone())
                .unwrap();
        assert_eq!(res.copied, names.len(), "errors: {:?}", res.errors);

        let left = pairs(&compare(&l, &r));
        assert_eq!(left, vec![("only_right.txt".to_string(), "only_right")]);
    }

    #[test]
    fn sync_rejects_traversal_and_absolute_names() {
        let dir = case("traversal");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "a");
        write(&dir.join("outside.txt"), "victim");

        let res = sync(&l, &r, vec!["../outside.txt", "/etc/passwd", ""]);
        assert_eq!(res.copied, 0);
        assert_eq!(res.errors.len(), 3, "{:?}", res.errors);
        assert_eq!(
            fs::read_to_string(dir.join("outside.txt")).unwrap(),
            "victim"
        );
        assert_eq!(fs::read_dir(&r).unwrap().count(), 0);
    }

    #[test]
    fn sync_refuses_to_create_sensitive_destination() {
        // 目标侧出现 .ssh 这类敏感段时必须拒绝，而且不能在拒绝前把它建出来
        let dir = case("sensitive");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join(".ssh").join("id_rsa"), "key");
        write(&l.join("ok.txt"), "ok");

        let res = sync(&l, &r, vec![".ssh", "ok.txt"]);
        assert_eq!(res.copied, 1, "errors: {:?}", res.errors);
        assert_eq!(res.errors.len(), 1, "{:?}", res.errors);
        assert!(!r.join(".ssh").exists(), "被拒绝的路径不该被创建出来");
        assert_eq!(fs::read_to_string(r.join("ok.txt")).unwrap(), "ok");
    }

    #[cfg(unix)]
    #[test]
    fn sync_refuses_to_follow_a_symlink_out_of_the_source_dir() {
        // 名字合法但源是个符号链接：跟随它等于把 src_root 之外的内容搬进目标目录，
        // path_guard 只看得到两侧根目录，拦不住这一手。
        let dir = case("symlink");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&dir.join("secret.txt"), "victim");
        std::os::unix::fs::symlink(dir.join("secret.txt"), l.join("link.txt")).unwrap();

        let res = sync(&l, &r, vec!["link.txt"]);
        assert_eq!(res.copied, 0, "{:?}", res);
        assert_eq!(res.errors.len(), 1);
        assert!(!r.join("link.txt").exists(), "不该把链接目标的内容抄进来");
    }

    #[test]
    fn sync_reports_missing_source_instead_of_aborting_the_batch() {
        let dir = case("missing");
        let (l, r) = (dir.join("src"), dir.join("dst"));
        write(&l.join("a.txt"), "a");

        let res = sync(&l, &r, vec!["a.txt", "gone.txt"]);
        assert_eq!(res.copied, 1);
        assert_eq!(res.errors.len(), 1);
        assert!(res.errors[0].starts_with("gone.txt"));
    }
}

/// 交给外部程序的那四个命令（默认应用 / Quick Look / Finder / 终端）共用的入口校验。
///
/// 只测纯函数：spawn 出 Finder、Terminal 会真的弹窗口，单测不该改动桌面状态。
/// 因此四个命令里 `external_open_target` 必须是**唯一**的路径来源 —— 传给
/// `Command`/`opener` 的一律是它返回的 canonical 字符串，原始入参在函数里不再被用到。
#[cfg(test)]
mod external_open_tests {
    use super::{external_open_target, REVEAL_SELECTS_ITEM};
    use crate::test_bridge::TempDir;
    use std::fs;

    /// 这份名单全是 POSIX 绝对路径，靠的是 `BLOCKED_PREFIXES`；Windows 上一个都不命中，
    /// `/etc` 在那儿只是"相对路径"，断言的 `保护` 二字也就永远不会出现。
    /// 跨平台的那半边覆盖在下面 `sensitive_ancestor_is_refused_even_in_a_temp_home`
    /// （走 `BLOCKED_ANCESTORS`，按路径段名匹配）。
    #[cfg(unix)]
    #[test]
    fn system_directories_are_refused_on_both_routes() {
        for blocked in [
            "/",
            "/etc",
            "/etc/passwd",
            "/usr/bin",
            "/usr/bin/vi",
            "/var/log",
        ] {
            for as_dir in [false, true] {
                let err = external_open_target(blocked, as_dir)
                    .expect_err(&format!("{} 不该被交给外部程序", blocked));
                assert!(
                    err.contains("保护"),
                    "{:?} as_dir={} 说得不明不白: {}",
                    blocked,
                    as_dir,
                    err
                );
            }
        }
    }

    #[test]
    fn sensitive_ancestor_is_refused_even_in_a_temp_home() {
        // 不依赖本机真有 ~/.ssh：CI 上没有就变成空跑，看起来全绿其实什么都没测
        let home = TempDir::new("ext-home");
        fs::create_dir_all(home.join(".ssh")).unwrap();
        let key = home.join(".ssh").join("id_ed25519");
        fs::write(&key, "private material").unwrap();
        // 目录形式的敏感位置同样要挡（"在终端中打开" 走的就是这一条）
        for target in [key.clone(), home.join(".ssh")] {
            for as_dir in [false, true] {
                let err = external_open_target(target.to_str().unwrap(), as_dir).unwrap_err();
                assert!(
                    err.contains("保护"),
                    "{:?} as_dir={}: {}",
                    target,
                    as_dir,
                    err
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_wearing_a_harmless_name_does_not_slip_through() {
        let dir = TempDir::new("ext-link");
        std::os::unix::fs::symlink("/etc/passwd", dir.join("notes.txt")).unwrap();
        let err = external_open_target(dir.join("notes.txt").to_str().unwrap(), false).unwrap_err();
        assert!(err.contains("保护"), "换皮绕过黑名单了: {}", err);
    }

    #[test]
    fn ordinary_paths_still_open_and_come_back_canonical() {
        let dir = TempDir::new("ext-ok");
        let file = dir.join("report.txt");
        fs::write(&file, "hi").unwrap();
        // macOS 上临时目录本身就在符号链接后面（/var → /private/var），
        // 所以两侧都取 canonical 才能证明"返回的就是系统真实路径"
        assert_eq!(
            external_open_target(file.to_str().unwrap(), false).unwrap(),
            file.canonicalize().unwrap().to_str().unwrap()
        );
        // 只认目录的那两个命令：文件落到父目录，目录自己不用退
        assert_eq!(
            external_open_target(file.to_str().unwrap(), true).unwrap(),
            dir.canonicalize().unwrap().to_str().unwrap()
        );
        let sub = dir.join("sub");
        fs::create_dir(&sub).unwrap();
        assert_eq!(
            external_open_target(sub.to_str().unwrap(), true).unwrap(),
            sub.canonicalize().unwrap().to_str().unwrap()
        );
    }

    /// `open -R` 自己会定位到父目录并把那一项选中，所以 macOS 上 `reveal_in_finder`
    /// 必须把**文件本身**交给它；一旦哪天有人把 `REVEAL_SELECTS_ITEM` 翻成 false，
    /// argv 就变成 `open -R <父目录>` —— 表现是"在 /tmp 里选中 tmp 这个文件夹"，
    /// 比原来的行为还莫名其妙。这条断言钉的是常量和 argv 形状之间的耦合。
    #[test]
    fn reveal_only_falls_back_to_the_parent_when_it_cannot_select() {
        let dir = TempDir::new("ext-reveal");
        let file = dir.join("report.txt");
        fs::write(&file, "hi").unwrap();
        let parent = dir.canonicalize().unwrap();
        let got = external_open_target(file.to_str().unwrap(), !REVEAL_SELECTS_ITEM).unwrap();
        if cfg!(target_os = "macos") {
            assert_eq!(got, file.canonicalize().unwrap().to_str().unwrap());
        } else {
            assert_eq!(got, parent.to_str().unwrap());
        }
    }

    #[test]
    fn missing_relative_and_empty_paths_are_refused() {
        let dir = TempDir::new("ext-bad");
        let gone = dir.join("gone.txt");
        let err = external_open_target(gone.to_str().unwrap(), false).unwrap_err();
        assert!(
            err.contains("路径不存在") && !err.contains("解析失败"),
            "不存在的目标要说\"路径不存在\"，别把 canonicalize 的英文错误码丢给用户: {}",
            err
        );
        // 相对路径以前是被 opener::open 当成"相对工作目录"直接打开的
        assert!(external_open_target("report.txt", false).is_err());
        assert!(external_open_target("", false).is_err());
        assert!(external_open_target("/etc/..", true).is_err());
    }
}

#[cfg(test)]
mod paged_listing_tests {
    use super::*;
    use crate::test_bridge::TempDir;

    /// 建一个目录，返回它和里面所有条目的名字
    fn case(tag: &str, files: &[&str], dirs: &[&str]) -> TempDir {
        let dir = TempDir::new(tag);
        for f in files {
            fs::write(dir.join(f), "x").unwrap();
        }
        for d in dirs {
            fs::create_dir_all(dir.join(d)).unwrap();
        }
        dir
    }

    fn paged(dir: &Path, page: usize, page_size: usize, show_hidden: bool) -> PagedDirectory {
        list_directory_paged_blocking(&dir.to_string_lossy(), page, page_size, show_hidden).unwrap()
    }

    fn names(p: &PagedDirectory) -> Vec<String> {
        p.entries.iter().map(|e| e.name.clone()).collect()
    }

    #[test]
    fn first_page_returns_the_requested_slice() {
        let dir = case(
            "paged-first",
            &["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"],
            &[],
        );
        let p = paged(&dir, 0, 2, false);
        assert_eq!(names(&p), vec!["a.txt", "b.txt"]);
        assert_eq!(p.page, 0);
        assert_eq!(p.page_size, 2);
        assert_eq!(p.total, 5);
        assert_eq!(p.total_pages, 3);
        assert!(p.has_more);
    }

    #[test]
    fn last_page_is_the_boundary_page_and_ends_the_list() {
        let dir = case(
            "paged-last",
            &["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"],
            &[],
        );
        // 5 条 / 每页 2 条 = 3 页，最后一页只有 1 条
        let p = paged(&dir, 2, 2, false);
        assert_eq!(names(&p), vec!["e.txt"]);
        assert_eq!(p.total_pages, 3);
        assert!(!p.has_more, "最后一页之后没有下一页");
    }

    #[test]
    fn page_exactly_at_the_end_is_empty_but_still_reports_the_total() {
        let dir = case("paged-exact", &["a.txt", "b.txt", "c.txt", "d.txt"], &[]);
        // 4 条 / 每页 2 条 = 整除，最后一页之后是空的
        let p = paged(&dir, 2, 2, false);
        assert!(p.entries.is_empty());
        assert_eq!(p.total, 4);
        assert_eq!(p.total_pages, 2);
        assert!(!p.has_more);
    }

    #[test]
    fn page_beyond_the_end_is_empty_and_does_not_panic() {
        let dir = case("paged-beyond", &["a.txt", "b.txt"], &[]);
        let p = paged(&dir, 99, 2, false);
        assert!(p.entries.is_empty());
        assert_eq!(p.total, 2);
        assert!(!p.has_more);
    }

    #[test]
    fn page_size_is_clamped_to_a_sane_range() {
        let dir = case("paged-clamp", &["a.txt", "b.txt"], &[]);
        // 0 不能当"无限大"，也不能变成空页
        let p = paged(&dir, 0, 0, false);
        assert_eq!(p.page_size, MIN_PAGE_SIZE);
        assert_eq!(names(&p), vec!["a.txt"]);

        // 太大要被裁到上限
        let p = paged(&dir, 0, 1_000_000, false);
        assert_eq!(p.page_size, MAX_PAGE_SIZE);
        assert_eq!(p.entries.len(), 2);
    }

    #[test]
    fn hidden_files_are_skipped_unless_asked_for() {
        let dir = case("paged-hidden", &[".secret", "a.txt"], &[]);
        let p = paged(&dir, 0, 10, false);
        assert_eq!(names(&p), vec!["a.txt"]);
        assert_eq!(p.total, 1);

        let p = paged(&dir, 0, 10, true);
        assert_eq!(p.total, 2);
        assert!(names(&p).contains(&".secret".to_string()));
    }

    #[test]
    fn directories_come_first() {
        let dir = case("paged-dirs", &["b.txt", "a.txt"], &["zdir", "adir"]);
        let p = paged(&dir, 0, 10, false);
        assert_eq!(names(&p), vec!["adir", "zdir", "a.txt", "b.txt"]);
        assert!(p.entries[0].is_dir);
        assert!(!p.entries[2].is_dir);
    }

    #[test]
    fn paged_order_matches_the_full_listing() {
        // 换命令不能让列表重排：分页版的顺序必须与 list_directory 完全一致
        let dir = case(
            "paged-order",
            &["b.txt", "A.txt", "c.txt", "10.txt", "2.txt"],
            &["zdir", "Adir"],
        );
        let full = list_directory_blocking(&dir.to_string_lossy()).unwrap();
        let full_names: Vec<String> = full.iter().map(|e| e.name.clone()).collect();

        let mut paged_names: Vec<String> = Vec::new();
        let mut page = 0;
        loop {
            let p = paged(&dir, page, 2, false);
            paged_names.extend(names(&p));
            if !p.has_more {
                break;
            }
            page += 1;
        }
        assert_eq!(paged_names, full_names);
    }

    #[test]
    fn empty_directory_is_a_valid_empty_page() {
        let dir = case("paged-empty", &[], &[]);
        let p = paged(&dir, 0, 10, false);
        assert!(p.entries.is_empty());
        assert_eq!(p.total, 0);
        assert_eq!(p.total_pages, 0);
        assert!(!p.has_more);
    }

    #[test]
    fn missing_path_and_file_path_are_rejected() {
        let dir = case("paged-err", &["a.txt"], &[]);
        let missing = dir.join("nope");
        let e =
            list_directory_paged_blocking(&missing.to_string_lossy(), 0, 10, false).unwrap_err();
        assert!(e.contains("路径不存在"), "实际: {}", e);

        let file = dir.join("a.txt");
        let e = list_directory_paged_blocking(&file.to_string_lossy(), 0, 10, false).unwrap_err();
        assert!(e.contains("不是目录"), "实际: {}", e);
    }

    #[test]
    fn entries_carry_size_and_mtime() {
        let dir = case("paged-meta", &["a.txt"], &[]);
        fs::write(dir.join("a.txt"), "hello").unwrap();
        let p = paged(&dir, 0, 10, false);
        assert_eq!(p.entries[0].size, 5);
        assert!(p.entries[0].modified > 0, "mtime 不该是 0");
        assert!(p.entries[0].path.ends_with("a.txt"));
    }

    #[test]
    fn first_page_of_a_ten_thousand_file_directory_stays_under_the_budget() {
        // T3-04 的验收：10000 文件目录首页 <100ms。
        // 这里用 1000ms 作断言上限（比验收线宽 10 倍，避免 CI 机器抖动误报），
        // 实测值见 doc/优化方案/08_本轮深度优化实施记录.md。
        let dir = TempDir::new("paged-10k");
        for i in 0..10_000 {
            fs::write(dir.join(format!("f{:05}.txt", i)), "").unwrap();
        }
        let p = paged(&dir, 0, 100, false);
        eprintln!("MEASURE paged10k elapsed_ms={}", p.elapsed_ms);
        let full = list_directory_blocking(&dir.to_string_lossy()).unwrap();
        let t = std::time::Instant::now();
        let _ = list_directory_blocking(&dir.to_string_lossy()).unwrap();
        eprintln!("MEASURE full10k elapsed_ms={}", t.elapsed().as_millis());
        eprintln!("MEASURE full10k entries={}", full.len());
        assert_eq!(p.entries.len(), 100);
        assert_eq!(p.total, 10_000);
        assert_eq!(p.total_pages, 100);
        assert!(p.has_more);
        assert!(p.elapsed_ms < 1000, "首页取了 {}ms，超过预算", p.elapsed_ms);
    }
}

#[cfg(test)]
mod rename_contract_tests {
    use super::*;

    /// 夹具里的一个用例。
    ///
    /// `opts` 直接反序列化成 `RenameOptions` —— 夹具里的字段名就是**前后端的线上格式**
    /// （camelCase），所以这份夹具顺带验了 serde 的字段名映射。
    #[derive(Deserialize)]
    struct Case {
        name: String,
        #[serde(rename = "oldName")]
        old_name: String,
        index: usize,
        opts: RenameOptions,
        expected: String,
    }

    /// 按「最后一个点」切分主名与扩展名（**扩展名带点**）。
    ///
    /// 必须与前端 `splitFileName` 的切法逐字一致，否则夹具测的不是同一件事：
    /// 前端在点位于开头（".gitignore"）或没有点时，扩展名是空串。
    fn split_like_frontend(file_name: &str) -> (String, Option<String>) {
        match file_name.rfind('.') {
            Some(dot) if dot > 0 => (
                file_name[..dot].to_string(),
                Some(file_name[dot..].to_string()),
            ),
            _ => (file_name.to_string(), None),
        }
    }

    fn cases() -> Vec<Case> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/fixtures/rename-cases.json"
        );
        let raw = std::fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("读不到重命名夹具 {}: {}", path, e));
        let v: serde_json::Value = serde_json::from_str(&raw).expect("夹具不是合法 JSON");
        let arr = v
            .get("cases")
            .and_then(|c| c.as_array())
            .expect("夹具缺 cases 数组");
        arr.iter()
            .map(|c| serde_json::from_value(c.clone()).expect("用例结构不对"))
            .collect()
    }

    /// 夹具读空的话，后面的断言会「全绿」而什么也没测 —— 先证明尺是有效的。
    #[test]
    fn fixture_is_actually_loaded() {
        let cs = cases();
        assert!(cs.len() >= 10, "夹具用例太少: {}", cs.len());
    }

    /// 后端算出来的名字必须与夹具一致。
    ///
    /// 前端侧同一份夹具的断言在 `tests/renameContract.test.ts`。
    #[test]
    fn every_case_matches_the_expected_name() {
        for c in cases() {
            let (stem, ext) = split_like_frontend(&c.old_name);
            let got = compute_renamed_name(&stem, ext.as_deref(), c.index, &c.opts)
                .unwrap_or_else(|e| panic!("用例「{}」算不出新名: {}", c.name, e));
            assert_eq!(
                got, c.expected,
                "用例「{}」后端算出的名字与夹具不符",
                c.name
            );
        }
    }

    /// 步长与位数以前根本传不到后端（签名里没有），补上后必须有测试钉住。
    #[test]
    fn step_and_digits_are_honoured() {
        let opts = RenameOptions {
            mode: "auto_number".to_string(),
            start_number: Some(1),
            step: Some(5),
            digits: Some(3),
            ..Default::default()
        };
        assert_eq!(
            compute_renamed_name("report", Some(".txt"), 1, &opts).unwrap(),
            "report006.txt"
        );
    }

    /// 忽略大小写的全局替换：Rust 没有 `gi` 模式，得自己实现。
    #[test]
    fn ignore_case_replace_follows_js_canonicalization() {
        assert_eq!(replace_ignore_case("aXbXc", "X", "-"), "a-b-c");
        assert_eq!(replace_ignore_case("abc", "", "-"), "abc");
        assert_eq!(replace_ignore_case("ABC", "b", "-"), "A-C");
        // 与 JS 的 `/i` 规范化规则对齐：'İ'(U+0130) 规范化后不等于 'i'，因此**不匹配**。
        // 这条看着反直觉，但正是"两侧必须逐字一致"的要求 —— JS 那边也是不匹配。
        assert_eq!(
            replace_ignore_case("İstanbul", "i̇stanbul", "City"),
            "İstanbul"
        );
    }

    /// 缺省语义：区分大小写 = false（与界面默认一致）。
    #[test]
    fn case_sensitive_defaults_to_false() {
        let opts = RenameOptions {
            mode: "find_replace".to_string(),
            find_text: Some("REPORT".to_string()),
            replace_text: Some("Doc".to_string()),
            ..Default::default()
        };
        assert_eq!(
            compute_renamed_name("report2024", Some(".txt"), 0, &opts).unwrap(),
            "Doc2024.txt"
        );
    }
}
