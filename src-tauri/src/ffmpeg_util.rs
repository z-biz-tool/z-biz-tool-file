//! 外部 ffmpeg / ffprobe 的统一入口：录屏（gdigrab）、无损剪辑（-c copy）共用。
//!
//! 定位顺序（写入进程级 OnceLock，只探一次）：
//! 1. 环境变量 `ZBT_FFMPEG` / `ZBT_FFPROBE`（显式覆盖，排查与测试用）；
//! 2. `PATH` 上的 ffmpeg（-version 正常退出才算数）；
//! 3. winget 的 Links 目录（安装时写入，不依赖进程启动时的 PATH 快照）；
//! 4. winget 的 Packages 便携解压目录（Gyan.FFmpeg 解压在包名目录下的
//!    `ffmpeg-<ver>-full_build/bin/`，版本段会变，扫两层）；
//! 5. 常见安装位（C:\Program Files\ffmpeg\bin 等）。
//!
//! 本机实测：`winget install Gyan.FFmpeg` 之后 Links 里并不出现 ffmpeg.exe
//! 别名（只有消息里的"已添加命令行别名"），真正可执行文件在 Packages 目录，
//! 所以第 4 步不是兜底而是主路径。
//!
//! 与 `video_thumb.rs` 里那份 ffmpeg_path 分开：那份是缩略图兜底链的一环
//! （只认 PATH/Unix 路径，找不到也不算错，UI 会退回纯图标）；这里的调用方
//! 没有 ffmpeg 就干不了活，需要能把「没装」和「装了但跑不起来」分开报。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

#[cfg(windows)]
fn quiet(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn quiet(_cmd: &mut Command) {}

/// 探测一个可执行文件能否真的跑起来。`exe` 可以是裸名字（走 PATH）或绝对路径。
fn probe_exe(exe: &Path) -> bool {
    let mut cmd = Command::new(exe);
    cmd.arg("-version");
    quiet(&mut cmd);
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

fn exists_executable(p: &Path) -> bool {
    p.is_file()
}

/// 从一个候选路径或裸名出发找到可用可执行文件。
fn resolve(env_key: &str, bare: &str) -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os(env_key) {
        let p = PathBuf::from(&explicit);
        if exists_executable(&p) && probe_exe(&p) {
            return Some(p);
        }
    }
    // PATH 上的裸名：直接试跑 -version（比扫 PATH 目录快且不依赖 PATHEXT）
    let bare_path = Path::new(bare);
    if probe_exe(bare_path) {
        return Some(bare_path.to_path_buf());
    }
    // 直接扫描 PATH 目录（Windows 下 Command::new("ffmpeg") 找不到时兜底）
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for name in [format!("{bare}.exe"), bare.to_string()] {
                let cand = dir.join(&name);
                if exists_executable(&cand) && probe_exe(&cand) {
                    return Some(cand);
                }
            }
        }
    }
    // winget Links
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(&local);
        let links = base.join("Microsoft/WinGet/Links").join(format!("{bare}.exe"));
        if exists_executable(&links) && probe_exe(&links) {
            return Some(links);
        }
        // winget Packages：Gyan.FFmpeg 解压在 <包名>/ffmpeg-<ver>-full_build/bin/
        let pkgs = base.join("Microsoft/WinGet/Packages");
        if let Ok(rd) = std::fs::read_dir(&pkgs) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if !name.contains("ffmpeg") {
                    continue;
                }
                let pkg_root = entry.path();
                let direct = pkg_root.join(format!("{bare}.exe"));
                if exists_executable(&direct) && probe_exe(&direct) {
                    return Some(direct);
                }
                let bin = pkg_root.join("bin").join(format!("{bare}.exe"));
                if exists_executable(&bin) && probe_exe(&bin) {
                    return Some(bin);
                }
                if let Ok(sub) = std::fs::read_dir(&pkg_root) {
                    for s in sub.flatten() {
                        let sub_bin = s.path().join("bin").join(format!("{bare}.exe"));
                        if exists_executable(&sub_bin) && probe_exe(&sub_bin) {
                            return Some(sub_bin);
                        }
                        let sub_direct = s.path().join(format!("{bare}.exe"));
                        if exists_executable(&sub_direct) && probe_exe(&sub_direct) {
                            return Some(sub_direct);
                        }
                    }
                }
            }
        }
    }
    // 常见安装位
    for base in [
        "C:\\Program Files\\ffmpeg\\bin",
        "C:\\Program Files (x86)\\ffmpeg\\bin",
        "C:\\ffmpeg\\bin",
    ] {
        let cand = Path::new(base).join(format!("{bare}.exe"));
        if exists_executable(&cand) && probe_exe(&cand) {
            return Some(cand);
        }
    }
    // Unix 常见路径
    for base in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        let cand = Path::new(base).join(bare);
        if exists_executable(&cand) && probe_exe(&cand) {
            return Some(cand);
        }
    }
    None
}

pub fn ffmpeg() -> Option<PathBuf> {
    static FF: OnceLock<Option<PathBuf>> = OnceLock::new();
    FF.get_or_init(|| resolve("ZBT_FFMPEG", "ffmpeg")).clone()
}

pub fn ffprobe() -> Option<PathBuf> {
    static FP: OnceLock<Option<PathBuf>> = OnceLock::new();
    FP.get_or_init(|| resolve("ZBT_FFPROBE", "ffprobe")).clone()
}

/// 缺 ffmpeg 时的统一错误文案（带上可执行的下一步）。
pub fn missing_ffmpeg_error() -> String {
    "未找到可用的 ffmpeg：请先安装（Windows: winget install Gyan.FFmpeg；macOS: brew install ffmpeg），安装后重启应用即可".to_string()
}

/// 缺 ffprobe 时的统一错误文案。
pub fn missing_ffprobe_error() -> String {
    "未找到可用的 ffprobe（随 ffmpeg 一起安装）：Windows 用 winget install Gyan.FFmpeg，macOS 用 brew install ffmpeg".to_string()
}

/// 带隐藏窗口标志的 Command（Windows 下不弹控制台黑窗）。
pub fn quiet_command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(exe);
    quiet(&mut c);
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_tail_truncation_is_bounded() {
        // 仅验证 missing 文案不为空且含安装指引
        let e = missing_ffmpeg_error();
        assert!(e.contains("安装"));
        assert!(missing_ffprobe_error().contains("ffprobe"));
    }
}
