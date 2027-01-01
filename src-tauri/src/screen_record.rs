//! 录屏（对标 snow-shot 的录制能力）：定时抓主屏 → PNG 帧 → ffmpeg 编码 MP4。
//!
//! 为什么不用 xcap 0.9.8 自带的 `Monitor::video_recorder`：它的 DXGI 帧源
//! 起一条永不退出的线程（`stop()` 只是 condvar sleep），停止后线程仍持有
//! `IDXGIOutputDuplication` —— 第二次录制 `DuplicateOutput` 会 E_ACCESSDENIED。
//! 这里用本仓截图已在用的 `screenshots` crate（GDI BitBlt）自己定时抓帧：
//! 15fps 下 1080p 一帧十几毫秒，够用且无状态泄漏。
//!
//! 管线（全在 Rust 侧，前端只管「开始/停止/展示状态」）：
//! 1. [`record_start`]：定好成品路径 → 起 ffmpeg 子进程（stdin 吃 `image2pipe`
//!    PNG → libx264 + yuv420p + faststart 写 MP4）→ 起录制线程；
//! 2. 录制线程按目标帧间隔抓屏：与上一帧逐字节相同（静止桌面）就复用上一帧
//!    的 PNG —— 时间轴按固定帧率走（每写一帧前进 1/fps），不丢时长；画面变了
//!    才重新编码；
//! 3. [`record_stop`]：置停止标志 → 等线程收尾 → 关 stdin → 等 ffmpeg 落完
//!    moov（必须等，MP4 不写完 moov 是损坏文件）→ 返回成品路径。
//!
//! 音频：v1 只录画面（系统回环采集各平台 API 差异大，列在差距清单里）。

use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::ffmpeg_util;

/// 录屏默认帧率。
const DEFAULT_FPS: u32 = 15;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RecordOptions {
    /// 输出文件路径（mp4）；不填落临时目录
    #[serde(default)]
    pub output: Option<String>,
    /// 目标帧率（1-60）
    #[serde(default)]
    pub fps: Option<u32>,
    /// 分辨率的宽上限（等比缩；不填原始物理分辨率）
    #[serde(default)]
    pub max_width: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordStatus {
    pub recording: bool,
    pub output: String,
    pub elapsed_ms: u64,
    pub frames: u64,
    pub fps: u32,
    pub width: u32,
    pub height: u32,
    pub error: Option<String>,
}

struct ActiveRecording {
    stop: Arc<AtomicBool>,
    info: Arc<Mutex<RecordStatus>>,
    thread: Option<std::thread::JoinHandle<()>>,
    started: Instant,
}

static ACTIVE: Mutex<Option<ActiveRecording>> = Mutex::new(None);
/// 最近一次录制的成品状态（停完前端来取路径/错误）
static LAST_RESULT: Mutex<Option<RecordStatus>> = Mutex::new(None);

fn idle_status() -> RecordStatus {
    RecordStatus {
        recording: false,
        output: String::new(),
        elapsed_ms: 0,
        frames: 0,
        fps: 0,
        width: 0,
        height: 0,
        error: None,
    }
}

fn default_output_path() -> PathBuf {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("zbt-record-{}.mp4", secs))
}

/// 把 RGBA 像素缩到宽上限（等比、只缩不放），返回新 RGBA buffer 与宽高。
fn fit_width(rgba: &[u8], width: u32, height: u32, max_width: Option<u32>) -> (Vec<u8>, u32, u32) {
    let Some(max_w) = max_width.filter(|w| *w >= 64) else {
        return (rgba.to_vec(), width, height);
    };
    if width <= max_w || width == 0 || height == 0 {
        return (rgba.to_vec(), width, height);
    }
    let new_w = max_w;
    let new_h = ((height as f64) * (new_w as f64) / (width as f64)).round().max(2.0) as u32;
    // H.264 yuv420p 要求宽高偶数
    let new_h = if new_h % 2 == 1 { new_h + 1 } else { new_h };
    let Some(src) = image::RgbaImage::from_raw(width, height, rgba.to_vec()) else {
        return (rgba.to_vec(), width, height);
    };
    let resized = image::imageops::resize(&src, new_w, new_h, image::imageops::FilterType::Triangle);
    (resized.into_raw(), new_w, new_h)
}

/// RGBA → PNG 字节。
fn encode_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let img = image::RgbaImage::from_raw(width, height, rgba.to_vec())
        .ok_or_else(|| format!("帧尺寸不符: {}x{} / {} 字节", width, height, rgba.len()))?;
    let mut out = Vec::new();
    {
        let mut cursor = std::io::Cursor::new(&mut out);
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .map_err(|e| format!("帧 PNG 编码失败: {}", e))?;
    }
    Ok(out)
}

