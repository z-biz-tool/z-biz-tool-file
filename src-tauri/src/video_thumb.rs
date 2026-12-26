use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;

/// 视频缩略图结果
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoThumbResult {
    /// 缩略图路径（jpg）
    pub thumb_path: String,
    /// 是否缓存命中
    pub cache_hit: bool,
}

fn cache_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("z-tool-video-thumb-cache")
}

/// 后台子进程不许在用户桌面弹控制台窗：Windows 上 `Command::output()`
/// 默认会开 console 窗，此前每个视频缩略图都 spawn 一次 which.exe，
/// 一次弹一个黑窗，切个视频 tab 就糊了一屏幕。
#[cfg(windows)]
fn quiet(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn quiet(_cmd: &mut Command) {}

fn ffmpeg_path() -> Option<String> {
    // 进程内只定位一次：定位本身要 spawn 子进程，之前每个缩略图调用
    // 都从头找一遍，既是弹窗源头也是无谓的开销
    static FFMPEG: OnceLock<Option<String>> = OnceLock::new();
    FFMPEG
        .get_or_init(|| {
            let candidates = [
                "/opt/homebrew/bin/ffmpeg",
                "/usr/local/bin/ffmpeg",
                "/usr/bin/ffmpeg",
            ];
            for c in &candidates {
                if Path::new(c).exists() {
                    return Some(c.to_string());
                }
            }
            // 直接试 PATH 上的 ffmpeg：-version 成功即存在，不落 shell
            let mut probe = Command::new("ffmpeg");
            probe.arg("-version");
            quiet(&mut probe);
            if let Ok(out) = probe.output() {
                if out.status.success() {
                    return Some("ffmpeg".to_string());
                }
            }
            // 定位器兜底：Windows 得用 where（which 在 Windows 会解析到
            // Git 自带的 which.exe，纯属碰巧能跑）
            let mut loc = Command::new(if cfg!(windows) { "where" } else { "which" });
            loc.arg("ffmpeg");
            quiet(&mut loc);
            if let Ok(out) = loc.output() {
                if out.status.success() {
                    let first = String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if !first.is_empty() {
                        return Some(first);
                    }
                }
            }
            None
        })
        .clone()
}

fn cache_key(path: &Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .map_err(|e| e.to_string())?
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    use std::hash::{Hash, Hasher};
    path.to_string_lossy().to_string().hash(&mut hasher);
    size.hash(&mut hasher);
    mtime.hash(&mut hasher);
    Ok(format!("{:016x}.jpg", hasher.finish()))
}

/// 提取视频第一帧作为缩略图（缓存）
#[tauri::command]
pub async fn get_video_thumbnail(path: String) -> Result<VideoThumbResult, String> {
    // 同步体挪到 blocking 线程：命令跑在 IPC 线程上会把整条 invoke 往返堵住
    tauri::async_runtime::spawn_blocking(move || get_video_thumbnail_blocking(path))
        .await
        .map_err(|e| e.to_string())?
}

pub fn get_video_thumbnail_blocking(path: String) -> Result<VideoThumbResult, String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let video_exts = ["mp4", "webm", "mov", "avi", "mkv", "m4v", "flv", "wmv"];
    if !video_exts.contains(&ext.as_str()) {
        return Err(format!("不是视频文件: .{}", ext));
    }

    let ffmpeg = ffmpeg_path().ok_or_else(|| {
        "未找到 ffmpeg，视频缩略图不可用。安装后重启应用即可：\
         Windows `winget install Gyan.FFmpeg`，macOS `brew install ffmpeg`"
            .to_string()
    })?;

    let cache = cache_dir();
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let key = cache_key(p)?;
    let cached = cache.join(&key);
    if cached.exists() {
        return Ok(VideoThumbResult {
            thumb_path: cached.to_string_lossy().to_string(),
            cache_hit: true,
        });
    }

    // ffmpeg 抽第一帧（-ss 0 取最开头，-frames:v 1 只输出 1 帧）
    let mut cmd = Command::new(&ffmpeg);
    cmd.arg("-y") // 覆盖输出
        .arg("-i")
        .arg(p)
        .arg("-ss")
        .arg("0")
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale=320:-1")
        .arg("-q:v")
        .arg("5")
        .arg(&cached);
    quiet(&mut cmd);
    let output = cmd
        .output()
        .map_err(|e| format!("启动 ffmpeg 失败: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ffmpeg 提取失败: {}\n{}",
            output.status,
            &stderr[..stderr.len().min(300)]
        ));
    }
    if !cached.exists() {
        return Err("ffmpeg 没生成缩略图".to_string());
    }
    Ok(VideoThumbResult {
        thumb_path: cached.to_string_lossy().to_string(),
        cache_hit: false,
    })
}
