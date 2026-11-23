//! AI agent 接入（2026-11 新增）：把 file 自己的能力注册成工具，交给
//! `cap-agent` 的 Rust 执行循环。
//!
//! ## 为什么要换掉原来那条路
//!
//! 原来 file 的「内置 AI」是：捆绑 Node（108 MB）+ agent-proxy（JS）→
//! agent-proxy 再去拉 Pi / claude-code。**体积翻倍的代价换来的只是
//! 「跑一个 JS 代理」**，而且那份捆绑 Pi 实测根本没装上（只有 manifest）。
//!
//! 现在这条路上：模型 → `cap-agent`（Rust 循环）→ 直接调本文件的函数。
//! 没有子进程、没有 HTTP 往返、没有 Node 运行时。
//!
//! ## 工具边界
//!
//! 只暴露**只读**能力：列目录、读文件、搜文件、看文件信息。
//! 写、删、重命名这些**不进工具表** —— 模型看不见就不会误触。
//! 哪天要放开，也是「加一个工具」而不是「改架构」。
//!
//! 路径全部走 [`crate::path_guard::validate`]，与 IPC 命令同一条闸门：
//! 相对路径、越界路径、非白名单路径一律拒绝，agent 不能绕过界面那道限制。

use std::path::Path;

use cap_agent::{AgentEvent, AgentOptions, LlmChat, ToolFuture, ToolRegistry};
use serde::Serialize;
use serde_json::json;
use tauri::async_runtime::spawn_blocking;

/// 单次列目录最多回报多少条。目录可能有几万个条目，全塞给模型会吃光上下文。
const MAX_LIST_ENTRIES: usize = 200;
/// 单次读文件最多读多少字节。
const MAX_READ_BYTES: usize = 256 * 1024;

/// 一次 agent 运行的结果（给前端的视图）。
#[derive(Debug, Serialize)]
pub struct AgentRunView {
    /// 模型最后的回答。
    pub text: String,
    /// 跑了几轮。
    pub steps: usize,
    /// 工具调用流水，给前端做「过程展示」。
    pub events: Vec<AgentEventView>,
}

/// 过程中的一个事件（可序列化的简化版）。
#[derive(Debug, Serialize)]
#[serde(tag = "kind")]
pub enum AgentEventView {
    /// 模型说了什么。
    #[serde(rename = "assistant")]
    Assistant { text: String },
    /// 要调工具。
    #[serde(rename = "tool_call")]
    ToolCall {
        name: String,
        arguments: serde_json::Value,
    },
    /// 工具跑完了。
    #[serde(rename = "tool_result")]
    ToolResult {
        name: String,
        output: String,
        is_error: bool,
    },
}

/// 建工具表。**每个工具都是只读的**，且都过路径闸门。
pub fn build_registry() -> ToolRegistry {
    let mut reg = ToolRegistry::new();

    // 列目录
    let _ = reg.register_fn(
        "list_directory",
        "列出目录下的文件与子目录。参数 path 必须是绝对路径。返回按名称排序的清单。",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "要列出的目录绝对路径"}
            },
            "required": ["path"]
        }),
        |args| {
            let path = args["path"].as_str().unwrap_or_default().to_string();
            Box::pin(async move {
                Ok(spawn_blocking(move || list_dir_text(&path))
                    .await
                    .unwrap_or_else(|e| format!("[工具错误] 读取目录失败：{e}")))
            }) as ToolFuture<'static>
        },
    );

    // 读文件
    let _ = reg.register_fn(
        "read_file",
        "读取一个文本文件的内容。参数 path 必须是绝对路径。二进制文件会拒绝。超过 256KB 只读开头部分。",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "要读取的文件绝对路径"}
            },
            "required": ["path"]
        }),
        |args| {
            let path = args["path"].as_str().unwrap_or_default().to_string();
            Box::pin(async move {
                Ok(spawn_blocking(move || read_file_text(&path))
                    .await
                    .unwrap_or_else(|e| format!("[工具错误] 读取文件失败：{e}")))
            }) as ToolFuture<'static>
        },
    );

    // 搜文件
    let _ = reg.register_fn(
        "search_files",
        "在目录下按文件名递归搜索。参数 path 是绝对目录，query 是文件名片段（不区分大小写）。",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "搜索根目录绝对路径"},
                "query": {"type": "string", "description": "文件名关键词"}
            },
            "required": ["path", "query"]
        }),
        |args| {
            let path = args["path"].as_str().unwrap_or_default().to_string();
            let query = args["query"].as_str().unwrap_or_default().to_string();
            Box::pin(async move {
                Ok(spawn_blocking(move || search_text(&path, &query))
                    .await
                    .unwrap_or_else(|e| format!("[工具错误] 搜索失败：{e}")))
            }) as ToolFuture<'static>
        },
    );

    // 文件信息
    let _ = reg.register_fn(
        "file_info",
        "查一个文件或目录的元信息：大小、是否目录、修改时间。",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "目标的绝对路径"}
            },
            "required": ["path"]
        }),
        |args| {
            let path = args["path"].as_str().unwrap_or_default().to_string();
            Box::pin(async move {
                Ok(spawn_blocking(move || file_info_text(&path))
                    .await
                    .unwrap_or_else(|e| format!("[工具错误] 读取信息失败：{e}")))
            }) as ToolFuture<'static>
        },
    );

    reg
}

