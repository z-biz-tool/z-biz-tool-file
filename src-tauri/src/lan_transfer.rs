//! 局域网互传（P3）：UDP 广播发现 + 裸 TCP 直传，零第三方依赖。
//!
//! 发现：每 2 秒向 255.255.255.255:{DISCOVERY_PORT} 广播一条 JSON
//! （设备 id/名/TCP 端口），自己也监听同端口记账；10 秒没消息视为下线。
//! 传输：发送方向对端 ip:tcp_port 直连 —— 先发一行 JSON 头
//! （协议魔数 + 文件名 + 字节数），再跟原始字节流；接收端把文件写进
//! `Downloads/zbt-received/`，进度经事件推给前端。
//!
//! 安全口径：接收端只往 zbt-received 写、文件名剥掉一切路径成分、
//! 单文件 8GB 上限；广播只暴露设备名与端口，发送永远由用户手动发起。
//! 协议头带魔数，随机的端口扫描器连上来第一行就对不上，直接断开。
//!
//! 为什么不用 libp2p/mDNS：发现就用一条 UDP 广播（几百字节、2 秒一次），
//! 传输就是 TCP 流 —— std::net 全覆盖，还不用给安装包再加几 MB。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DISCOVERY_PORT: u16 = 52119;
const ANNOUNCE_INTERVAL: Duration = Duration::from_millis(2000);
const PEER_TTL_MS: u64 = 10_000;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// 协议头第一行的魔数：对不上就当不是 z-biz-tool 在传，立即断开
const PROTO_MAGIC: &str = "ZBT-LAN-V1";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Announce {
    proto: String,
    id: String,
    name: String,
    tcp_port: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerView {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub tcp_port: u16,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    pub device_id: String,
    pub device_name: String,
    pub tcp_port: u16,
    pub discovery_port: u16,
    pub receive_dir: String,
    pub peers: Vec<PeerView>,
}

struct LanState {
    peers: Mutex<HashMap<String, PeerView>>,
    device_name: Mutex<String>,
    device_id: String,
    tcp_port: Mutex<u16>,
}

fn state() -> &'static LanState {
    static S: OnceLock<LanState> = OnceLock::new();
    S.get_or_init(|| {
        let host = hostname();
        let id = format!(
            "{host}-{:04x}",
            (std::process::id() ^ now_ms() as u32) & 0xffff
        );
        LanState {
            peers: Mutex::new(HashMap::new()),
            device_name: Mutex::new(host),
            device_id: id,
            tcp_port: Mutex::new(0),
        }
    })
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "我的电脑".to_string())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn receive_dir() -> PathBuf {
    let mut p = dirs::download_dir().unwrap_or_else(|| {
        dirs::home_dir().unwrap_or_else(std::env::temp_dir)
    });
    p.push("zbt-received");
    p
}

/// 接收文件名消毒：只要文件名本身，剥掉一切目录成分与非法字符
fn sanitize_file_name(raw: &str) -> String {
    let base = raw
        .rsplit(['\\', '/'])
        .find(|s| !s.is_empty())
        .unwrap_or("未命名")
        .to_string();
    let cleaned: String = base
        .chars()
        .map(|c| if c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|' {
            '_'
        } else {
            c
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "未命名".to_string()
    } else {
        trimmed
    }
}

/// 重名去碰撞：已存在就插 (1) (2)…（只动文件名的主体，后缀保持）
fn dedupe_dest(dir: &PathBuf, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 1..1000u32 {
        let c = dir.join(format!("{stem} ({n}){ext}"));
        if !c.exists() {
            return c;
        }
    }
    dir.join(format!("{stem}-{}.bin", now_ms()))
}

/// 过期清扫（peer 列表读取时顺手做）
fn prune_peers(peers: &mut HashMap<String, PeerView>) {
    let cutoff = now_ms() - PEER_TTL_MS as i64;
    peers.retain(|_, p| p.last_seen_ms >= cutoff);
}

