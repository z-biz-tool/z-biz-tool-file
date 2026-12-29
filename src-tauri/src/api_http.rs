//! API 调试板块的 HTTP 客户端。
//!
//! 前端 WebView 里的 fetch 受 CORS 限制，Postman 式的任意请求必须从后端走
//! reqwest（与 agent-proxy 同款依赖，rustls 免系统证书库）。响应体一律
//! base64 回传：文本类前端按内容类型做高亮，二进制类可原样落盘到文件区。
//! Cookie 用进程级 Jar 记账（Postman 同款行为：同域自动带上一次的 Set-Cookie）。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKV {
    pub key: String,
    pub value: String,
    #[serde(default = "yes")]
    pub enabled: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiFormField {
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub is_file: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ApiBody {
    #[serde(rename = "none")]
    None,
    /// 原文请求体：mime 为空时浏览器语义（由前端已写 Content-Type 头决定）
    Raw {
        #[serde(default)]
        mime: String,
        #[serde(default)]
        content: String,
    },
    FormData { fields: Vec<ApiFormField> },
    UrlEncoded { items: Vec<ApiKV> },
    /// variables 是 JSON 文本（前端已做合法校验；空串视作 null）
    GraphQL {
        #[serde(default)]
        query: String,
        #[serde(default)]
        variables: String,
    },
    /// 二进制文件体：读文件字节作为请求体
    Binary { path: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ApiAuth {
    #[serde(rename = "none")]
    None,
    Bearer { token: String },
    Basic {
        username: String,
        password: String,
    },
    /// 默认进 Header（query 方式在前端拼 URL，此处不管）
    ApiKey { header: String, value: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequestSpec {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<ApiKV>,
    #[serde(default)]
    pub body: ApiBody,
    #[serde(default)]
    pub auth: ApiAuth,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    #[serde(default = "yes")]
    pub follow_redirects: bool,
    #[serde(default = "yes")]
    pub verify_tls: bool,
}

fn default_timeout() -> u64 {
    30_000
}

impl Default for ApiBody {
    fn default() -> Self {
        ApiBody::None
    }
}

impl Default for ApiAuth {
    fn default() -> Self {
        ApiAuth::None
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    pub status: u16,
    pub reason: String,
    pub headers: Vec<(String, String)>,
    /// 原始响应体 base64（文本/二进制统一编码，前端按 is_text 解码展示）
    pub body_base64: String,
    pub is_text: bool,
    pub time_ms: u64,
    pub size: u64,
    /// 实际请求的最终 URL（跟随重定向后）
    pub final_url: String,
}

/// 进程级 Cookie 记账：同域请求自动携带此前 Set-Cookie 的值。
pub struct HttpState {
    pub jar: Arc<reqwest::cookie::Jar>,
}

impl Default for HttpState {
    fn default() -> Self {
        Self {
            jar: Arc::new(reqwest::cookie::Jar::default()),
        }
    }
}

fn text_like(content_type: &str, body: &[u8]) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("text/")
        || ct.contains("json")
        || ct.contains("xml")
        || ct.contains("javascript")
        || ct.contains("urlencoded")
        || ct.contains("graphql")
        || ct.contains("csv")
        || ct.contains("yaml")
    {
        return true;
    }
    // 无类型或八成二进制之外：启发式——非零字节里控制字符占比高视为二进制
    let sample = &body[..body.len().min(4096)];
    let zeros = sample.iter().filter(|&&b| b == 0).count();
    zeros == 0
}

fn method_of(name: &str) -> reqwest::Method {
    match name.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        "PATCH" => reqwest::Method::PATCH,
        "HEAD" => reqwest::Method::HEAD,
        "OPTIONS" => reqwest::Method::OPTIONS,
        other => reqwest::Method::from_bytes(other.as_bytes()).unwrap_or(reqwest::Method::GET),
    }
}

fn friendly_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时（可在请求设置里调大超时时间）".into()
    } else if e.is_connect() {
        format!("连接失败: {e}")
    } else if e.is_decode() {
        format!("响应读取失败: {e}")
    } else {
        format!("{e}")
    }
}

#[tauri::command]
pub async fn api_request_send(
    state: tauri::State<'_, HttpState>,
    spec: ApiRequestSpec,
) -> Result<ApiResponse, String> {
    let url = reqwest::Url::parse(spec.url.trim())
        .map_err(|e| format!("URL 不合法: {e}（需含协议，如 https://）"))?;

    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(spec.timeout_ms.max(1)))
        .cookie_provider(state.jar.clone());
    if !spec.follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    if !spec.verify_tls {
        builder = builder
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true);
    }
    let client = builder.build().map_err(|e| format!("客户端初始化失败: {e}"))?;

    let mut req = client.request(method_of(&spec.method), url);

    match &spec.auth {
        ApiAuth::None => {}
        ApiAuth::Bearer { token } => {
            req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
        }
        ApiAuth::Basic { username, password } => {
            req = req.basic_auth(username, Some(password));
        }
        ApiAuth::ApiKey { header, value } => {
            req = req.header(header.as_str(), value.as_str());
        }
    }

    for kv in &spec.headers {
        if kv.enabled && !kv.key.trim().is_empty() {
            req = req.header(kv.key.trim(), kv.value.as_str());
        }
    }

    match &spec.body {
        ApiBody::None => {}
        ApiBody::Raw { mime, content } => {
            if !mime.trim().is_empty() {
                req = req.header(reqwest::header::CONTENT_TYPE, mime.trim());
            }
            req = req.body(content.clone());
        }
        ApiBody::FormData { fields } => {
            let mut form = reqwest::multipart::Form::new();
            for f in fields {
                if !f.enabled || f.key.trim().is_empty() {
                    continue;
                }
                if f.is_file {
                    let bytes = std::fs::read(&f.value)
                        .map_err(|e| format!("读文件 {} 失败: {e}", f.value))?;
                    let name = std::path::Path::new(&f.value)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| "file".into());
                    let part = reqwest::multipart::Part::bytes(bytes).file_name(name);
                    form = form.part(f.key.trim().to_string(), part);
                } else {
                    form = form.text(f.key.trim().to_string(), f.value.clone());
                }
            }
            req = req.multipart(form);
        }
        ApiBody::UrlEncoded { items } => {
            let mut body = String::new();
            for (idx, kv) in items.iter().enumerate() {
                if !kv.enabled || kv.key.trim().is_empty() {
                    continue;
                }
                if idx > 0 && !body.is_empty() {
                    body.push('&');
                }
                body.push_str(&kv.key.trim());
                body.push('=');
                body.push_str(&kv.value);
            }
            req = req.header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            );
            req = req.body(body);
        }
        ApiBody::GraphQL { query, variables } => {
            let vars = if variables.trim().is_empty() {
                serde_json::Value::Null
            } else {
                serde_json::from_str(variables).map_err(|e| format!("GraphQL variables 不是合法 JSON: {e}"))?
            };
            let payload = serde_json::json!({ "query": query, "variables": vars });
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(payload.to_string());
        }
        ApiBody::Binary { path } => {
            let bytes =
                std::fs::read(path).map_err(|e| format!("读文件 {path} 失败: {e}"))?;
            req = req.body(bytes);
        }
    }

    let start = Instant::now();
    let resp = req.send().await.map_err(friendly_err)?;
    let status = resp.status().as_u16();
    let reason = resp
        .status()
        .canonical_reason()
        .unwrap_or("")
        .to_string();
    let final_url = resp.url().to_string();
    let mut headers: Vec<(String, String)> = Vec::new();
    for (k, v) in resp.headers().iter() {
        headers.push((
            k.as_str().to_string(),
            v.to_str().unwrap_or("<binary>").to_string(),
        ));
    }
    let content_type = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    let bytes = resp.bytes().await.map_err(friendly_err)?;
    let time_ms = start.elapsed().as_millis() as u64;
    let is_text = text_like(&content_type, &bytes);

    Ok(ApiResponse {
        status,
        reason,
        headers,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        is_text,
        time_ms,
        size: bytes.len() as u64,
        final_url,
    })
}

/// 响应体落盘：二进制响应（图片/PDF/zip…）直接存进文件区供其它板块继续处理。
#[tauri::command]
pub async fn api_response_save(path: String, body_base64: String) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(body_base64)
        .map_err(|e| format!("base64 解码失败: {e}"))?;
    std::fs::write(&path, &bytes).map_err(|e| format!("写文件 {path} 失败: {e}"))?;
    Ok(path)
}
