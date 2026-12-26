//! 全局截图（Ctrl+Shift+A）：抓主屏 → 全屏遮罩窗口拖选 → 裁剪 → 复制/保存/传图床。
//!
//! 流程（Rust 驱动，遮罩窗口只管选区 UI）：
//! 1. 全局快捷键 / 前端命令触发 [`capture_and_show`]；遮罩窗口已存在则直接聚焦，
//!    不重复抓屏。
//! 2. 主窗是前台焦点窗（用户想截软件自己）则保持可见；否则先隐藏主窗，
//!    250ms 等合成器把窗口真正从屏幕拿掉再抓。
//! 3. `screenshots` 抓主显示器**物理像素**存临时 PNG；物理尺寸与缩放比写进
//!    [`SESSION`]，遮罩窗口 load 后用 [`screenshot_info`] 命令来取。
//! 4. 选区在前端是**逻辑坐标**，裁剪前乘上 缩放比 转物理坐标，交给 `cap_img::crop`。
//! 5. 动作三件：复制（前端 web clipboard）、保存（dialog 选路径后 [`screenshot_save`]）、
//!    上传图床（[`screenshot_upload`]，URL 回写剪贴板）。
//!
//! 图床配置 `~/.z-biz-tool/screenshot/config.json`：sm.ms / GitHub / 自定义
//! multipart 端点三选一，与 PicGo 的最小配置口径一致。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 会话态：最近一次抓屏的文件与屏幕参数，遮罩窗口用 [`screenshot_info`] 取
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotInfo {
    pub path: String,
    /// 抓屏图像物理像素宽高
    pub width: u32,
    pub height: u32,
    /// 主屏缩放比（前端逻辑选区 × scale = 物理裁剪区）
    pub scale: f64,
    /// 抓屏 PNG 的 dataURL。底图必须走 data: —— asset 协议对页面是跨源，
    /// 画进 canvas 会把画布污染，toBlob 直接 SecurityError（复制/钉图全废）
    pub data_url: String,
}

static SESSION: Mutex<Option<ShotInfo>> = Mutex::new(None);

fn session_get() -> Option<ShotInfo> {
    SESSION.lock().ok()?.clone()
}

fn session_set(info: ShotInfo) {
    if let Ok(mut slot) = SESSION.lock() {
        *slot = Some(info);
    }
}

fn session_clear() {
    if let Ok(mut slot) = SESSION.lock() {
        *slot = None;
    }
}

fn temp_dir() -> PathBuf {
    std::env::temp_dir()
}

/// 抓主屏物理像素，落临时 PNG
fn capture_screen_blocking() -> Result<ShotInfo, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
    let screen = screens
        .first()
        .ok_or_else(|| "没有可用的显示器".to_string())?;
    let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
    let path = temp_dir().join(format!(
        "zbt-shot-{}.png",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    image
        .save(&path)
        .map_err(|e| format!("截图落盘失败: {}", e))?;
    // 底图 dataURL：不走 asset 协议，避免 canvas 污染（见 ShotInfo 注释）
    let raw = std::fs::read(&path).map_err(|e| format!("读抓屏失败: {}", e))?;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    );
    // scale 自标定：物理宽 / 逻辑宽。crate 报的 scale_factor 在 Tauri
    // 进程里实测会返回 1（150% 缩放的机器上整条裁剪链随之全偏），
    // 不能信；抓屏 PNG 宽 / 显示器逻辑宽是构造上就对的比例。
    let display_logical_w = screen.display_info.width as f64;
    let scale = if display_logical_w > 0.0 {
        image.width() as f64 / display_logical_w
    } else {
        screen.display_info.scale_factor as f64
    };
    Ok(ShotInfo {
        path: path.to_string_lossy().into_owned(),
        width: image.width(),
        height: image.height(),
        scale,
        data_url,
    })
}

