//! PDF → Word (.docx) / Excel (.xlsx) 转换。
//!
//! 取材统一用 [`cap_doc::extract_pdf_segs`]（段级：页 / x / y / 字高 / 文本，
//! 坐标系是 PDF 的"原点在页底、y 向上"）。聚类（行 / 段 / 列）全在本模块做，
//! 纯函数可单测；OOXML 手写打包（与 aigen_app/pptx.rs 同一套路，zip_aigen）。
//!
//! 定位：对标"PDF 转换助手"类的**文字版转换**——版式还原靠坐标启发式，
//! 不做像素级还原；扫描件（无文字层）明确报错而不是产空文档。

use crate::path_guard;
use cap_doc::PdfTextSeg;
use serde::Serialize;
use std::fs;
use std::io::Write as IoWrite;
use zip_aigen::write::SimpleFileOptions as FileOptions;
use zip_aigen::{CompressionMethod, ZipWriter};

#[derive(Debug, Serialize)]
pub struct PdfConvertReport {
    pub output_path: String,
    /// 文本覆盖的页数
    pub pages: u32,
    /// Word=段落数 / Excel=行数
    pub blocks: u32,
    /// Excel=工作表数（Word 恒为 1）
    pub sheets: u32,
    /// 转换的字数
    pub chars: u32,
}

// ───────────────────────── 聚类（纯函数） ─────────────────────────

/// 一行：同页、基线相近的若干段按 x 排好
#[derive(Debug, Clone, PartialEq)]
struct Line {
    page: u32,
    y: f32,
    height: f32,
    /// (x, 字高, 文本) 按 x 升序
    cells: Vec<(f32, f32, String)>,
}

impl Line {
    fn text(&self) -> String {
        join_cells(&self.cells)
    }
}

