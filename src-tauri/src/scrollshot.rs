//! 滚动截屏（对标 snow-shot 的长截图）：先框选区域 → 自动滚轮翻页 → 逐帧抓
//! 同一块屏幕区域 → 相邻帧找重叠带拼成一张长图。
//!
//! 流程（Rust 驱动，前端遮罩窗只管框选）：
//! 1. [`scrollshot_begin`]：抓主屏 → 建遮罩窗（复用 screenshot.html 的
//!    `?mode=scroll` 分支）让用户框选一块区域；
//! 2. 前端 [`scrollshot_region`](submit) 提交物理坐标 → Rust 侧开始循环：
//!    - 抓一帧区域画面作为首帧；
//!    - 滚轮向下翻一页（先隐藏遮罩窗/或者只在窗口不可见时抓？—— 见下）；
//!    - 再抓一帧，与上一帧找「重叠带」（上一帧底部 N 行 == 新帧顶部 N 行）；
//!    - 没找到重叠/画面没动 → 到顶或到底，收工；找到 → 把新帧的增量部分
//!      追加到长图；
//! 3. 结束拼出 PNG（超长图直接写文件，dataURL 给前端预览）。
//!
//! 遮罩窗在「开始滚动」后必须先隐藏（`screenshot_scroll_hide`），否则滚轮和
//! 截图都打在遮罩自己身上。隐藏用 `window.hide()`，滚轮用 `remote::imp`
//! 同源的 SendInput（`MOUSEEVENTF_WHEEL`）。
//!
//! 拼接算法：对相邻两帧（同宽同高），从「最大重叠」往小试（上限为帧高-20）：
//! 取上一帧最后 k 行与新帧前 k 行逐像素比对（抽样每 4 行，容忍极小的
//! 渲染抖动用「差异像素占比 < 0.5%」），第一对满足的 k 即重叠带；新帧从
//! k 行之后开始是新增内容。全链都是纯函数（[`find_overlap`] / [`append_frame`]），
//! 可单测。

use base64::Engine as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::Manager;

/// 会话态：本轮滚动截屏的区域（物理坐标，相对主屏左上角）。
/// camelCase：前端遮罩窗的 ShotInfo 接口按 dataUrl 读（与 screenshot_app 同形）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollSession {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub data_url: String,
}

static SESSION: Mutex<Option<ScrollSession>> = Mutex::new(None);
/// 滚动过程中请求取消。
static CANCEL: AtomicBool = AtomicBool::new(false);
static IN_PROGRESS: AtomicBool = AtomicBool::new(false);

fn temp_dir() -> std::path::PathBuf {
    std::env::temp_dir()
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 抓主屏物理像素（复用截图那条路径的抓屏方式）。
fn capture_screen_blocking() -> Result<ScrollSession, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let path = temp_dir().join(format!("zbt-scroll-{}.png", now_ms()));
    image
        .save(&path)
        .map_err(|e| format!("截图落盘失败: {}", e))?;
    let raw = std::fs::read(&path).map_err(|e| format!("读抓屏失败: {}", e))?;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64_engine().encode(raw)
    );
    let display_logical_w = screen.display_info.width as f64;
    let scale = if display_logical_w > 0.0 {
        image.width() as f64 / display_logical_w
    } else {
        screen.display_info.scale_factor as f64
    };
    Ok(ScrollSession {
        path: path.to_string_lossy().into_owned(),
        width: image.width(),
        height: image.height(),
        scale,
        data_url,
    })
}

fn base64_engine() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

