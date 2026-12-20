//! 文档类命令的薄封装层。
//!
//! 解析与操作逻辑已下沉到 `cap-doc`（`z-biz-tool-capability/crates/cap-doc`）。
//! 本模块只剩两件事，且这两件事**都属于本仓的策略，不属于原语层**：
//!
//! 1. **安全校验**：所有路径先过 [`path_guard`]。读黑名单 / 写黑名单 / 敏感目录
//!    拒绝 / 相对路径拒绝是本仓的安全策略，cap-doc 的 `paths` 只查「文件存在」。
//!    这是搬迁时最容易漏的一处：原实现把 `path_guard::readable/writable` 写在
//!    解析函数内部，随函数一起被搬走就会**静默丢守卫**。因此这里显式前置。
//! 2. **线程调度**：压缩 / 水印 / 抽图是整篇文档级的重编码，同步跑会卡死窗口，
//!    统一挪到 blocking 池。
//!
//! ## 为什么拆出 `*_checked`
//!
//! 每个重活命令都有一个同步的 `*_checked`（守卫 → 调 cap-doc），async 命令只是
//! 把它丢进 blocking 池。这样 `test_bridge` 能在**不 await** 的前提下验证
//! 「命令层真的过守卫了」——而守卫测试恰恰必须留在本仓，不能留在原语层。
//!
//! ## 一处有意的行为收紧
//!
//! `parse_epub` / `parse_mobi` / `get_epub_cover` 原本只做 `path.exists()`，
//! 没有过 `path_guard`（是历史遗漏）。这里补上 `readable`，与本仓其它读命令一致。
//! 属于收紧，不影响正常书籍路径。

use crate::path_guard;
use cap_doc::{CompressReport, EpubBook, ExtractReport, PdfMeta, PdfPageInfo};

// ───────────────────────── 图片 → PDF（看图器导出） ─────────────────────────

/// 图片列表合成一份 PDF（每图一页）。JPEG 直嵌零损失，其余格式重编码 JPEG。
#[tauri::command]
pub async fn images_to_pdf(
    input_paths: Vec<String>,
    output_path: String,
) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || images_to_pdf_checked(input_paths, output_path))
        .await
        .map_err(|e| format!("导出任务中断: {}", e))?
}

/// 同步版本：逐张过读守卫 → 输出过写守卫 → 调 cap-doc。
pub fn images_to_pdf_checked(
    input_paths: Vec<String>,
    output_path: String,
) -> Result<u32, String> {
    // 与 merge_pdfs 同一条策略链：输入逐个过读守卫，输出过写守卫。
    // 空列表由 cap-doc 报「至少需要一张图片」，措辞不在这里漂移。
    for path in &input_paths {
        path_guard::readable(path)?;
    }
    path_guard::writable(&output_path)?;
    cap_doc::images_to_pdf_blocking(&input_paths, &output_path, 92)
}

// ───────────────────────── PDF · 只读 ─────────────────────────

#[tauri::command]
pub fn get_pdf_pages(path: &str) -> Result<Vec<PdfPageInfo>, String> {
    path_guard::readable(path)?;
    cap_doc::get_pdf_pages(path)
}

#[tauri::command]
pub fn extract_pdf_text(path: &str) -> Result<String, String> {
    path_guard::readable(path)?;
    cap_doc::extract_pdf_text(path)
}

#[tauri::command]
pub fn get_pdf_metadata(path: &str) -> Result<PdfMeta, String> {
    path_guard::readable(path)?;
    cap_doc::get_pdf_metadata(path)
}

// ───────────────────────── PDF · 写操作 ─────────────────────────

#[tauri::command]
pub fn merge_pdfs(input_paths: Vec<String>, output_path: String) -> Result<u32, String> {
    // 输入逐个过读守卫，输出过写守卫 —— 与搬迁前同一条策略链。
    // 空/单元素输入由 cap-doc 自己报「合并至少需要两个 PDF」，
    // 所以这里的循环对空输入是空转，错误措辞不会漂移。
    for path in &input_paths {
        path_guard::readable(path)?;
    }
    path_guard::writable(&output_path)?;
    cap_doc::merge_pdfs(input_paths, output_path)
}

