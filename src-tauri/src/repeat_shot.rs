//! 区域重复截图任务（ShareX「区域截图 + 定时重复保存」的最小可用面）。
//!
//! 流程：
//! 1. 前端 `RepeatShotModal` 点「框选区域」→ [`repeat_shot_pick_region`]：
//!    与截图同款「藏主窗 → 抓主屏 → 全屏遮罩窗」，遮罩还是 `screenshot.html`，
//!    只是带 `?mode=region`（前端 `src/screenshot/main.tsx` 的 `isRegionMode` 分支）。
//! 2. 用户拖选 → 遮罩调 [`repeat_shot_region_commit`] 交物理坐标 → Rust 存区域、
//!    关遮罩、亮回主窗，并向主窗 emit `repeat-shot-region`（逻辑坐标 + 物理尺寸）。
//! 3. 点「开始」→ [`repeat_shot_start`]：后台线程按间隔抓主屏、裁区域、存
//!    `repeat-<yyyyMMdd-HHmmss>-<序号>.png`，每张 emit `repeat-shot-progress`；
//!    达到张数上限或 [`repeat_shot_stop`] 置位取消即停。
//!
//! 抓屏裁剪口径与 screenshot_app 一致：主屏物理像素 + 自标定比例
//! （物理宽 / 显示器逻辑宽）—— crate 的 scale_factor 在 Tauri 进程里不可信。

use base64::Engine as _;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

// ─────────────────────────── 状态 ───────────────────────────

/// 选中的区域（物理像素，相对主屏左上角）+ 逻辑尺寸（给界面显示）
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RegionInfo {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub logical_w: u32,
    pub logical_h: u32,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepeatStatus {
    pub running: bool,
    pub shots: u32,
    pub last_path: Option<String>,
    pub last_error: Option<String>,
    pub region: Option<RegionInfo>,
    pub dest_dir: Option<String>,
    pub interval_secs: u64,
    pub max_shots: u32,
}

struct JobState {
    status: RepeatStatus,
    cancel: Option<Arc<AtomicBool>>,
}

static JOB: Mutex<Option<JobState>> = Mutex::new(None);

fn with_job<R>(f: impl FnOnce(&mut JobState) -> R) -> R {
    let mut guard = JOB.lock().unwrap_or_else(|e| e.into_inner());
    let job = guard.get_or_insert_with(|| JobState {
        status: RepeatStatus::default(),
        cancel: None,
    });
    f(job)
}

fn status_get() -> RepeatStatus {
    with_job(|j| j.status.clone())
}

// ─────────────────────────── 纯函数（单测靶） ───────────────────────────

/// 把区域夹进图像边界；面积为 0 或越界返回 None。
fn clamp_crop(img_w: u32, img_h: u32, x: u32, y: u32, w: u32, h: u32) -> Option<(u32, u32, u32, u32)> {
    if w == 0 || h == 0 || img_w == 0 || img_h == 0 {
        return None;
    }
    let x2 = x.saturating_add(w).min(img_w);
    let y2 = y.saturating_add(h).min(img_h);
    let x = x.min(img_w);
    let y = y.min(img_h);
    if x >= x2 || y >= y2 {
        return None;
    }
    Some((x, y, x2 - x, y2 - y))
}

/// 间隔夹到 [1, 86400] 秒；0 会被抬到 1（不允许忙等）。
fn clamp_interval(secs: u64) -> u64 {
    secs.clamp(1, 86_400)
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn expand_home(raw: &str) -> String {
    let s = raw.trim();
    if s == "~" || s.starts_with("~/") || s.starts_with("~\\") {
        if let Some(home) = dirs::home_dir() {
            let rest = s.trim_start_matches('~').trim_start_matches(['/', '\\']);
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    s.to_string()
}

fn shot_file_name(dir: &Path, n: u32, ms: u128) -> PathBuf {
    // 文件名带时间戳（本地时间可读）+ 序号（同秒内不撞名）
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let _ = ms;
    dir.join(format!("repeat-{}-{:03}.png", stamp, n))
}

fn validate_region(region: &RegionInfo) -> Result<(), String> {
    if region.w == 0 || region.h == 0 {
        return Err("区域宽高不能为 0".to_string());
    }
    Ok(())
}

// ─────────────────────────── 框选遮罩 ───────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickInfo {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub data_url: String,
}

static PICK_SESSION: Mutex<Option<PickInfo>> = Mutex::new(None);

fn capture_screen_blocking() -> Result<PickInfo, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let path = std::env::temp_dir().join(format!("zbt-region-{}.png", now_ms()));
    image
        .save(&path)
        .map_err(|e| format!("截图落盘失败: {}", e))?;
    let raw = std::fs::read(&path).map_err(|e| format!("读抓屏失败: {}", e))?;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    );
    let display_logical_w = screen.display_info.width as f64;
    let scale = if display_logical_w > 0.0 {
        image.width() as f64 / display_logical_w
    } else {
        screen.display_info.scale_factor as f64
    };
    Ok(PickInfo {
        path: path.to_string_lossy().into_owned(),
        width: image.width(),
        height: image.height(),
        scale,
        data_url,
    })
}

fn restore_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 打开区域框选遮罩（`screenshot.html?mode=region`）
fn pick_region_blocking(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("repeat-sel") {
        let _ = existing.set_focus();
        return Ok(());
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
        std::thread::sleep(Duration::from_millis(250));
    }
    let info = match capture_screen_blocking() {
        Ok(i) => i,
        Err(e) => {
            restore_main(app);
            return Err(e);
        }
    };
    if let Ok(mut slot) = PICK_SESSION.lock() {
        *slot = Some(info);
    }
    let window = match WebviewWindowBuilder::new(
        app,
        "repeat-sel",
        WebviewUrl::App("screenshot.html?mode=region".into()),
    )
    .title("zbt-region-pick")
    .decorations(false)
    .transparent(true)
    .fullscreen(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(true)
    .build()
    {
        Ok(w) => w,
        Err(e) => {
            restore_main(app);
            return Err(format!("创建框选窗口失败: {}", e));
        }
    };
    let _ = window.set_focus();
    Ok(())
}

// ─────────────────────────── 命令 ───────────────────────────

/// 打开区域框选遮罩
#[tauri::command]
pub async fn repeat_shot_pick_region(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || pick_region_blocking(&app))
        .await
        .map_err(|e| format!("框选任务中断: {}", e))?
}

/// 遮罩窗 boot 取抓屏信息
#[tauri::command]
pub fn repeat_shot_pick_info() -> Result<PickInfo, String> {
    PICK_SESSION
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "没有进行中的区域框选会话".to_string())
}

