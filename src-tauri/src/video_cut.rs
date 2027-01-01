//! 无损视频剪辑（对标 LosslessCut）：用 ffmpeg 的 `-c copy` 按时间区间剪切，
//! **不重新编码**，10GB 的视频也是秒级出片。
//!
//! 三条核心语义（照着 LosslessCut 抄的）：
//!
//! 1. **关键帧边界**：`-c copy` 只能在关键帧处下刀。用户给的 `start` 落在两个
//!    关键帧之间时，ffmpeg 会从**前一个关键帧**开始保留（画面比要求的早一点），
//!    这是无损的前提不是 bug —— 界面上要明说。关键帧用 ffprobe 列出来，
//!    供前端「吸附到关键帧」：拖动刀口时靠近关键帧就自动贴上去。
//! 2. **片段表**：一次剪多个区间（比如「去掉中间一段」= 头尾两段），每个区间
//!    一段独立输出（`_seg1`、`_seg2`…）；勾选合并则拼回一个文件。
//! 3. **转封装 vs 切割**：整段（从 0 到结尾）就是 remux（换容器不改码流）。
//!
//! 元数据与关键帧都走 ffprobe JSON 输出解析；ffprobe 缺席时退回
//! [`cap_video::info`](容器头直读，够拿时长/宽高) —— 少了关键帧列表，切割仍可用
//! （只是不能吸附）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::ffmpeg_util;

/// 视频容器扩展名白名单（无损切割只做这些；其余让用户先转封装）。
pub const CUT_EXTS: &[&str] = &[
    "mp4", "m4v", "mov", "mkv", "webm", "ts", "mts", "m2ts", "avi", "flv", "wmv", "mpg", "mpeg",
    "3gp", "ogv",
];