#[tauri::command]
pub fn split_pdf(
    input_path: String,
    output_dir: String,
    page_ranges: Vec<[u32; 2]>,
) -> Result<Vec<String>, String> {
    path_guard::readable(&input_path)?;
    // 输出目录先拦：原实现在解析完输入之后才校验输出，这里提到最前
    // （fail fast，且保证「拒绝之前不把敏感目录建出来」）。
    path_guard::writable(&output_dir)?;
    cap_doc::split_pdf(input_path, output_dir, page_ranges)
}

#[tauri::command]
pub fn watermark_pdf(
    input_path: String,
    output_path: String,
    text: String,
    opacity: f64,
) -> Result<u32, String> {
    watermark_pdf_checked(input_path, output_path, text, opacity)
}

/// 同步版本：守卫 → 盖水印。命令层与测试桥共用同一条路径。
pub fn watermark_pdf_checked(
    input_path: String,
    output_path: String,
    text: String,
    opacity: f64,
) -> Result<u32, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::watermark_pdf_blocking(input_path, output_path, text, opacity)
}

#[tauri::command]
pub async fn compress_pdf(
    input_path: String,
    output_path: String,
    quality: Option<u8>,
    max_dimension: Option<u32>,
) -> Result<CompressReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compress_pdf_checked(input_path, output_path, quality, max_dimension)
    })
    .await
    .map_err(|e| format!("压缩任务中断: {}", e))?
}

/// 同步版本：守卫 → 压缩。
pub fn compress_pdf_checked(
    input_path: String,
    output_path: String,
    quality: Option<u8>,
    max_dimension: Option<u32>,
) -> Result<CompressReport, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::compress_pdf_blocking(input_path, output_path, quality, max_dimension)
}

#[tauri::command]
pub async fn extract_pdf_images(
    input_path: String,
    output_dir: String,
) -> Result<ExtractReport, String> {
    tauri::async_runtime::spawn_blocking(move || extract_pdf_images_checked(input_path, output_dir))
        .await
        .map_err(|e| format!("提取任务中断: {}", e))?
}

/// 同步版本：守卫 → 抽图。
pub fn extract_pdf_images_checked(
    input_path: String,
    output_dir: String,
) -> Result<ExtractReport, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_dir)?;
    cap_doc::extract_pdf_images_blocking(input_path, output_dir)
}

// ───────────────────────── EPUB / MOBI ─────────────────────────

#[tauri::command]
pub fn parse_epub(path: &str) -> Result<EpubBook, String> {
    path_guard::readable(path)?;
    cap_doc::parse_epub(path)
}

#[tauri::command]
pub fn parse_mobi(path: &str) -> Result<EpubBook, String> {
    path_guard::readable(path)?;
    cap_doc::parse_mobi(path)
}

/// 统一电子书入口：按扩展名分派到 epub / mobi / azw / azw3 / prc / txt / fb2。
///
/// 前端只调这一个。让每个调用点各记一份扩展名表，那份表早晚会和解析器长歪 ——
/// 那时候表现是「命令成功、章节也有，就是内容不对」，极难定位。
#[tauri::command]
pub fn parse_ebook(path: &str) -> Result<EpubBook, String> {
    path_guard::readable(path)?;
    cap_doc::parse_ebook(path)
}

/// 漫画（CBZ）：把 zip 里的图片解到应用数据目录，返回按阅读顺序排好的路径。
///
/// 不返回 base64 —— 一部漫画几十页、单页几百 KB，内联进 IPC 会让消息涨到几十 MB。
/// 落点必须是 `$APPLOCALDATA`：asset 协议的 scope 只放行 `$HOME` / `$APPLOCALDATA`，
/// 写进 `std::env::temp_dir()`（macOS 下是 /var/folders）前端加载不出来。
#[tauri::command]
pub async fn extract_comic(app: tauri::AppHandle, path: String) -> Result<Vec<String>, String> {
    use tauri::Manager;
    path_guard::readable(&path)?;

    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("定位应用数据目录失败: {}", e))?
        .join("comics");
    let root = root.to_string_lossy().to_string();

    tauri::async_runtime::spawn_blocking(move || cap_doc::extract_comic(&path, &root))
        .await
        .map_err(|e| format!("解压任务中断: {}", e))?
}

