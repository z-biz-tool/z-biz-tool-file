//! OCR（光学字符识别）—— 离线优先，对标 Umi-OCR 的核心能力面：
//! **单图 / 批量 / PDF 逐页 / 截屏取字**，全部走进程内 PP-OCRv6（oar-ocr），
//! 不依赖系统装 Tesseract（那套只在用户显式指定 `language` 且本机装了时才用）。
//!
//! 引擎本体在 [`crate::kb_app::ocr`]（OnceLock 单例，模型首次从 ModelScope 拉
//! 到 `~/.oar`，之后完全离线）。这里只做命令层与「多模态来源 → 图片」的拆解：
//!
//! - [`ocr_image`]：图片直识。保留原命令签名（`path`, `language`）以兼容
//!   旧调用方；`language` 为空/`"auto"`/`"chi_sim+eng"` 走内嵌 PP-OCR，
//!   其它值且本机有 tesseract 时才走外部命令（不把老用户锁死）。
//! - [`ocr_pdf`]：给 PDF 逐页 OCR。文字层为空/扫描件时把内嵌整页图抽出来
//!   逐页识，页间加分页标记；文字层完整的 PDF 直接用文字层（不烧推理）。
//! - [`ocr_undress_watermark`]：Umi-OCR「去水印」的等价物 —— 去除文字上的
//!   固定水印/干扰线不靠图像修复，而是**只保留正文区的检测框**（给出要排除的
//!   区域列表，按框过滤）。纯函数在 [`filter_boxes_excluding`] 里，可单测。
//! - [`ocr_screenshot`]：截屏取字 —— 抓主屏 → OCR → 文本返回（前端复制即可）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::kb_app::ocr as engine;

/// OCR 进程内的模型引擎单例来自 `kb_app::ocr`（PP-OCRv6，OnceLock 单例）。

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrResult {
    pub text: String,
    pub confidence: f32,
    pub language: String,
    pub duration_ms: u64,
    /// 逐框结果（坐标为图片像素）；旧前端忽略该字段即可
    #[serde(default)]
    pub boxes: Vec<OcrBox>,
}

/// 单个识别框（前端画叠加层用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrBox {
    pub text: String,
    /// 0-100
    pub confidence: f32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// OCR 支持的语言
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrLanguage {
    pub code: String,
    pub name: String,
}

/// 获取 OCR 支持的语言列表。
/// 内嵌 PP-OCRv6 是多语种联合模型（中/英/日/韩/拉丁/西里尔…），不再按语言
/// 分包；列表保留给前端下拉展示，主推 `auto`。
#[tauri::command]
pub fn list_ocr_languages() -> Vec<OcrLanguage> {
    vec![
        OcrLanguage {
            code: "auto".into(),
            name: "自动（内置 PP-OCRv6，中英日韩等）".into(),
        },
        OcrLanguage {
            code: "chi_sim+eng".into(),
            name: "中文+英文（推荐）".into(),
        },
        OcrLanguage {
            code: "eng".into(),
            name: "英语".into(),
        },
        OcrLanguage {
            code: "chi_sim".into(),
            name: "简体中文".into(),
        },
        OcrLanguage {
            code: "chi_tra".into(),
            name: "繁体中文".into(),
        },
        OcrLanguage {
            code: "jpn".into(),
            name: "日语".into(),
        },
        OcrLanguage {
            code: "kor".into(),
            name: "韩语".into(),
        },
    ]
}

