//! 外壳右键菜单参数路由。
//!
//! NSIS 安装钩子在 `HKCU\Software\Classes` 注册资源管理器右键条目：
//! 任意文件「用 z-biz-tool 打开」（裸路径走 viewer_openfile 看图器/关联分派）、
//! 文件夹「用 z-biz-tool 浏览」（`--zbt-browse <dir>` → 主窗口定位）、
//! 文件夹「加入媒体库」（`--zbt-media <dir>` → 媒体库收卡并进入）、
//! 压缩包「z-biz-tool 压缩包」子菜单（`--zbt-extract-here/--zbt-extract-sub`
//! → ArchiveExplorer 打开并自动解压）、文件夹「压缩为 ZIP」（`--zbt-zip`
//! → ArchiveCreateDialog 预填目录）。
//!
//! 本模块收旗标参数：冷启动的 argv 在 setup 里入队；应用已在运行时，
//! single-instance 回调把第二个实例的 argv 转进来。前端挂载后 take，
//! 之后靠事件驱动。与看图器队列互不干扰——那条队列按图片扩展名过滤，
//! 旗标字符串进不去。

use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/// 前端监听的事件名：payload 无意义，只表示"队列里有新的外壳请求了"。
pub const EVENT: &str = "shell-menu-request";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellRequest {
    /// "browse" = 主窗口浏览该目录；"media" = 媒体库收卡并进入；
    /// "extract-here"/"extract-sub" = ArchiveExplorer 自动解压（父目录/同名子目录）；
    /// "compress-zip" = ArchiveCreateDialog 预填压缩源
    pub action: String,
    pub path: String,
}

#[derive(Default)]
pub struct Pending(Mutex<Vec<ShellRequest>>);

impl Pending {
    /// 入队，返回解析出的请求（重复条目只留一份）。
    pub fn add(&self, raw: impl Iterator<Item = String>) -> Vec<ShellRequest> {
        let picked = parse_args(&raw.collect::<Vec<_>>());
        if picked.is_empty() {
            return picked;
        }
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for r in &picked {
            if !q
                .iter()
                .any(|have| have.action == r.action && have.path == r.path)
            {
                q.push(r.clone());
            }
        }
        picked
    }

    /// 取走全部待发：出队即清空，两条触发不会把同一请求处理两遍。
    pub fn take(&self) -> Vec<ShellRequest> {
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        q.drain(..).collect()
    }
}

/// 解析旗标参数对：`--zbt-browse <dir>` / `--zbt-media <dir>` /
/// `--zbt-extract-here <archive>` / `--zbt-extract-sub <archive>` / `--zbt-zip <dir>`。
/// 旗标后面没有路径（用户手敲漏参数）就丢弃旗标，不产出悬空请求。
/// 裸路径若是压缩包扩展名（文件关联/「用 z-biz-tool 打开」带进来）→ open-archive。
fn parse_args(args: &[String]) -> Vec<ShellRequest> {
    let mut out = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let action = match arg.as_str() {
            "--zbt-browse" => "browse",
            "--zbt-media" => "media",
            "--zbt-extract-here" => "extract-here",
            "--zbt-extract-sub" => "extract-sub",
            "--zbt-zip" => "compress-zip",
            _ => {
                // 裸路径：压缩包扩展名 → 打开归档浏览器（浏览，不自动解压）。
                // 图片扩展名不在这里抢——那是 viewer_openfile 队列的活。
                if !arg.starts_with('-') && is_archive_path(arg) {
                    out.push(ShellRequest {
                        action: "open-archive".to_string(),
                        path: arg.trim_matches('"').trim().to_string(),
                    });
                }
                continue;
            }
        };
        let Some(path) = iter.next() else {
            continue;
        };
        let path = path.trim_matches('"').trim().to_string();
        if path.is_empty() {
            continue;
        }
        out.push(ShellRequest {
            action: action.to_string(),
            path,
        });
    }
    out
}