/// 快捷键入口：建全屏遮罩窗口。窗口已存在（上一轮没收尾）就只聚焦。
pub fn capture_and_show(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("screenshot") {
        let _ = existing.set_focus();
        return Ok(());
    }
    // 主窗是前台焦点窗 → 用户想截软件自己，保持可见；焦点在别的应用 →
    // 把主窗藏掉再抓，用户截的是"按下快捷键那一刻别的窗口"。全局键不抢焦点，
    // handler 时刻的焦点就是用户按键时所在的应用。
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
    session_set(info);

    let window = WebviewWindowBuilder::new(
        app,
        "screenshot",
        WebviewUrl::App("screenshot.html".into()),
    )
    .title("zbt-screenshot")
    .decorations(false)
    .transparent(true)
    .fullscreen(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(true)
    .build()
    .map_err(|e| format!("创建截图窗口失败: {}", e))?;
    let _ = window.set_focus();
    Ok(())
}

/// 前端命令入口（设置页/命令面板测试用），与全局快捷键同一条路
#[tauri::command]
pub async fn screenshot_start(app: AppHandle) -> Result<(), String> {
    let app = app.clone();
    // 抓屏前的 250ms 睡眠不该卡 IPC 线程
    tauri::async_runtime::spawn_blocking(move || capture_and_show(&app))
        .await
        .map_err(|e| format!("截图任务中断: {}", e))?
}

/// 收尾：关遮罩窗、亮回主窗、清会话态。前端完成/取消都走这条。
#[tauri::command]
pub fn screenshot_finish(app: AppHandle) {
    session_clear();
    if let Some(window) = app.get_webview_window("screenshot") {
        let _ = window.close();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 遮罩窗口取本轮抓屏信息（临时文件已清理时返回错误，前端据此退出）
#[tauri::command]
pub fn screenshot_info() -> Result<ShotInfo, String> {
    session_get().ok_or_else(|| "没有进行中的截图会话".to_string())
}

/// 按物理坐标裁剪出成品 PNG，返回落盘路径
#[tauri::command]
pub async fn screenshot_crop(src: String, x: u32, y: u32, w: u32, h: u32) -> Result<String, String> {
    if w == 0 || h == 0 {
        return Err("选区宽高不能为 0".to_string());
    }
    let dest = temp_dir().join(format!(
        "zbt-crop-{}.png",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    let src = src.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::path_guard::readable(&src)?;
        let dest_str = dest.to_string_lossy().into_owned();
        crate::path_guard::writable(&dest_str)?;
        cap_img::crop(&src, &dest, x, y, w, h)?;
        Ok(dest_str)
    })
    .await
    .map_err(|e| format!("裁剪任务中断: {}", e))?
}

/// 复制成品到用户指定位置（另存；crop 产物在临时目录，复制过去）
#[tauri::command]
pub async fn screenshot_save(crop_path: String, dest: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::path_guard::readable(&crop_path)?;
        crate::path_guard::writable(&dest)?;
        std::fs::copy(&crop_path, &dest).map_err(|e| format!("保存失败: {}", e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("保存任务中断: {}", e))?
}

/// 前端把「裁剪 + 标注」合成后的成品 PNG（dataURL）交回 Rust 落盘，
/// 保存/上传走文件链路；复制在前端剪贴板完成，不经此。
/// 截图标注全在前端 canvas 画，这是成品进文件系统的唯一入口。
#[tauri::command]
pub async fn screenshot_commit(data_url: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = data_url
            .strip_prefix("data:image/png;base64,")
            .ok_or_else(|| "不是 PNG dataURL".to_string())?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw)
            .map_err(|e| format!("解码 PNG 失败: {}", e))?;
        if bytes.is_empty() {
            return Err("成品图是空的".to_string());
        }
        let dest = temp_dir().join(format!(
            "zbt-shot-final-{}.png",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ));
        let dest_str = dest.to_string_lossy().into_owned();
        crate::path_guard::writable(&dest_str)?;
        std::fs::write(&dest, &bytes).map_err(|e| format!("落盘失败: {}", e))?;
        Ok(dest_str)
    })
    .await
    .map_err(|e| format!("落盘任务中断: {}", e))?
}

// ───────────────────────── 截图钉图（P1b） ─────────────────────────

/// 钉图窗口的「图片路径待取表」：label → 临时 PNG 路径。
/// 路径不走 URL query（Windows 路径的编码/转义太多坑），钉图窗起来后
/// 用自己的 label 来取，一次一收（shell_menu Pending 同款形状）。
fn pin_sources() -> &'static Mutex<HashMap<String, String>> {
    static S: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 把成品截图钉在桌面上：建无边框置顶小窗（pin.html）显示落盘 PNG。
/// x/y/w/h 是截图框选区的逻辑坐标与尺寸，窗口就地出现、等比缩到屏幕 90% 内。
#[tauri::command]
pub async fn screenshot_pin(
    app: AppHandle,
    path: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<String, String> {
    let label = format!(
        "pin-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    pin_sources()
        .lock()
        .map_err(|_| "钉图状态锁坏了".to_string())?
        .insert(label.clone(), path);

    let (mut lw, mut lh) = (w.max(60.0), h.max(40.0));
    if let Ok(Some(mon)) = app.primary_monitor() {
        let sc = mon.scale_factor();
        let max_w = mon.size().width as f64 / sc * 0.9;
        let max_h = mon.size().height as f64 / sc * 0.9;
        if lw > max_w {
            lh *= max_w / lw;
            lw = max_w;
        }
        if lh > max_h {
            lw *= max_h / lh;
            lh = max_h;
        }
    }
    let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("pin.html".into()))
        .title("zbt-pin")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .inner_size(lw, lh)
        .position(x.max(0.0), y.max(0.0))
        .build()
        .map_err(|e| {
            if let Ok(mut m) = pin_sources().lock() {
                m.remove(&label);
            }
            format!("创建钉图窗口失败: {}", e)
        })?;
    let _ = win.set_focus();
    Ok(label)
}

/// 钉图窗启动后按 label 取自己的图片路径（一次一收，取走即删）。
#[tauri::command]
pub fn screenshot_pin_take(label: String) -> Option<String> {
    pin_sources().lock().ok()?.remove(&label)
}

// ───────────────────────── 图床配置与上传 ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BedConfig {
    /// smms | github | custom
    pub provider: String,
    pub smms_token: String,
    pub github_token: String,
    /// owner/repo
    pub github_repo: String,
    pub github_branch: String,
    /// 仓库内目录，默认 screenshots
    pub github_dir: String,
    /// 自定义 multipart 上传端点
    pub custom_url: String,
    /// 图片字段名，默认 image
    pub custom_field: String,
    /// 响应 JSON 里取 URL 的字段名，默认 url
    pub custom_url_field: String,
}

impl Default for BedConfig {
    fn default() -> Self {
        Self {
            provider: "smms".into(),
            smms_token: String::new(),
            github_token: String::new(),
            github_repo: String::new(),
            github_branch: "main".into(),
            github_dir: "screenshots".into(),
            custom_url: String::new(),
            custom_field: "image".into(),
            custom_url_field: "url".into(),
        }
    }
}

impl BedConfig {
    fn validate(&self) -> Result<(), String> {
        match self.provider.as_str() {
            "smms" if self.smms_token.trim().is_empty() => {
                Err("sm.ms 需要填写 API Token".to_string())
            }
            "github" if self.github_token.trim().is_empty() || self.github_repo.trim().is_empty() => {
                Err("GitHub 图床需要填写 Token 和 仓库（owner/repo）".to_string())
            }
            "custom" if self.custom_url.trim().is_empty() => {
                Err("自定义图床需要填写上传地址".to_string())
            }
            _ => Ok(()),
        }
    }
}

fn bed_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("取主目录失败: {}", e))?;
    let dir = home.join(".z-biz-tool").join("screenshot");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