/// 取消框选：关遮罩窗、亮回主窗
#[tauri::command]
pub fn repeat_shot_pick_cancel(app: AppHandle) {
    if let Ok(mut slot) = PICK_SESSION.lock() {
        *slot = None;
    }
    if let Some(w) = app.get_webview_window("repeat-sel") {
        let _ = w.close();
    }
    restore_main(&app);
}

/// 遮罩提交选区（物理像素）→ 存区域 → 关遮罩亮主窗 → 通知主窗
#[tauri::command]
pub fn repeat_shot_region_commit(
    app: AppHandle,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    logical_w: u32,
    logical_h: u32,
) -> Result<RegionInfo, String> {
    let region = RegionInfo {
        x,
        y,
        w,
        h,
        logical_w,
        logical_h,
    };
    validate_region(&region)?;
    let info = PICK_SESSION.lock().ok().and_then(|g| g.clone());
    if let Some(i) = info {
        // 区域夹进抓屏图的物理边界（框选贴着屏幕边时坐标可能多 1px）
        if let Some((cx, cy, cw, ch)) = clamp_crop(i.width, i.height, region.x, region.y, region.w, region.h) {
            let mut r = region.clone();
            r.x = cx;
            r.y = cy;
            r.w = cw;
            r.h = ch;
            return commit_with(app, r);
        }
    }
    commit_with(app, region)
}

fn commit_with(app: AppHandle, region: RegionInfo) -> Result<RegionInfo, String> {
    with_job(|j| {
        j.status.region = Some(region.clone());
    });
    if let Ok(mut slot) = PICK_SESSION.lock() {
        *slot = None;
    }
    if let Some(w) = app.get_webview_window("repeat-sel") {
        let _ = w.close();
    }
    restore_main(&app);
    let _ = app.emit("repeat-shot-region", &region);
    Ok(region)
}

/// 默认保存目录（用户留空时用）：图片/zbt-repeat-shots
fn default_dest_dir() -> PathBuf {
    let mut p = dirs::picture_dir().unwrap_or_else(|| dirs::home_dir().unwrap_or_else(std::env::temp_dir));
    p.push("zbt-repeat-shots");
    p
}