/// 段列表 → 行列表（页升序、页内 y 降序即从顶到底、行内 x 升序）。
/// 同行判定：同页且基线差 ≤ 0.5×较大字高（与 cap-doc 的折行口径同源）。
fn cluster_lines(segs: &[PdfTextSeg]) -> Vec<Line> {
    let mut sorted: Vec<&PdfTextSeg> = segs.iter().filter(|s| !s.text.trim().is_empty()).collect();
    sorted.sort_by(|a, b| {
        a.page
            .cmp(&b.page)
            .then(b.y.partial_cmp(&a.y).unwrap_or(std::cmp::Ordering::Equal))
            .then(a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut lines: Vec<Line> = Vec::new();
    for seg in sorted {
        let h = seg.height.max(1.0);
        let same = lines
            .last()
            .map(|l| l.page == seg.page && (l.y - seg.y).abs() <= l.height.max(h) * 0.5);
        if same == Some(true) {
            let l = lines.last_mut().unwrap();
            l.cells.push((seg.x, h, seg.text.clone()));
            l.height = l.height.max(h);
        } else {
            lines.push(Line {
                page: seg.page,
                y: seg.y,
                height: h,
                cells: vec![(seg.x, h, seg.text.clone())],
            });
        }
    }
    lines
}

/// 行内各段拼成文本：间距小直接拼（中文按字绘制），间距大补一个空格
fn join_cells(cells: &[(f32, f32, String)]) -> String {
    let mut out = String::new();
    let mut prev_end: Option<(f32, f32)> = None; // (end_x, height)
    for (x, h, text) in cells {
        if let Some((end, ph)) = prev_end {
            // 用上一段字高估算它的宽度（中文一字≈一个字高，西文≈0.5）
            if x - end > ph.max(*h) * 0.3 {
                out.push(' ');
            }
        }
        out.push_str(text);
        // 无精确 advance 信息，按字符数粗估：CJK 1.0×h，其余 0.55×h
        let cjk = text.chars().filter(|c| (*c as u32) >= 0x2E80).count() as f32;
        let other = text.chars().count() as f32 - cjk;
        prev_end = Some((x + cjk * h + other * h * 0.55, *h));
    }
    out
}

/// 行 → 段落（Word 用）：同页、行距 ≤ 1.8×较大字高 → 同段拼接；
/// 段标题：字高 ≥ 正文中位字高×1.25 → heading=1（更大的 1.5× 归 heading=2 级别以外仍按 1 处理）
#[derive(Debug, Clone, PartialEq)]
struct Para {
    page: u32,
    height: f32,
    /// 0=正文 1=标题
    heading: u8,
    text: String,
}

fn cluster_paragraphs(lines: &[Line]) -> Vec<Para> {
    let mut heights: Vec<f32> = lines.iter().map(|l| l.height).collect();
    heights.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = heights.get(heights.len() / 2).copied().unwrap_or(10.0);

    let mut paras: Vec<Para> = Vec::new();
    let mut prev: Option<&Line> = None;
    for line in lines {
        let heading = if line.height >= median * 1.25 { 1 } else { 0 };
        let join = match (prev, paras.last()) {
            (Some(p), Some(last)) => {
                p.page == line.page
                    && last.heading == 0
                    && heading == 0
                    && (p.y - line.y).abs() <= p.height.max(line.height) * 1.8
            }
            _ => false,
        };
        if join {
            let last = paras.last_mut().unwrap();
            // 中文折行直接拼；西文折行补空格
            let text = line.text();
            let last_char = last.text.chars().last().unwrap_or(' ');
            let first_char = text.chars().next().unwrap_or(' ');
            if last_char.is_ascii() && first_char.is_ascii() && last_char != ' ' {
                last.text.push(' ');
            }
            last.text.push_str(&text);
            last.height = last.height.max(line.height);
        } else {
            paras.push(Para {
                page: line.page,
                height: line.height,
                heading,
                text: line.text(),
            });
        }
        prev = Some(line);
    }
    paras
}

/// 表格化（Excel 用）：行 → x 聚类出列边界。
/// 策略：全表（同页）收集所有段起点的 x，按间隙 > 1.5×行高 分簇，簇心即列起点；
/// 每个段归到最近的列（容差 2×行高）；每行输出 cells 数组（空列留 None）。
fn table_rows(lines: &[Line]) -> Vec<Vec<Option<String>>> {
    // 列边界：全页所有 (x, height) 点聚类
    let mut xs: Vec<(f32, f32)> = Vec::new();
    for l in lines {
        for (x, h, _) in &l.cells {
            xs.push((*x, *h));
        }
    }
    xs.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut anchors: Vec<f32> = Vec::new();
    for (x, h) in &xs {
        let close = anchors
            .last()
            .map(|a| x - a <= h.max(10.0) * 1.5)
            .unwrap_or(false);
        if !close {
            anchors.push(*x);
        }
    }
    if anchors.is_empty() {
        anchors.push(0.0);
    }

    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    for line in lines {
        let mut row: Vec<Option<String>> = vec![None; anchors.len()];
        // 同一行的多个段可能落在同一列（图省事：拼起来）
        for (x, _h, text) in &line.cells {
            let mut best = 0usize;
            let mut best_d = f32::MAX;
            for (i, a) in anchors.iter().enumerate() {
                let d = (a - x).abs();
                if d < best_d {
                    best_d = d;
                    best = i;
                }
            }
            match &mut row[best] {
                Some(prev) => {
                    prev.push(' ');
                    prev.push_str(text);
                }
                None => row[best] = Some(text.clone()),
            }
        }
        rows.push(row);
    }
    rows
}

// ───────────────────────── OOXML 打包 ─────────────────────────

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if (c as u32) < 0x20 && c != '\t' && c != '\n' && c != '\r' => {}
            c => out.push(c),
        }
    }
    out
}

fn zip_files(files: &[(&str, String)]) -> Result<Vec<u8>, String> {
    let cursor = std::io::Cursor::new(Vec::new());
    let mut z = ZipWriter::new(cursor);
    let opts = FileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    for (name, data) in files {
        z.start_file(*name, opts).map_err(|e| format!("写入 {name} 失败: {e}"))?;
        z.write_all(data.as_bytes()).map_err(|e| format!("写入 {name} 失败: {e}"))?;
    }
    let out = z.finish().map_err(|e| format!("打包失败: {e}"))?;
    Ok(out.into_inner())
}