/// 压缩包扩展名判定：与 installer-hooks.nsh 挂右键/关联的扩展名清单一致。
fn is_archive_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".zip", ".7z", ".rar", ".tar", ".tgz", ".gz", ".bz2", ".xz", ".zst", ".cab",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// 冷启动入口：setup 里调用，把命令行旗标收进队列。
pub fn seed_from_args(app: &AppHandle) {
    push(app, std::env::args().skip(1));
}

/// 单实例回调 / 后续启动共用的入队口。
pub fn push(app: &AppHandle, raw: impl Iterator<Item = String>) {
    let state = app.state::<Pending>();
    let picked = state.add(raw);
    if !picked.is_empty() {
        let _ = app.emit(EVENT, ());
    }
}

#[tauri::command]
pub fn shell_take_pending(state: tauri::State<'_, Pending>) -> Vec<ShellRequest> {
    state.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parse_pairs_in_order_and_ignore_others() {
        let parsed = parse_args(&s(&[
            "C:\\some\\picture.png",
            "--zbt-media",
            "D:\\相册",
            "--zbt-browse",
            "E:\\资料",
            "--zbt-extract-here",
            "F:\\备份.zip",
            "--zbt-extract-sub",
            "F:\\照片.tar.gz",
            "--zbt-zip",
            "D:\\项目",
            "--mcp",
        ]));
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[0].action, "media");
        assert_eq!(parsed[0].path, "D:\\相册");
        assert_eq!(parsed[1].action, "browse");
        assert_eq!(parsed[1].path, "E:\\资料");
        assert_eq!(parsed[2].action, "extract-here");
        assert_eq!(parsed[2].path, "F:\\备份.zip");
        assert_eq!(parsed[3].action, "extract-sub");
        assert_eq!(parsed[3].path, "F:\\照片.tar.gz");
        assert_eq!(parsed[4].action, "compress-zip");
        assert_eq!(parsed[4].path, "D:\\项目");
    }

    #[test]
    fn bare_archive_path_routes_to_open_archive() {
        let parsed = parse_args(&s(&["D:\\打包\\资料.7z", "C:\\其他\\相册.rar"]));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].action, "open-archive");
        assert_eq!(parsed[0].path, "D:\\打包\\资料.7z");
        assert_eq!(parsed[1].action, "open-archive");
        // 旗标消费掉的路径不会再当裸路径重复入队
        let paired = parse_args(&s(&["--zbt-extract-here", "F:\\备份.zip"]));
        assert_eq!(paired.len(), 1);
        assert_eq!(paired[0].action, "extract-here");
        // 图片路径不属于压缩包，不产出请求（看图器队列的活）
        assert!(parse_args(&s(&["C:\\a.jpg", "C:\\b.png"])).is_empty());
        // 大小写不敏感
        let upper = parse_args(&s(&["D:\\X.ZIP"]));
        assert_eq!(upper.len(), 1);
        assert_eq!(upper[0].action, "open-archive");
    }

    #[test]
    fn dangling_flag_and_bare_path_produce_nothing() {
        // 旗标后没路径、纯裸路径（看图器的活）都不该产出请求
        assert!(parse_args(&s(&["--zbt-media"])).is_empty());
        assert!(parse_args(&s(&["C:\\a.jpg"])).is_empty());
        assert!(parse_args(&s(&[])).is_empty());
    }

    #[test]
    fn quoted_paths_are_trimmed() {
        let parsed = parse_args(&s(&["--zbt-browse", "\"C:\\Program Files\\x\""]));
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].path, "C:\\Program Files\\x");
    }

    #[test]
    fn add_dedupes_same_action_and_path() {
        let pending = Pending::default();
        let args = s(&["--zbt-media", "D:\\x"]);
        pending.add(args.iter().cloned());
        pending.add(args.iter().cloned());
        assert_eq!(pending.take().len(), 1);
    }
}
