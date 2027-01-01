//! 远程控制板块的后端：屏幕枚举 / 帧编码、输入注入、剪贴板读写。
//!
//! 只做「原语」，不做联网 —— WebSocket 中继与会话状态机全在前端
//! （src/apps/remote），Rust 侧只回答两件事：
//!   1) 我这台机器现在能看到什么（显示器列表 + 一帧 JPEG）；
//!   2) 把对端发来的输入事件真的注入到操作系统。
//!
//! 屏幕采集复用本仓已有的 `screenshots` crate（全局截图功能用的就是它），
//! RGBA → 缩放 → JPEG/base64 走能力层 `cap-img::encode_frame_jpeg`（与旧
//! remote 仓同一路径，历史「4 通道当 3 通道 panic」的回归锚点就在那里）。
//!
//! 输入注入分两条实现：
//! - Windows：`SendInput`（windows-sys）。键按 **KeyboardEvent.code → 虚拟键码**
//!   映射，Shift/Ctrl 等修饰键由控制端真实按下再发送字符键 —— 这样 Ctrl+C 这类
//!   组合快捷键才和本地键盘表现一致。文字（剪贴板粘贴）走 `KEYEVENTF_UNICODE`。
//! - macOS / Linux：`enigo`（与旧 remote 仓同一版本 0.3，API 用法照搬其 input.rs）。
//!   字符走 Unicode 注入，修饰键组合在这条路径上是尽力而为。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom, Write};

/// 一台显示器。坐标/宽高的单位：Windows 是物理像素（rcMonitor），
/// macOS/Linux 是逻辑点 —— 两种都是「注入时要用的那个坐标系」，
/// 调用方只按 0~1 的比例定位，不关心单位差异。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDisplayInfo {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub scale: f32,
    pub primary: bool,
}

pub fn displays() -> Result<Vec<RemoteDisplayInfo>, String> {
    let screens = screenshots::Screen::all()
        .map_err(|e| format!("枚举显示器失败: {e}"))?;
    if screens.is_empty() {
        return Err("没有可用的显示器".into());
    }
    Ok(screens
        .iter()
        .map(|s| RemoteDisplayInfo {
            id: s.display_info.id,
            width: s.display_info.width,
            height: s.display_info.height,
            x: s.display_info.x,
            y: s.display_info.y,
            scale: s.display_info.scale_factor,
            primary: s.display_info.is_primary,
        })
        .collect())
}

fn pick_display(display_id: Option<u32>) -> Result<screenshots::Screen, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    let chosen = match display_id {
        Some(id) => screens
            .iter()
            .find(|s| s.display_info.id == id)
            .cloned()
            .ok_or_else(|| format!("未找到显示器 id={id}"))?,
        None => screens
            .iter()
            .find(|s| s.display_info.is_primary)
            .cloned()
            .or_else(|| screens.first().cloned())
            .ok_or_else(|| "没有可用的显示器".to_string())?,
    };
    Ok(chosen)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFrame {
    pub b64: String,
    /// 编码后（可能缩放过）的宽高 —— 控制端按这个比例换算坐标
    pub width: u32,
    pub height: u32,
    pub display_id: u32,
    pub ts: i64,
}