/// docx 的 document.xml：段落序列（正文 10.5pt；标题 16/14pt 加粗）
fn docx_document_xml(paras: &[Para]) -> String {
    let mut body = String::new();
    for p in paras {
        let (sz, bold) = if p.heading == 1 {
            (32, true) // 16pt → half-points 32
        } else {
            (21, false) // 10.5pt → 21
        };
        let rpr = if bold {
            format!("<w:rPr><w:b/><w:sz w:val=\"{sz}\"/><w:szCs w:val=\"{sz}\"/></w:rPr>")
        } else {
            format!("<w:rPr><w:sz w:val=\"{sz}\"/><w:szCs w:val=\"{sz}\"/></w:rPr>")
        };
        body.push_str(&format!(
            "<w:p><w:r>{rpr}<w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
            xml_escape(&p.text)
        ));
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
         <w:body>{body}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/>\
         <w:pgMar w:top=\"1440\" w:right=\"1800\" w:bottom=\"1440\" w:left=\"1800\" w:header=\"851\" w:footer=\"992\" w:gutter=\"0\"/>\
         </w:sectPr></w:body></w:document>"
    )
}

fn docx_files(paras: &[Para]) -> Vec<(&'static str, String)> {
    vec![
        (
            "[Content_Types].xml",
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
             <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
             <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
             <Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>\
             </Types>"
                .to_string(),
        ),
        (
            "_rels/.rels",
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
             <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>\
             </Relationships>"
                .to_string(),
        ),
        ("word/document.xml", docx_document_xml(paras)),
        (
            "word/_rels/document.xml.rels",
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"/>"
                .to_string(),
        ),
    ]
}

/// 列号（0 起）→ Excel 列名（A..Z, AA..）
fn col_name(mut idx: usize) -> String {
    let mut name = String::new();
    loop {
        name.insert(0, (b'A' + (idx % 26) as u8) as char);
        if idx < 26 {
            break;
        }
        idx = idx / 26 - 1;
    }
    name
}

/// sheet1.xml：一行一行写 inlineStr
fn xlsx_sheet_xml(rows: &[Vec<Option<String>>]) -> String {
    let mut data = String::new();
    for (r, row) in rows.iter().enumerate() {
        let mut cells = String::new();
        for (c, cell) in row.iter().enumerate() {
            if let Some(text) = cell {
                cells.push_str(&format!(
                    "<c r=\"{}{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>",
                    col_name(c),
                    r + 1,
                    xml_escape(text)
                ));
            }
        }
        if !cells.is_empty() {
            data.push_str(&format!("<row r=\"{}\">{cells}</row>", r + 1));
        }
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">\
         <sheetData>{data}</sheetData></worksheet>"
    )
}

fn xlsx_files(sheets: &[Vec<Vec<Option<String>>>]) -> Vec<(String, String)> {
    let mut files: Vec<(String, String)> = Vec::new();
    let mut ct_overrides = String::new();
    let mut wb_sheets = String::new();
    let mut wb_rels = String::new();
    for (i, _) in sheets.iter().enumerate() {
        let n = i + 1;
        ct_overrides.push_str(&format!(
            "<Override PartName=\"/xl/worksheets/sheet{n}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
        ));
        wb_sheets.push_str(&format!(
            "<sheet name=\"Sheet{n}\" sheetId=\"{n}\" r:id=\"rId{n}\"/>"
        ));
        wb_rels.push_str(&format!(
            "<Relationship Id=\"rId{n}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{n}.xml\"/>"
        ));
    }
    files.push((
        "[Content_Types].xml".to_string(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
             <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
             <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
             <Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>{ct_overrides}\
             </Types>"
        ),
    ));
    files.push((
        "_rels/.rels".to_string(),
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>\
         </Relationships>"
            .to_string(),
    ));
    files.push((
        "xl/workbook.xml".to_string(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
             xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">\
             <sheets>{wb_sheets}</sheets></workbook>"
        ),
    ));
    files.push((
        "xl/_rels/workbook.xml.rels".to_string(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
             <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">{wb_rels}</Relationships>"
        ),
    ));
    for (i, rows) in sheets.iter().enumerate() {
        files.push((format!("xl/worksheets/sheet{}.xml", i + 1), xlsx_sheet_xml(rows)));
    }
    files
}