fn spawn_ffmpeg_recorder(_width: u32, _height: u32, fps: u32, output: &str) -> Result<Child, String> {
    let ffmpeg = ffmpeg_util::ffmpeg().ok_or_else(ffmpeg_util::missing_ffmpeg_error)?;
    let mut cmd = ffmpeg_util::quiet_command(&ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "-framerate",
        &fps.to_string(),
        "-i",
        "-",
        // 帧宽高由 PNG 自带；libx264 在 winget 全量包里自带，yuv420p 保证通用播放器能播
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-r",
        &fps.to_string(),
        "-y",
    ]);
    cmd.arg(output);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("启动 ffmpeg 失败: {}", e))
}

/// 开始录屏。已在录屏则报错（先停再起）。
#[tauri::command]
pub async fn record_start(opts: Option<RecordOptions>) -> Result<RecordStatus, String> {
    tauri::async_runtime::spawn_blocking(move || record_start_blocking(opts.unwrap_or_default()))
        .await
        .map_err(|e| format!("录屏启动中断: {}", e))?
}

pub fn record_start_blocking(opts: RecordOptions) -> Result<RecordStatus, String> {
    let mut guard = ACTIVE.lock().map_err(|_| "录屏状态锁坏了".to_string())?;
    if guard.is_some() {
        return Err("正在录屏中，请先停止当前录制".to_string());
    }
    if ffmpeg_util::ffmpeg().is_none() {
        return Err(ffmpeg_util::missing_ffmpeg_error());
    }
    let fps = opts.fps.unwrap_or(DEFAULT_FPS).clamp(1, 60);
    let output = opts
        .output
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| default_output_path().to_string_lossy().into_owned());
    if let Some(parent) = std::path::Path::new(&output).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建录制目录失败: {}", e))?;
    }
    crate::path_guard::writable(&output)?;

    // 先抓一帧确认屏幕可用、拿到真实物理尺寸，失败直接报，不留半吊子状态
    let first = capture_primary_screen()?;
    let (fit_raw, fw, fh) = fit_width(&first.0, first.1, first.2, opts.max_width);
    let first_png = encode_png(&fit_raw, fw, fh)?;
    let mut child = spawn_ffmpeg_recorder(fw, fh, fps, &output)?;
    let Some(stdin) = child.stdin.take() else {
        return Err("ffmpeg stdin 不可用".to_string());
    };

    let stop = Arc::new(AtomicBool::new(false));
    let info = Arc::new(Mutex::new(RecordStatus {
        recording: true,
        output: output.clone(),
        elapsed_ms: 0,
        frames: 0,
        fps,
        width: fw,
        height: fh,
        error: None,
    }));
    let thread_stop = stop.clone();
    let thread_info = info.clone();
    let max_width = opts.max_width;

    let handle = std::thread::Builder::new()
        .name("zbt-record".to_string())
        .spawn(move || {
            run_recording_thread(
                child,
                stdin,
                first_png,
                thread_stop,
                thread_info,
                fps,
                max_width,
            );
        })
        .map_err(|e| format!("创建录制线程失败: {}", e))?;

    let status = info.lock().map_err(|_| "录屏状态锁坏了".to_string())?.clone();
    *guard = Some(ActiveRecording {
        stop,
        info,
        thread: Some(handle),
        started: Instant::now(),
    });
    Ok(status)
}

/// 抓主屏（没有主屏就第一块屏），返回 (RGBA 原始像素, 宽, 高)。
fn capture_primary_screen() -> Result<(Vec<u8>, u32, u32), String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let (w, h) = (image.width(), image.height());
    Ok((image.into_raw(), w, h))
}