/// 开始滚动截屏：抓屏建遮罩窗（`screenshot.html?mode=scroll`）。
pub fn capture_and_show(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("scrollshot") {
        let _ = existing.set_focus();
        return Ok(());
    }
    let main = app.get_webview_window("main");
    let main_is_foreground = main
        .as_ref()
        .map(|m| m.is_focused().unwrap_or(false))
        .unwrap_or(false);
    if !main_is_foreground {
        if let Some(main) = main {
            let _ = main.hide();
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    let info = capture_screen_blocking()?;
    if let Ok(mut slot) = SESSION.lock() {
        *slot = Some(info);
    }
    let window = tauri::WebviewWindowBuilder::new(
        app,
        "scrollshot",
        tauri::WebviewUrl::App("screenshot.html?mode=scroll".into()),
    )
    .title("zbt-scrollshot")
    .decorations(false)
    .transparent(true)
    .fullscreen(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(true)
    .build()
    .map_err(|e| format!("创建滚动截屏窗口失败: {}", e))?;
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
pub async fn scrollshot_start(app: tauri::AppHandle) -> Result<(), String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || capture_and_show(&app))
        .await
        .map_err(|e| format!("滚动截屏启动中断: {}", e))?
}

/// 遮罩窗取本轮抓屏信息。
#[tauri::command]
pub fn scrollshot_info() -> Result<ScrollSession, String> {
    SESSION
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "没有进行中的滚动截屏会话".to_string())
}

/// 收尾：关遮罩窗、亮回主窗、清会话态。
#[tauri::command]
pub fn scrollshot_finish(app: tauri::AppHandle) {
    if let Ok(mut slot) = SESSION.lock() {
        *slot = None;
    }
    CANCEL.store(false, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("scrollshot") {
        let _ = window.close();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 用户已框好区域：隐藏遮罩窗，按物理坐标开始「滚动-抓帧-拼接」。
/// 返回成品 PNG 路径（写临时目录）+ 总高，供前端展示/保存。
#[tauri::command]
pub async fn scrollshot_run(
    app: tauri::AppHandle,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    max_pages: Option<u32>,
    step: Option<u32>,
) -> Result<ScrollResult, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        scrollshot_run_blocking(&app, x, y, w, h, max_pages.unwrap_or(40), step)
    })
    .await
    .map_err(|e| format!("滚动截屏任务中断: {}", e))?
}

#[derive(Debug, Clone, Serialize)]
pub struct ScrollResult {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub pages: u32,
    pub duration_ms: u64,
}

/// 把两帧 RGB 数据找重叠带：上一帧尾部 k 行 == 新帧头部 k 行。
///
/// 返回 `None` 表示没找到（画面没动 → 用 `identical` 分辨；或滚过头没重叠）。
/// `identical` 为 true 时两帧完全一样（静止/到底了）。
pub fn find_overlap(prev: &[u8], next: &[u8], width: u32, height: u32) -> OverlapResult {
    let row_bytes = width as usize * 3;
    if prev.len() != row_bytes * height as usize || next.len() != row_bytes * height as usize {
        return OverlapResult::None;
    }
    if prev == next {
        return OverlapResult::Identical;
    }
    // 从最大重叠往小试：至少留 1/8 帧高（最少 4 行）的新增内容，
    // 否则「几乎整帧相同」会被当成重叠（那种情况其实是没滚或滚了 1-2 行）
    let max_k = height.saturating_sub((height / 8).max(4)).max(1);
    // 重叠带下限放宽到 1/16 帧高（最少 8 行）：一次滚很多时重叠带也会很窄
    let min_k = (height / 16).max(8).min(max_k);
    let mut k = max_k;
    while k >= min_k {
        if rows_match(prev, next, width, height, k) {
            return OverlapResult::Found(k);
        }
        // 粗调：先大步长跳（每步 8 行），近了再 1 行找最大 k
        k = k.saturating_sub(if k > min_k + 64 { 8 } else { 1 });
        if k == 0 {
            break;
        }
    }
    OverlapResult::None
}

/// 上一帧底部 k 行 与 新帧顶部 k 行 是否匹配（抽样行，容忍 <1% 像素差异）。
fn rows_match(prev: &[u8], next: &[u8], width: u32, height: u32, k: u32) -> bool {
    let rb = width as usize * 3;
    let total_rows = k as usize;
    let step = (total_rows / 24).max(1);
    let mut checked = 0usize;
    let mut bad = 0usize;
    let mut r = 0usize;
    while r < total_rows {
        // prev 的第 (height - k + r) 行 vs next 的第 r 行
        let p_off = (height as usize - k as usize + r) * rb;
        let n_off = r * rb;
        let pa = &prev[p_off..p_off + rb];
        let na = &next[n_off..n_off + rb];
        // 逐像素比（抽样每 2 像素，快一倍）
        let mut p_bad = 0usize;
        let mut p_cnt = 0usize;
        let mut i = 0usize;
        while i + 2 < rb {
            if (pa[i] as i32 - na[i] as i32).abs() > 16
                || (pa[i + 1] as i32 - na[i + 1] as i32).abs() > 16
                || (pa[i + 2] as i32 - na[i + 2] as i32).abs() > 16
            {
                p_bad += 1;
            }
            p_cnt += 1;
            i += 6; // 每 2 像素取 1
        }
        // 该行超过 2% 像素差异 → 记一行坏；整带坏行 > 5% 判不匹配
        if p_cnt > 0 && p_bad * 100 > p_cnt * 2 {
            bad += 1;
        }
        checked += 1;
        r += step;
    }
    checked > 0 && bad * 100 <= checked * 5
}

pub enum OverlapResult {
    Found(u32),
    Identical,
    None,
}

/// 把新帧在重叠带之后的新增行追加到长图缓冲区末尾。
pub fn append_frame(full: &mut Vec<u8>, next: &[u8], width: u32, overlap_rows: u32) {
    let rb = width as usize * 3;
    let start = overlap_rows as usize * rb;
    if start < next.len() {
        full.extend_from_slice(&next[start..]);
    }
}

/// 抓主屏整屏并裁剪出物理区域，返回 RGB 字节。
///
/// 不用 `Screen::capture_area`（它吃逻辑坐标再乘系统报的 scale_factor —— 与
/// 截图链踩过的同一个坑：Tauri 进程里那个值实测不可信）。这里抓整屏（与
/// `screenshot_app` 同一条路），再用「PNG 宽 / display_info.width」自标定出
/// 逻辑→物理比例自己裁。
fn grab_region(screen: &screenshots::Screen, px: u32, py: u32, pw: u32, ph: u32) -> Result<Vec<u8>, String> {
    let img = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let (iw, ih) = (img.width(), img.height());
    let x = px.min(iw.saturating_sub(1));
    let y = py.min(ih.saturating_sub(1));
    let w = pw.min(iw - x).max(1);
    let h = ph.min(ih - y).max(1);
    // screenshots 用的是 image 0.24 的 ImageBuffer（与主工程的 image 0.25 不是同一个
    // 类型，trait 方法跨版本不可用）→ 直接按像素下标拷贝出 RGB 字节。
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for yy in y..y + h {
        for xx in x..x + w {
            let p = img.get_pixel(xx, yy).0;
            rgb.push(p[0]);
            rgb.push(p[1]);
            rgb.push(p[2]);
        }
    }
    Ok(rgb)
}

/// Windows 下滚轮向下滚 N 格（SendInput）。
#[cfg(target_os = "windows")]
fn wheel_scroll(notches: i32) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: (-120 * notches) as u32,
                dwFlags: MOUSEEVENTF_WHEEL,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let n = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
    if n != 1 {
        return Err("滚轮注入失败".to_string());
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn wheel_scroll(_notches: i32) -> Result<(), String> {
    // macOS / Linux 的滚轮注入走后续迭代（enigo 已在非 Windows 依赖里）
    Err("滚动截屏的滚轮注入暂只支持 Windows".to_string())
}

/// 把焦点给遮罩下方的目标窗口：先隐藏遮罩窗，让主窗/用户要截的窗口接住滚轮。
fn hide_scroll_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("scrollshot") {
        let _ = win.hide();
    }
}

fn scrollshot_run_blocking(
    app: &tauri::AppHandle,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    max_pages: u32,
    step: Option<u32>,
) -> Result<ScrollResult, String> {
    if w == 0 || h == 0 {
        return Err("选区宽高不能为 0".to_string());
    }
    if IN_PROGRESS.swap(true, Ordering::SeqCst) {
        return Err("已有滚动截屏在进行中".to_string());
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            IN_PROGRESS.store(false, Ordering::SeqCst);
        }
    }
    let _guard = Guard;
    CANCEL.store(false, Ordering::SeqCst);

    let start = std::time::Instant::now();
    // 遮罩窗隐藏 —— 否则滚轮与抓屏都打在它自己身上；guard 保证任何提前返回
    // （抓屏失败等）都会把遮罩窗亮回来，不让用户对着隐形窗口发呆。
    hide_scroll_window(app);
    struct WindowRestore(tauri::AppHandle);
    impl Drop for WindowRestore {
        fn drop(&mut self) {
            if let Some(win) = self.0.get_webview_window("scrollshot") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
    }
    let _restore = WindowRestore(app.clone());
    std::thread::sleep(std::time::Duration::from_millis(350));

    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?
        .clone();

    // 前端给的就是物理像素（选区逻辑坐标 × 自标定 scale）；grab_region 抓整屏后
    // 按物理坐标裁，并自行 clamp 到画面边界内。
    let (px, py, pw, ph) = (x, y, w, h);

    // 首帧
    let mut prev = grab_region(&screen, px, py, pw, ph)?;
    let rb = pw as usize * 3;
    if prev.len() < rb * ph as usize {
        return Err(format!(
            "抓到的区域尺寸与选区不符（期望 {}x{}，实得 {} 字节）",
            pw,
            ph,
            prev.len()
        ));
    }
    let mut full: Vec<u8> = prev.clone();
    let mut pages = 1u32;
    let per_step = step.unwrap_or(3); // 每次滚轮 3 格 ≈ 3 行文字

    for _ in 1..max_pages.max(1) {
        if CANCEL.load(Ordering::SeqCst) {
            break;
        }
        // 把鼠标放到选区中心，再滚轮（鼠标坐标是物理像素）
        #[cfg(target_os = "windows")]
        {
            let cx = (px as i32).saturating_add((pw / 2) as i32);
            let cy = (py as i32).saturating_add((ph / 2) as i32);
            unsafe {
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(cx, cy);
            }
        }
        wheel_scroll(per_step as i32)?;
        std::thread::sleep(std::time::Duration::from_millis(220));
        let next = grab_region(&screen, px, py, pw, ph)?;
        if next.len() != prev.len() {
            break;
        }
        match find_overlap(&prev, &next, pw, ph) {
            OverlapResult::Identical => break, // 到底或没动
            OverlapResult::Found(k) => {
                append_frame(&mut full, &next, pw, k);
                prev = next;
                pages += 1;
            }
            OverlapResult::None => {
                // 滚太快没重叠（一次滚了超过一屏）：退化处理——当整帧都是新内容
                // 追加（可能中间缺内容，但好过直接放弃）
                append_frame(&mut full, &next, pw, 0);
                prev = next;
                pages += 1;
            }
        }
    }

    let total_h = (full.len() / rb).max(1) as u32;
    let buf = image::RgbImage::from_raw(pw, total_h, full)
        .ok_or_else(|| "拼长图失败：像素缓冲尺寸不符".to_string())?;
    let dest = temp_dir().join(format!("zbt-scrollshot-{}.png", now_ms()));
    buf.save(&dest).map_err(|e| format!("长图落盘失败: {}", e))?;

    drop(_restore);
    Ok(ScrollResult {
        path: dest.to_string_lossy().into_owned(),
        width: pw,
        height: total_h,
        pages,
        duration_ms: start.elapsed().as_millis() as u64,
    })
}

/// 取消滚动截屏（滚动中）。
#[tauri::command]
pub fn scrollshot_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(w: u32, h: u32, fill: u8) -> Vec<u8> {
        vec![fill; (w * h * 3) as usize]
    }

    /// 构造“可滚动内容”：每行内容差异要大于像素容差（16），否则相邻行会被误判成同一行。
    fn content(w: u32, rows: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity((w * rows * 3) as usize);
        for r in 0..rows {
            for _ in 0..w {
                let v = ((r * 37) % 200) as u8 + 20;
                out.push(v);
                out.push(v);
                out.push(v);
            }
        }
        out
    }

    fn slice_rows(data: &[u8], w: u32, from: u32, count: u32) -> Vec<u8> {
        let rb = w as usize * 3;
        data[(from as usize * rb)..((from + count) as usize * rb)].to_vec()
    }

    #[test]
    fn identical_frames_detected() {
        let a = frame(10, 30, 100);
        match find_overlap(&a, &a, 10, 30) {
            OverlapResult::Identical => {}
            _ => panic!("应判定为相同帧"),
        }
    }

    #[test]
    fn scrolling_down_by_half_a_screen_finds_overlap() {
        // 长内容 100 行；帧高 20 行；滚动 10 行 → 重叠 10 行
        let all = content(8, 100);
        let prev = slice_rows(&all, 8, 0, 20);
        let next = slice_rows(&all, 8, 10, 20);
        match find_overlap(&prev, &next, 8, 20) {
            OverlapResult::Found(k) => assert_eq!(k, 10),
            _ => panic!("应找到 10 行重叠"),
        }
    }

    #[test]
    fn no_overlap_when_page_jumped_past_frame() {
        let all = content(8, 100);
        let prev = slice_rows(&all, 8, 0, 20);
        // 跳了 3 屏：新帧全是另一个纯色画面，和上一帧没有任何重叠带
        let next = frame(8, 20, 200);
        assert!(matches!(find_overlap(&prev, &next, 8, 20), OverlapResult::None));
    }

    #[test]
    fn append_skips_overlap_rows() {
        let all = content(8, 60);
        let prev = slice_rows(&all, 8, 0, 20); // 行 0-19
        let next = slice_rows(&all, 8, 10, 20); // 行 10-29
        let mut full = prev.clone();
        append_frame(&mut full, &next, 8, 10);
        // 应为行 0-29 共 30 行
        assert_eq!(full.len(), 8 * 30 * 3);
        // 抽查最后一行等于 all 的第 29 行
        let last_row = &full[full.len() - 24..];
        let expect = slice_rows(&all, 8, 29, 1);
        assert_eq!(last_row, expect.as_slice());
    }

    #[test]
    fn rows_match_tolerates_antialias_noise() {
        // 同一画面（整帧相同）加上 1 级抖动，应视为匹配
        let all_a = content(8, 20);
        let mut all_b = all_a.clone();
        for v in all_b.iter_mut().take(24) {
            *v = v.saturating_add(1);
        }
        assert!(rows_match(&all_a, &all_b, 8, 20, 20));
        // 完全不同内容的帧不应匹配
        let other = content(8, 40);
        let other_window = slice_rows(&other, 8, 20, 20);
        assert!(!rows_match(&all_a, &other_window, 8, 20, 20));
    }
}
