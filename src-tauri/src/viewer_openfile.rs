//! 图片关联打开：双击 .jpg/.png… 要把那张图开进全屏看图器。
//!
//! 通道与 mind_app::openfile 完全同款（命令行 argv → 队列 → 事件信号 + take 即清空），
//! 差别只有两条：收的是图片扩展名而不是 .emmx；单实例回调里也截一份
//! （file 主程序挂了 single-instance，第二次双击不会起新进程，路径从 argv 转进来，
//! 详见 lib.rs 的 single-instance 闭包——深链继续走 cap-hub，裸图片路径走这里）。
//!
//! 为什么要这条通道而不是让用户"在应用里翻到那张图"：删掉 360 看图这类旧看图器后，
//! 资源管理器双击图片的默认处理必须有人接盘——没有人接，用户看到的就是
//! "Windows 无法打开此文件"。这条通道 + 打包配置里的 fileAssociations 合起来才闭环。

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};

/// 前端监听的事件名：payload 无意义，只表示"队列里有新图片路径了"。
pub const EVENT: &str = "viewer-open-path";

/// 关联声明的图片扩展名（tauri.conf.json 的 fileAssociations 与这张表保持一致）。
const EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "bmp"];

fn is_image_ext(ext: &str) -> bool {
    EXTENSIONS.iter().any(|e| e.eq_ignore_ascii_case(ext))
}

#[derive(Default)]
pub struct Pending(Mutex<Vec<String>>);

impl Pending {
    /// 入队，返回真正被收下的一部分（判据见 [`pick`]）。重复路径只留一份。
    pub fn add(&self, raw: impl Iterator<Item = String>) -> Vec<String> {
        let picked: Vec<String> = raw.filter_map(|s| pick(&s)).collect();
        if picked.is_empty() {
            return picked;
        }
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for p in &picked {
            if !q.iter().any(|have| have == p) {
                q.push(p.clone());
            }
        }
        picked
    }

    /// 取走全部待发：出队即清空，两条触发不会把同一张图开两遍。
    pub fn take(&self) -> Vec<String> {
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        q.drain(..).collect()
    }
}

/// 只收"真实存在的图片文件"。
///
/// `"%1"` 传进来的可能是带引号的、相对路径的、或者已经被移走的文件；
/// 这些走到前端只会剩一句"读取失败"，排查成本全留给用户。
fn pick(raw: &str) -> Option<String> {
    let path = PathBuf::from(raw.trim().trim_matches('"'));
    if !path.is_file() {
        return None;
    }
    let ext = path.extension().and_then(|e| e.to_str())?;
    if !is_image_ext(ext) {
        return None;
    }
    Some(path.to_string_lossy().to_string())
}

/// 启动时把命令行里的图片路径收进队列（Windows / Linux 的双击走这条）。
pub fn seed_from_args(app: &AppHandle) {
    push(app, std::env::args().skip(1));
}

/// 单实例回调 / macOS `RunEvent::Opened` 共用的入队口。
pub fn push(app: &AppHandle, raw: impl Iterator<Item = String>) {
    let state = app.state::<Pending>();
    if !state.add(raw).is_empty() {
        // 冷启动时前端还没挂上监听，这条发不出去也没关系：启动那一次 take 会兜住。
        let _ = app.emit(EVENT, ());
    }
}

#[tauri::command]
pub fn viewer_take_pending(state: tauri::State<'_, Pending>) -> Vec<String> {
    state.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("z-file-img-open-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(name);
        std::fs::write(&file, b"not really an image").unwrap();
        file
    }

    #[test]
    fn keeps_only_existing_image_files() {
        let f = tmp_file("a.JPG");
        assert_eq!(
            pick(&f.to_string_lossy()).as_deref(),
            Some(f.to_str().unwrap())
        );
        let png = tmp_file("b.png");
        assert!(pick(&png.to_string_lossy()).is_some());
        // 不在白名单里的扩展名（.emmx 归 mind 那条队列管）、不存在的、目录，一律不收
        let emmx = tmp_file("c.emmx");
        assert_eq!(pick(&emmx.to_string_lossy()), None);
        assert_eq!(pick("/no/such/file.png"), None);
        assert_eq!(pick(std::env::temp_dir().to_str().unwrap()), None);
    }

    #[test]
    fn accepts_the_quoted_registry_form() {
        let f = tmp_file("quoted.png");
        let quoted = format!("\"{}\"", f.to_string_lossy());
        assert_eq!(pick(&quoted).as_deref(), Some(f.to_str().unwrap()));
    }

    #[test]
    fn taking_clears_so_nothing_opens_twice() {
        let q = Pending::default();
        let f = tmp_file("once.webp");
        let s = f.to_string_lossy().to_string();
        assert_eq!(q.add(std::iter::once(s.clone())).len(), 1);
        assert_eq!(q.take(), vec![s]);
        assert!(q.take().is_empty());
    }

    #[test]
    fn unrelated_argv_entries_do_not_block_the_real_one() {
        let q = Pending::default();
        let f = tmp_file("mixed.jpg");
        let args = vec![
            "C:\\zfile-tgt\\release".to_string(),
            "zbiz://mind/open".to_string(),
            "--flag=1".to_string(),
            f.to_string_lossy().to_string(),
        ];
        assert_eq!(q.add(args.into_iter()).len(), 1);
        assert_eq!(q.take(), vec![f.to_string_lossy().to_string()]);
    }
}
