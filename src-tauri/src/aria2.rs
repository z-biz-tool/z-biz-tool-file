// Aria2 离线下载管理

// 通过 XML-RPC 调用 aria2c daemon（缺省由 start_aria2_daemon 自动拉起）
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Aria2Task {
    pub gid: String,
    pub status: String, // "active" | "waiting" | "paused" | "error" | "complete"
    pub total_length: u64,
    pub completed_length: u64,
    pub download_speed: u64,
    pub upload_speed: u64,
    pub files: Vec<Aria2File>,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Aria2File {
    pub path: String,
    pub length: u64,
    pub completed_length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Aria2GlobalStat {
    pub download_speed: u64,
    pub upload_speed: u64,
    pub num_active: u32,
    pub num_waiting: u32,
    pub num_stopped: u32,
}

pub struct Aria2State {
    pub rpc_url: String,
    pub rpc_secret: String,
    pub auto_started: Mutex<Option<Child>>,
}

impl Default for Aria2State {
    fn default() -> Self {
        Self {
            rpc_url: "http://127.0.0.1:6800/jsonrpc".to_string(),
            rpc_secret: "".to_string(),
            auto_started: Mutex::new(None),
        }
    }
}

/// 检查 aria2 RPC 是否在线
#[tauri::command]
pub fn aria2_ping(state: tauri::State<Aria2State>) -> bool {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.getVersion",
        "params": if state.rpc_secret.is_empty() { vec!["token:".to_string() + &state.rpc_secret] } else { Default::default() },
    });
    ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .is_ok()
}

/// 添加下载任务
#[tauri::command]
pub fn aria2_add_uri(
    uri: String,
    options: Option<HashMap<String, String>>,
    state: tauri::State<Aria2State>,
) -> Result<String, String> {
    let mut params: Vec<serde_json::Value> = vec![serde_json::json!([uri])];
    if !state.rpc_secret.is_empty() {
        params.insert(
            0,
            serde_json::json!("token:".to_string() + &state.rpc_secret),
        );
    }
    if let Some(opts) = options {
        params.push(serde_json::to_value(opts).unwrap_or_default());
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.addUri",
        "params": params,
    });
    let resp = ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("aria2 RPC 失败: {}", e))?
        .into_string()
        .map_err(|e| format!("解析响应失败: {}", e))?;
    // 解析返回的 gid
    let v: serde_json::Value =
        serde_json::from_str(&resp).map_err(|e| format!("JSON 解析失败: {}", e))?;
    v.get("result")
        .and_then(|r| r.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("返回无 result: {}", resp))
}

/// 获取所有任务状态
#[tauri::command]
pub fn aria2_get_tasks(state: tauri::State<Aria2State>) -> Result<Vec<Aria2Task>, String> {
    let mut params = vec![];
    if !state.rpc_secret.is_empty() {
        params.push(serde_json::json!("token:".to_string() + &state.rpc_secret));
    }

    // tellActive
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.tellActive",
        "params": params,
    });
    let resp = ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("RPC 失败: {}", e))?
        .into_string()
        .map_err(|e| format!("响应读取失败: {}", e))?;
    let v: serde_json::Value = serde_json::from_str(&resp).map_err(|e| e.to_string())?;

    let tasks = v
        .get("result")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    Some(Aria2Task {
                        gid: t.get("gid")?.as_str()?.to_string(),
                        status: t.get("status")?.as_str()?.to_string(),
                        total_length: t
                            .get("totalLength")?
                            .as_str()
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(0),
                        completed_length: t
                            .get("completedLength")?
                            .as_str()
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(0),
                        download_speed: t
                            .get("downloadSpeed")?
                            .as_str()
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(0),
                        upload_speed: t
                            .get("uploadSpeed")?
                            .as_str()
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(0),
                        files: vec![],
                        dir: t.get("dir")?.as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(tasks)
}

/// 暂停任务
#[tauri::command]
pub fn aria2_pause(gid: String, state: tauri::State<Aria2State>) -> Result<(), String> {
    let mut params = vec![serde_json::json!(gid)];
    if !state.rpc_secret.is_empty() {
        params.insert(
            0,
            serde_json::json!("token:".to_string() + &state.rpc_secret),
        );
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.pause",
        "params": params,
    });
    ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("RPC 失败: {}", e))?;
    Ok(())
}

/// 删除任务
#[tauri::command]
pub fn aria2_remove(gid: String, state: tauri::State<Aria2State>) -> Result<(), String> {
    let mut params = vec![serde_json::json!(gid)];
    if !state.rpc_secret.is_empty() {
        params.insert(
            0,
            serde_json::json!("token:".to_string() + &state.rpc_secret),
        );
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.removeDownloadResult",
        "params": params,
    });
    ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("RPC 失败: {}", e))?;
    Ok(())
}