#[tauri::command]
pub fn get_epub_cover(path: &str) -> Result<String, String> {
    path_guard::readable(path)?;
    cap_doc::get_epub_cover(path)
}

// ───────────────────────── PDF · 注释与表单（福昕替代 v1） ─────────────────────────
//
// 注释增删 / 便签 / 直显文字 / 涂白改字 / 表单查填。坐标是 PDF 用户空间
// （原点左下角，y 向上，pt），由前端按页高做翻转。写操作走 blocking 池，
// 守卫与其它 PDF 写命令同一条链：readable(输入) + writable(输出)。

#[tauri::command]
pub fn list_pdf_annotations(path: &str) -> Result<Vec<cap_doc::PdfAnnotation>, String> {
    path_guard::readable(path)?;
    cap_doc::list_pdf_annotations(path)
}

#[tauri::command]
pub async fn delete_pdf_annotations(
    input_path: String,
    output_path: String,
    ids: Vec<u32>,
) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_pdf_annotations_checked(input_path, output_path, ids)
    })
    .await
    .map_err(|e| format!("删除注释任务中断: {}", e))?
}

pub fn delete_pdf_annotations_checked(
    input_path: String,
    output_path: String,
    ids: Vec<u32>,
) -> Result<u32, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::delete_pdf_annotations(&input_path, &output_path, ids)
}

#[tauri::command]
pub async fn add_pdf_note(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    text: String,
    author: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        add_pdf_note_checked(input_path, output_path, page, x, y, text, author)
    })
    .await
    .map_err(|e| format!("加便签任务中断: {}", e))?
}

pub fn add_pdf_note_checked(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    text: String,
    author: String,
) -> Result<(), String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::add_pdf_note(&input_path, &output_path, page, x, y, text, author)
}

#[tauri::command]
pub async fn add_pdf_free_text(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    width: f64,
    text: String,
    size: f64,
    author: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        add_pdf_free_text_checked(
            input_path, output_path, page, x, y, width, text, size, author,
        )
    })
    .await
    .map_err(|e| format!("加批注任务中断: {}", e))?
}

pub fn add_pdf_free_text_checked(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    width: f64,
    text: String,
    size: f64,
    author: String,
) -> Result<(), String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::add_pdf_free_text(
        &input_path, &output_path, page, x, y, width, text, size, author,
    )
}

#[tauri::command]
pub async fn cover_pdf_region(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    text: String,
    size: f64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        cover_pdf_region_checked(input_path, output_path, page, x, y, width, height, text, size)
    })
    .await
    .map_err(|e| format!("涂白改字任务中断: {}", e))?
}

pub fn cover_pdf_region_checked(
    input_path: String,
    output_path: String,
    page: u32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    text: String,
    size: f64,
) -> Result<(), String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::cover_pdf_region(
        &input_path, &output_path, page, x, y, width, height, text, size,
    )
}

#[tauri::command]
pub fn list_pdf_form_fields(path: &str) -> Result<Vec<cap_doc::PdfFormField>, String> {
    path_guard::readable(path)?;
    cap_doc::list_pdf_form_fields(path)
}

#[tauri::command]
pub async fn fill_pdf_form_fields(
    input_path: String,
    output_path: String,
    values: Vec<cap_doc::FormFieldValue>,
) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fill_pdf_form_fields_checked(input_path, output_path, values)
    })
    .await
    .map_err(|e| format!("填写表单任务中断: {}", e))?
}

pub fn fill_pdf_form_fields_checked(
    input_path: String,
    output_path: String,
    values: Vec<cap_doc::FormFieldValue>,
) -> Result<u32, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    cap_doc::fill_pdf_form_fields(&input_path, &output_path, values)
}

