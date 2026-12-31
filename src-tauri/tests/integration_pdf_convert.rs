//! PDF → Word/Excel 端到端：命令层（含 path_guard）→ cap-doc 抽段 → 聚类 → OOXML 打包。
//!
//! 手搓原始 PDF 字节流（含正确 xref），不依赖任何生成库；
//! 断言落在**产物内容**上：docx 里段落文本/标题、xlsx 的单元格文本，而不是"文件存在"。

use std::io::Read;
use std::path::PathBuf;
use z_biz_tool_file_lib::test_bridge::{
    call_pdf_to_excel, call_pdf_to_word, TempDir,
};

/// 手写一个单页 PDF：每行一个 Tj，行距 -28pt，起点 (72, 700)，字号 24。
fn make_pdf(lines: &[&str]) -> Vec<u8> {
    make_pdf_stream(&{
        let mut buf = String::from("BT /F1 24 Tf 72 700 Td ");
        for line in lines {
            buf.push_str(&format!("({}) Tj 0 -28 Td ", line));
        }
        buf.push_str("ET");
        buf.into_bytes()
    })
}

fn make_pdf_stream(content: &[u8]) -> Vec<u8> {
    let objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
            .to_vec(),
        format!("<< /Length {} >>", content.len()).into_bytes(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
    ];
    let mut body = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, text) in objects.iter().enumerate() {
        offsets.push(body.len());
        body.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
        body.extend_from_slice(text);
        body.extend_from_slice(b"\n");
        if i == 3 {
            body.extend_from_slice(b"stream\n");
            body.extend_from_slice(content);
            body.extend_from_slice(b"\nendstream\n");
        }
        body.extend_from_slice(b"endobj\n");
    }
    let start = body.len();
    let count = objects.len() + 1;
    body.extend_from_slice(format!("xref\n0 {}\n", count).as_bytes());
    body.extend_from_slice(b"0000000000 65535 f \n");
    for offset in offsets {
        body.extend_from_slice(format!("{:010} 00000 n \n", offset).as_bytes());
    }
    body.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            count, start
        )
        .as_bytes(),
    );
    body
}

fn write(dir: &TempDir, name: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(name);
    std::fs::write(&p, bytes).unwrap();
    p
}

/// 从 OOXML zip 产物里读一个文件为字符串
fn zip_text(bytes: &[u8], name: &str) -> String {
    let mut archive = zip_aigen::ZipArchive::new(std::io::Cursor::new(bytes.to_vec())).unwrap();
    let mut f = archive.by_name(name).unwrap();
    let mut s = String::new();
    f.read_to_string(&mut s).unwrap();
    s
}

#[test]
fn word_export_contains_paragraph_text() {
    let dir = TempDir::new("integ-conv-word");
    let input = write(
        &dir,
        "doc.pdf",
        &make_pdf(&["Hello Document", "second line here"]),
    );
    let out = dir.join("doc.docx");
    let report = call_pdf_to_word(input.to_str().unwrap(), out.to_str().unwrap()).unwrap();
    assert_eq!(report.pages, 1);
    assert!(report.chars > 10, "字数字段应有统计: {}", report.chars);
    let bytes = std::fs::read(&out).unwrap();
    assert_eq!(&bytes[..2], b"PK", "docx 应是 zip 容器");
    let xml = zip_text(&bytes, "word/document.xml");
    assert!(xml.contains("Hello Document"), "{}", &xml[..xml.len().min(400)]);
    assert!(xml.contains("second line here"), "{}", &xml[..xml.len().min(400)]);
    assert!(xml.contains("<w:p>"), "应有段落结构");
    // Content_Types 是合法性底线
    let ct = zip_text(&bytes, "[Content_Types].xml");
    assert!(ct.contains("wordprocessingml.document.main+xml"));
}

#[test]
fn excel_export_splits_two_cells_by_x() {
    let dir = TempDir::new("integ-conv-excel");
    // 同一行两列：Name 在 x=50，Age 在 x=200
    let content =
        b"BT /F1 12 Tf 1 0 0 1 50 700 Tm (Name) Tj 1 0 0 1 200 700 Tm (Age) Tj ET";
    let input = write(&dir, "cells.pdf", &make_pdf_stream(content));
    let out = dir.join("cells.xlsx");
    let report = call_pdf_to_excel(input.to_str().unwrap(), out.to_str().unwrap()).unwrap();
    assert_eq!(report.sheets, 1);
    assert!(report.blocks >= 1, "至少一行: {}", report.blocks);
    let bytes = std::fs::read(&out).unwrap();
    assert_eq!(&bytes[..2], b"PK");
    let sheet = zip_text(&bytes, "xl/worksheets/sheet1.xml");
    // 同行的两个格子要落在不同列：A1 + B1
    assert!(sheet.contains("<c r=\"A1\""), "{}", sheet);
    assert!(sheet.contains("<c r=\"B1\""), "{}", sheet);
    assert!(sheet.contains(">Name<"), "{}", sheet);
    assert!(sheet.contains(">Age<"), "{}", sheet);
    let wb = zip_text(&bytes, "xl/workbook.xml");
    assert!(wb.contains("Sheet1"));
}

#[test]
fn scanned_pdf_is_rejected_with_a_clear_message() {
    let dir = TempDir::new("integ-conv-scan");
    // 空内容流 = 无文字层（扫描件的等价物）
    let input = write(&dir, "scan.pdf", &make_pdf(&[]));
    let out = dir.join("scan.docx");
    let err = call_pdf_to_word(input.to_str().unwrap(), out.to_str().unwrap()).unwrap_err();
    assert!(err.contains("扫描件"), "错误要给出可行动的线索: {}", err);
    assert!(!out.exists(), "失败不应留下半截产物");
}

#[test]
fn guards_reject_bad_paths() {
    let dir = TempDir::new("integ-conv-guard");
    let ok_input = write(&dir, "ok.pdf", &make_pdf(&["text"]));
    // 不存在的输入
    let missing = dir.join("missing.pdf");
    assert!(call_pdf_to_word(missing.to_str().unwrap(), dir.join("x.docx").to_str().unwrap()).is_err());
    // 输出与输入同名/不可写路径
    let err = call_pdf_to_excel(
        ok_input.to_str().unwrap(),
        "C:\\Windows\\System32\\evil.xlsx",
    );
    assert!(err.is_err(), "系统目录应被写守卫拦下");
}