// ───────────────────────── 构建入口 ─────────────────────────

/// PDF 段 → docx 字节（空段集返回 Err）
pub fn build_docx(segs: &[PdfTextSeg]) -> Result<(Vec<u8>, u32, u32), String> {
    if segs.is_empty() {
        return Err("没有可提取的文字（可能是扫描件或图片型 PDF）".to_string());
    }
    let lines = cluster_lines(segs);
    let paras = cluster_paragraphs(&lines);
    let files = docx_files(&paras);
    let refs: Vec<(&str, String)> = files.into_iter().map(|(n, d)| (n, d)).collect();
    let bytes = zip_files(&refs)?;
    let pages = segs.iter().map(|s| s.page).max().unwrap_or(0);
    Ok((bytes, pages, paras.len() as u32))
}

/// PDF 段 → xlsx 字节（每页一个 sheet）
pub fn build_xlsx(segs: &[PdfTextSeg]) -> Result<(Vec<u8>, u32, u32, u32), String> {
    if segs.is_empty() {
        return Err("没有可提取的文字（可能是扫描件或图片型 PDF）".to_string());
    }
    let max_page = segs.iter().map(|s| s.page).max().unwrap_or(1);
    let mut sheets: Vec<Vec<Vec<Option<String>>>> = Vec::new();
    let mut final_pages = 0u32;
    let mut total_rows = 0u32;
    for page in 1..=max_page {
        let page_segs: Vec<PdfTextSeg> = segs.iter().filter(|s| s.page == page).cloned().collect();
        if page_segs.is_empty() {
            continue;
        }
        let lines = cluster_lines(&page_segs);
        let rows = table_rows(&lines);
        total_rows += rows.len() as u32;
        final_pages += 1;
        sheets.push(rows);
    }
    if sheets.is_empty() {
        return Err("没有可提取的文字（可能是扫描件或图片型 PDF）".to_string());
    }
    let files = xlsx_files(&sheets);
    let refs: Vec<(&str, String)> = files.iter().map(|(n, d)| (n.as_str(), d.clone())).collect();
    let bytes = zip_files(&refs)?;
    Ok((bytes, final_pages, total_rows, sheets.len() as u32))
}

// ───────────────────────── 命令层 ─────────────────────────

/// PDF → Word (.docx)
#[tauri::command]
pub async fn pdf_to_word(input_path: String, output_path: String) -> Result<PdfConvertReport, String> {
    tauri::async_runtime::spawn_blocking(move || pdf_to_word_checked(input_path, output_path))
        .await
        .map_err(|e| format!("转换任务中断: {}", e))?
}

/// 同步版本：守卫 → 抽段 → 聚类 → 打包（命令层与测试桥共用同一条路径）
pub fn pdf_to_word_checked(input_path: String, output_path: String) -> Result<PdfConvertReport, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    let segs = cap_doc::extract_pdf_segs(&input_path)?;
    let chars: u32 = segs.iter().map(|s| s.text.chars().count() as u32).sum();
    let (bytes, pages, blocks) = build_docx(&segs)?;
    fs::write(&output_path, bytes).map_err(|e| format!("写入 Word 失败: {}", e))?;
    Ok(PdfConvertReport {
        output_path,
        pages,
        blocks,
        sheets: 1,
        chars,
    })
}

/// PDF → Excel (.xlsx)
#[tauri::command]
pub async fn pdf_to_excel(input_path: String, output_path: String) -> Result<PdfConvertReport, String> {
    tauri::async_runtime::spawn_blocking(move || pdf_to_excel_checked(input_path, output_path))
        .await
        .map_err(|e| format!("转换任务中断: {}", e))?
}