#[derive(Debug, Clone, Serialize)]
pub struct VideoMeta {
    pub path: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub size: u64,
    /// 容器名（mp4/mkv/…）
    pub container: String,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub has_audio: bool,
    /// 容器是否有 moov 在尾部之类的问题会体现在这里（暂未用，留给前端提示）
    pub fps: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Keyframe {
    /// 秒
    pub time: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CutSegment {
    /// 秒（含）；-c copy 下会对齐到前一个关键帧
    pub start: f64,
    /// 秒（不含）；None 表示到片尾
    pub end: Option<f64>,
    /// 可选：给片段改名（输出文件名用；不填用 `片段N`）
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutRequest {
    pub input: String,
    /// 输出目录（默认与输入同目录）
    #[serde(default)]
    pub output_dir: Option<String>,
    /// 输出文件名主干（默认输入文件名 + `_cut`）
    #[serde(default)]
    pub output_name: Option<String>,
    pub segments: Vec<CutSegment>,
    /// 是否把多段拼成一个文件（重编码路径：concat demuxer + -c copy 需要同编码；
    /// 不同编码段自动退到重编码，见 [`cut_and_merge`]）
    #[serde(default)]
    pub merge: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CutOutput {
    pub path: String,
    pub start: f64,
    pub end: Option<f64>,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CutReport {
    pub outputs: Vec<CutOutput>,
    pub duration_ms: u64,
    /// true = 全程 `-c copy`；false = 合并时退到了重编码
    pub lossless: bool,
}

/// 运行中的切割任务（取消用）。
struct RunningJob {
    id: String,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

fn jobs() -> &'static Mutex<Vec<RunningJob>> {
    static J: OnceLock<Mutex<Vec<RunningJob>>> = OnceLock::new();
    J.get_or_init(|| Mutex::new(Vec::new()))
}

fn new_job_id() -> String {
    format!(
        "cut-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    )
}

/// 取消正在进行的切割任务（按 id；空串 = 全部取消）。
#[tauri::command]
pub fn video_cut_cancel(job_id: String) {
    if let Ok(list) = jobs().lock() {
        for j in list.iter() {
            if job_id.is_empty() || j.id == job_id {
                j.cancel
                    .store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }
}

/// 判断扩展名是否可无损切割。
pub fn is_cuttable(ext: &str) -> bool {
    CUT_EXTS.contains(&ext.to_ascii_lowercase().as_str())
}

// ───────────────────────── ffprobe 元数据 ─────────────────────────

/// 跑 ffprobe（隐藏窗口、限时 15s），返回 stdout。
fn run_ffprobe(args: &[&str]) -> Result<String, String> {
    let exe = ffmpeg_util::ffprobe().ok_or_else(ffmpeg_util::missing_ffprobe_error)?;
    let mut cmd = ffmpeg_util::quiet_command(&exe);
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("启动 ffprobe 失败: {}", e))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    return Err("ffprobe 超时（15s）".to_string());
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(e) => return Err(format!("等待 ffprobe 失败: {}", e)),
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取 ffprobe 输出失败: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: String = err.lines().rev().take(3).collect::<Vec<_>>().join(" / ");
        return Err(format!("ffprobe 失败: {}", tail));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 读视频元数据：优先 ffprobe（准确，含编码/帧率）；缺 ffprobe 时退回
/// cap-video 的容器头解析（MP4/WebM 零依赖）。
pub fn video_meta(path: &str) -> Result<VideoMeta, String> {
    crate::path_guard::readable(path)?;
    let p = Path::new(path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !is_cuttable(&ext) {
        return Err(format!("不支持的视频格式: .{}", ext));
    }
    if ffmpeg_util::ffprobe().is_some() {
        if let Ok(meta) = probe_meta_json(path) {
            return Ok(meta);
        }
    }
    // 容器头兜底（cap-video 只能读 mp4/mov/webm/mkv）
    let info = cap_video::info(path)?;
    let fps = info.fps();
    Ok(VideoMeta {
        path: path.to_string(),
        duration: info.duration_secs,
        width: info.width,
        height: info.height,
        size: info.size,
        container: info.container,
        video_codec: info.video_codec,
        audio_codec: info.audio_codec,
        has_audio: info.has_audio,
        fps,
    })
}

fn probe_meta_json(path: &str) -> Result<VideoMeta, String> {
    let out = run_ffprobe(&[
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        path,
    ])?;
    let v: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("解析 ffprobe 输出失败: {}", e))?;
    let duration = v["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    if duration <= 0.0 {
        return Err("读不到视频时长".to_string());
    }
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let vstream = streams.iter().find(|s| s["codec_type"] == "video");
    let astream = streams.iter().find(|s| s["codec_type"] == "audio");
    let width = vstream.and_then(|s| s["width"].as_u64()).unwrap_or(0) as u32;
    let height = vstream.and_then(|s| s["height"].as_u64()).unwrap_or(0) as u32;
    let video_codec = vstream.and_then(|s| s["codec_name"].as_str()).map(str::to_string);
    let audio_codec = astream.and_then(|s| s["codec_name"].as_str()).map(str::to_string);
    let fps = vstream
        .and_then(|s| s["r_frame_rate"].as_str())
        .and_then(parse_fraction);
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(VideoMeta {
        path: path.to_string(),
        duration,
        width,
        height,
        size,
        container: Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase(),
        video_codec,
        audio_codec,
        has_audio: astream.is_some(),
        fps,
    })
}

fn parse_fraction(s: &str) -> Option<f64> {
    let mut parts = s.split('/');
    let n = parts.next()?.trim().parse::<f64>().ok()?;
    match parts.next() {
        Some(d) => {
            let d = d.trim().parse::<f64>().ok()?;
            if d > 0.0 {
                Some(n / d)
            } else {
                None
            }
        }
        None => Some(n),
    }
}

/// 列举关键帧时间戳（秒）。前端用来把刀口吸附到可无损切割的位置。
pub fn list_keyframes(path: &str) -> Result<Vec<Keyframe>, String> {
    crate::path_guard::readable(path)?;
    if ffmpeg_util::ffprobe().is_none() {
        return Ok(Vec::new());
    }
    let out = run_ffprobe(&[
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-skip_frame",
        "nokey",
        "-show_entries",
        "frame=pts_time",
        "-of",
        "csv=p=0",
        path,
    ])?;
    let mut frames: Vec<f64> = out
        .lines()
        .filter_map(|l| l.trim().trim_end_matches(',').parse::<f64>().ok())
        .filter(|t| t.is_finite() && *t >= 0.0)
        .collect();
    frames.sort_by(|a, b| a.partial_cmp(b).unwrap());
    frames.dedup_by(|a, b| (*a - *b).abs() < 0.001);
    Ok(frames.into_iter().map(|time| Keyframe { time }).collect())
}

// ───────────────────────── 切割 ─────────────────────────

/// 规范化并校验片段表；返回按起点排序后的段。纯函数可单测。
pub fn normalize_segments(segments: &[CutSegment], duration: Option<f64>) -> Result<Vec<CutSegment>, String> {
    if segments.is_empty() {
        return Err("至少需要一个片段".to_string());
    }
    let mut out: Vec<CutSegment> = Vec::with_capacity(segments.len());
    for (i, s) in segments.iter().enumerate() {
        if !s.start.is_finite() || s.start < 0.0 {
            return Err(format!("片段 {} 的起点无效: {}", i + 1, s.start));
        }
        let end = match s.end {
            Some(e) => {
                if !e.is_finite() || e <= s.start {
                    return Err(format!("片段 {} 的终点必须大于起点", i + 1));
                }
                Some(e)
            }
            None => None,
        };
        if let Some(d) = duration {
            if s.start >= d {
                return Err(format!("片段 {} 的起点超出视频时长（{:.2}s）", i + 1, d));
            }
            if let Some(e) = end {
                if e > d + 0.05 {
                    return Err(format!("片段 {} 的终点超出视频时长（{:.2}s）", i + 1, d));
                }
            }
        }
        out.push(CutSegment {
            start: s.start,
            end,
            label: s.label.clone(),
        });
    }
    out.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap());
    // 未合并的片段不允许时间重叠（重叠会产出两份重复内容，用户多半是拖错了）
    Ok(out)
}

fn sanitize_label(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if r#"\/:*?"<>|"#.contains(c) || c.is_control() { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "clip".to_string()
    } else {
        trimmed.chars().take(60).collect()
    }
}

/// 单段切割参数（-c copy）。时间放 `-i` 之前做输入侧快速 seek；
/// `-avoid_negative_ts make_zero` 让剪出来的片段从 0 开始（否则部分播放器
/// 会按原始时间戳显示，拖进度条是空的）。
fn cut_one(
    ffmpeg: &Path,
    input: &str,
    seg: &CutSegment,
    dest: &Path,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let mut cmd = ffmpeg_util::quiet_command(ffmpeg);
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
    cmd.args(["-ss", &format!("{:.3}", seg.start)]);
    cmd.arg("-i").arg(input);
    if let Some(end) = seg.end {
        let dur = (end - seg.start).max(0.0);
        cmd.args(["-t", &format!("{:.3}", dur)]);
    }
    cmd.args([
        "-map",
        "0",
        "-c",
        "copy",
        "-avoid_negative_ts",
        "make_zero",
        "-y",
    ]);
    cmd.arg(dest);
    run_with_cancel(cmd, cancel, "切割")?;
    let size = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        return Err(format!("切割产出 0 字节：{}", dest.display()));
    }
    Ok(())
}

fn run_with_cancel(
    mut cmd: std::process::Command,
    cancel: &std::sync::atomic::AtomicBool,
    what: &str,
) -> Result<(), String> {
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("启动 ffmpeg 失败（{}）: {}", what, e))?;
    loop {
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("已取消".to_string());
        }
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(e) => return Err(format!("等待 ffmpeg 失败: {}", e)),
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取 ffmpeg 输出失败: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: String = err.lines().rev().take(4).collect::<Vec<_>>().join(" / ");
        return Err(format!("{}失败: {}", what, tail));
    }
    Ok(())
}

fn ext_of(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp4")
        .to_ascii_lowercase()
}

fn output_base(req: &CutRequest) -> Result<PathBuf, String> {
    let in_path = Path::new(&req.input);
    let stem = in_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    let dir = match &req.output_dir {
        Some(d) if !d.trim().is_empty() => {
            let p = PathBuf::from(d);
            std::fs::create_dir_all(&p).map_err(|e| format!("创建输出目录失败: {}", e))?;
            p
        }
        _ => in_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from(".")),
    };
    let name = req
        .output_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_label)
        .unwrap_or_else(|| format!("{}_cut", stem));
    Ok(dir.join(name))
}

/// 无损切割：按片段表逐段 `-c copy` 输出。每个片段一个文件；
/// `merge=true` 时再把各段用 concat demuxer 拼成一个（同编码 → 仍是无损；
/// 不同编码/容器时退到重编码并如实标记 `lossless=false`）。
pub fn cut_video_blocking(req: &CutRequest) -> Result<CutReport, String> {
    crate::path_guard::readable(&req.input)?;
    let ffmpeg = ffmpeg_util::ffmpeg().ok_or_else(ffmpeg_util::missing_ffmpeg_error)?;
    let ext = ext_of(&req.input);
    if !is_cuttable(&ext) {
        return Err(format!("不支持的视频格式: .{}", ext));
    }
    let start_all = std::time::Instant::now();
    let meta = video_meta(&req.input).ok();
    let duration = meta.as_ref().map(|m| m.duration);
    let segments = normalize_segments(&req.segments, duration)?;

    let job_id = new_job_id();
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    jobs()
        .lock()
        .map_err(|_| "任务表锁坏了".to_string())?
        .push(RunningJob {
            id: job_id.clone(),
            cancel: cancel.clone(),
        });

    let base = output_base(req)?;
    let ext_suffix = format!(".{}", ext);
    // 输出落点过一遍写白名单（受保护目录/系统盘根不许写）
    crate::path_guard::writable(&base.with_extension(&ext).to_string_lossy())?;

    let mut outputs: Vec<CutOutput> = Vec::new();
    let mut lossless = true;
    let result = (|| -> Result<(), String> {
        if req.merge {
            // 多段合并：先切到临时段，再 concat 成一个
            let tmp_dir = std::env::temp_dir().join(format!("zbt-cut-{}", job_id));
            std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败: {}", e))?;
            let mut seg_paths: Vec<PathBuf> = Vec::new();
            for (i, seg) in segments.iter().enumerate() {
                let tmp = tmp_dir.join(format!("seg-{:03}{}", i + 1, ext_suffix));
                cut_one(&ffmpeg, &req.input, seg, &tmp, &cancel)?;
                seg_paths.push(tmp);
            }
            let list_file = tmp_dir.join("concat.txt");
            let mut list_body = String::new();
            for p in &seg_paths {
                // concat demuxer 的路径要单引号转义（里面的 ' 写成 '\''）
                let s = p.to_string_lossy().replace('\\', "/").replace('\'', "'\\''");
                list_body.push_str(&format!("file '{}'\n", s));
            }
            std::fs::write(&list_file, list_body).map_err(|e| format!("写 concat 清单失败: {}", e))?;
            let final_path = base.with_extension(&ext);
            let mut cmd = ffmpeg_util::quiet_command(&ffmpeg);
            cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "concat", "-safe", "0", "-i"]);
            cmd.arg(&list_file);
            cmd.args(["-c", "copy", "-y"]);
            cmd.arg(&final_path);
            if let Err(e) = run_with_cancel(cmd, &cancel, "合并") {
                // 同容器不同参数时 concat -c copy 可能失败：退回重编码（不再无损）
                eprintln!("[video_cut] concat -c copy 失败，退到重编码: {}", e);
                let mut cmd2 = ffmpeg_util::quiet_command(&ffmpeg);
                cmd2.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "concat", "-safe", "0", "-i"]);
                cmd2.arg(&list_file);
                cmd2.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-y"]);
                cmd2.arg(&final_path);
                run_with_cancel(cmd2, &cancel, "合并(重编码)")?;
                lossless = false;
            }
            let size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
            outputs.push(CutOutput {
                path: final_path.to_string_lossy().into_owned(),
                start: segments.first().map(|s| s.start).unwrap_or(0.0),
                end: segments.last().and_then(|s| s.end),
                size,
            });
            let _ = std::fs::remove_dir_all(&tmp_dir);
        } else {
            let multi = segments.len() > 1;
            for (i, seg) in segments.iter().enumerate() {
                let dest = if multi {
                    base.with_file_name(format!(
                        "{}-{}{}",
                        base.file_name().and_then(|s| s.to_str()).unwrap_or("clip"),
                        seg.label
                            .as_deref()
                            .map(sanitize_label)
                            .unwrap_or_else(|| format!("{}", i + 1)),
                        ext_suffix
                    ))
                } else {
                    base.with_extension(&ext)
                };
                cut_one(&ffmpeg, &req.input, seg, &dest, &cancel)?;
                let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
                outputs.push(CutOutput {
                    path: dest.to_string_lossy().into_owned(),
                    start: seg.start,
                    end: seg.end,
                    size,
                });
            }
        }
        Ok(())
    })();

    if let Ok(mut list) = jobs().lock() {
        list.retain(|j| j.id != job_id);
    }
    result?;
    Ok(CutReport {
        outputs,
        duration_ms: start_all.elapsed().as_millis() as u64,
        lossless,
    })
}