#[cfg(test)]
mod guard_tests {
    //! 守卫测试必须留在本仓：它们验证的是 `path_guard` 在文档命令上的拦截，
    //! 而这层策略不在 cap-doc 里。搬迁前这些用例写在各个解析模块内部，
    //! 搬走时若不跟着搬回，就等于「静默删掉了安全回归测试」。
    //!
    //! 这里只断言「被拦下」，不需要合法 PDF —— 守卫在解析之前执行。

    use super::*;

    #[test]
    fn read_commands_refuse_system_paths() {
        if !std::path::Path::new("/etc").exists() {
            return;
        }
        for err in [
            get_pdf_pages("/etc/passwd").unwrap_err(),
            extract_pdf_text("/etc/passwd").unwrap_err(),
            get_pdf_metadata("/etc/passwd").unwrap_err(),
            parse_epub("/etc/passwd").unwrap_err(),
            list_pdf_annotations("/etc/passwd").unwrap_err(),
            list_pdf_form_fields("/etc/passwd").unwrap_err(),
        ] {
            assert!(
                err.contains("系统保护") || err.contains("拒绝"),
                "系统目录必须被拦下，实际: {}",
                err
            );
        }
    }

    #[test]
    fn write_commands_refuse_sensitive_destination() {
        let dir = std::env::temp_dir().join(format!("zbiz-docguard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 输入只要「存在」即可：读守卫放行后，写守卫会在解析之前拦下输出。
        let input_path = dir.join("input.pdf");
        std::fs::write(&input_path, b"%PDF-1.4\n%%EOF\n").unwrap();
        let input = input_path.to_string_lossy().to_string();
        let dest = dir.join(".ssh/out.pdf").to_string_lossy().to_string();

        let err = compress_pdf_checked(input.clone(), dest.clone(), Some(70), Some(1600))
            .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "compress 输出未过写守卫: {}",
            err
        );

        let err =
            watermark_pdf_checked(input.clone(), dest.clone(), "x".into(), 0.3).expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "watermark 输出未过写守卫: {}",
            err
        );

        // 注释/表单这批写命令走同一条链，别在新增时漏守卫
        let err = delete_pdf_annotations_checked(input.clone(), dest.clone(), vec![1])
            .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "delete_annot 输出未过写守卫: {}",
            err
        );
        let err = add_pdf_note_checked(input.clone(), dest.clone(), 1, 0.0, 0.0, "t".into(), "a".into())
            .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "add_note 输出未过写守卫: {}",
            err
        );
        let err = add_pdf_free_text_checked(
            input.clone(),
            dest.clone(),
            1,
            0.0,
            0.0,
            100.0,
            "t".into(),
            12.0,
            "a".into(),
        )
        .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "free_text 输出未过写守卫: {}",
            err
        );
        let err = cover_pdf_region_checked(
            input.clone(),
            dest.clone(),
            1,
            0.0,
            0.0,
            10.0,
            10.0,
            String::new(),
            12.0,
        )
        .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "cover 输出未过写守卫: {}",
            err
        );
        let err = fill_pdf_form_fields_checked(
            input,
            dest,
            vec![cap_doc::FormFieldValue {
                name: "f".into(),
                value: "v".into(),
            }],
        )
        .expect_err("敏感目录必须被拦下");
        assert!(
            err.contains("保护") || err.contains("拒绝"),
            "fill_form 输出未过写守卫: {}",
            err
        );

        assert!(!dir.join(".ssh").exists(), "拒绝之前不能把敏感目录建出来");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn traversal_output_dir_is_refused() {
        let dir = std::env::temp_dir().join(format!("zbiz-doctrav-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 同上：存在即可，不需要合法 PDF —— 写守卫先于解析。
        let input_path = dir.join("src.pdf");
        std::fs::write(&input_path, b"%PDF-1.4\n%%EOF\n").unwrap();
        let input = input_path.to_string_lossy().to_string();
        let traversal = dir
            .join("..")
            .join("evil-out")
            .to_string_lossy()
            .to_string();

        let err = split_pdf(input, traversal, vec![[1, 1]]).expect_err("`..` 必须被拒");
        assert!(err.contains("不允许相对路径"), "实际: {}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