/// 开始重复截图任务
#[tauri::command]
pub fn repeat_shot_start(
    app: AppHandle,
    dest_dir: String,
    interval_secs: u64,
    max_shots: u32,
) -> Result<RepeatStatus, String> {
    let region = with_job(|j| {
        if j.status.running {
            return Err("已有重复截图任务在运行".to_string());
        }
        j.status.region.clone().ok_or_else(|| "请先框选区域".to_string())
    })?;
    let dir = if dest_dir.trim().is_empty() {
        default_dest_dir()
    } else {
        PathBuf::from(expand_home(&dest_dir))
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建保存目录失败: {}", e))?;
    let interval = clamp_interval(interval_secs);
    let cancel = Arc::new(AtomicBool::new(false));
    with_job(|j| {
        j.cancel = Some(cancel.clone());
        j.status.running = true;
        j.status.shots = 0;
        j.status.last_path = None;
        j.status.last_error = None;
        j.status.dest_dir = Some(dir.to_string_lossy().into_owned());
        j.status.interval_secs = interval;
        j.status.max_shots = max_shots;
    });
    let app2 = app.clone();
    let dir2 = dir.clone();
    std::thread::Builder::new()
        .name("zbt-repeat-shot".to_string())
        .spawn(move || run_job(app2, dir2, region, interval, max_shots, cancel))
        .map_err(|e| format!("启动任务线程失败: {}", e))?;
    Ok(status_get())
}

fn run_job(
    app: AppHandle,
    dir: PathBuf,
    region: RegionInfo,
    interval_secs: u64,
    max_shots: u32,
    cancel: Arc<AtomicBool>,
) {
    let mut n: u32 = 0;
    loop {
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        n += 1;
        match capture_once(&dir, region.clone(), n) {
            Ok(path) => {
                let path_str = path.to_string_lossy().into_owned();
                with_job(|j| {
                    j.status.shots = n;
                    j.status.last_path = Some(path_str.clone());
                    j.status.last_error = None;
                });
                let _ = app.emit(
                    "repeat-shot-progress",
                    serde_json::json!({ "shots": n, "lastPath": path_str }),
                );
            }
            Err(e) => {
                with_job(|j| {
                    j.status.last_error = Some(e.clone());
                });
                let _ = app.emit("repeat-shot-progress", serde_json::json!({ "shots": n, "error": e }));
            }
        }
        if max_shots > 0 && n >= max_shots {
            break;
        }
        // 可中断的等待：每 200ms 看一次取消位
        let mut waited = 0u64;
        let total = interval_secs * 1000;
        while waited < total {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
            waited += 200;
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }
    }
    with_job(|j| {
        j.status.running = false;
        j.cancel = None;
    });
    let _ = app.emit("repeat-shot-done", serde_json::json!({ "shots": n }));
}

/// 抓一帧 → 裁区域 → 存 PNG
fn capture_once(dir: &Path, region: RegionInfo, n: u32) -> Result<PathBuf, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let (x, y, w, h) = clamp_crop(image.width(), image.height(), region.x, region.y, region.w, region.h)
        .ok_or_else(|| "区域超出屏幕范围".to_string())?;
    // screenshots 0.8 自带 image 0.24（与本仓 0.25 不是同一个类型）→ 走它的重导出裁
    let sub = screenshots::image::imageops::crop_imm(&image, x, y, w, h).to_image();
    let path = shot_file_name(dir, n, now_ms());
    sub.save(&path).map_err(|e| format!("保存失败: {}", e))?;
    Ok(path)
}

/// 停止任务（置取消位；线程自己收尾并 emit done）
#[tauri::command]
pub fn repeat_shot_stop() -> Result<(), String> {
    with_job(|j| {
        if let Some(c) = &j.cancel {
            c.store(true, Ordering::SeqCst);
        }
    });
    Ok(())
}

/// 查询任务状态（面板打开时对齐）
#[tauri::command]
pub fn repeat_shot_status() -> RepeatStatus {
    status_get()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_crop_trims_to_image_bounds() {
        // 正常区域内原样返回
        assert_eq!(clamp_crop(3840, 2160, 100, 200, 300, 400), Some((100, 200, 300, 400)));
        // 右边/下边越界 → 截到边界
        assert_eq!(clamp_crop(3840, 2160, 3700, 2100, 300, 400), Some((3700, 2100, 140, 60)));
        // 起点越界 → None
        assert_eq!(clamp_crop(3840, 2160, 4000, 10, 100, 100), None);
        // 零面积 → None
        assert_eq!(clamp_crop(3840, 2160, 10, 10, 0, 100), None);
        assert_eq!(clamp_crop(0, 0, 0, 0, 10, 10), None);
    }

    #[test]
    fn clamp_interval_bounds() {
        assert_eq!(clamp_interval(0), 1);
        assert_eq!(clamp_interval(5), 5);
        assert_eq!(clamp_interval(999_999), 86_400);
    }

    #[test]
    fn expand_home_handles_tilde_and_absolute() {
        let abs = if cfg!(windows) { "D:\\shots" } else { "/tmp/shots" };
        assert_eq!(expand_home(abs), abs);
        let home = dirs::home_dir().unwrap();
        let out = expand_home("~/Pictures/shots");
        assert!(out.starts_with(&home.to_string_lossy().to_string()), "got {out}");
        assert!(out.ends_with("shots"));
        assert!(!out.contains('~'));
    }

    #[test]
    fn shot_file_name_shape() {
        let dir = Path::new("/tmp/x");
        let p = shot_file_name(dir, 7, 0);
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("repeat-"), "got {name}");
        assert!(name.ends_with("-007.png"), "got {name}");
    }

    #[test]
    fn validate_region_rejects_zero() {
        let ok = RegionInfo { x: 0, y: 0, w: 10, h: 10, logical_w: 5, logical_h: 5 };
        assert!(validate_region(&ok).is_ok());
        let bad = RegionInfo { x: 0, y: 0, w: 0, h: 10, logical_w: 5, logical_h: 5 };
        assert!(validate_region(&bad).unwrap_err().contains("不能为 0"));
    }
}