/// 全局统计
#[tauri::command]
pub fn aria2_global_stat(state: tauri::State<Aria2State>) -> Result<Aria2GlobalStat, String> {
    let mut params = vec![];
    if !state.rpc_secret.is_empty() {
        params.push(serde_json::json!("token:".to_string() + &state.rpc_secret));
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.getGlobalStat",
        "params": params,
    });
    let resp = ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("RPC 失败: {}", e))?
        .into_string()
        .map_err(|e| format!("响应读取失败: {}", e))?;
    let v: serde_json::Value = serde_json::from_str(&resp).map_err(|e| e.to_string())?;
    let r = v.get("result").ok_or("无 result")?;
    Ok(Aria2GlobalStat {
        download_speed: r
            .get("downloadSpeed")
            .and_then(|s| s.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        upload_speed: r
            .get("uploadSpeed")
            .and_then(|s| s.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        num_active: r
            .get("numActive")
            .and_then(|s| s.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        num_waiting: r
            .get("numWaiting")
            .and_then(|s| s.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        num_stopped: r
            .get("numStoppedTotal")
            .and_then(|s| s.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
    })
}

/// 找 aria2c：PATH → winget Links → winget Packages（aria2.aria2 的 zip 包
/// 解在 `aria2-<ver>-win-64bit-build1/` 子目录里，扫两层）→ Program Files
fn find_aria2c() -> Option<PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join("aria2c.exe");
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        let links = base.join("Microsoft/WinGet/Links/aria2c.exe");
        if links.is_file() {
            return Some(links);
        }
        let pkgs = base.join("Microsoft/WinGet/Packages");
        if let Ok(rd) = fs::read_dir(&pkgs) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if !name.contains("aria2") {
                    continue;
                }
                let direct = entry.path().join("aria2c.exe");
                if direct.is_file() {
                    return Some(direct);
                }
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    for s in sub.flatten() {
                        let cand = s.path().join("aria2c.exe");
                        if cand.is_file() {
                            return Some(cand);
                        }
                    }
                }
            }
        }
    }
    for base in ["C:\\Program Files\\aria2", "C:\\Program Files (x86)\\aria2"] {
        let cand = PathBuf::from(base).join("aria2c.exe");
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// 前端传的 `~/Downloads` 之类：Command 不走 shell，`~` 永远不会被展开
fn expand_tilde(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            return format!("{}\\{}", home.trim_end_matches(['\\', '/']), rest.replace('/', "\\"));
        }
    }
    if raw == "~" {
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            return home;
        }
    }
    raw.to_string()
}

/// daemon 启动参数：RPC 之外补 BT 引擎面（uTorrent 的核心：磁力/种子/DHT 找 peer/做种）
const DAEMON_ARGS: &[&str] = &[
    "--enable-rpc",
    "--rpc-listen-all=false",
    "--rpc-allow-origin-all=true",
    "--enable-dht=true",
    "--enable-peer-exchange=true",
    "--bt-enable-lpd=true",
    "--listen-port=6881-6999",
    "--seed-ratio=1.0",
    "--bt-save-metadata=true",
    "--bt-load-saved-metadata=true",
    "--follow-torrent=mem",
    "--summary-interval=0",
    "--console-log-level=warn",
];

/// 启动 aria2c daemon（aria2c 缺席时明确报错，不静默失败）
#[tauri::command]
pub fn start_aria2_daemon(
    state: tauri::State<Aria2State>,
    download_dir: String,
) -> Result<(), String> {
    let mut guard = state.auto_started.lock().map_err(|e| e.to_string())?;
    if let Some(child) = guard.as_mut() {
        // 之前拉起的进程若已退出（用户手动关了/崩了），允许重新启动
        if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            return Err("aria2c 已在运行".to_string());
        }
        *guard = None;
    }
    let aria2c = find_aria2c().ok_or_else(|| {
        "找不到 aria2c。请安装 aria2（winget install aria2.aria2）".to_string()
    })?;
    let dir = expand_tilde(&download_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {}", e))?;
    let child = Command::new(&aria2c)
        .args(DAEMON_ARGS)
        .args(["--dir", &dir])
        .spawn()
        .map_err(|e| format!("启动 aria2c 失败: {}（请确认已安装 aria2）", e))?;
    *guard = Some(child);
    Ok(())
}

/// 添加 .torrent 文件任务（uTorrent 双击种子的等价入口）：文件字节 → base64 → aria2.addTorrent
#[tauri::command]
pub fn aria2_add_torrent(
    torrent_path: String,
    options: Option<HashMap<String, String>>,
    state: tauri::State<Aria2State>,
) -> Result<String, String> {
    let raw = std::fs::read(&torrent_path).map_err(|e| format!("读取种子文件失败: {}", e))?;
    if raw.len() < 64 || &raw[0..1] != b"d" {
        // .torrent 是 bencode 顶层字典，必以 'd' 开头；挡掉误选文件
        return Err("不是合法的 .torrent 种子文件".to_string());
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
    // addTorrent 的参数是纯字符串（addUri 才是 URI 数组），多包一层数组会被 RPC 400 拒掉
    let mut params: Vec<serde_json::Value> = vec![serde_json::json!(b64)];
    if !state.rpc_secret.is_empty() {
        params.insert(0, serde_json::json!("token:".to_string() + &state.rpc_secret));
    }
    if let Some(opts) = options {
        params.push(serde_json::to_value(opts).unwrap_or_default());
    }
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "aria2.addTorrent",
        "params": params,
    });
    let resp = ureq::post(&state.rpc_url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("aria2 RPC 失败: {}", e))?
        .into_string()
        .map_err(|e| format!("解析响应失败: {}", e))?;
    let v: serde_json::Value =
        serde_json::from_str(&resp).map_err(|e| format!("JSON 解析失败: {}", e))?;
    v.get("result")
        .and_then(|r| r.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("返回无 result: {}", resp))
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tilde_expands_to_home() {
        let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap();
        let out = expand_tilde("~/Downloads");
        assert!(out.starts_with(home.trim_end_matches(['\\', '/'])), "got {out}");
        assert!(out.ends_with("Downloads"));
        assert!(!out.contains('~'));
    }

    #[test]
    fn absolute_path_untouched() {
        assert_eq!(expand_tilde("D:\\downloads"), "D:\\downloads");
    }

    #[test]
    fn daemon_args_enable_bt_engine() {
        // uTorrent 的核心：磁力/DHT/做种。这些参数缺一个，BT 能力就是残的
        for flag in ["--enable-dht=true", "--enable-peer-exchange=true", "--bt-enable-lpd=true", "--enable-rpc"] {
            assert!(DAEMON_ARGS.contains(&flag), "daemon args 缺 {flag}");
        }
    }
}