pub fn screenshot_config_get(app: AppHandle) -> Result<BedConfig, String> {
    let path = bed_config_path(&app)?;
    if !path.exists() {
        return Ok(BedConfig::default());
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?;
    serde_json::from_str(&raw).map_err(|e| format!("解析配置失败: {}", e))
}

#[tauri::command]
pub fn screenshot_config_save(app: AppHandle, config: BedConfig) -> Result<(), String> {
    config.validate()?;
    let path = bed_config_path(&app)?;
    let json = serde_json::to_string_pretty(&config).map_err(|e| format!("序列化配置失败: {}", e))?;
    // 原子写：配置含密钥，避免写一半被读到半截 JSON
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &json).map_err(|e| format!("写入配置失败: {}", e))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("落盘配置失败: {}", e))?;
    Ok(())
}

fn image_file_name() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    // 与 cap-doc 同一套 civil_from_days 手法，不为此引 chrono
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let suffix: String = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| format!("{:x}", d.subsec_nanos()))
        .unwrap_or_default();
    format!(
        "zbt-{:04}{:02}{:02}-{:02}{:02}{:02}-{}.png",
        y, m, d, rem / 3600, rem % 3600 / 60, rem % 60, &suffix[..suffix.len().min(4)]
    )
}

/// 递归找 JSON 值里的第一个 url 字段（自定义图床的响应形状千奇百怪）
fn find_url_in_json(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Object(map) => {
            for (key, val) in map {
                if key == "url" {
                    if let Some(url) = val.as_str() {
                        if !url.is_empty() {
                            return Some(url.to_string());
                        }
                    }
                }
            }
            map.values().find_map(find_url_in_json)
        }
        serde_json::Value::Array(items) => items.iter().find_map(find_url_in_json),
        _ => None,
    }
}

