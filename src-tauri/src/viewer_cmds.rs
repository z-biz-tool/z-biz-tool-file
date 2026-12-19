//! 看图器的桌面集成命令：设为桌面壁纸 / 打印图片。
//!
//! 两件事都是「调 Windows 的既有机制」而不是自己实现：
//! - 壁纸：`SystemParametersInfoW(SPI_SETDESKWALLPAPER)` + 注册表
//!   `Control Panel\Desktop\WallpaperStyle`（填充/适应/居中/平铺的官方通道）。
//!   只改注册表不调 SPI 是常见错法：桌面要等注销才刷新。
//! - 打印：`ShellExecuteExW` 的 `print` 动词 —— 让系统默认关联程序自己弹
//!   打印对话框（与 360 看图/时光看图的「打印图片」同一条路）。
//!
//! 安全：路径先过 [`crate::path_guard`]，与其它命令同一条闸门。
//! 非 Windows 平台两个命令都返回明确错误，前端按钮照常可点。

use crate::path_guard;

#[tauri::command]
pub async fn set_desktop_wallpaper(path: String, style: Option<String>) -> Result<(), String> {
    path_guard::readable(&path)?;
    tauri::async_runtime::spawn_blocking(move || set_wallpaper_impl(&path, style.as_deref()))
        .await
        .map_err(|e| format!("设置壁纸任务中断: {}", e))?
}

#[tauri::command]
pub async fn print_image(path: String) -> Result<(), String> {
    path_guard::readable(&path)?;
    tauri::async_runtime::spawn_blocking(move || print_impl(&path))
        .await
        .map_err(|e| format!("打印任务中断: {}", e))?
}

#[cfg(windows)]
fn set_wallpaper_impl(path: &str, style: Option<&str>) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPIF_SENDWININICHANGE, SPIF_UPDATEINIFILE, SPI_SETDESKWALLPAPER,
    };

    // 样式 → 注册表 (WallpaperStyle, TileWallpaper) 对，微软文档的官方映射
    let (wallpaper_style, tile) = match style.unwrap_or("fill") {
        "fill" => ("10", "0"),
        "fit" => ("6", "0"),
        "stretch" => ("2", "0"),
        "center" => ("0", "0"),
        "tile" => ("0", "1"),
        other => return Err(format!("未知壁纸样式: {}（可选 fill/fit/stretch/center/tile）", other)),
    };

    fn to_wide(v: &str) -> Vec<u16> {
        v.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        let subkey = to_wide("Control Panel\\Desktop");
        let opened = RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_SET_VALUE, &mut hkey);
        if opened != 0 {
            return Err(format!("打开注册表失败（错误码 {}）", opened));
        }
        let style_w = to_wide(wallpaper_style);
        let tile_w = to_wide(tile);
        let set1 = RegSetValueExW(
            hkey,
            to_wide("WallpaperStyle").as_ptr(),
            0,
            REG_SZ,
            style_w.as_ptr().cast(),
            (style_w.len() * 2) as u32,
        );
        let set2 = RegSetValueExW(
            hkey,
            to_wide("TileWallpaper").as_ptr(),
            0,
            REG_SZ,
            tile_w.as_ptr().cast(),
            (tile_w.len() * 2) as u32,
        );
        RegCloseKey(hkey);
        if set1 != 0 || set2 != 0 {
            return Err(format!("写入壁纸样式失败（错误码 {}/{}）", set1, set2));
        }

        let mut wide = to_wide(path);
        let ok = SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            wide.as_mut_ptr().cast(),
            SPIF_UPDATEINIFILE | SPIF_SENDWININICHANGE,
        );
        if ok == 0 {
            return Err("设置壁纸失败（SystemParametersInfoW 返回 0）".to_string());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn set_wallpaper_impl(_path: &str, _style: Option<&str>) -> Result<(), String> {
    Err("当前平台不支持设置桌面壁纸（仅 Windows）".to_string())
}

#[cfg(windows)]
fn print_impl(path: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SHELLEXECUTEINFOW, SEE_MASK_FLAG_DDEWAIT};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn to_wide(v: &str) -> Vec<u16> {
        v.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let verb = to_wide("print");
    let file = to_wide(path);
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    // DDEWAIT：图片关联（照片查看器）走 DDE 协议打印，不等 DDE 会立刻返回假失败
    info.fMask = SEE_MASK_FLAG_DDEWAIT;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.nShow = SW_SHOWNORMAL;

    let ok = unsafe { ShellExecuteExW(&mut info) };
    if ok == 0 {
        return Err(format!(
            "没有程序能打印这张图（可能是关联程序缺失）：{}",
            path
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn print_impl(_path: &str) -> Result<(), String> {
    Err("当前平台不支持直接打印（仅 Windows）".to_string())
}