/// 录制线程：按帧间隔抓屏 → PNG → ffmpeg stdin。静止画面复用上一帧的 PNG。
#[allow(clippy::too_many_arguments)]
fn run_recording_thread(
    mut child: Child,
    mut stdin: ChildStdin,
    first_png: Vec<u8>,
    stop: Arc<AtomicBool>,
    info: Arc<Mutex<RecordStatus>>,
    fps: u32,
    max_width: Option<u32>,
) {
    // 尺寸以「缩放后」为准：首帧已经按 max_width 缩过，PNG 自带尺寸所以 ffmpeg
    // 只认第一帧的尺寸 —— 必须保持所有帧同一尺寸，后续帧一律缩到首帧的 (fw, fh)。
    let (fw, fh) = {
        let st = info.lock().ok().map(|g| (g.width, g.height));
        st.unwrap_or((0, 0))
    };
    let mut last_raw: Option<Vec<u8>> = None;
    let mut last_png: Vec<u8> = first_png;
    let mut frames: u64 = 0;
    let mut last_err: Option<String> = None;
    let interval = Duration::from_micros(1_000_000 / fps.max(1) as u64);
    let mut next_tick = Instant::now();

    // 第一帧立即写入
    if let Err(e) = stdin.write_all(&last_png) {
        last_err = Some(format!("写帧到 ffmpeg 失败（可能提前退出）: {}", e));
    } else {
        frames += 1;
    }

    while last_err.is_none() && !stop.load(Ordering::SeqCst) {
        next_tick += interval;
        let now = Instant::now();
        if next_tick > now {
            std::thread::sleep(next_tick - now);
        } else {
            // 抓屏慢了：追上节奏（最多丢一个节拍），不让间隔越拖越长
            next_tick = now;
        }
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let (raw, w, h) = match capture_primary_screen() {
            Ok(v) => v,
            Err(e) => {
                last_err = Some(e);
                break;
            }
        };
        let unchanged = last_raw.as_deref().map(|prev| prev == raw.as_slice()).unwrap_or(false);
        let png = if unchanged {
            last_png.clone()
        } else {
            let (fit_raw, rw0, rh0) = fit_width(&raw, w, h, max_width);
            // 尺寸必须与首帧一致（抓屏尺寸偶尔会因 DPI 变化差 1px）；不一致就强缩到首帧尺寸
            let (fit_raw, rw, rh) = if rw0 != fw || rh0 != fh {
                if let Some(img) = image::RgbaImage::from_raw(rw0, rh0, fit_raw) {
                    let resized = image::imageops::resize(&img, fw, fh, image::imageops::FilterType::Triangle);
                    (resized.into_raw(), fw, fh)
                } else {
                    // from_raw 理论上不会失败（fit_width 刚造的 buffer）；万一失败丢弃此帧
                    continue;
                }
            } else {
                (fit_raw, rw0, rh0)
            };
            match encode_png(&fit_raw, rw, rh) {
                Ok(p) => {
                    last_raw = Some(raw);
                    p
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        };
        if let Err(e) = stdin.write_all(&png) {
            last_err = Some(format!("写帧到 ffmpeg 失败（可能提前退出）: {}", e));
            break;
        }
        last_png = png;
        frames += 1;
        if let Ok(mut st) = info.lock() {
            st.frames = frames;
        }
    }

    // 收尾：关 stdin → 等 ffmpeg 写 moov → 回收
    drop(stdin);
    let _ = child.wait();
    if let Some(e) = last_err {
        if let Ok(mut st) = info.lock() {
            st.error = Some(e);
        }
    }
}

/// 查询当前录屏状态（含已录时长/帧数；未在录制时 recording=false）。
#[tauri::command]
pub fn record_status() -> RecordStatus {
    let guard = match ACTIVE.lock() {
        Ok(g) => g,
        Err(_) => return idle_status(),
    };
    if let Some(active) = guard.as_ref() {
        let mut st = active
            .info
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| idle_status());
        st.elapsed_ms = active.started.elapsed().as_millis() as u64;
        return st;
    }
    LAST_RESULT
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(idle_status)
}

/// 停止录屏：等线程把最后一帧写完、ffmpeg 落盘，返回成品状态。
#[tauri::command]
pub async fn record_stop() -> Result<RecordStatus, String> {
    tauri::async_runtime::spawn_blocking(record_stop_blocking)
        .await
        .map_err(|e| format!("停止录屏中断: {}", e))?
}

pub fn record_stop_blocking() -> Result<RecordStatus, String> {
    let active = {
        let mut guard = ACTIVE.lock().map_err(|_| "录屏状态锁坏了".to_string())?;
        guard.take()
    };
    let Some(mut active) = active else {
        return Ok(LAST_RESULT
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(idle_status));
    };
    active.stop.store(true, Ordering::SeqCst);
    if let Some(handle) = active.thread.take() {
        let _ = handle.join();
    }
    let mut st = active
        .info
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| idle_status());
    st.recording = false;
    st.elapsed_ms = active.started.elapsed().as_millis() as u64;
    if st.error.is_none() {
        let size = std::fs::metadata(&st.output).map(|m| m.len()).unwrap_or(0);
        if size == 0 {
            st.error = Some("录制没有产出有效文件（可能一帧都没抓到）".to_string());
        }
    }
    if let Ok(mut last) = LAST_RESULT.lock() {
        *last = Some(st.clone());
    }
    Ok(st)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_width_scales_down_and_keeps_aspect() {
        let rgba = vec![128u8; 4 * 4 * 4];
        let (_, w, h) = fit_width(&rgba, 4, 4, Some(2));
        assert_eq!((w, h), (4, 4)); // 小于下限 64 → 不缩
        let rgba = vec![0u8; 800 * 400 * 4];
        let (_, w, h) = fit_width(&rgba, 800, 400, Some(400));
        assert_eq!(w, 400);
        assert_eq!(h, 200);
    }

    #[test]
    fn fit_width_keeps_original_without_limit() {
        let rgba = vec![0u8; 10 * 10 * 4];
        let (_, w, h) = fit_width(&rgba, 10, 10, None);
        assert_eq!((w, h), (10, 10));
    }

    #[test]
    fn png_encode_roundtrip_has_signature() {
        let rgba = vec![255u8; 2 * 2 * 4];
        let png = encode_png(&rgba, 2, 2).unwrap();
        assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    }

    #[test]
    fn png_encode_rejects_wrong_buffer() {
        let rgba = vec![255u8; 3];
        assert!(encode_png(&rgba, 2, 2).is_err());
    }

    #[test]
    fn idle_status_is_not_recording() {
        let st = idle_status();
        assert!(!st.recording);
        assert!(st.error.is_none());
    }
}