async fn upload(config: BedConfig, path: &Path) -> Result<String, String> {
    config.validate()?;
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|e| format!("读取截图失败: {}", e))?;
    let name = image_file_name();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {}", e))?;

    let url = match config.provider.as_str() {
        "smms" => {
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name(name)
                .mime_str("image/png")
                .map_err(|e| format!("构造上传字段失败: {}", e))?;
            let form = reqwest::multipart::Form::new()
                .text("format", "json")
                .part("image", part);
            let mut req = client
                .post("https://sm.ms/api/v2/upload")
                .multipart(form);
            if !config.smms_token.trim().is_empty() {
                req = req.header("Authorization", config.smms_token.trim());
            }
            let resp = req.send().await.map_err(|e| format!("上传请求失败: {}", e))?;
            let body: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析上传响应失败: {}", e))?;
            // sm.ms 成功 data.url；失败 message + code
            let err_text = body["message"].as_str().unwrap_or("").to_string();
            body["data"]["url"]
                .as_str()
                .map(|s| s.to_string())
                .ok_or_else(|| format!("sm.ms 上传失败: {}", err_text))?
        }
        "github" => {
            let repo = config.github_repo.trim().trim_end_matches('/').to_string();
            let dir = config.github_dir.trim().trim_matches('/').to_string();
            let file_path = if dir.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", dir, name)
            };
            let api = format!(
                "https://api.github.com/repos/{}/contents/{}",
                repo,
                // 文件路径里的空格/中文进 URL 前过一遍百分号编码
                urlencode_path(&file_path)
            );
            let content = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let body = serde_json::json!({
                "message": format!("upload {}", name),
                "content": content,
                "branch": config.github_branch,
            });
            let resp = client
                .put(&api)
                .header("Authorization", format!("Bearer {}", config.github_token.trim()))
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "z-biz-tool-file")
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("上传请求失败: {}", e))?;
            let status = resp.status();
            let body: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析上传响应失败: {}", e))?;
            if !status.is_success() {
                let msg = body["message"].as_str().unwrap_or("未知错误");
                return Err(format!("GitHub 上传失败 ({}): {}", status, msg));
            }
            body["content"]["download_url"]
                .as_str()
                .map(|s| s.to_string())
                .ok_or_else(|| "GitHub 响应里没有 download_url".to_string())?
        }
        "custom" => {
            let field = if config.custom_field.trim().is_empty() {
                "image".to_string()
            } else {
                config.custom_field.trim().to_string()
            };
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name(name)
                .mime_str("image/png")
                .map_err(|e| format!("构造上传字段失败: {}", e))?;
            let form = reqwest::multipart::Form::new().part(field, part);
            let resp = client
                .post(config.custom_url.trim())
                .multipart(form)
                .send()
                .await
                .map_err(|e| format!("上传请求失败: {}", e))?;
            let status = resp.status();
            let text = resp.text().await.map_err(|e| format!("读取响应失败: {}", e))?;
            if !status.is_success() {
                return Err(format!("上传失败 ({}): {}", status, text.chars().take(200).collect::<String>()));
            }
            // 优先按配置字段从 JSON 取，取不到再认整段文本就是一个 URL
            let parsed = serde_json::from_str::<serde_json::Value>(&text).ok();
            let field_name = if config.custom_url_field.trim().is_empty() {
                "url".to_string()
            } else {
                config.custom_url_field.trim().to_string()
            };
            let from_field = parsed.as_ref().and_then(|value| match value.get(&field_name) {
                Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
                _ => None,
            });
            from_field
                .or_else(|| parsed.as_ref().and_then(find_url_in_json))
                .or_else(|| {
                    let trimmed = text.trim();
                    (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
                        .then(|| trimmed.to_string())
                })
                .ok_or_else(|| "自定义图床响应里找不到 URL".to_string())?
        }
        other => return Err(format!("未知图床类型: {}", other)),
    };
    Ok(url)
}