/// 跑一轮 agent。模型与密钥走本仓统一的 AI 配置（cap-llm-config）。
#[tauri::command]
pub async fn agent_run(prompt: String) -> Result<AgentRunView, String> {
    let cfg = crate::llm_config::current_cap()?;
    let registry = build_registry();
    let mut events: Vec<AgentEventView> = Vec::new();

    let outcome = cap_agent::run(
        &LlmChat,
        &cfg,
        vec![cap_llm::Message::user(prompt)],
        &registry,
        &AgentOptions::default(),
        |e| {
            events.push(match e {
                AgentEvent::AssistantText(text) => AgentEventView::Assistant { text },
                AgentEvent::ToolCall {
                    name, arguments, ..
                } => AgentEventView::ToolCall { name, arguments },
                AgentEvent::ToolResult {
                    name,
                    output,
                    is_error,
                    ..
                } => AgentEventView::ToolResult {
                    name,
                    output,
                    is_error,
                },
            });
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(AgentRunView {
        text: outcome.text,
        steps: outcome.steps,
        events,
    })
}

fn list_dir_text(path: &str) -> String {
    let canonical = match crate::path_guard::validate(path) {
        Ok(p) => p,
        Err(e) => return format!("[工具错误] 路径不合法：{e}"),
    };
    let entries = match crate::commands::list_directory_blocking(&canonical.to_string_lossy()) {
        Ok(v) => v,
        Err(e) => return format!("[工具错误] 读取目录失败：{e}"),
    };
    if entries.is_empty() {
        return "（空目录）".to_string();
    }
    let total = entries.len();
    let mut out = String::new();
    for e in entries.iter().take(MAX_LIST_ENTRIES) {
        let kind = if e.is_dir { "目录" } else { "文件" };
        let size = if e.is_dir {
            String::new()
        } else {
            format!("，{} 字节", e.size)
        };
        out.push_str(&format!("- {kind} {}{size}\n", e.name));
    }
    if total > MAX_LIST_ENTRIES {
        out.push_str(&format!(
            "…（共 {total} 项，只列出前 {MAX_LIST_ENTRIES} 项）"
        ));
    }
    out
}

fn read_file_text(path: &str) -> String {
    let canonical = match crate::path_guard::validate(path) {
        Ok(p) => p,
        Err(e) => return format!("[工具错误] 路径不合法：{e}"),
    };
    if !canonical.is_file() {
        return format!("[工具错误] 不是文件：{}", canonical.display());
    }
    let bytes = match std::fs::read(&canonical) {
        Ok(b) => b,
        Err(e) => return format!("[工具错误] 读取失败：{e}"),
    };
    if bytes.contains(&0) {
        return "[工具错误] 疑似二进制文件，不读".to_string();
    }
    let truncated = bytes.len() > MAX_READ_BYTES;
    let slice = &bytes[..bytes.len().min(MAX_READ_BYTES)];
    let text = String::from_utf8_lossy(slice).to_string();
    if truncated {
        format!(
            "{text}\n…（文件共 {} 字节，只读了前 {MAX_READ_BYTES} 字节）",
            bytes.len()
        )
    } else {
        text
    }
}

fn search_text(path: &str, query: &str) -> String {
    let canonical = match crate::path_guard::validate(path) {
        Ok(p) => p,
        Err(e) => return format!("[工具错误] 路径不合法：{e}"),
    };
    let q = query.to_lowercase();
    let mut hits = Vec::new();
    walk(&canonical, &q, &mut hits, 0);
    if hits.is_empty() {
        return format!("（没有匹配 {query} 的文件）");
    }
    hits.truncate(MAX_LIST_ENTRIES);
    hits.join("\n")
}

fn walk(dir: &Path, query: &str, hits: &mut Vec<String>, depth: usize) {
    if depth > 8 || hits.len() >= MAX_LIST_ENTRIES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if name.to_lowercase().contains(query) {
            hits.push(path.to_string_lossy().to_string());
        }
        if path.is_dir() && !name.starts_with('.') {
            walk(&path, query, hits, depth + 1);
        }
        if hits.len() >= MAX_LIST_ENTRIES {
            return;
        }
    }
}

fn file_info_text(path: &str) -> String {
    let canonical = match crate::path_guard::validate(path) {
        Ok(p) => p,
        Err(e) => return format!("[工具错误] 路径不合法：{e}"),
    };
    let meta = match std::fs::metadata(&canonical) {
        Ok(m) => m,
        Err(e) => return format!("[工具错误] 读取信息失败：{e}"),
    };
    let kind = if meta.is_dir() { "目录" } else { "文件" };
    format!(
        "{kind}：{}\n大小：{} 字节\n修改时间：{:?}",
        canonical.display(),
        meta.len(),
        meta.modified().ok()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_has_four_readonly_tools() {
        let reg = build_registry();
        assert_eq!(reg.len(), 4);
        assert!(reg.get("list_directory").is_some());
        assert!(reg.get("read_file").is_some());
        assert!(reg.get("search_files").is_some());
        assert!(reg.get("file_info").is_some());
        // 写/删类工具不得出现
        assert!(reg.get("delete_file").is_none());
        assert!(reg.get("rename_file").is_none());
        assert!(reg.get("write_file").is_none());
    }

    #[test]
    fn tool_schemas_have_required_path() {
        let reg = build_registry();
        let defs = reg.defs();
        let list = defs.iter().find(|d| d.name == "list_directory").unwrap();
        assert_eq!(list.parameters["required"][0], "path");
    }

    #[test]
    fn relative_path_is_refused() {
        let out = list_dir_text("./etc");
        assert!(out.contains("路径不合法"), "{out}");
    }
}
