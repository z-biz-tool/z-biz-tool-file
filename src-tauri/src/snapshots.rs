//! 文件版本快照（本地时光机 v1）。
//!
//! 每个「被快照过的文件」在快照库里有一个以内容+路径哈希命名的目录，
//! 目录下按毫秒时间戳存历史版本。 v1 手动快照（右键「版本快照」）；
//! 快照/恢复/删除三条命令 + 每文件保留上限裁剪。恢复前先把当前内容
//! 存成新快照 —— 恢复动作本身不会丢现在的版本。
//!
//! 存储布局：
//! ```text
//! AppData/Local/z-biz-tool-file/snapshots/{hash12}/
//!   ├─ 1798251787000-报告.docx     # {毫秒}-{原文件名}
//!   └─ 1798251999000-报告.docx
//! ```

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// 每个文件最多保留的历史版本数；超出裁掉最旧的。
const KEEP_PER_FILE: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    /// 毫秒时间戳，同时是快照文件名的前缀（唯一键）
    pub timestamp_ms: i64,
    /// 快照的字节数
    pub size_bytes: u64,
    /// 原文件名（不带路径）
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotsResult {
    pub entries: Vec<SnapshotInfo>,
    /// 快照库根目录（前端展示用）
    pub store_dir: String,
}

pub fn snapshots_root() -> PathBuf {
    let mut p = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    p.push("z-biz-tool-file");
    p.push("snapshots");
    p
}

/// 路径 → 稳定 12 位十六进制指纹（不同机器同路径不同值没关系，
/// 快照是纯本机的；同一台机器上同一路径必须稳定）。
fn path_fingerprint(path: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    path.to_string_lossy().hash(&mut hasher);
    format!("{:012x}", hasher.finish())
}

fn file_dir(path: &Path) -> PathBuf {
    snapshots_root().join(path_fingerprint(path))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn parse_timestamp(file_name: &str) -> Option<i64> {
    let stem = file_name.split('-').next()?;
    stem.parse::<i64>().ok()
}

/// 给一个真实文件建快照。文件必须存在；同毫秒重复快照覆盖（毫秒精度下
/// 手速快不过去，同毫秒视为同一次动作）。
pub fn create_snapshot(path: &str) -> Result<SnapshotInfo, String> {
    let src = Path::new(path);
    if !src.is_file() {
        return Err(format!("文件不存在: {path}"));
    }
    let meta = fs::metadata(src).map_err(|e| format!("读取文件信息失败: {e}"))?;
    let ts = now_ms();
    let file_name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "unnamed".to_string());

    let dir = file_dir(src);
    fs::create_dir_all(&dir).map_err(|e| format!("创建快照目录失败: {e}"))?;
    let dest = dir.join(format!("{}-{}", ts, file_name));
    fs::copy(src, &dest).map_err(|e| format!("复制快照失败: {e}"))?;

    prune(dir, KEEP_PER_FILE);
    Ok(SnapshotInfo {
        timestamp_ms: ts,
        size_bytes: meta.len(),
        file_name,
    })
}

/// 列出某文件的全部历史版本（时间倒序）。
pub fn list_snapshots(path: &str) -> SnapshotsResult {
    let src = Path::new(path);
    let dir = file_dir(src);
    let mut entries = Vec::new();
    if let Ok(read) = fs::read_dir(&dir) {
        for entry in read.filter_map(Result::ok) {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(ts) = parse_timestamp(name) else {
                continue;
            };
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            entries.push(SnapshotInfo {
                timestamp_ms: ts,
                size_bytes: size,
                file_name: src
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| name.to_string()),
            });
        }
    }
    entries.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
    SnapshotsResult {
        entries,
        store_dir: dir.to_string_lossy().into_owned(),
    }
}

/// 把某时间戳的版本恢复回原路径。恢复前先把「当前内容」存成新快照，
/// 这样恢复本身永远不会丢掉现在这份。
pub fn restore_snapshot(path: &str, timestamp_ms: i64) -> Result<SnapshotInfo, String> {
    let src = Path::new(path);
    if !src.is_file() {
        return Err(format!("原文件已不存在，无法就地恢复: {path}"));
    }
    let dir = file_dir(src);
    let file_name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| "无法解析文件名".to_string())?;
    let snap = dir.join(format!("{}-{}", timestamp_ms, file_name));
    if !snap.is_file() {
        return Err(format!("快照不存在: {}", snap.to_string_lossy()));
    }
    // 当前内容先存档
    let guard = create_snapshot(path)?;
    fs::copy(&snap, src).map_err(|e| format!("恢复失败: {e}"))?;
    Ok(guard)
}