/// 只编码路径段里的非法字符，保留 `/` 分隔
fn urlencode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

/// 上传成品图到图床，返回可访问 URL
#[tauri::command]
pub async fn screenshot_upload(app: AppHandle, path: String) -> Result<String, String> {
    let config = {
        let path_buf = bed_config_path(&app)?;
        if !path_buf.exists() {
            return Err("还没有配置图床：在截图工具条点「图床」先填配置".to_string());
        }
        let raw = std::fs::read_to_string(&path_buf).map_err(|e| format!("读取配置失败: {}", e))?;
        serde_json::from_str::<BedConfig>(&raw).map_err(|e| format!("解析配置失败: {}", e))?
    };
    crate::path_guard::readable(&path)?;
    upload(config, Path::new(&path)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urlencode_keeps_slashes_and_encodes_the_rest() {
        assert_eq!(
            urlencode_path("screenshots/2026/12/zbt-截图 a.png"),
            "screenshots/2026/12/zbt-%E6%88%AA%E5%9B%BE%20a.png"
        );
        assert_eq!(urlencode_path("plain-name.png"), "plain-name.png");
    }

    #[test]
    fn find_url_prefers_first_url_key_then_any_depth() {
        let flat = serde_json::json!({ "code": 0, "url": "https://a/1.png" });
        assert_eq!(
            find_url_in_json(&flat).as_deref(),
            Some("https://a/1.png")
        );
        let nested = serde_json::json!({ "result": { "data": { "link": "x", "url": "https://b/2.png" } } });
        assert_eq!(
            find_url_in_json(&nested).as_deref(),
            Some("https://b/2.png")
        );
        let none = serde_json::json!({ "message": "ok" });
        assert_eq!(find_url_in_json(&none), None);
        // url 为空串不算数，继续往里找
        let empty_url = serde_json::json!({ "url": "", "data": { "url": "https://c/3.png" } });
        assert_eq!(
            find_url_in_json(&empty_url).as_deref(),
            Some("https://c/3.png")
        );
    }

    #[test]
    fn file_name_is_stable_and_unique_enough() {
        let a = image_file_name();
        std::thread::sleep(std::time::Duration::from_millis(3));
        let b = image_file_name();
        assert!(a.starts_with("zbt-2") && a.ends_with(".png"), "{}", a);
        assert_ne!(a, b, "同名会覆盖网盘里的旧图");
    }

    #[test]
    fn validate_requires_credentials_per_provider() {
        let empty = BedConfig::default();
        assert!(empty.validate().is_err()); // smms 默认缺 token

        let github = BedConfig {
            provider: "github".into(),
            github_token: "ghp_x".into(),
            github_repo: "a/b".into(),
            ..BedConfig::default()
        };
        assert!(github.validate().is_ok());
        let github_no_repo = BedConfig {
            provider: "github".into(),
            github_token: "ghp_x".into(),
            ..BedConfig::default()
        };
        assert!(github_no_repo.validate().is_err());

        let custom = BedConfig {
            provider: "custom".into(),
            custom_url: "https://h/u".into(),
            ..BedConfig::default()
        };
        assert!(custom.validate().is_ok());
    }
}