/// 检查系统 Tesseract 是否已安装（仅作兼容降级路径的探测）。
#[tauri::command]
pub fn check_tesseract() -> bool {
    Command::new("tesseract")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 内嵌 OCR 引擎（PP-OCRv6）是否可用 —— 不触发模型下载，只查本地缓存。
#[tauri::command]
pub fn ocr_engine_status() -> OcrEngineStatus {
    let cached = engine::model_cache_ready();
    OcrEngineStatus {
        engine: "pp-ocrv6".into(),
        model_cached: cached,
        tesseract: check_tesseract(),
        model_dir: engine::model_cache_dir().to_string_lossy().into_owned(),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrEngineStatus {
    pub engine: String,
    pub model_cached: bool,
    pub tesseract: bool,
    pub model_dir: String,
}

/// `language` 该走哪条引擎路径。
/// - 空 / auto / 推荐组合 → 内嵌引擎（零依赖离线，默认）；
/// - 其它语言码 → 仅当本机有 tesseract 时走外部命令，否则仍回落内嵌引擎
///   （内嵌模型本身多语种，回落比直接报错有用）。
fn use_tesseract(language: &str) -> bool {
    let lang = language.trim().to_ascii_lowercase();
    if lang.is_empty() || lang == "auto" || lang == "chi_sim+eng" {
        return false;
    }
    check_tesseract()
}

fn from_engine_out(out: engine::OcrOutput, language: String, start: std::time::Instant) -> OcrResult {
    OcrResult {
        text: out.text,
        confidence: out.confidence.unwrap_or(0.0),
        language,
        duration_ms: start.elapsed().as_millis() as u64,
        boxes: out
            .boxes
            .into_iter()
            .map(|b| OcrBox {
                text: b.text,
                confidence: b.confidence,
                x: b.x,
                y: b.y,
                w: b.w,
                h: b.h,
            })
            .collect(),
    }
}

/// 对图片执行 OCR：默认走离线 PP-OCRv6（进程内）；显式指定他国语言且装了
/// tesseract 时走外部命令。整个推理丢进 spawn_blocking，不堵 IPC 线程。
#[tauri::command]
pub async fn ocr_image(path: String, language: String) -> Result<OcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_image_blocking(&path, &language))
        .await
        .map_err(|e| format!("OCR 任务中断: {}", e))?
}

pub fn ocr_image_blocking(path: &str, language: &str) -> Result<OcrResult, String> {
    let file_path = Path::new(path);
    if !file_path.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    let start = std::time::Instant::now();
    if use_tesseract(language) {
        return ocr_with_tesseract(file_path, language, start);
    }
    crate::path_guard::readable(path)?;
    let out = engine::ocr_image_detailed(file_path)?;
    Ok(from_engine_out(out, language.to_string(), start))
}

fn ocr_with_tesseract(file_path: &Path, language: &str, start: std::time::Instant) -> Result<OcrResult, String> {
    let mut cmd = crate::ffmpeg_util::quiet_command("tesseract");
    cmd.arg(file_path).arg("stdout").args(["-l", language]);
    let output = cmd
        .output()
        .map_err(|e| format!("执行 tesseract 失败: {}（请确认系统已安装）", e))?;
    if !output.status.success() {
        return Err(format!(
            "tesseract 失败: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok(OcrResult {
        text,
        confidence: parse_confidence(&stderr),
        language: language.to_string(),
        duration_ms: start.elapsed().as_millis() as u64,
        boxes: Vec::new(),
    })
}

fn parse_confidence(stderr: &str) -> f32 {
    for line in stderr.lines() {
        if let Some(rest) = line.strip_prefix("Confidence: ") {
            if let Ok(v) = rest.trim().parse::<f32>() {
                return v;
            }
        }
    }
    75.0
}

/// 单页 OCR 的产物。
#[derive(Debug, Clone, Serialize)]
pub struct OcrPage {
    /// 1 起的页码（对应 PDF 原始页序）
    pub page: u32,
    pub text: String,
    pub confidence: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrPdfResult {
    pub text: String,
    pub confidence: f32,
    pub pages: Vec<OcrPage>,
    /// "text-layer"（有文字层直读）或 "pp-ocr"（逐页识别）
    pub source: String,
    pub duration_ms: u64,
}

/// PDF 的 OCR：文字层完整的直接返回文字层；扫描件把内嵌整页图抽出来逐页
/// OCR（页间加 `--- 第 N 页 ---` 标记）。`page` 传 0 表示全部页；>0 只识别
/// 那一页（文字层路径也按页截取）。
#[tauri::command]
pub async fn ocr_pdf(path: String, language: String, page: u32) -> Result<OcrPdfResult, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_pdf_blocking(&path, &language, page))
        .await
        .map_err(|e| format!("PDF OCR 任务中断: {}", e))?
}

pub fn ocr_pdf_blocking(path: &str, _language: &str, page: u32) -> Result<OcrPdfResult, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    crate::path_guard::readable(path)?;
    let start = std::time::Instant::now();
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext != "pdf" {
        return Err(format!("不是 PDF 文件: {}", path));
    }

    // 先看文字层：够多就直接用（不烧推理），按 `--- 第 N 页 ---` 类似的分页做切
    let text_layer = cap_doc::extract_pdf_text(path).unwrap_or_default();
    if !engine::text_layer_looks_empty(&text_layer) {
        let pages = split_text_layer_pages(&text_layer);
        let filtered: Vec<OcrPage> = pages
            .into_iter()
            .filter(|pg| page == 0 || pg.page == page)
            .collect();
        if !filtered.is_empty() {
            let text = filtered
                .iter()
                .map(|pg| format!("--- 第 {} 页 ---\n\n{}", pg.page, pg.text.trim()))
                .collect::<Vec<_>>()
                .join("\n\n");
            return Ok(OcrPdfResult {
                text,
                confidence: 100.0,
                pages: filtered
                    .into_iter()
                    .map(|pg| OcrPage {
                        page: pg.page,
                        text: pg.text,
                        confidence: 100.0,
                    })
                    .collect(),
                source: "text-layer".into(),
                duration_ms: start.elapsed().as_millis() as u64,
            });
        }
    }

    // 扫描件：抽内嵌整页图逐页 OCR。cap-doc 按文档内对象序输出图片，
    // 与页码一一对应（扫描件每页一张图）；page>0 时只认第 page 张。
    let out_dir = std::env::temp_dir().join(format!(
        "zbt-ocr-pdf-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    let report = {
        let input = path.to_string();
        let dir = out_dir.to_string_lossy().into_owned();
        cap_doc::extract_pdf_images_blocking(input, dir)?
    };
    let images = report.images;
    if images.is_empty() {
        let _ = std::fs::remove_dir_all(&out_dir);
        return Err("PDF 既没有文字层也抽不出内嵌图片，无法 OCR".to_string());
    }
    let mut pages: Vec<OcrPage> = Vec::new();
    let mut conf_sum = 0.0f32;
    let mut conf_n = 0usize;
    for (i, img) in images.iter().enumerate() {
        let page_no = (i + 1) as u32;
        if page > 0 && page_no != page {
            continue;
        }
        match engine::ocr_image_detailed(Path::new(img)) {
            Ok(out) => {
                if let Some(c) = out.confidence {
                    conf_sum += c;
                    conf_n += 1;
                }
                pages.push(OcrPage {
                    page: page_no,
                    text: out.text,
                    confidence: out.confidence.unwrap_or(0.0),
                });
            }
            Err(e) => {
                pages.push(OcrPage {
                    page: page_no,
                    text: format!("（第 {} 页识别失败: {}）", page_no, e),
                    confidence: 0.0,
                });
            }
        }
    }
    let _ = std::fs::remove_dir_all(&out_dir);
    if pages.is_empty() {
        return Err(format!("PDF 里没有第 {} 页", page));
    }
    let text = pages
        .iter()
        .map(|pg| format!("--- 第 {} 页 ---\n\n{}", pg.page, pg.text.trim()))
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(OcrPdfResult {
        text,
        confidence: if conf_n > 0 { conf_sum / conf_n as f32 } else { 0.0 },
        pages,
        source: "pp-ocr".into(),
        duration_ms: start.elapsed().as_millis() as u64,
    })
}

/// 文字层分页：cap-doc 的 `extract_pdf_text` 输出里页与页之间以换页符或
/// 连续空行分隔不稳定，这里按 form-feed (`\x0c`) 优先切，没有就整份当一页。
fn split_text_layer_pages(text: &str) -> Vec<OcrPage> {
    let parts: Vec<&str> = if text.contains('\x0c') {
        text.split('\x0c').collect()
    } else {
        vec![text]
    };
    parts
        .into_iter()
        .enumerate()
        .map(|(i, t)| OcrPage {
            page: (i + 1) as u32,
            text: t.to_string(),
            confidence: 100.0,
        })
        .collect()
}

// ───────────────────────── 去水印（按框过滤） ─────────────────────────

/// 要排除的矩形区域（图片像素坐标）。
#[derive(Debug, Clone, Deserialize)]
pub struct ExcludeRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// 框与排除区有重叠（中心或任意交点落入即算）。
fn box_hits_exclude(b: &OcrBox, r: &ExcludeRect) -> bool {
    let cx = b.x + b.w / 2.0;
    let cy = b.y + b.h / 2.0;
    let inside = cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h;
    if inside {
        return true;
    }
    // 相交检测（AABB）
    !(b.x + b.w < r.x || b.x > r.x + r.w || b.y + b.h < r.y || b.y > r.y + r.h)
}

/// 纯函数：按排除区过滤 OCR 框（去水印/去干扰的等价物），返回剩余框拼出的文本。
pub fn filter_boxes_excluding(boxes: &[OcrBox], excludes: &[ExcludeRect]) -> String {
    let mut kept: Vec<&OcrBox> = boxes
        .iter()
        .filter(|b| !excludes.iter().any(|r| box_hits_exclude(b, r)))
        .collect();
    // 阅读顺序重建：y 容差内视为同一行，行内按 x 排
    if kept.is_empty() {
        return String::new();
    }
    let mut heights: Vec<f32> = kept.iter().map(|b| b.h).collect();
    heights.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = heights[heights.len() / 2].max(10.0);
    let tol = median * 0.6;
    kept.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap().then(a.x.partial_cmp(&b.x).unwrap()));
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_y = f32::NEG_INFINITY;
    for b in kept {
        if !cur.is_empty() && b.y - cur_y > tol {
            out.push(std::mem::take(&mut cur));
        } else if !cur.is_empty() {
            cur.push(' ');
        }
        cur.push_str(b.text.trim());
        cur_y = b.y;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out.join("\n")
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrExcludeResult {
    pub text: String,
    pub kept: usize,
    pub dropped: usize,
    pub duration_ms: u64,
}

/// 去水印 OCR：识别后把落在排除区里的框丢掉，返回干净文本。
#[tauri::command]
pub async fn ocr_undress_watermark(
    path: String,
    language: String,
    excludes: Vec<ExcludeRect>,
) -> Result<OcrExcludeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let start = std::time::Instant::now();
        let res = ocr_image_blocking(&path, &language)?;
        let total = res.boxes.len();
        let text = filter_boxes_excluding(&res.boxes, &excludes);
        let dropped = res
            .boxes
            .iter()
            .filter(|b| excludes.iter().any(|r| box_hits_exclude(b, r)))
            .count();
        Ok(OcrExcludeResult {
            text,
            kept: total - dropped,
            dropped,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| format!("去水印 OCR 任务中断: {}", e))?
}

// ───────────────────────── 截屏取字 ─────────────────────────

/// 截图成品（dataURL）直接 OCR：Umi-OCR「截图后立刻取字」的等价物。
/// 前端遮罩层拿裁剪+标注后的 PNG dataURL 调它，不落用户目录、临时文件即删。
#[tauri::command]
pub async fn screenshot_ocr(data_url: String, language: Option<String>) -> Result<OcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let start = std::time::Instant::now();
        let raw = data_url
            .strip_prefix("data:image/png;base64,")
            .ok_or_else(|| "不是 PNG dataURL".to_string())?;
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw)
            .map_err(|e| format!("解码 PNG 失败: {}", e))?;
        let tmp = std::env::temp_dir().join(format!(
            "zbt-shot-ocr-{}.png",
            now_ms_local()
        ));
        std::fs::write(&tmp, &bytes).map_err(|e| format!("落盘失败: {}", e))?;
        let out = engine::ocr_image_detailed(&tmp);
        let _ = std::fs::remove_file(&tmp);
        let out = out?;
        Ok(from_engine_out(
            out,
            language.unwrap_or_else(|| "auto".to_string()),
            start,
        ))
    })
    .await
    .map_err(|e| format!("截图取字任务中断: {}", e))?
}