/// 全套后台线程：UDP 广播、UDP 收包记账、TCP 接收。app 启动跑一次。
pub fn spawn_service(app: tauri::AppHandle) {
    use tauri::Manager;

    // TCP：随机端口，广播里告诉对端
    let listener = match TcpListener::bind(("0.0.0.0", 0)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[lan-transfer] TCP 监听失败: {e}");
            return;
        }
    };
    if let Ok(port) = listener.local_addr() {
        if let Ok(mut slot) = state().tcp_port.lock() {
            *slot = port.port();
        }
    }

    // UDP 收包：绑固定端口（同机开两个实例时第二个绑不上，只降级为不能被发现）
    let udp = UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)).ok();

    // 广播线程
    std::thread::spawn(move || {
        let send = UdpSocket::bind(("0.0.0.0", 0));
        let Ok(send) = send else { return };
        let _ = send.set_broadcast(true);
        loop {
            let tcp_port = state().tcp_port.lock().map(|s| *s).unwrap_or(0);
            let msg = Announce {
                proto: PROTO_MAGIC.to_string(),
                id: state().device_id.clone(),
                name: state().device_name.lock().map(|n| n.clone()).unwrap_or_default(),
                tcp_port,
            };
            if let Ok(bytes) = serde_json::to_vec(&msg) {
                let _ = send.send_to(&bytes, ("255.255.255.255", DISCOVERY_PORT));
            }
            std::thread::sleep(ANNOUNCE_INTERVAL);
        }
    });

    // 记账线程
    if let Some(udp) = udp {
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            loop {
                let Ok((n, src)) = udp.recv_from(&mut buf) else {
                    break;
                };
                let Ok(msg) = serde_json::from_slice::<Announce>(&buf[..n]) else {
                    continue;
                };
                if msg.proto != PROTO_MAGIC || msg.id == state().device_id || msg.tcp_port == 0 {
                    continue;
                }
                if let Ok(mut peers) = state().peers.lock() {
                    peers.insert(
                        msg.id.clone(),
                        PeerView {
                            id: msg.id,
                            name: msg.name,
                            ip: src.ip().to_string(),
                            tcp_port: msg.tcp_port,
                            last_seen_ms: now_ms(),
                        },
                    );
                }
            }
        });
    }

    // TCP 接收线程
    std::thread::spawn(move || {
        use std::io::BufRead as _;
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let app = app.clone();
            std::thread::spawn(move || {
                let _ = handle_incoming(stream, app);
            });
        }
    });
}

/// 单个入站连接：读头 → 流式落盘 → 完成事件
fn handle_incoming(mut stream: TcpStream, app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Emitter;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(e) => return Err(format!("克隆流失败: {e}")),
    });
    let mut header_line = String::new();
    reader
        .read_line(&mut header_line)
        .map_err(|e| format!("读协议头失败: {e}"))?;
    #[derive(Deserialize)]
    struct Header {
        proto: String,
        file_name: String,
        size: u64,
    }
    let header: Header =
        serde_json::from_str(header_line.trim()).map_err(|_| "协议头不是合法 JSON".to_string())?;
    if header.proto != PROTO_MAGIC {
        return Err("协议魔数不匹配".to_string());
    }
    if header.size > MAX_FILE_BYTES {
        return Err(format!("文件超过单文件上限 {} GB", MAX_FILE_BYTES / 1024 / 1024 / 1024));
    }
    let name = sanitize_file_name(&header.file_name);
    let dir = receive_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("建接收目录失败: {e}"))?;
    let dest = dedupe_dest(&dir, &name);

    let mut remaining = header.size;
    let mut buf = [0u8; 64 * 1024];
    let mut received: u64 = 0;
    let mut file = std::fs::File::create(&dest).map_err(|e| format!("建文件失败: {e}"))?;
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let n = std::io::Read::read(&mut reader, &mut buf[..want])
            .map_err(|e| format!("读数据失败: {e}"))?;
        if n == 0 {
            return Err("对端提前断开".to_string());
        }
        file.write_all(&buf[..n]).map_err(|e| format!("写文件失败: {e}"))?;
        remaining -= n as u64;
        received += n as u64;
        if received % (512 * 1024) < 64 * 1024 {
            let _ = app.emit(
                "lan-transfer-recv-progress",
                serde_json::json!({
                    "fileName": name,
                    "received": received,
                    "total": header.size,
                }),
            );
        }
    }
    let _ = app.emit(
        "lan-transfer-received",
        serde_json::json!({
            "fileName": name,
            "path": dest.to_string_lossy(),
            "size": header.size,
        }),
    );
    Ok(())
}

#[tauri::command]
pub fn lan_transfer_status() -> StatusView {
    let mut peers = state().peers.lock().map(|mut p| {
        prune_peers(&mut p);
        p.values().cloned().collect::<Vec<_>>()
    })
    .unwrap_or_default();
    peers.sort_by(|a, b| b.last_seen_ms.cmp(&a.last_seen_ms));
    StatusView {
        device_id: state().device_id.clone(),
        device_name: state().device_name.lock().map(|n| n.clone()).unwrap_or_default(),
        tcp_port: state().tcp_port.lock().map(|g| *g).unwrap_or(0),
        discovery_port: DISCOVERY_PORT,
        receive_dir: receive_dir().to_string_lossy().into_owned(),
        peers,
    }
}

