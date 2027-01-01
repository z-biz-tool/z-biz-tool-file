//! 独立取色器 + 屏幕标尺（ShareX 同款能力面：Color Picker / Screen Ruler）。
//!
//! 与 `screenshot_app` / `scrollshot` 共用同一套「抓主屏 → 全屏遮罩窗」管线：
//! 遮罩窗还是 `screenshot.html`，只是带上 `?mode=picker` / `?mode=ruler`，
//! 前端 `src/screenshot/main.tsx` 按模式走不同分支（不另开入口，不另抓一份屏）。
//!
//! - 取色器：鼠标处 8x 放大镜 + HEX/RGB 读数；左键点一下 → 颜色写剪贴板 → 关窗。
//! - 标尺：全屏刻度尺（横尺 + 竖尺）+ 拖拽测量两点距离（逻辑像素与物理像素同时显示）；
//!   单击不拖 = 退出。
//!
//! 窗口 label 分别是 `picker` / `ruler`（capabilities 的 windows 列表里已登记），
//! 收尾命令 `pixel_tools_finish` 关对应窗并把主窗亮回来（与 screenshot_finish 同款）。
//!
//! 会话态用独立 `PIXEL_SESSION`（与 screenshot_app::SESSION 分开）：
//! 遮罩窗 load 后调 `pixel_tools_info` 取底图与缩放比。

use base64::Engine as _;
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PixelShotInfo {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    /// 底图 dataURL（同 screenshot_app::ShotInfo：走 data: 避免 canvas 污染）
    pub data_url: String,
    /// 当前 entry 模式："picker" | "ruler"
    pub mode: String,
}

static PIXEL_SESSION: Mutex<Option<PixelShotInfo>> = Mutex::new(None);

fn session_get() -> Option<PixelShotInfo> {
    PIXEL_SESSION.lock().ok()?.clone()
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 抓主屏物理像素（与 screenshot_app 同款：主屏优先、物理像素、比例自标定）
fn capture_screen_blocking(mode: &str) -> Result<PixelShotInfo, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .iter()
        .find(|s| s.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let path = std::env::temp_dir().join(format!("zbt-pixel-{}-{}.png", mode, now_ms()));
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
    Ok(PixelShotInfo {
        path: path.to_string_lossy().into_owned(),
        width: image.width(),
        height: image.height(),
        scale,
        data_url,
        mode: mode.to_string(),
    })
}

/// 模式校验：只认 picker / ruler（防止拼错模式名时静默开个空遮罩）
fn validate_mode(mode: &str) -> Result<(), String> {
    if mode == "picker" || mode == "ruler" {
        Ok(())
    } else {
        Err(format!("未知模式: {}", mode))
    }
}

fn restore_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 建全屏遮罩窗（picker / ruler）。
/// 与截图不同：取色/标尺是从应用自身菜单调起的，主窗此刻必在前台、会挡住要采样
/// 的屏幕区域 —— 所以无条件先藏主窗（等合成器真正拿掉）再抓；收尾由
/// `pixel_tools_finish` 把主窗亮回来。抓屏/建窗任何一步失败都把主窗亮回。
fn show_overlay(app: &AppHandle, mode: &str) -> Result<(), String> {
    validate_mode(mode)?;
    if let Some(existing) = app.get_webview_window(mode) {
        let _ = existing.set_focus();
        return Ok(());
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    let info = match capture_screen_blocking(mode) {
        Ok(i) => i,
        Err(e) => {
            restore_main(app);
            return Err(e);
        }
    };
    if let Ok(mut slot) = PIXEL_SESSION.lock() {
        *slot = Some(info);
    }
    let url = format!("screenshot.html?mode={}", mode);
    let window = match WebviewWindowBuilder::new(app, mode, WebviewUrl::App(url.into()))
        .title(format!("zbt-{}", mode))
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
            // 建窗失败要把主窗亮回来，别让界面"消失"
            restore_main(app);
            return Err(format!(
                "创建{}窗口失败: {}",
                if mode == "picker" { "取色器" } else { "标尺" },
                e
            ));
        }
    };
    let _ = window.set_focus();
    Ok(())
}

/// 前端/命令面板入口：打开取色器遮罩
#[tauri::command]
pub async fn picker_start(app: AppHandle) -> Result<(), String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || show_overlay(&app, "picker"))
        .await
        .map_err(|e| format!("取色器任务中断: {}", e))?
}

/// 前端/命令面板入口：打开屏幕标尺遮罩
#[tauri::command]
pub async fn ruler_start(app: AppHandle) -> Result<(), String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || show_overlay(&app, "ruler"))
        .await
        .map_err(|e| format!("标尺任务中断: {}", e))?
}

/// 遮罩窗取本轮抓屏信息（无会话时返回错误，前端据此退出）
#[tauri::command]
pub fn pixel_tools_info() -> Result<PixelShotInfo, String> {
    session_get().ok_or_else(|| "没有进行中的取色/标尺会话".to_string())
}

/// 收尾：关掉 picker/ruler 遮罩窗、清会话态、把主窗亮回来。
/// 前端完成/取消都调这条（按当前 label 关自己那扇窗，另一扇若还在也一并关）。
#[tauri::command]
pub fn pixel_tools_finish(app: AppHandle) {
    if let Ok(mut slot) = PIXEL_SESSION.lock() {
        *slot = None;
    }
    for label in ["picker", "ruler"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.close();
        }
    }
    restore_main(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_mode_accepts_only_picker_and_ruler() {
        assert!(validate_mode("picker").is_ok());
        assert!(validate_mode("ruler").is_ok());
        let err = validate_mode("bogus").unwrap_err();
        assert!(err.contains("未知模式"), "got {err}");
        assert!(validate_mode("").is_err());
        // 大小写敏感：URL 里是原样拼的小写，拼错就该报错而不是静默建窗
        assert!(validate_mode("Picker").is_err());
    }

    #[test]
    fn session_roundtrip_and_clear() {
        let info = PixelShotInfo {
            path: "x.png".into(),
            width: 3840,
            height: 2160,
            scale: 2.0,
            data_url: "data:image/png;base64,AA==".into(),
            mode: "picker".into(),
        };
        if let Ok(mut slot) = PIXEL_SESSION.lock() {
            *slot = Some(info.clone());
        }
        assert_eq!(session_get().unwrap(), info);
        if let Ok(mut slot) = PIXEL_SESSION.lock() {
            *slot = None;
        }
        assert!(session_get().is_none());
    }
}