fn now_ms_local() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrScreenshotResult {
    pub text: String,
    pub confidence: f32,
    pub width: u32,
    pub height: u32,
    pub duration_ms: u64,
}

/// Umi-OCR「截屏识别」的等价物：抓主屏 → 离线 OCR → 返回文本（前端弹窗展示/复制）。
#[tauri::command]
pub async fn ocr_screenshot() -> Result<OcrScreenshotResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let start = std::time::Instant::now();
        let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {}", e))?;
        let screen = screens
            .first()
            .ok_or_else(|| "没有可用的显示器".to_string())?;
        let image = screen.capture().map_err(|e| format!("抓屏失败: {}", e))?;
        let (width, height) = (image.width(), image.height());
        let tmp: PathBuf = std::env::temp_dir().join(format!(
            "zbt-ocr-shot-{}.png",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ));
        image
            .save(&tmp)
            .map_err(|e| format!("截屏落盘失败: {}", e))?;
        let out = engine::ocr_image_detailed(&tmp);
        let _ = std::fs::remove_file(&tmp);
        let out = out?;
        Ok(OcrScreenshotResult {
            text: out.text,
            confidence: out.confidence.unwrap_or(0.0),
            width,
            height,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| format!("截屏取字任务中断: {}", e))?
}

// ─────────────────────────── 二维码识别（Umi-OCR 的 QR 解码） ───────────────────────────