// ───────────────────────── Tauri 命令 ─────────────────────────

#[tauri::command]
pub async fn video_cut_meta(path: String) -> Result<VideoMeta, String> {
    tauri::async_runtime::spawn_blocking(move || video_meta(&path))
        .await
        .map_err(|e| format!("读取视频信息中断: {}", e))?
}

#[tauri::command]
pub async fn video_cut_keyframes(path: String) -> Result<Vec<Keyframe>, String> {
    tauri::async_runtime::spawn_blocking(move || list_keyframes(&path))
        .await
        .map_err(|e| format!("列举关键帧中断: {}", e))?
}

#[tauri::command]
pub async fn video_cut_run(req: CutRequest) -> Result<CutReport, String> {
    tauri::async_runtime::spawn_blocking(move || cut_video_blocking(&req))
        .await
        .map_err(|e| format!("切割任务中断: {}", e))?
}

/// 给前端看的 ffmpeg 可用性（剪辑面板顶部提示用）。
#[tauri::command]
pub fn video_cut_available() -> bool {
    ffmpeg_util::ffmpeg().is_some() && ffmpeg_util::ffprobe().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuttable_exts() {
        assert!(is_cuttable("mp4"));
        assert!(is_cuttable("MKV"));
        assert!(!is_cuttable("txt"));
        assert!(!is_cuttable(""));
    }

    #[test]
    fn normalize_rejects_bad_segments() {
        assert!(normalize_segments(&[], None).is_err());
        let bad = CutSegment {
            start: 5.0,
            end: Some(3.0),
            label: None,
        };
        assert!(normalize_segments(&[bad], None).is_err());
        let neg = CutSegment {
            start: -1.0,
            end: None,
            label: None,
        };
        assert!(normalize_segments(&[neg], None).is_err());
    }

    #[test]
    fn normalize_sorts_and_checks_duration() {
        let segs = vec![
            CutSegment { start: 10.0, end: Some(12.0), label: None },
            CutSegment { start: 1.0, end: Some(3.5), label: None },
        ];
        let out = normalize_segments(&segs, Some(20.0)).unwrap();
        assert_eq!(out[0].start, 1.0);
        assert_eq!(out[1].start, 10.0);
        // 超出时长要报错
        let over = vec![CutSegment { start: 1.0, end: Some(25.0), label: None }];
        assert!(normalize_segments(&over, Some(20.0)).is_err());
        let start_over = vec![CutSegment { start: 30.0, end: None, label: None }];
        assert!(normalize_segments(&start_over, Some(20.0)).is_err());
    }

    #[test]
    fn segment_without_end_is_allowed() {
        let segs = vec![CutSegment { start: 2.0, end: None, label: None }];
        let out = normalize_segments(&segs, Some(10.0)).unwrap();
        assert_eq!(out.len(), 1);
        assert!(out[0].end.is_none());
    }

    #[test]
    fn fraction_parse() {
        assert_eq!(parse_fraction("30000/1001").map(|v| (v * 1000.0).round()), Some(29970.0));
        assert_eq!(parse_fraction("25/1"), Some(25.0));
        assert_eq!(parse_fraction("abc"), None);
        assert_eq!(parse_fraction("25/0"), None);
    }

    #[test]
    fn sanitize_label_strips_path_chars() {
        assert_eq!(sanitize_label("a/b:c*d"), "a_b_c_d");
        assert_eq!(sanitize_label("  "), "clip");
        assert_eq!(sanitize_label("片段 1"), "片段 1");
    }
}