pub fn pdf_to_excel_checked(input_path: String, output_path: String) -> Result<PdfConvertReport, String> {
    path_guard::readable(&input_path)?;
    path_guard::writable(&output_path)?;
    let segs = cap_doc::extract_pdf_segs(&input_path)?;
    let chars: u32 = segs.iter().map(|s| s.text.chars().count() as u32).sum();
    let (bytes, pages, rows, sheets) = build_xlsx(&segs)?;
    fs::write(&output_path, bytes).map_err(|e| format!("写入 Excel 失败: {}", e))?;
    Ok(PdfConvertReport {
        output_path,
        pages,
        blocks: rows,
        sheets,
        chars,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(page: u32, x: f32, y: f32, h: f32, text: &str) -> PdfTextSeg {
        PdfTextSeg { page, x, y, height: h, text: text.to_string() }
    }

    #[test]
    fn cluster_lines_groups_same_baseline_and_orders_by_x() {
        let segs = vec![
            seg(1, 300.0, 700.0, 10.0, "world"),
            seg(1, 100.0, 700.0, 10.0, "hello"),
            seg(1, 100.0, 680.0, 10.0, "next line"),
        ];
        let lines = cluster_lines(&segs);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].cells.len(), 2);
        assert_eq!(lines[0].cells[0].2, "hello");
        assert_eq!(lines[0].cells[1].2, "world");
    }

    #[test]
    fn paragraphs_join_adjacent_lines_same_font() {
        let segs = vec![
            seg(1, 50.0, 700.0, 10.0, "第一行"),
            seg(1, 50.0, 686.0, 10.0, "第二行"),
            seg(1, 50.0, 600.0, 10.0, "另一个段落"),
        ];
        let lines = cluster_lines(&segs);
        let paras = cluster_paragraphs(&lines);
        assert_eq!(paras.len(), 2);
        assert_eq!(paras[0].text, "第一行第二行");
    }

    #[test]
    fn big_text_becomes_heading() {
        let segs = vec![
            seg(1, 50.0, 760.0, 20.0, "标题"),
            seg(1, 50.0, 700.0, 10.0, "正文一"),
            seg(1, 50.0, 686.0, 10.0, "正文二"),
        ];
        let paras = cluster_paragraphs(&cluster_lines(&segs));
        assert_eq!(paras[0].heading, 1);
        assert_eq!(paras[1].heading, 0);
    }

    #[test]
    fn table_rows_split_columns_by_x() {
        let segs = vec![
            seg(1, 50.0, 700.0, 10.0, "姓名"),
            seg(1, 200.0, 700.0, 10.0, "年龄"),
            seg(1, 50.0, 686.0, 10.0, "张三"),
            seg(1, 200.0, 686.0, 10.0, "30"),
        ];
        let lines = cluster_lines(&segs);
        let rows = table_rows(&lines);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], vec![Some("姓名".into()), Some("年龄".into())]);
        assert_eq!(rows[1], vec![Some("张三".into()), Some("30".into())]);
    }

    #[test]
    fn empty_segs_rejected_with_scan_hint() {
        let err = build_docx(&[]).unwrap_err();
        assert!(err.contains("扫描件"));
        assert!(build_xlsx(&[]).is_err());
    }

    #[test]
    fn docx_and_xlsx_bytes_are_valid_zips() {
        let segs = vec![
            seg(1, 50.0, 700.0, 10.0, "标题 <&>"),
            seg(1, 50.0, 686.0, 10.0, "body text"),
        ];
        let (docx, pages, paras) = build_docx(&segs).unwrap();
        assert_eq!(pages, 1);
        assert!(paras >= 1);
        let (xlsx, _, rows, sheets) = build_xlsx(&segs).unwrap();
        assert_eq!(sheets, 1);
        assert!(rows >= 1);
        // zip 魔数 PK
        assert_eq!(&docx[..2], b"PK");
        assert_eq!(&xlsx[..2], b"PK");
    }

    #[test]
    fn col_name_works() {
        assert_eq!(col_name(0), "A");
        assert_eq!(col_name(25), "Z");
        assert_eq!(col_name(26), "AA");
        assert_eq!(col_name(27), "AB");
    }

    #[test]
    fn xml_escape_handles_specials() {
        assert_eq!(xml_escape("a<b>&c\"d"), "a&lt;b&gt;&amp;c&quot;d");
    }
}