/// 一张图里解出的一个二维码。
#[derive(Debug, Clone, Serialize)]
pub struct QrCode {
    /// 二维码内容（URL / 文本 / 名片串…）
    pub text: String,
    /// 外接框（图片像素坐标；四条边的最小/最大）
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// 把任意图片转成灰度矩阵（0=黑，255=白），供 rqrr 定位。
///
/// 为什么不用 rqrr 自带的 img 集成：它依赖 image 0.24，本仓是 0.25，
/// 两个版本的类型互不兼容（上一轮 screenshots crate 的同款坑）。
/// 所以关掉 rqrr 的 default-features，自己用同名灰度化喂 `prepare_from_greyscale`。
fn to_greyscale(img: &image::DynamicImage) -> (Vec<u8>, usize, usize) {
    let gray = img.to_luma8();
    let (w, h) = (gray.width() as usize, gray.height() as usize);
    (gray.into_raw(), w, h)
}

/// 从一张已加载的图片里解出全部二维码（纯函数，可单测）。
///
/// 为什么不用 `PreparedImage::prepare_from_greyscale(w, h, fill)` 的闭包取值：
/// 闭包里逐像素查 `Vec<u8>` 要跨边界做一次 `Vec<u8>` 的借用，这里直接传给
/// `Vec<u8>` 版本更省事（rqrr 提供 `prepare_from_greyscale` 与 `from_vec` 两条路，
/// 本仓用 `prepare_from_greyscale` 闭包写法与它 0.9 的公开 API 对齐）。
pub fn decode_qr_from_rgba(gray: &[u8], width: usize, height: usize) -> Vec<QrCode> {
    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(width, height, |x, y| {
        gray.get(y * width + x).copied().unwrap_or(255)
    });
    let grids = prepared.detect_grids();
    let mut out = Vec::new();
    for grid in grids {
        let Ok((_meta, content)) = grid.decode() else {
            // 定位到但解不开（残缺/反光/被遮挡）：跳过，不报错
            continue;
        };
        // bounds 四个角（左上、右上、右下、左下）取外接框
        let xs: Vec<i32> = grid.bounds.iter().map(|p| p.x).collect();
        let ys: Vec<i32> = grid.bounds.iter().map(|p| p.y).collect();
        let (min_x, max_x) = (xs.iter().min().copied().unwrap_or(0), xs.iter().max().copied().unwrap_or(0));
        let (min_y, max_y) = (ys.iter().min().copied().unwrap_or(0), ys.iter().max().copied().unwrap_or(0));
        out.push(QrCode {
            text: content,
            x: min_x as f32,
            y: min_y as f32,
            w: (max_x - min_x) as f32,
            h: (max_y - min_y) as f32,
        });
    }
    out
}

/// 识别图片里的二维码（离线、纯 Rust，无外部进程）。
#[tauri::command]
pub async fn ocr_qr_codes(path: String) -> Result<Vec<QrCode>, String> {
    tauri::async_runtime::spawn_blocking(move || qr_codes_blocking(&path))
        .await
        .map_err(|e| format!("二维码识别任务中断: {}", e))?
}

pub fn qr_codes_blocking(path: &str) -> Result<Vec<QrCode>, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    crate::path_guard::readable(path)?;
    let img = image::open(p).map_err(|e| format!("打开图片失败: {}", e))?;
    let (gray, w, h) = to_greyscale(&img);
    Ok(decode_qr_from_rgba(&gray, w, h))
}