/// 删除单个历史版本。
pub fn delete_snapshot(path: &str, timestamp_ms: i64) -> Result<(), String> {
    let src = Path::new(path);
    let dir = file_dir(src);
    let file_name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| "无法解析文件名".to_string())?;
    let snap = dir.join(format!("{}-{}", timestamp_ms, file_name));
    fs::remove_file(&snap).map_err(|e| format!("删除快照失败: {e}"))
}

/// 裁剪：每文件目录最多留 `keep` 份，超出删最旧。
fn prune(dir: PathBuf, keep: usize) {
    let Ok(read) = fs::read_dir(&dir) else {
        return;
    };
    let mut named: Vec<(i64, PathBuf)> = read
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter_map(|p| {
            let name = p.file_name()?.to_str()?.to_string();
            parse_timestamp(&name).map(|ts| (ts, p))
        })
        .collect();
    if named.len() <= keep {
        return;
    }
    named.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in named.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(tag: &str) -> (PathBuf, PathBuf) {
        let n = std::process::id();
        let dir = std::env::temp_dir().join(format!("zbt-snap-{}-{}", tag, n));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("报告.txt");
        (file, dir)
    }

    #[test]
    fn create_list_restore_roundtrip() {
        let (file, dir) = fixture("roundtrip");
        fs::write(&file, "v1").unwrap();

        let s1 = create_snapshot(file.to_str().unwrap()).unwrap();
        fs::write(&file, "v2").unwrap();
        let s2 = create_snapshot(file.to_str().unwrap()).unwrap();
        assert!(s2.timestamp_ms >= s1.timestamp_ms);

        let list = list_snapshots(file.to_str().unwrap());
        assert_eq!(list.entries.len(), 2, "两个版本都应在册");
        assert!(list.entries[0].timestamp_ms >= list.entries[1].timestamp_ms, "倒序");

        // 恢复旧版本 → 文件内容回到 v1，且当前(v2)被自动存成第三份
        restore_snapshot(file.to_str().unwrap(), s1.timestamp_ms).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "v1");
        let list = list_snapshots(file.to_str().unwrap());
        assert_eq!(list.entries.len(), 3, "恢复前应把当前内容存档");

        // 删除一份
        delete_snapshot(file.to_str().unwrap(), list.entries[0].timestamp_ms).unwrap();
        assert_eq!(list_snapshots(file.to_str().unwrap()).entries.len(), 2);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(snapshots_root().join(path_fingerprint(&file)));
    }

    #[test]
    fn prune_keeps_only_newest() {
        let (file, dir) = fixture("prune");
        for i in 0..25 {
            fs::write(&file, format!("v{i}")).unwrap();
            // 手工把时间戳错开：直接改快照文件名的时间戳部分
            let info = create_snapshot(file.to_str().unwrap()).unwrap();
            let dir = file_dir(&file);
            let old_name = dir.join(format!("{}-报告.txt", info.timestamp_ms));
            let new_name = dir.join(format!("{}-报告.txt", info.timestamp_ms - 1_000_000 * (25 - i)));
            fs::rename(old_name, new_name).unwrap();
        }
        prune(file_dir(&file), KEEP_PER_FILE);
        assert!(
            list_snapshots(file.to_str().unwrap()).entries.len() <= KEEP_PER_FILE,
            "裁剪后不得超过上限"
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(snapshots_root().join(path_fingerprint(&file)));
    }

    #[test]
    fn missing_file_and_missing_snapshot_are_errors() {
        let (file, dir) = fixture("errors");
        assert!(create_snapshot(file.to_str().unwrap()).is_err());
        assert!(restore_snapshot(file.to_str().unwrap(), 123).is_err());
        assert!(list_snapshots(file.to_str().unwrap()).entries.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}

// ───────────────────────── Tauri 命令 ─────────────────────────

/// 给文件建一个版本快照，返回本次快照信息。
#[tauri::command]
pub fn snapshot_create(path: String) -> Result<SnapshotInfo, String> {
    create_snapshot(&path)
}

/// 列出文件的历史版本（时间倒序）。
#[tauri::command]
pub fn snapshot_list(path: String) -> SnapshotsResult {
    list_snapshots(&path)
}

/// 恢复到指定时间戳的版本；恢复前自动把当前内容存档。
#[tauri::command]
pub fn snapshot_restore(path: String, timestampMs: i64) -> Result<SnapshotInfo, String> {
    restore_snapshot(&path, timestampMs)
}

/// 删除单个历史版本。
#[tauri::command]
pub fn snapshot_delete(path: String, timestampMs: i64) -> Result<(), String> {
    delete_snapshot(&path, timestampMs)
}