#[tauri::command]
pub fn lan_transfer_rename(name: String) -> Result<(), String> {
    let clean = name.trim().to_string();
    if clean.is_empty() || clean.len() > 40 {
        return Err("设备名要在 1~40 个字符之间".to_string());
    }
    let mut slot = state().device_name.lock().map_err(|_| "状态锁坏了".to_string())?;
    *slot = clean;
    Ok(())
}

/// 向对端逐文件发送（后台线程跑，进度走事件）。立刻返回已接受的任务数。
#[tauri::command]
pub fn lan_transfer_send(
    app: tauri::AppHandle,
    ip: String,
    port: u16,
    paths: Vec<String>,
) -> Result<usize, String> {
    if paths.is_empty() {
        return Err("没有要发送的文件".to_string());
    }
    if port == 0 {
        return Err("对端端口无效".to_string());
    }
    let total = paths.len();
    std::thread::spawn(move || {
        use tauri::Emitter;
        for path in &paths {
            let file_name = path
                .rsplit(['\\', '/'])
                .find(|s| !s.is_empty())
                .unwrap_or("未命名")
                .to_string();
            let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            let emit = |payload: serde_json::Value| {
                let _ = app.emit("lan-transfer-send-progress", payload);
            };
            let run = || -> Result<(), String> {
                let mut stream = TcpStream::connect((ip.as_str(), port))
                    .map_err(|e| format!("连不上对端: {e}"))?;
                let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
                let header = serde_json::json!({
                    "proto": PROTO_MAGIC,
                    "file_name": file_name,
                    "size": size,
                })
                .to_string();
                stream
                    .write_all(header.as_bytes())
                    .and_then(|_| stream.write_all(b"\n"))
                    .map_err(|e| format!("写协议头失败: {e}"))?;
                let raw = std::fs::read(path).map_err(|e| format!("读文件失败: {e}"))?;
                let mut sent: u64 = 0;
                for chunk in raw.chunks(64 * 1024) {
                    stream
                        .write_all(chunk)
                        .map_err(|e| format!("发送中断: {e}"))?;
                    sent += chunk.len() as u64;
                    if sent % (512 * 1024) < 64 * 1024 {
                        emit(serde_json::json!({
                            "fileName": file_name,
                            "sent": sent,
                            "total": size,
                        }));
                    }
                }
                Ok(())
            };
            match run() {
                Ok(()) => emit(serde_json::json!({
                    "fileName": file_name, "done": true, "total": size,
                })),
                Err(e) => emit(serde_json::json!({
                    "fileName": file_name, "done": false, "error": e,
                })),
            }
        }
        let _ = total;
    });
    Ok(paths.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_paths_and_bad_chars() {
        assert_eq!(sanitize_file_name("报告.txt"), "报告.txt");
        assert_eq!(sanitize_file_name(r"C:\evil\..\x.txt"), "x.txt");
        assert_eq!(sanitize_file_name("/a/b/难点:名字.png"), "难点_名字.png");
        assert_eq!(sanitize_file_name(""), "未命名");
        assert_eq!(sanitize_file_name(".."), "未命名");
        assert_eq!(sanitize_file_name("dir/"), "未命名");
    }

    #[test]
    fn dedupe_appends_counter_without_breaking_ext() {
        let dir = std::env::temp_dir().join(format!("zbt-lan-dedupe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = dedupe_dest(&dir, "报告.txt");
        std::fs::write(&a, b"x").unwrap();
        let b = dedupe_dest(&dir, "报告.txt");
        assert_ne!(a, b, "重名要给出新路径");
        assert!(b.to_string_lossy().contains("报告 (1).txt"));
        let c = dedupe_dest(&dir, "无后缀");
        std::fs::write(&c, b"x").unwrap();
        let d = dedupe_dest(&dir, "无后缀");
        assert!(d.to_string_lossy().contains("无后缀 (1)"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_drops_stale_peers_only() {
        let mut peers = HashMap::new();
        let fresh = PeerView { id: "fresh".into(), name: "新".into(), ip: "192.168.1.2".into(), tcp_port: 1, last_seen_ms: now_ms() };
        let stale = PeerView { id: "stale".into(), name: "旧".into(), ip: "192.168.1.3".into(), tcp_port: 1, last_seen_ms: now_ms() - PEER_TTL_MS as i64 - 1 };
        peers.insert("fresh".to_string(), fresh);
        peers.insert("stale".to_string(), stale);
        prune_peers(&mut peers);
        assert!(peers.contains_key("fresh"));
        assert!(!peers.contains_key("stale"));
    }
}