/// 用系统默认浏览器打开二维码里的链接。
///
/// 二维码内容来自外部图片、不可信，所以**只放行 http/https**：
/// 其他 scheme（file:/javascript:/ms-settings: 等）一律拒绝，避免借「扫码」触发本地协议。
#[tauri::command]
pub fn open_qr_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("只允许打开 http/https 链接".to_string());
    }
    opener::open(trimmed).map_err(|e| format!("打开链接失败: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(text: &str, x: f32, y: f32, w: f32, h: f32) -> OcrBox {
        OcrBox {
            text: text.into(),
            confidence: 90.0,
            x,
            y,
            w,
            h,
        }
    }

    #[test]
    fn exclude_filters_boxes_and_rebuilds_reading_order() {
        let boxes = vec![
            b("水印", 10.0, 10.0, 50.0, 20.0),
            b("正文第一行", 10.0, 100.0, 200.0, 20.0),
            b("右侧词", 250.0, 102.0, 60.0, 20.0),
            b("正文第二行", 10.0, 160.0, 180.0, 20.0),
        ];
        let excludes = vec![ExcludeRect {
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 40.0,
        }];
        let text = filter_boxes_excluding(&boxes, &excludes);
        assert!(!text.contains("水印"), "排除区内的框应被丢掉: {text}");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "{text}");
        assert!(lines[0].contains("正文第一行") && lines[0].contains("右侧词"));
        assert!(lines[1].contains("正文第二行"));
    }

    #[test]
    fn exclude_without_overlap_keeps_everything() {
        let boxes = vec![b("A", 0.0, 0.0, 10.0, 10.0), b("B", 20.0, 0.0, 10.0, 10.0)];
        let text = filter_boxes_excluding(&boxes, &[]);
        assert_eq!(text, "A B");
    }

    #[test]
    fn use_tesseract_only_for_explicit_foreign_language() {
        assert!(!use_tesseract(""));
        assert!(!use_tesseract("auto"));
        assert!(!use_tesseract("chi_sim+eng"));
    }

    #[test]
    fn text_layer_pages_split_on_form_feed() {
        let pages = split_text_layer_pages("第一页\x0c第二页\x0c第三页");
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[1].page, 2);
        assert_eq!(pages[1].text, "第二页");
        let single = split_text_layer_pages("没有分页符");
        assert_eq!(single.len(), 1);
    }

    #[test]
    fn qr_codes_decode_roundtrip() {
        // 用 qrcode 编一张码 → 放大 6 倍并留 4 格静区 → rqrr 解回来
        use qrcode::Color as QrColor;
        let payload = "https://example.com/zbt-qr?hello=1";
        let code = qrcode::QrCode::with_error_correction_level(payload.as_bytes(), qrcode::EcLevel::M)
            .expect("编码二维码");
        let n = code.width();
        let (scale, quiet) = (6usize, 4usize);
        let dim = (n + quiet * 2) * scale;
        let mut gray = vec![255u8; dim * dim];
        for y in 0..n {
            for x in 0..n {
                if code[(x, y)] == QrColor::Dark {
                    for py in 0..scale {
                        for px in 0..scale {
                            let gx = (x + quiet) * scale + px;
                            let gy = (y + quiet) * scale + py;
                            gray[gy * dim + gx] = 0;
                        }
                    }
                }
            }
        }
        let found = decode_qr_from_rgba(&gray, dim, dim);
        assert_eq!(found.len(), 1, "应恰好解出 1 个二维码");
        assert_eq!(found[0].text, payload);
        assert!(found[0].w > 0.0 && found[0].h > 0.0, "外接框应有尺寸");
    }

    #[test]
    fn qr_decode_returns_empty_for_plain_image() {
        // 纯色图没有二维码：应返回空而不是报错
        let gray = vec![255u8; 64 * 64];
        assert!(decode_qr_from_rgba(&gray, 64, 64).is_empty());
    }
}