/// 抓屏。为什么不用 `screen.capture()`：screenshots 0.8 的 capture_screen() 把
/// display_info.width 再乘了一次 scale_factor（2560 物理宽的 150% 屏 → 抓 3840 宽），
/// 结果整体被二次放大、糊且字节虚增 2.25 倍。Windows 走它专门给的这个入口：
/// 直接按 (0,0,物理宽,物理高) 抓原始像素，不乘 scale（实测与 PowerShell
/// CopyFromScreen 2560×1440 一致）。非 Windows 的 capture() 语义正确，保持原样。
fn grab_screen(screen: &screenshots::Screen) -> Result<screenshots::image::RgbaImage, String> {
    #[cfg(target_os = "windows")]
    {
        screen
            .capture_area_ignore_area_check(
                0,
                0,
                screen.display_info.width,
                screen.display_info.height,
            )
            .map_err(|e| format!("截屏失败: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        screen.capture().map_err(|e| format!("截屏失败: {e}"))
    }
}

/// 抓一帧并编码成 JPEG/base64。`max_width == 0` 表示不缩放。
pub fn capture_frame(display_id: Option<u32>, quality: u8, max_width: u32) -> Result<RemoteFrame, String> {
    let screen = pick_display(display_id)?;
    // screenshots 0.8 自带 image 0.24 类型；这里只要原始 RGBA 字节，
    // 不把它的图像类型带出模块（本仓 image 是 0.25，两套类型不能混）。
    let img = grab_screen(&screen)?;
    let (w, h) = (img.width(), img.height());
    let raw = img.into_raw();
    let frame = cap_img::encode_frame_jpeg(&raw, w, h, quality, max_width)?;
    Ok(RemoteFrame {
        b64: frame.base64,
        width: frame.width,
        height: frame.height,
        display_id: screen.display_info.id,
        ts: chrono::Utc::now().timestamp_millis(),
    })
}

/// 控制端发来的输入事件。坐标是**显示器内 0~1 的比例**，
/// 由宿主按自己的显示器坐标换算 —— 中继/缩放/画质都不会影响定位。
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[allow(dead_code)] // 部分字段（key / wheel 的坐标）只用于反序列化兼容协议，Rust 侧不读
pub enum RemoteInput {
    MouseMove {
        x: f64,
        y: f64,
        #[serde(default)]
        display_id: Option<u32>,
    },
    MouseButton {
        button: String,
        down: bool,
        x: f64,
        y: f64,
        #[serde(default)]
        display_id: Option<u32>,
    },
    Wheel {
        delta_x: f64,
        delta_y: f64,
        x: f64,
        y: f64,
        #[serde(default)]
        display_id: Option<u32>,
    },
    /// `code` 是 KeyboardEvent.code（物理键位，如 KeyA / ArrowUp / ControlLeft）
    Key {
        code: String,
        key: String,
        down: bool,
    },
    /// 一次性输入一段文字（剪贴板粘贴），走 Unicode 注入
    Text {
        text: String,
    },
}

/// 比例 → 屏幕坐标（含显示器原点）。纯函数，供单测与两套注入实现复用。
pub fn ratio_to_point(d: &RemoteDisplayInfo, x: f64, y: f64) -> (i32, i32) {
    let cx = x.clamp(0.0, 1.0);
    let cy = y.clamp(0.0, 1.0);
    let px = d.x + (cx * d.width as f64).round() as i32;
    let py = d.y + (cy * d.height as f64).round() as i32;
    (px, py)
}

fn display_for_input(display_id: Option<u32>) -> Result<RemoteDisplayInfo, String> {
    let list = displays()?;
    match display_id {
        Some(id) => list
            .into_iter()
            .find(|d| d.id == id)
            .ok_or_else(|| format!("未找到显示器 id={id}")),
        None => Ok(list
            .iter()
            .find(|d| d.primary)
            .cloned()
            .unwrap_or_else(|| list[0].clone())),
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use super::{display_for_input, ratio_to_point, RemoteInput};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, KEYBD_EVENT_FLAGS, MOUSEINPUT,
        MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
        MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL,
        MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;

    /// KeyboardEvent.code → (虚拟键码, 是否扩展键)。
    /// 物理键位映射（与浏览器 code 对齐），不依赖受控端的键盘布局翻译。
    pub(super) fn vk_for_code(code: &str) -> Option<(VIRTUAL_KEY, bool)> {
        let vk: (VIRTUAL_KEY, bool) = match code {
            "Enter" => (0x0D, false),
            "Tab" => (0x09, false),
            "Escape" => (0x1B, false),
            "Space" => (0x20, false),
            "Backspace" => (0x08, false),
            "Delete" => (0x2E, true),
            "Insert" => (0x2D, true),
            "Home" => (0x24, true),
            "End" => (0x23, true),
            "PageUp" => (0x21, true),
            "PageDown" => (0x22, true),
            "ArrowLeft" => (0x25, true),
            "ArrowUp" => (0x26, true),
            "ArrowRight" => (0x27, true),
            "ArrowDown" => (0x28, true),
            "ShiftLeft" => (0xA0, false),
            "ShiftRight" => (0xA1, false),
            "ControlLeft" => (0xA2, false),
            "ControlRight" => (0xA3, true),
            "AltLeft" => (0xA4, false),
            "AltRight" => (0xA5, true),
            "MetaLeft" => (0x5B, true),
            "MetaRight" => (0x5C, true),
            "CapsLock" => (0x14, false),
            "Minus" => (0xBD, false),
            "Equal" => (0xBB, false),
            "BracketLeft" => (0xDB, false),
            "BracketRight" => (0xDD, false),
            "Backslash" => (0xDC, false),
            "Semicolon" => (0xBA, false),
            "Quote" => (0xDE, false),
            "Backquote" => (0xC0, false),
            "Comma" => (0xBC, false),
            "Period" => (0xBE, false),
            "Slash" => (0xBF, false),
            "NumpadEnter" => (0x0D, true),
            "NumpadAdd" => (0x6B, false),
            "NumpadSubtract" => (0x6D, false),
            "NumpadMultiply" => (0x6A, false),
            "NumpadDivide" => (0x6F, true),
            "NumpadDecimal" => (0x6E, false),
            "PrintScreen" => (0x2C, true),
            c if c.starts_with("Key") && c.len() == 4 => (vk_letter(&c[3..])?, false),
            c if c.starts_with("Digit") && c.len() == 6 => (vk_digit(&c[5..])?, false),
            c if c.starts_with("Numpad") && c.len() == 7 => (vk_numpad(&c[6..])?, false),
            c if c.starts_with('F') && c[1..].chars().all(|ch| ch.is_ascii_digit()) => {
                let n: u32 = c[1..].parse().ok()?;
                if (1..=12).contains(&n) {
                    (0x70 + n as u16 - 1, false)
                } else {
                    return None;
                }
            }
            _ => return None,
        };
        Some(vk)
    }

    fn vk_letter(s: &str) -> Option<VIRTUAL_KEY> {
        let b = s.as_bytes()[0].to_ascii_uppercase();
        b.is_ascii_uppercase().then_some(0x41 + (b - b'A') as u16)
    }
    fn vk_digit(s: &str) -> Option<VIRTUAL_KEY> {
        let b = s.as_bytes()[0];
        b.is_ascii_digit().then_some(0x30 + (b - b'0') as u16)
    }
    fn vk_numpad(s: &str) -> Option<VIRTUAL_KEY> {
        let b = s.as_bytes()[0];
        b.is_ascii_digit().then_some(0x60 + (b - b'0') as u16)
    }

    fn key_input(vk: VIRTUAL_KEY, extended: bool, up: bool) -> INPUT {
        let mut flags: KEYBD_EVENT_FLAGS = 0;
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        let scan = unsafe {
            windows_sys::Win32::UI::Input::KeyboardAndMouse::MapVirtualKeyW(
                vk as u32,
                0, // MAPVK_VK_TO_VSC
            ) as u16
        };
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn mouse_input(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn send(inputs: &[INPUT]) -> Result<(), String> {
        if inputs.is_empty() {
            return Ok(());
        }
        let n = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if n as usize != inputs.len() {
            return Err("SendInput 注入失败（可能被系统权限拦截）".into());
        }
        Ok(())
    }

    fn unicode_text(text: &str) -> Vec<INPUT> {
        let mut out = Vec::new();
        for unit in text.encode_utf16() {
            for up in [false, true] {
                let mut flags = KEYEVENTF_UNICODE;
                if up {
                    flags |= KEYEVENTF_KEYUP;
                }
                out.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: 0,
                            wScan: unit,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
        }
        out
    }

    fn move_cursor(x: f64, y: f64, display_id: Option<u32>) -> Result<(), String> {
        let d = display_for_input(display_id)?;
        let (px, py) = ratio_to_point(&d, x, y);
        let ok = unsafe { SetCursorPos(px, py) };
        if ok == 0 {
            return Err(format!("光标移动失败 ({px},{py})"));
        }
        Ok(())
    }

    fn button_flags(button: &str, down: bool) -> Result<MOUSE_EVENT_FLAGS, String> {
        Ok(match (button, down) {
            ("left", true) => MOUSEEVENTF_LEFTDOWN,
            ("left", false) => MOUSEEVENTF_LEFTUP,
            ("right", true) => MOUSEEVENTF_RIGHTDOWN,
            ("right", false) => MOUSEEVENTF_RIGHTUP,
            ("middle", true) => MOUSEEVENTF_MIDDLEDOWN,
            ("middle", false) => MOUSEEVENTF_MIDDLEUP,
            _ => return Err(format!("未知鼠标键: {button}")),
        })
    }

    pub fn apply(event: RemoteInput) -> Result<(), String> {
        match event {
            RemoteInput::MouseMove { x, y, display_id } => move_cursor(x, y, display_id),
            RemoteInput::MouseButton {
                button,
                down,
                x,
                y,
                display_id,
            } => {
                move_cursor(x, y, display_id)?;
                send(&[mouse_input(button_flags(&button, down)?, 0, 0, 0)])
            }
            RemoteInput::Wheel {
                delta_x,
                delta_y,
                ..
            } => {
                let mut batch = Vec::new();
                if delta_y != 0.0 {
                    batch.push(mouse_input(
                        MOUSEEVENTF_WHEEL,
                        0,
                        0,
                        (-delta_y.round() as i64).clamp(i32::MIN as i64, i32::MAX as i64) as u32,
                    ));
                }
                if delta_x != 0.0 {
                    batch.push(mouse_input(
                        MOUSEEVENTF_HWHEEL,
                        0,
                        0,
                        (delta_x.round() as i64).clamp(i32::MIN as i64, i32::MAX as i64) as u32,
                    ));
                }
                send(&batch)
            }
            RemoteInput::Key { code, down, .. } => {
                let (vk, ext) = vk_for_code(&code).ok_or_else(|| format!("未知键: {code}"))?;
                send(&[key_input(vk, ext, !down)])
            }
            RemoteInput::Text { text } => send(&unicode_text(&text)),
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::{display_for_input, ratio_to_point, RemoteInput};
    use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};

    fn enigo() -> Result<Enigo, String> {
        // Enigo 在 macOS 上不是 Send，每次现造（旧 remote 仓同款处理）
        Enigo::new(&Settings::default()).map_err(|e| e.to_string())
    }

    fn char_for_code(code: &str) -> Option<char> {
        let ch = match code {
            c if c.starts_with("Key") && c.len() == 4 => c.as_bytes()[3] as char,
            c if c.starts_with("Digit") && c.len() == 6 => c.as_bytes()[5] as char,
            "Minus" => '-',
            "Equal" => '=',
            "BracketLeft" => '[',
            "BracketRight" => ']',
            "Backslash" => '\\',
            "Semicolon" => ';',
            "Quote" => '\'',
            "Backquote" => '`',
            "Comma" => ',',
            "Period" => '.',
            "Slash" => '/',
            _ => return None,
        };
        Some(ch)
    }

    fn named_key(code: &str) -> Option<Key> {
        Some(match code {
            "Enter" | "NumpadEnter" => Key::Return,
            "Tab" => Key::Tab,
            "Escape" => Key::Escape,
            "Space" => Key::Space,
            "Backspace" => Key::Backspace,
            "Delete" => Key::Delete,
            "Insert" => Key::Other(0x2D) as Key,
            "Home" => Key::Home,
            "End" => Key::End,
            "PageUp" => Key::PageUp,
            "PageDown" => Key::PageDown,
            "ArrowUp" => Key::UpArrow,
            "ArrowDown" => Key::DownArrow,
            "ArrowLeft" => Key::LeftArrow,
            "ArrowRight" => Key::RightArrow,
            "ShiftLeft" | "ShiftRight" => Key::Shift,
            "ControlLeft" | "ControlRight" => Key::Control,
            "AltLeft" | "AltRight" => Key::Alt,
            "MetaLeft" | "MetaRight" => Key::Meta,
            "CapsLock" => Key::CapsLock,
            c if c.starts_with('F') => {
                let n: u32 = c[1..].parse().ok()?;
                match n {
                    1 => Key::F1,
                    2 => Key::F2,
                    3 => Key::F3,
                    4 => Key::F4,
                    5 => Key::F5,
                    6 => Key::F6,
                    7 => Key::F7,
                    8 => Key::F8,
                    9 => Key::F9,
                    10 => Key::F10,
                    11 => Key::F11,
                    12 => Key::F12,
                    _ => return None,
                }
            }
            _ => return None,
        })
    }

    pub fn apply(event: RemoteInput) -> Result<(), String> {
        let mut eg = enigo()?;
        match event {
            RemoteInput::MouseMove { x, y, display_id } => {
                let d = display_for_input(display_id)?;
                let (px, py) = ratio_to_point(&d, x, y);
                eg.move_mouse(px, py, Coordinate::Abs).map_err(|e| e.to_string())?;
            }
            RemoteInput::MouseButton {
                button,
                down,
                x,
                y,
                display_id,
            } => {
                let d = display_for_input(display_id)?;
                let (px, py) = ratio_to_point(&d, x, y);
                eg.move_mouse(px, py, Coordinate::Abs).map_err(|e| e.to_string())?;
                let b = match button.as_str() {
                    "left" => Button::Left,
                    "right" => Button::Right,
                    "middle" => Button::Middle,
                    other => return Err(format!("未知鼠标键: {other}")),
                };
                eg.button(b, if down { Direction::Press } else { Direction::Release })
                    .map_err(|e| e.to_string())?;
            }
            RemoteInput::Wheel { delta_x, delta_y, .. } => {
                if delta_y != 0.0 {
                    eg.scroll(-delta_y.round() as i32, Axis::Vertical)
                        .map_err(|e| e.to_string())?;
                }
                if delta_x != 0.0 {
                    eg.scroll(delta_x.round() as i32, Axis::Horizontal)
                        .map_err(|e| e.to_string())?;
                }
            }
            RemoteInput::Key { code, down, .. } => {
                let key = named_key(&code)
                    .or_else(|| char_for_code(&code).map(Key::Unicode))
                    .ok_or_else(|| format!("未知键: {code}"))?;
                eg.key(key, if down { Direction::Press } else { Direction::Release })
                    .map_err(|e| e.to_string())?;
            }
            RemoteInput::Text { text } => {
                eg.text(&text).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
}

/// 注入一个输入事件。失败串会原样给到前端提示（权限/坐标/未知键）。
pub fn apply_input(event: RemoteInput) -> Result<(), String> {
    imp::apply(event)
}

// ---------- 文件传输原语（被控端与控制端共用：浏览 / 读块 / 写块 / 建目录） ----------

/// 单次读取上限（与前端 FS_CHUNK_BYTES=128KB 配套；这里放宽到 512KB 仅作硬上限）
pub const FS_CHUNK_MAX: u32 = 512 * 1024;
const FS_LIST_LIMIT: usize = 4000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsRoot {
    pub path: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsListing {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<RemoteFsEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsStat {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub modified_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsChunk {
    pub data: String,
    pub offset: u64,
    pub size: u64,
    /// 本块实际字节数（base64 解码后的长度，前端据此推进偏移）
    pub bytes: usize,
    pub eof: bool,
}

fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
}

fn modified_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 文件传输路径校验：必须是绝对路径、不含 `..` 段。
/// 不套 path_guard 的系统目录黑名单 —— 远程文件管理的用途就是管理整台机器，
/// 越权风险由被控端的「允许文件传输」权限开关兜底。
fn validate_fs_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("路径为空".into());
    }
    let p = std::path::PathBuf::from(s);
    if !p.is_absolute() {
        return Err("只支持绝对路径".into());
    }
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("路径不允许包含 ..".into());
    }
    Ok(p)
}

pub fn fs_roots() -> Vec<RemoteFsRoot> {
    let mut out = Vec::new();
    if let Some(home) = home_dir() {
        out.push(RemoteFsRoot {
            path: home.to_string_lossy().to_string(),
            label: "主目录".into(),
        });
    }
    #[cfg(target_os = "windows")]
    {
        for c in b'A'..=b'Z' {
            let root = format!("{}:\\", c as char);
            if std::fs::metadata(&root).map(|m| m.is_dir()).unwrap_or(false) {
                out.push(RemoteFsRoot {
                    path: root,
                    label: format!("{}:", c as char),
                });
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        out.push(RemoteFsRoot {
            path: "/".into(),
            label: "根目录".into(),
        });
    }
    out
}

pub fn fs_list(raw_path: &str) -> Result<RemoteFsListing, String> {
    let path = validate_fs_path(raw_path)?;
    let meta = std::fs::metadata(&path).map_err(|e| format!("读取目录失败: {e}"))?;
    if !meta.is_dir() {
        return Err("路径不是目录".into());
    }
    let mut entries = Vec::new();
    let rd = std::fs::read_dir(&path).map_err(|e| format!("读取目录失败: {e}"))?;
    for item in rd.flatten() {
        if entries.len() >= FS_LIST_LIMIT {
            break;
        }
        let name = item.file_name().to_string_lossy().to_string();
        let Ok(m) = item.metadata() else { continue };
        let is_dir = m.is_dir();
        entries.push(RemoteFsEntry {
            name,
            path: item.path().to_string_lossy().to_string(),
            is_dir,
            size: if is_dir { 0 } else { m.len() },
            modified_ms: modified_ms(&m),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(RemoteFsListing {
        path: path.to_string_lossy().to_string(),
        parent: path.parent().map(|p| p.to_string_lossy().to_string()),
        entries,
    })
}

pub fn fs_stat(raw_path: &str) -> Result<RemoteFsStat, String> {
    let path = validate_fs_path(raw_path)?;
    let m = std::fs::metadata(&path).map_err(|e| format!("读取文件信息失败: {e}"))?;
    let is_dir = m.is_dir();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string());
    Ok(RemoteFsStat {
        path: path.to_string_lossy().to_string(),
        name,
        size: if is_dir { 0 } else { m.len() },
        is_dir,
        modified_ms: modified_ms(&m),
    })
}

pub fn fs_read_chunk(raw_path: &str, offset: u64, max_bytes: u32) -> Result<RemoteFsChunk, String> {
    let path = validate_fs_path(raw_path)?;
    let mut f = std::fs::File::open(&path).map_err(|e| format!("打开文件失败: {e}"))?;
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    if offset > size {
        return Err("读取偏移超出文件大小".into());
    }
    f.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位失败: {e}"))?;
    let want = if max_bytes == 0 {
        128 * 1024
    } else {
        max_bytes.min(FS_CHUNK_MAX)
    } as usize;
    let mut buf = vec![0u8; want];
    let mut read_total = 0usize;
    while read_total < want {
        let n = f
            .read(&mut buf[read_total..])
            .map_err(|e| format!("读取失败: {e}"))?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(RemoteFsChunk {
        data: base64::engine::general_purpose::STANDARD.encode(&buf),
        offset,
        size,
        bytes: read_total,
        eof: offset + read_total as u64 >= size,
    })
}

pub fn fs_write_chunk(raw_path: &str, offset: u64, data_b64: &str) -> Result<u64, String> {
    let path = validate_fs_path(raw_path)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("数据不是合法 base64: {e}"))?;
    if let Ok(m) = std::fs::metadata(&path) {
        if m.is_dir() {
            return Err("目标路径是目录".into());
        }
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true);
    if offset == 0 {
        opts.create(true).truncate(true);
    } else {
        opts.create(false);
    }
    let mut f = opts.open(&path).map_err(|e| format!("打开文件失败: {e}"))?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位失败: {e}"))?;
    f.write_all(&bytes).map_err(|e| format!("写入失败: {e}"))?;
    f.flush().map_err(|e| format!("刷新失败: {e}"))?;
    Ok(offset + bytes.len() as u64)
}

pub fn fs_mkdir(raw_path: &str) -> Result<(), String> {
    let path = validate_fs_path(raw_path)?;
    if let Ok(m) = std::fs::metadata(&path) {
        return if m.is_dir() {
            Ok(())
        } else {
            Err("已存在同名文件".into())
        };
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("创建目录失败: {e}"))
}

// ---------- 开机自启（无人值守）：Windows 走 HKCU Run，macOS 走 LaunchAgent，Linux 走 XDG autostart ----------

#[cfg(target_os = "windows")]
const AUTOSTART_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const AUTOSTART_REG_NAME: &str = "ZBizToolRemote";

#[cfg(target_os = "windows")]
fn autostart_enabled_impl() -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("reg")
        .args(["query", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_NAME])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    matches!(out, Ok(o) if o.status.success())
}

#[cfg(target_os = "windows")]
fn autostart_set_impl(enabled: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
        let value = format!("\"{}\"", exe.display());
        let out = std::process::Command::new("reg")
            .args([
                "add",
                AUTOSTART_REG_KEY,
                "/v",
                AUTOSTART_REG_NAME,
                "/t",
                "REG_SZ",
                "/d",
                &value,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("写入开机自启失败: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "写入开机自启失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
    } else {
        // 项不存在时 reg delete 返回非 0，视为已关闭
        let _ = std::process::Command::new("reg")
            .args(["delete", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_NAME, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn autostart_file() -> Result<std::path::PathBuf, String> {
    home_dir()
        .map(|h| h.join("Library").join("LaunchAgents").join("top.zopc.zbt-remote.plist"))
        .ok_or_else(|| "找不到用户主目录".to_string())
}

#[cfg(target_os = "macos")]
fn autostart_content(exe: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>top.zopc.zbt-remote</string>\n  <key>ProgramArguments</key><array><string>{exe}</string></array>\n  <key>RunAtLoad</key><true/>\n</dict>\n</plist>\n"
    )
}

#[cfg(target_os = "macos")]
fn autostart_enabled_impl() -> bool {
    autostart_file().map(|p| p.exists()).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn autostart_set_impl(enabled: bool) -> Result<(), String> {
    let file = autostart_file()?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        }
        std::fs::write(&file, autostart_content(&exe.to_string_lossy()))
            .map_err(|e| format!("写入开机自启失败: {e}"))?;
    } else if file.exists() {
        std::fs::remove_file(&file).map_err(|e| format!("关闭开机自启失败: {e}"))?;
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_file() -> Result<std::path::PathBuf, String> {
    home_dir()
        .map(|h| h.join(".config").join("autostart").join("zbt-remote.desktop"))
        .ok_or_else(|| "找不到用户主目录".to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_content(exe: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=ZBT Remote Control\nExec=\"{exe}\"\nX-GNOME-Autostart-enabled=true\n"
    )
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_enabled_impl() -> bool {
    autostart_file().map(|p| p.exists()).unwrap_or(false)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_set_impl(enabled: bool) -> Result<(), String> {
    let file = autostart_file()?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        }
        std::fs::write(&file, autostart_content(&exe.to_string_lossy()))
            .map_err(|e| format!("写入开机自启失败: {e}"))?;
    } else if file.exists() {
        std::fs::remove_file(&file).map_err(|e| format!("关闭开机自启失败: {e}"))?;
    }
    Ok(())
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn remote_display_list() -> Result<Vec<RemoteDisplayInfo>, String> {
    displays()
}

#[tauri::command]
pub fn remote_capture_frame(
    display_id: Option<u32>,
    quality: u8,
    max_width: u32,
) -> Result<RemoteFrame, String> {
    capture_frame(display_id, quality, max_width)
}

#[tauri::command]
pub fn remote_input(event: RemoteInput) -> Result<(), String> {
    apply_input(event)
}

/// 读取本机剪贴板文本（被控端「复制远端剪贴板」用）
#[tauri::command]
pub fn remote_clipboard_get() -> Result<String, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败: {e}"))?;
    cb.get_text().map_err(|e| format!("读取剪贴板失败: {e}"))
}

/// 写入本机剪贴板（控制端把远端剪贴板内容放回本地）
#[tauri::command]
pub fn remote_clipboard_set(text: String) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败: {e}"))?;
    cb.set_text(text).map_err(|e| format!("写入剪贴板失败: {e}"))
}

// ---------- 远程文件传输命令（被控端与控制端共用同一组原语） ----------

#[tauri::command]
pub fn remote_fs_roots() -> Vec<RemoteFsRoot> {
    fs_roots()
}

#[tauri::command]
pub fn remote_fs_list(path: String) -> Result<RemoteFsListing, String> {
    fs_list(&path)
}

#[tauri::command]
pub fn remote_fs_stat(path: String) -> Result<RemoteFsStat, String> {
    fs_stat(&path)
}

#[tauri::command]
pub fn remote_fs_read_chunk(path: String, offset: u64, max_bytes: Option<u32>) -> Result<RemoteFsChunk, String> {
    fs_read_chunk(&path, offset, max_bytes.unwrap_or(128 * 1024))
}

#[tauri::command]
pub fn remote_fs_write_chunk(path: String, offset: u64, data: String) -> Result<u64, String> {
    fs_write_chunk(&path, offset, &data)
}

#[tauri::command]
pub fn remote_fs_mkdir(path: String) -> Result<(), String> {
    fs_mkdir(&path)
}

// ---------- 开机自启（无人值守） ----------

#[tauri::command]
pub fn remote_autostart_get() -> bool {
    autostart_enabled_impl()
}

#[tauri::command]
pub fn remote_autostart_set(enabled: bool) -> Result<(), String> {
    autostart_set_impl(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_display() -> RemoteDisplayInfo {
        RemoteDisplayInfo {
            id: 1,
            width: 1920,
            height: 1080,
            x: 0,
            y: 0,
            scale: 1.0,
            primary: true,
        }
    }

    #[test]
    fn ratio_to_point_maps_corners_and_clamps() {
        let d = sample_display();
        assert_eq!(ratio_to_point(&d, 0.0, 0.0), (0, 0));
        assert_eq!(ratio_to_point(&d, 1.0, 1.0), (1920, 1080));
        assert_eq!(ratio_to_point(&d, 0.5, 0.5), (960, 540));
        // 越界的比例必须被夹住，不能把光标甩到别的显示器
        assert_eq!(ratio_to_point(&d, -0.2, 1.8), (0, 1080));

        let d2 = RemoteDisplayInfo { x: -1920, y: 0, width: 1920, height: 1080, ..d };
        assert_eq!(ratio_to_point(&d2, 0.25, 0.5), (-1440, 540));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn vk_map_covers_letters_digits_named_and_extended() {
        use super::imp::vk_for_code;
        assert_eq!(vk_for_code("KeyA").unwrap(), (0x41, false));
        assert_eq!(vk_for_code("KeyZ").unwrap(), (0x5A, false));
        assert_eq!(vk_for_code("Digit0").unwrap(), (0x30, false));
        assert_eq!(vk_for_code("Digit9").unwrap(), (0x39, false));
        assert_eq!(vk_for_code("F12").unwrap(), (0x7B, false));
        assert_eq!(vk_for_code("ArrowUp").unwrap(), (0x26, true));
        assert_eq!(vk_for_code("Delete").unwrap(), (0x2E, true));
        assert_eq!(vk_for_code("Enter").unwrap(), (0x0D, false));
        assert_eq!(vk_for_code("NumpadEnter").unwrap(), (0x0D, true));
        assert!(vk_for_code("NoSuchKey").is_none());
        assert!(vk_for_code("F13").is_none());
    }

    use base64::Engine as _;

    fn temp_fs_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "zbt-remote-fs-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn b64(text: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    #[test]
    fn fs_path_validation_rejects_relative_and_parent() {
        assert!(validate_fs_path("").is_err());
        assert!(validate_fs_path("relative/path").is_err());
        assert!(validate_fs_path("../escape").is_err());
        let abs = temp_fs_dir("v");
        assert!(validate_fs_path(&abs.to_string_lossy()).is_ok());
        let with_parent = abs.join("..").join("x");
        assert!(validate_fs_path(&with_parent.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&abs);
    }

    #[test]
    fn fs_write_read_chunk_roundtrip_and_eof() {
        let dir = temp_fs_dir("rw");
        let file = dir.join("hello.txt");
        let path = file.to_string_lossy().to_string();

        // 写第一段（offset 0 创建/截断），再按偏移续写
        assert_eq!(fs_write_chunk(&path, 0, &b64(b"hello")).unwrap(), 5);
        assert_eq!(fs_write_chunk(&path, 5, &b64(b" world")).unwrap(), 11);

        // 整文件读：eof=true、bytes 准确
        let whole = fs_read_chunk(&path, 0, 1024).unwrap();
        assert_eq!(whole.size, 11);
        assert_eq!(whole.bytes, 11);
        assert!(whole.eof);
        let decoded = base64::engine::general_purpose::STANDARD.decode(&whole.data).unwrap();
        assert_eq!(decoded, b"hello world");

        // 分块读：每次 4 字节，偏移推进到 eof
        let c1 = fs_read_chunk(&path, 0, 4).unwrap();
        assert_eq!((c1.offset, c1.bytes, c1.eof), (0, 4, false));
        let c2 = fs_read_chunk(&path, 4, 4).unwrap();
        assert_eq!((c2.offset, c2.bytes, c2.eof), (4, 4, false));
        let c3 = fs_read_chunk(&path, 8, 4).unwrap();
        assert_eq!((c3.offset, c3.bytes, c3.eof), (8, 3, true));

        // 偏移越界要报错
        assert!(fs_read_chunk(&path, 99, 4).is_err());

        // 写入偏移 0 再次调用应截断旧内容
        assert_eq!(fs_write_chunk(&path, 0, &b64(b"new")).unwrap(), 3);
        assert_eq!(fs_stat(&path).unwrap().size, 3);

        // 空文件：0 字节也要立刻 eof（否则前端会陷入空转）
        let empty = dir.join("empty.bin");
        let epath = empty.to_string_lossy().to_string();
        assert_eq!(fs_write_chunk(&epath, 0, "").unwrap(), 0);
        let ec = fs_read_chunk(&epath, 0, 16).unwrap();
        assert_eq!(ec.bytes, 0);
        assert!(ec.eof);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_list_and_mkdir_work() {
        let dir = temp_fs_dir("ls");
        let root = dir.to_string_lossy().to_string();
        assert!(fs_mkdir(&root).is_ok()); // 已存在目录幂等
        let sub = dir.join("sub");
        fs_mkdir(&sub.to_string_lossy()).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, b"abc").unwrap();

        let listing = fs_list(&root).unwrap();
        // 目录排前面、文件排后面
        assert_eq!(listing.entries.len(), 2);
        assert!(listing.entries[0].is_dir);
        assert_eq!(listing.entries[0].name, "sub");
        assert!(!listing.entries[1].is_dir);
        assert_eq!(listing.entries[1].size, 3);
        assert_eq!(listing.parent.as_deref(), dir.parent().map(|p| p.to_string_lossy()).as_deref());

        // 对文件调用 list 应报错
        assert!(fs_list(&file.to_string_lossy()).is_err());
        // 往已存在同名文件上建目录应报错
        assert!(fs_mkdir(&file.to_string_lossy()).is_err());
        // 写块目标为目录应报错
        assert!(fs_write_chunk(&sub.to_string_lossy(), 0, &b64(b"x")).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 枚举真实显示器并打印 —— 依赖机器环境，默认 ignore。
    /// 用于人工核对 `width/scale` 的单位语义（Windows 应为物理像素）。
    #[test]
    #[ignore]
    fn dumps_real_displays() {
        for d in displays().expect("枚举失败") {
            println!(
                "display id={} {}x{} @({}, {}) scale={} primary={}",
                d.id, d.width, d.height, d.x, d.y, d.scale, d.primary
            );
        }
        if let Ok(frame) = capture_frame(None, 80, 0) {
            use base64::Engine as _;
            let raw = base64::engine::general_purpose::STANDARD
                .decode(&frame.b64)
                .expect("base64");
            let out = std::env::var("ZBT_CAP_PROBE_OUT").unwrap_or_default();
            if !out.is_empty() {
                let _ = std::fs::write(&out, &raw);
            }
            println!(
                "frame {}x{} display={} bytes={} saved={:?}",
                frame.width,
                frame.height,
                frame.display_id,
                raw.len(),
                out
            );
        }
    }
}
