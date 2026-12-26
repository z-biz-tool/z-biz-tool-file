use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// 视频缩略图结果
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoThumbResult {
    /// 缩略图路径（jpg / png）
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

/// 缓存文件名（不含扩展名）：路径 + 大小 + mtime 哈希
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
    Ok(format!("{:016x}", hasher.finish()))
}

/// 提取视频第一帧作为缩略图（缓存）。
///
/// 主通道是 Windows Shell 缩略图（资源管理器同源：系统自带解码，用户
/// 不用装任何东西）；ffmpeg 只是可选兜底 —— Shell 对没注册解码器的
/// 容器（如部分 mkv/avi）无能为力，装了 ffmpeg 才能补上这类。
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

    let cache = cache_dir();
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let base = cache_key(p)?;
    let png = cache.join(format!("{base}.png"));
    let jpg = cache.join(format!("{base}.jpg"));
    // 新旧两种缓存名都认：ffmpeg 兜底产生的 jpg 不用重抽
    for cached in [&png, &jpg] {
        if cached.exists() {
            return Ok(hit(cached));
        }
    }

    let mut shell_err = String::new();
    #[cfg(windows)]
    if let Err(e) = shell_thumb(p, &png) {
        shell_err = e;
    }
    if png.exists() {
        return Ok(VideoThumbResult {
            thumb_path: png.to_string_lossy().to_string(),
            cache_hit: false,
        });
    }

    // ffmpeg 兜底（没装就直接报缺 ffmpeg，不再每张卡弹窗）
    let ffmpeg = ffmpeg_path().ok_or_else(|| {
        if shell_err.is_empty() {
            "未找到 ffmpeg，视频缩略图不可用。安装后重启应用即可：\
             Windows `winget install Gyan.FFmpeg`，macOS `brew install ffmpeg`"
                .to_string()
        } else {
            format!(
                "系统缩略图失败（{shell_err}），且未找到 ffmpeg。\
                 安装后重启应用即可：Windows `winget install Gyan.FFmpeg`"
            )
        }
    })?;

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
        .arg(&jpg);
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
    if !jpg.exists() {
        return Err("ffmpeg 没生成缩略图".to_string());
    }
    Ok(VideoThumbResult {
        thumb_path: jpg.to_string_lossy().to_string(),
        cache_hit: false,
    })
}

fn hit(cached: &PathBuf) -> VideoThumbResult {
    VideoThumbResult {
        thumb_path: cached.to_string_lossy().to_string(),
        cache_hit: true,
    }
}

/// Windows Shell 缩略图：和资源管理器完全同源，系统自带解码，
/// 零外部依赖、静默无窗。对系统没有解码器的容器会失败，交给 ffmpeg 兜底。
#[cfg(windows)]
fn shell_thumb(video: &Path, out_png: &Path) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        GetDC, GetDIBits, GetObjectW, ReleaseDC, HGDIOBJ, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
        DIB_RGB_COLORS,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, IBindCtx,
    };
    use windows::Win32::UI::Shell::{
        SHCreateItemFromParsingName, IShellItemImageFactory, SIIGBF_BIGGERSIZEOK, SIIGBF_THUMBNAILONLY,
    };

    unsafe {
        // Shell 缩略图要 STA；S_FALSE（已初始化）也算成功
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let initialized = hr.is_ok();
        let _guard = ComGuard { initialized };

        let item = SHCreateItemFromParsingName::<_, _, IShellItemImageFactory>(
            &HSTRING::from(video.as_os_str()),
            None::<&IBindCtx>,
        )
        .map_err(|e| format!("shell item: {e}"))?;
        // THUMBNAILONLY 保证拿不到画面时报错而不是把文件图标当缩略图
        let hbmp = item
            .GetImage(
                SIZE { cx: 320, cy: 320 },
                SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK,
            )
            .map_err(|e| format!("shell GetImage: {e}"))?;

        let mut bm = BITMAP::default();
        if GetObjectW(
            HGDIOBJ(hbmp.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bm as *mut _ as *mut _),
        ) == 0
        {
            return Err("GetObject 失败".to_string());
        }
        let (w, h) = (bm.bmWidth, bm.bmHeight);
        if w <= 0 || h <= 0 {
            return Err(format!("空缩略图 {w}x{h}"));
        }

        let hdc = GetDC(None);
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            // 负高 = 顶行在前，省一次上下翻转
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0, // BI_RGB
            biSizeImage: (w as u32 * 4 * h as u32),
            ..Default::default()
        };
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = GetDIBits(
            hdc,
            hbmp,
            0,
            h as u32,
            Some(buf.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        ReleaseDC(None, hdc);
        if lines == 0 {
            return Err("GetDIBits 失败".to_string());
        }

        // Shell 给的是 BGRA；缩略图当不透明处理（32bpp 无 alpha 时位域未定义，
        // 不强制 255 会得到整块透明）
        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        let img = image::RgbaImage::from_raw(w as u32, h as u32, buf)
            .ok_or_else(|| "像素缓冲尺寸不匹配".to_string())?;
        image::DynamicImage::ImageRgba8(img)
            .save_with_format(out_png, image::ImageFormat::Png)
            .map_err(|e| format!("写缩略图失败: {e}"))?;
        Ok(())
    }
}

#[cfg(windows)]
struct ComGuard {
    initialized: bool,
}
#[cfg(windows)]
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            use windows::Win32::System::Com::CoUninitialize;
            unsafe { CoUninitialize() };
        }
    }
}
