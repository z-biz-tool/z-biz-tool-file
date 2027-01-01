//! 在线翻译 + 文字朗读（TTS）后端。
//!
//! 对标开源 pot-app 的「在线翻译」与「文字朗读」两块能力，
//! 但**不引任何 key、不引任何新依赖**：翻译走两个免 key 的公开 HTTP 接口，
//! 朗读走操作系统自带的语音引擎。
//!
//! 取舍与坑（都是踩过才知道的，写在这里免得后人重犯）：
//!
//! 1. **为什么免 key**：pot-app 默认接 Google / 微软 / DeepL 都要用户自己填 key，
//!    本仓是「万能工具」，塞一堆让用户填 key 的输入框等于劝退。
//!    Google 的 `translate_a/single?client=gtx` 与有道的 `translate_o`
//!    都是公开网页端在用的接口，无需凭据 —— 代价是不稳定，所以两引擎互为兜底。
//! 2. **为什么兜底而不做重试**：有道公开接口经常限流/抽风，Google 也偶发 429。
//!    与其在一个引擎上死磕，不如「谁先通用谁」，两条路各自 15s 超时。
//! 3. **为什么错误信息不回显原文**：翻译文本可能是合同、密钥、聊天记录。
//!    所以 (a) 任何日志/错误都不带原文；(b) `reqwest::Error` 的 Display
//!    **会带上完整 URL（query 里就是原文）**，因此绝不能直接 `{e}` 格式化，
//!    只能取它的分类信息（超时/连接/读取）自己拼一句话。
//! 4. **为什么用 `-EncodedCommand` 避转义地狱**：PowerShell 里拼字符串要处理
//!    单引号转义、换行、`$` 变量展开、`"` 包裹等一堆雷区；
//!    `-EncodedCommand` 直接吃 base64(BOM-less UTF-16LE)，脚本内容原样落地，
//!    我们只需要在 Rust 侧做一次「单引号加倍」这一种转义。
//!    注意 `-EncodedCommand` 要求 **UTF-16LE**（不是 UTF-8），
//!    且历史上带 BOM 的脚本在部分版本上会解析异常，所以不写 BOM。
//! 5. **为什么朗读不阻塞调用方**：`Speak()` 是同步阻塞的，长文本要念几十秒。
//!    `speak_text` 只 spawn 不 wait，命令立即返回，朗读在后台进程里跑；
//!    `Child` 存进静态槽位，`stop_speaking` 才能 `kill()` 掉它。
//!    副作用：TTS 失败（例如系统没装中文语音包）不会回传给前端 —— 只能从
//!    「没有声音」这个现象推断，这是「不阻塞」换来的代价。
//! 6. **为什么 `translate_engine_status` 不发网络请求**：那个命令是面板一打开
//!    就调的，若在这里 ping 一次外网，面板打开就会卡在网络 RTT 上（离线时更久）。
//!    所以 `available` 只表示「客户端已就绪、接口格式已知」，连通性由真正的
//!    翻译调用去暴露。
//!
//! 实测（本机，2026-12-31）下来的三条现状，写在这里免得下一个人重复踩：
//! - `translate.googleapis.com` 在本机**连不通**（curl 返回 000，bing 正常 ⇒
//!   是链路被掐，不是断网）。国内网络下 Google 这条路基本是死的。
//! - 有道的 `translate_o` 现在**会回 HTTP 200 + `{"errorCode":50}`**
//!   （限流/服务繁忙；带 keyfrom/action 又变成 errorCode 30 签名错）。
//!   本机 IP 大概率被限流，换 UA、加 salt&sign 都一样。
//! - 微软网页版（`cn.bing.com/translator`）**是通的**，但它不是个 API：
//!   要先 GET 页面拿防滥用令牌（`params_AbusePreventionHelper`）与 `IG`，
//!   再带 cookie POST `ttranslatev3`，少一步就被判非法（缺 cookie → 400，
//!   令牌过期 → 205）。而且它**不接受** `fromLang=auto`（实测 400），
//!   源语言得自己判 —— 见 [`detect_source_language`] 的本地启发式。
//!
//! 引擎顺序因此定为：**微软 → Google → 有道**（微软是本机唯一通的那个）。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::process::Child;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 普通 Chrome UA：Google / 有道的公开接口都对明显是脚本的 UA 更严格。
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 单个引擎的请求超时。两个引擎串起来最坏 30s，前端自己决定要不要等。
const ENGINE_TIMEOUT_SECS: u64 = 15;

/// 缺省目标语言：中文简体（这是本仓用户最常用的目标）。
const DEFAULT_TARGET: &str = "zh-CN";
/// 缺省源语言：auto = 自动检测。
const DEFAULT_SOURCE: &str = "auto";

// ─────────────────────────── 数据结构 ───────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct TranslateResult {
    pub text: String,
    pub from: String,
    pub to: String,
    pub engine: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateEngine {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateLanguage {
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateEngineStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub note: String,
}

// ─────────────────────────── 静态表 ───────────────────────────

/// 三个引擎。顺序即兜底顺序：**微软翻译优先**（国内网络实测只有它通），
/// Google 次之（国内基本连不通，留着给能翻墙的机器），有道垫底（限流频繁）。
const ENGINES: &[(&str, &str)] = &[
    ("bing", "微软翻译"),
    ("google", "Google 翻译"),
    ("youdao", "有道翻译"),
];

/// 语言表是静态的：这两个接口都没有「列语言」的稳定公开接口，
/// 与其每次调一次接口（慢、可能挂），不如固化一份够用的常用表。
const LANGUAGES: &[(&str, &str)] = &[
    ("zh-CN", "中文简体"),
    ("zh-TW", "中文繁体"),
    ("en", "英语"),
    ("ja", "日语"),
    ("ko", "韩语"),
    ("fr", "法语"),
    ("de", "德语"),
    ("es", "西班牙语"),
    ("ru", "俄语"),
    ("pt", "葡萄牙语"),
    ("it", "意大利语"),
    ("ar", "阿拉伯语"),
    ("th", "泰语"),
    ("vi", "越南语"),
    ("id", "印尼语"),
];

// ─────────────────────────── 纯函数：入参归一 ───────────────────────────

/// 目标语言缺省：None / 空串 → zh-CN。
fn normalize_target(target: Option<String>) -> String {
    let t = target.unwrap_or_default();
    let t = t.trim();
    if t.is_empty() {
        DEFAULT_TARGET.to_string()
    } else {
        t.to_string()
    }
}

/// 源语言缺省：None / 空串 / auto → auto（自动检测）。
fn normalize_source(source: Option<String>) -> String {
    let s = source.unwrap_or_default();
    let s = s.trim();
    if s.is_empty() {
        DEFAULT_SOURCE.to_string()
    } else {
        s.to_string()
    }
}

// ─────────────────────────── 纯函数：URL 拼装 ───────────────────────────

/// 百分号编码。
///
/// 不用 `reqwest::Url::query_pairs_mut()`：它走 form 编码，空格会变成 `+`，
/// 而这两个接口的 `q` / `i` 参数按 RFC 3986 解码，`+` 不一定被当作空格
/// （Google 实测 `+` 与 `%20` 都能收，但有道不稳）。自己编码可控可测。
/// 只放行 RFC 3986 的 unreserved 字符，其余（含空格、中文）一律 %XX。
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_google_url(source: &str, target: &str, text: &str) -> String {
    format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={}&tl={}&dt=t&q={}",
        percent_encode(source),
        percent_encode(target),
        percent_encode(text)
    )
}

fn build_youdao_url(text: &str) -> String {
    format!(
        "https://fanyi.youdao.com/translate_o?doctype=json&type=&i={}&smartresult=dict&client=pc",
        percent_encode(text)
    )
}

// ─────────────────────────── 纯函数：响应解析 ───────────────────────────

/// 解析 Google gtx 响应。
///
/// 形状：`[[["源文","译文",null,null,10],["源文2","译文2",...]],null,"en",...]`
/// —— `res[0]` 是分句数组，每一项的第 2 个元素是译文（分段返回，拼起来才是全文）。
/// 注意不能直接 `res[0].join("")`：那是数组 join 不是元素取译文。
fn parse_google_response(body: &str) -> Result<String, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "响应不是合法 JSON".to_string())?;
    let segs = v
        .get(0)
        .and_then(|x| x.as_array())
        .ok_or("响应缺少译文数组".to_string())?;
    let mut out = String::new();
    for seg in segs {
        // 每段可能是 ["原文","译文",null,null,10]；也可能只有 [null,"译文"]。
        if let Some(t) = seg.get(1).and_then(|x| x.as_str()) {
            out.push_str(t);
        }
    }
    if out.is_empty() {
        return Err("响应中没有译文".to_string());
    }
    Ok(out)
}

/// 解析有道响应：`{"translateResult":[{"src":"...","tgt":"..."}]}`。
/// 有道还会带一堆纠错/词典字段，一律不看，只认 `translateResult[0].tgt`。
///
/// 注意有道**失败时也返回 HTTP 200**，body 里只有 `{"errorCode":50}` 这种东西
/// （50 = 限流/服务繁忙，30 = 签名失效）。若不单独识别，就会被当成
/// 「响应缺少译文字段」，看不出是被限流了 —— 这里把错误码原样带出来。
fn parse_youdao_response(body: &str) -> Result<String, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "响应不是合法 JSON".to_string())?;
    if let Some(code) = v.get("errorCode").and_then(|c| c.as_i64()) {
        if code != 0 {
            return Err(match code {
                50 => "接口限流/服务繁忙（错误码 50）".to_string(),
                30 => "接口签名失效（错误码 30）".to_string(),
                other => format!("接口返回错误码 {other}"),
            });
        }
    }
    let tgt = v
        .pointer("/translateResult/0/tgt")
        .and_then(|x| x.as_str())
        .ok_or("响应缺少译文字段".to_string())?;
    if tgt.is_empty() {
        return Err("译文为空".to_string());
    }
    Ok(tgt.to_string())
}

/// 多个引擎结果的合并（纯逻辑，便于单测）。
///
/// 成功就用靠前的引擎；全失败时，错误信息里要**同时**带上各引擎各自的失败原因 ——
/// 否则前端只能显示一句「翻译失败」，用户根本不知道是网络挂了还是被限流了。
fn merge_engine_results(
    bing: Result<String, String>,
    google: Result<String, String>,
    youdao: Result<String, String>,
) -> Result<(String, String), String> {
    if let Ok(t) = bing {
        return Ok((t, "bing".to_string()));
    }
    if let Ok(t) = google {
        return Ok((t, "google".to_string()));
    }
    if let Ok(t) = youdao {
        return Ok((t, "youdao".to_string()));
    }
    // 只把**真的试过**的引擎写进错误信息：占位的「未尝试」不该出现在用户面前
    let mut parts: Vec<String> = Vec::new();
    if let Err(e) = bing {
        if e != "未尝试" {
            parts.push(format!("微软翻译 {e}"));
        }
    }
    if let Err(e) = google {
        if e != "未尝试" {
            parts.push(format!("Google 翻译 {e}"));
        }
    }
    if let Err(e) = youdao {
        if e != "未尝试" {
            parts.push(format!("有道翻译 {e}"));
        }
    }
    if parts.is_empty() {
        return Err("翻译失败：没有可用的引擎".to_string());
    }
    Err(format!("翻译失败：{}", parts.join("；")))
}

// ─────────────────────────── 纯函数：TTS 脚本与编码 ───────────────────────────

/// PowerShell 单引号字符串里的单引号要写成两个（`''`）。
/// 这是我们唯一需要做的转义 —— 因为脚本整体走 base64，不再有第二层转义。
fn escape_ps_single_quotes(s: &str) -> String {
    s.replace('\'', "''")
}

/// 生成 SAPI 朗读脚本。
///
/// `SelectVoice` 用 try/catch 包住：音色名对不上时（Windows 上音色列表随语言包变）
/// 直接静默跳过，用系统默认音色继续念，而不是整个脚本挂掉。
fn build_ps_tts_script(text: &str, voice: Option<&str>) -> String {
    let mut s = String::new();
    s.push_str("Add-Type -AssemblyName System.Speech\n");
    s.push_str("$s = New-Object System.Speech.Synthesis.SpeechSynthesizer\n");
    if let Some(v) = voice {
        s.push_str(&format!(
            "try {{ $s.SelectVoice('{}') }} catch {{ }}\n",
            escape_ps_single_quotes(v)
        ));
    }
    s.push_str(&format!("$s.Speak('{}')\n", escape_ps_single_quotes(text)));
    s
}

/// UTF-16LE（无 BOM）→ base64。
///
/// `-EncodedCommand` 吃的就是这个：PowerShell 会按 UTF-16LE 解码，
/// 用 UTF-8 编会变成一堆乱码导致脚本语法错误。
/// "A" 的 UTF-16LE 是 41 00 → base64 "QQ=="，单测里拿它锚字节序。
fn encode_utf16le_base64(s: &str) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let mut bytes = Vec::with_capacity(units.len() * 2);
    for u in units {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// ─────────────────────────── HTTP ───────────────────────────

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(ENGINE_TIMEOUT_SECS))
        .user_agent(UA)
        // 微软翻译要靠 cookie：翻译首页下发的会话 cookie 必须在随后的
        // 翻译请求里带上，否则被判非法（实测 400）。cookie jar 存在 client 里，
        // 两次请求共用同一个 client 就够了。
        .cookie_store(true)
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))
}

/// 把 reqwest 的错误翻译成一句话。
///
/// **关键**：`reqwest::Error` 的 Display 里带完整 URL（query 就是用户原文），
/// 直接格式化会把敏感文本回显到前端和日志里。所以这里只用它的分类标志，
/// 自己拼不含原文的描述。
fn net_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时".to_string()
    } else if e.is_connect() {
        "连接失败".to_string()
    } else if e.is_body() || e.is_decode() {
        "响应读取失败".to_string()
    } else if e.is_request() {
        "请求无法发出".to_string()
    } else {
        "请求失败".to_string()
    }
}

async fn google_translate(
    client: &reqwest::Client,
    text: &str,
    source: &str,
    target: &str,
) -> Result<String, String> {
    let url = build_google_url(source, target, text);
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| net_error(&e))?;
    let status = resp.status();
    if !status.is_success() {
        // 429 是限流，403 是被墙/被要求验证，都要说清楚，便于用户判断要不要换引擎。
        return Err(match status.as_u16() {
            429 => "接口限流（HTTP 429）".to_string(),
            403 => "访问被拒（HTTP 403）".to_string(),
            code => format!("接口返回 HTTP {code}"),
        });
    }
    let body = resp.text().await.map_err(|e| net_error(&e))?;
    parse_google_response(&body)
}

async fn youdao_translate(client: &reqwest::Client, text: &str) -> Result<String, String> {
    let url = build_youdao_url(text);
    let resp = client
        .get(&url)
        // 有道的公开接口会校验来源头：缺 Referer/Origin 直接返回空壳或 4xx。
        .header("Referer", "https://fanyi.youdao.com/")
        .header("Origin", "https://fanyi.youdao.com")
        .send()
        .await
        .map_err(|e| net_error(&e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("接口返回 HTTP {}", status.as_u16()));
    }
    let body = resp.text().await.map_err(|e| net_error(&e))?;
    parse_youdao_response(&body)
}

// ─────────────────────────── 微软翻译（bing） ───────────────────────────

/// 微软网页版翻译的首页：token 与会话 cookie 都从这里拿。
const BING_TRANSLATOR_PAGE: &str = "https://cn.bing.com/translator";
/// 翻译接口的路径部分。IID 是页面里那个翻译器的固定 id，
/// `translator5023.1.1` 是微软前端写死的值；主机名要跟页面最终主机一致（见 [`bing_origin`]）。
const BING_TRANSLATE_PATH: &str = "/ttranslatev3?isVertical=1&&IID=translator5023.1.1";

/// 从页面最终 URL 取出 API 主机（scheme://host）。
///
/// 为什么必须取「最终」URL：`cn.bing.com/translator` 会 **302** 到
/// `www.bing.com/translator?mkt=zh-CN`，防滥用令牌是**跳转后**那台机器签发的。
/// 拿 www 的令牌去打 cn 的接口 → 令牌对不上 → 返回 200 + **空 HTML**（实测），
/// 而且不报任何错 —— 这是本轮最难查的一个坑。
///
/// 纯函数是为了能单测：URL 解析不该藏在网络请求里。
fn bing_origin(final_url: &str) -> String {
    match reqwest::Url::parse(final_url) {
        Ok(u) => format!(
            "{}://{}",
            u.scheme(),
            u.host_str().unwrap_or("cn.bing.com")
        ),
        // 解析不了就退回入口域名：宁可打错一次，也别整个流程崩掉
        Err(_) => "https://cn.bing.com".to_string(),
    }
}

/// 从页面里抠出防滥用助手的一对令牌。
///
/// 页面里有这么一行（键值会变，每次都要现取）：
/// `params_AbusePreventionHelper = [1798781108729,"CpsrqMDqZ3efJli9dvXKUu0mdjJlHRV4",3600000]`
/// 翻译请求的 body 里要带 `key`（第一个数）与 `token`（那串引号里的）。
fn parse_abuse_helper(page: &str) -> Option<(String, String)> {
    let start = page.find("params_AbusePreventionHelper")?;
    let rest = &page[start..];
    let open = rest.find('[')?;
    let close = rest.find(']')?;
    let inner = &rest[open + 1..close];
    let mut parts = inner.split(',');
    let key = parts.next()?.trim().trim_matches('"').to_string();
    let token = parts.next()?.trim().trim_matches('"').to_string();
    if key.is_empty() || token.is_empty() {
        return None;
    }
    Some((key, token))
}

/// 页面里的 `IG:"XXXX"` —— 微软用它做实例路由，少了它请求会被判成非法。
fn parse_ig(page: &str) -> Option<String> {
    let marker = "IG:\"";
    let start = page.find(marker)? + marker.len();
    let rest = &page[start..];
    let end = rest.find('"')?;
    let ig = &rest[..end];
    if ig.is_empty() {
        None
    } else {
        Some(ig.to_string())
    }
}

/// 微软的响应：`[{"translations":[{"text":"…","to":"zh-Hans"}],"detectedLanguage":{"language":"en"}}]`
///
/// 注意它是**数组**包对象（不是对象包数组）；翻译内容在 `0.translations[0].text`。
fn parse_bing_response(body: &str) -> Result<String, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "响应不是合法 JSON".to_string())?;
    // 出错时微软返回 {"statusCode":400,"errorMessage":""} —— 先把这层剥掉
    if let Some(code) = v.get("statusCode").and_then(|c| c.as_i64()) {
        if code != 200 {
            return Err(match code {
                400 => "接口拒绝请求（状态码 400：源语言不被接受或令牌失效）".to_string(),
                205 => "令牌已过期（状态码 205，重新发起翻译即可刷新）".to_string(),
                other => format!("接口返回状态码 {other}"),
            });
        }
    }
    let text = v
        .pointer("/0/translations/0/text")
        .and_then(|x| x.as_str())
        .ok_or("响应缺少译文字段".to_string())?;
    if text.is_empty() {
        return Err("译文为空".to_string());
    }
    Ok(text.to_string())
}

/// 本地猜源语言。
///
/// 为什么需要它：微软这个接口**不接受** `fromLang=auto`（实测直接 400），
/// 必须给一个具体语言码。而线上「自动检测」又是最常用的需求。
/// 与其再找一个同样会被限流的检测接口，不如按字符集判断 —— 覆盖面窄但零依赖、零延迟。
///
/// 判据（先看假名再看汉字，顺序不能换）：
/// - 假名（平/片）→ 日语
/// - 谚文 → 韩语
/// - 汉字 → 中文
/// - 西里尔 → 俄语；阿拉伯 → 阿拉伯语；泰 → 泰语
/// - 其余（拉丁字母为主）→ 英语
///
/// 已知短板：纯汉字的日文会被判成中文（没法区分），此时用户手动选源语言即可。
fn detect_source_language(text: &str) -> &'static str {
    let mut has_kana = false;
    let mut has_hangul = false;
    let mut has_han = false;
    let mut has_cyrillic = false;
    let mut has_arabic = false;
    let mut has_thai = false;
    for ch in text.chars() {
        let c = ch as u32;
        match c {
            0x3040..=0x30FF => has_kana = true,
            0xAC00..=0xD7AF => has_hangul = true,
            0x4E00..=0x9FFF => has_han = true,
            0x0400..=0x04FF => has_cyrillic = true,
            0x0600..=0x06FF => has_arabic = true,
            0x0E00..=0x0E7F => has_thai = true,
            _ => {}
        }
    }
    if has_kana {
        "ja"
    } else if has_hangul {
        "ko"
    } else if has_han {
        "zh-Hans"
    } else if has_cyrillic {
        "ru"
    } else if has_arabic {
        "ar"
    } else if has_thai {
        "th"
    } else {
        "en"
    }
}

/// 把本仓的语言码翻成微软的码：微软用 `zh-Hans`/`zh-Hant`，其余同源。
fn bing_lang_code(code: &str) -> &str {
    match code {
        "zh-CN" => "zh-Hans",
        "zh-TW" => "zh-Hant",
        other => other,
    }
}

/// 走微软网页版翻译。
///
/// 流程是网页版浏览器做的事：先 GET 翻译首页拿到防滥用令牌与会话 cookie，
/// 再 POST 翻译接口。少任何一步都会被判非法（实测：缺 cookie → 400；
/// 令牌过期 → 205）。所以这里用**同一个带 cookie jar 的 client** 连做两步。
async fn bing_translate(
    client: &reqwest::Client,
    text: &str,
    source: &str,
    target: &str,
) -> Result<String, String> {
    let page = client
        .get(BING_TRANSLATOR_PAGE)
        .send()
        .await
        .map_err(|e| net_error(&e))?;
    let final_url = page.url().to_string();
    let page = page.text().await.map_err(|e| net_error(&e))?;
    let (key, token) =
        parse_abuse_helper(&page).ok_or("页面里没找到防滥用令牌（微软改版了？）".to_string())?;
    let ig = parse_ig(&page).unwrap_or_default();

    // **API 主机必须跟页面最终主机一致**：cn.bing.com/translator 会 302 到
    // www.bing.com/translator?mkt=zh-CN，令牌是**跳转后**那台机器签发的。
    // 拿 www 的令牌去打 cn 的接口 → 令牌对不上 → 返回 200 + 空 HTML（实测）。
    // 所以这里从最终 URL 取 origin，API / Referer / Origin 都跟着它走。
    let origin = bing_origin(&final_url);
    let api_url = format!("{origin}{BING_TRANSLATE_PATH}&IG={ig}");

    // 手工拼 urlencoded body：reqwest 的 `.form()` 需要额外的 "form" feature，
    // 为了一次请求去动依赖不划算（百分号编码函数本仓已有）。
    let body = [
        ("fromLang", source.to_string()),
        ("text", text.to_string()),
        ("to", target.to_string()),
        ("token", token),
        ("key", key),
    ]
    .iter()
    .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
    .collect::<Vec<_>>()
    .join("&");

    let resp = client
        .post(&api_url)
        .header("Referer", format!("{origin}/translator"))
        .header("Origin", origin.clone())
        .header("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
        .body(body)
        .send()
        .await
        .map_err(|e| net_error(&e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("接口返回 HTTP {}", status.as_u16()));
    }
    let body = resp.text().await.map_err(|e| net_error(&e))?;
    parse_bing_response(&body)
}

// ─────────────────────────── 命令层 ───────────────────────────

#[tauri::command]
pub async fn translate_text(
    text: String,
    target: Option<String>,
    source: Option<String>,
) -> Result<TranslateResult, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("请输入要翻译的文本".to_string());
    }
    let to = normalize_target(target);
    let from = normalize_source(source);
    let client = client()?;
    let started = Instant::now();

    // 引擎顺序 = 兜底顺序：微软 → Google → 有道。
    // 实测（2026-12-31 本机）：Google 连不通（超时）、有道被限流（errorCode 50），
    // 只有微软通 —— 所以微软排首位，另两个留给能翻墙/换网络的机器。
    let bing = {
        // 微软不接受 auto 源语言，得自己判（本地启发式，零网络依赖）
        let src = if from == DEFAULT_SOURCE {
            detect_source_language(trimmed)
        } else {
            from.as_str()
        };
        bing_translate(
            &client,
            trimmed,
            bing_lang_code(src),
            bing_lang_code(&to),
        )
        .await
    };
    let google = if bing.is_ok() {
        Err("未尝试".to_string())
    } else {
        google_translate(&client, trimmed, &from, &to).await
    };
    let youdao = if google.is_ok() || bing.is_ok() {
        Err("未尝试".to_string())
    } else {
        youdao_translate(&client, trimmed).await
    };
    // 全失败时，合并函数会把**各自**的失败原因一起抛出去，
    // 前端才有信息量（是超时还是被限流了）。
    let (translated, engine) = merge_engine_results(bing, google, youdao)?;

    Ok(TranslateResult {
        text: translated,
        // `from` 如实写请求用的源语言（auto 时就是 auto）。
        // 两个公开接口都不返回稳定的「检测到的语言」字段（Google 的 res[2]
        // 有时是语言码、有时是 null），与其猜不如如实。
        from,
        to,
        engine,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
pub fn list_translate_engines() -> Vec<TranslateEngine> {
    ENGINES
        .iter()
        .map(|(id, name)| TranslateEngine {
            id: id.to_string(),
            name: name.to_string(),
        })
        .collect()
}

#[tauri::command]
pub fn list_translate_languages() -> Vec<TranslateLanguage> {
    LANGUAGES
        .iter()
        .map(|(code, name)| TranslateLanguage {
            code: code.to_string(),
            name: name.to_string(),
        })
        .collect()
}

#[tauri::command]
pub fn translate_engine_status() -> Vec<TranslateEngineStatus> {
    // 这里刻意不发网络请求：面板一打开就调这个命令，
    // 若在这里探测连通性，离线用户会被卡在网络超时上。
    // `available` = 客户端已就绪 / 响应格式已知，连通性由真正的翻译调用暴露。
    vec![
        TranslateEngineStatus {
            id: "bing".to_string(),
            name: "微软翻译".to_string(),
            available: true,
            note: "走网页版公开接口，无需 key；国内网络实测只有它通（需先取页面令牌）".to_string(),
        },
        TranslateEngineStatus {
            id: "google".to_string(),
            name: "Google 翻译".to_string(),
            available: true,
            note: "公开接口，无需 key；国内网络下常连不通，失败会自动切到下一个引擎".to_string(),
        },
        TranslateEngineStatus {
            id: "youdao".to_string(),
            name: "有道翻译".to_string(),
            available: true,
            note: "公开接口，无需 key；限流较频繁（实测 errorCode 50），且它已是末位引擎，再失败就只能报错".to_string(),
        },
    ]
}

// ─────────────────────────── 朗读（TTS） ───────────────────────────

/// 正在朗读的子进程槽位。
///
/// 用 `OnceLock` 而不是 `static mut`：前者初始化线程安全，且能拿到 `&'static Mutex`，
/// 不会出现多线程下重复初始化的问题。
static SPEAK_SLOT: OnceLock<Mutex<Option<Child>>> = OnceLock::new();

fn speak_slot() -> &'static Mutex<Option<Child>> {
    SPEAK_SLOT.get_or_init(|| Mutex::new(None))
}

/// 朗读进程的 spawn：各平台用各自系统的语音引擎。
#[cfg(target_os = "windows")]
fn spawn_speaker(text: &str, voice: Option<&str>) -> Result<Child, String> {
    use std::os::windows::process::CommandExt;
    let script = build_ps_tts_script(text, voice);
    let b64 = encode_utf16le_base64(&script);
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-EncodedCommand", b64.as_str()]);
    // CREATE_NO_WINDOW：GUI 宿主里 spawn 控制台程序会闪一个黑框出来。
    cmd.creation_flags(0x0800_0000);
    cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            "系统未提供 powershell（Windows PowerShell 不可用），无法朗读".to_string()
        }
        _ => format!("启动 PowerShell 朗读失败: {e}"),
    })
}

#[cfg(target_os = "macos")]
fn spawn_speaker(text: &str, voice: Option<&str>) -> Result<Child, String> {
    let mut cmd = std::process::Command::new("say");
    if let Some(v) = voice {
        cmd.arg("-v").arg(v);
    }
    cmd.arg(text);
    cmd.spawn()
        .map_err(|e| format!("启动系统 say 朗读失败: {e}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_speaker(text: &str, voice: Option<&str>) -> Result<Child, String> {
    // espeak-ng 优先，退回老版 espeak：两者参数一致（-v 选音色）。
    let mut cmd = std::process::Command::new("espeak-ng");
    if let Some(v) = voice {
        cmd.arg("-v").arg(v);
    }
    cmd.arg(text);
    match cmd.spawn() {
        Ok(c) => Ok(c),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut fallback = std::process::Command::new("espeak");
            if let Some(v) = voice {
                fallback.arg("-v").arg(v);
            }
            fallback.arg(text).spawn().map_err(|e2| {
                format!("启动 espeak 朗读失败（espeak-ng 与 espeak 均不可用）: {e2}")
            })
        }
        Err(e) => Err(format!("启动 espeak-ng 朗读失败: {e}")),
    }
}

#[cfg(not(any(target_os = "windows", unix)))]
fn spawn_speaker(_text: &str, _voice: Option<&str>) -> Result<Child, String> {
    Err("当前平台暂不支持文字朗读".to_string())
}

/// 朗读一段文本。
///
/// 只 spawn 不 wait：SAPI 的 `Speak()` 是同步阻塞的，长文本能念几十秒，
/// 命令必须立刻返回，否则前端会被卡住。
#[tauri::command]
pub fn speak_text(text: String, voice: Option<String>) -> Result<(), String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("请输入要朗读的文本".to_string());
    }
    // 连读时会先把上一段掐掉，否则两段声音叠在一起。
    let _ = stop_speaking();
    let child = spawn_speaker(trimmed, voice.as_deref())?;
    let mut slot = speak_slot().lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(child);
    Ok(())
}

/// 停止朗读。没有在读也返回 Ok（幂等，前端可以放心反复调）。
#[tauri::command]
pub fn stop_speaking() -> Result<(), String> {
    let mut slot = speak_slot().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut child) = slot.take() {
        // kill 后再 wait 回收僵尸进程；失败无所谓（进程可能自己已经退了）。
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

// ─────────────────────────── 单测 ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_response_joins_segment_translations() {
        let body = r#"[[["Hello","你好",null,null,10],[" world","世界",null,null,10]],null,"en",null,null,null,1,[],[],null,1]"#;
        assert_eq!(parse_google_response(body).unwrap(), "你好世界");
    }

    #[test]
    fn google_response_tolerates_short_segments() {
        // 偶发会出现 [null,"译文"] 这种只有译文的段，不能崩。
        let body = r#"[[[null,"译文"],["a","A"]]]"#;
        assert_eq!(parse_google_response(body).unwrap(), "译文A");
    }

    #[test]
    fn google_response_rejects_broken_body() {
        assert!(parse_google_response("not json").is_err());
        assert!(parse_google_response(r#"{"foo":1}"#).is_err());
        assert!(parse_google_response(r#"[[]]"#).is_err());
    }

    #[test]
    fn youdao_response_reads_tgt() {
        let body = r#"{"translateResult":[{"src":"hello","tgt":"你好"}],"translation":[{"src":"hello","tgt":"你好"}]}"#;
        assert_eq!(parse_youdao_response(body).unwrap(), "你好");
    }

    #[test]
    fn youdao_response_rejects_broken_body() {
        assert!(parse_youdao_response("not json").is_err());
        assert!(parse_youdao_response(r#"{"translateResult":[]}"#).is_err());
        assert!(parse_youdao_response(r#"{"translateResult":[{"src":"a"}]}"#).is_err());
    }

    #[test]
    fn youdao_error_code_is_reported_explicitly() {
        // 有道失败时也回 HTTP 200，body 里只有 errorCode —— 必须单独识别，
        // 否则会被误报成「响应缺少译文字段」，看不出是被限流了。
        let err = parse_youdao_response(r#"{"errorCode":50}"#).unwrap_err();
        assert!(err.contains("50"), "{err}");
        assert!(err.contains("限流"), "{err}");

        let err = parse_youdao_response(r#"{"errorCode":30}"#).unwrap_err();
        assert!(err.contains("30"), "{err}");

        // errorCode 0 是成功，不能被当成错误。
        assert!(parse_youdao_response(
            r#"{"errorCode":0,"translateResult":[{"src":"a","tgt":"b"}]}"#
        )
        .is_ok());
    }

    #[test]
    fn both_engines_failed_error_mentions_both() {
        let err = merge_engine_results(
            Err("请求超时".into()),
            Err("HTTP 429".into()),
            Err("限流".into()),
        )
        .unwrap_err();
        assert!(err.contains("微软"), "{err}");
        assert!(err.contains("Google"), "{err}");
        assert!(err.contains("有道"), "{err}");
        assert!(err.contains("请求超时"), "{err}");
        assert!(err.contains("429"), "{err}");
    }

    #[test]
    fn merge_prefers_bing_then_google_then_youdao() {
        let (t, e) = merge_engine_results(
            Ok("微软译文".into()),
            Ok("谷歌译文".into()),
            Ok("有道译文".into()),
        )
        .unwrap();
        assert_eq!(t, "微软译文");
        assert_eq!(e, "bing");

        let (t, e) = merge_engine_results(
            Err("挂了".into()),
            Ok("谷歌译文".into()),
            Ok("有道译文".into()),
        )
        .unwrap();
        assert_eq!(t, "谷歌译文");
        assert_eq!(e, "google");

        let (t, e) = merge_engine_results(
            Err("挂了".into()),
            Err("也挂了".into()),
            Ok("有道译文".into()),
        )
        .unwrap();
        assert_eq!(t, "有道译文");
        assert_eq!(e, "youdao");
    }

    #[test]
    fn merge_skips_untried_placeholders_in_error() {
        // 没试过的引擎占位「未尝试」不该出现在用户面前
        let err = merge_engine_results(
            Err("页面里没找到防滥用令牌".into()),
            Err("未尝试".into()),
            Err("未尝试".into()),
        )
        .unwrap_err();
        assert!(err.contains("微软翻译"), "{err}");
        assert!(!err.contains("未尝试"), "{err}");
        assert!(!err.contains("Google"), "{err}");
    }

    #[test]
    fn language_defaults_are_applied() {
        assert_eq!(normalize_target(None), "zh-CN");
        assert_eq!(normalize_target(Some(String::new())), "zh-CN");
        assert_eq!(normalize_target(Some("  ".into())), "zh-CN");
        assert_eq!(normalize_target(Some("ja".into())), "ja");

        assert_eq!(normalize_source(None), "auto");
        assert_eq!(normalize_source(Some(String::new())), "auto");
        assert_eq!(normalize_source(Some("auto".into())), "auto");
        assert_eq!(normalize_source(Some("en".into())), "en");
    }

    #[test]
    fn percent_encode_handles_chinese_and_space() {
        assert_eq!(percent_encode("a b"), "a%20b");
        assert_eq!(percent_encode("你好"), "%E4%BD%A0%E5%A5%BD");
        // 保留 unreserved 字符
        assert_eq!(percent_encode("a-b_c.d~e"), "a-b_c.d~e");
    }

    #[test]
    fn google_url_encodes_text() {
        let url = build_google_url("auto", "zh-CN", "hello world");
        assert!(url.starts_with("https://translate.googleapis.com/translate_a/single?"), "{url}");
        assert!(url.contains("sl=auto"), "{url}");
        assert!(url.contains("tl=zh-CN"), "{url}");
        assert!(url.contains("q=hello%20world"), "{url}");
        assert!(!url.contains(' '), "{url}");

        let url = build_google_url("auto", "zh-CN", "你好");
        assert!(url.contains("q=%E4%BD%A0%E5%A5%BD"), "{url}");
    }

    #[test]
    fn youdao_url_encodes_text() {
        let url = build_youdao_url("hello world");
        assert!(url.starts_with("https://fanyi.youdao.com/translate_o?"), "{url}");
        assert!(url.contains("doctype=json"), "{url}");
        assert!(url.contains("i=hello%20world"), "{url}");
        assert!(!url.contains(' '), "{url}");
    }

    #[test]
    fn single_quote_escaping_doubles_quotes() {
        assert_eq!(escape_ps_single_quotes("it's"), "it''s");
        assert_eq!(escape_ps_single_quotes("'"), "''");
        assert_eq!(escape_ps_single_quotes("no quotes"), "no quotes");
    }

    #[test]
    fn utf16le_base64_matches_known_bytes() {
        // "A" 在 UTF-16LE 里是 41 00（小端 + 双字节宽）→ base64 "QQA="。
        // 顺带把常被引用的 "QQ==" 摆出来对照：那是 base64(单个字节 0x41)，
        // 也就是 UTF-8 的 "A"；两者不等恰好证明我们编的是 UTF-16LE 而不是 UTF-8。
        assert_eq!(encode_utf16le_base64("A"), "QQA=");
        assert_eq!(
            base64::engine::general_purpose::STANDARD.encode([0x41u8]),
            "QQ=="
        );
        // "AB" → 41 00 42 00
        assert_eq!(encode_utf16le_base64("AB"), "QQBCAA==");
        // "你" = U+4F60 → 60 4F（小端）→ base64 "YE8="
        assert_eq!(encode_utf16le_base64("你"), "YE8=");
    }

    #[test]
    fn ps_script_contains_speak_and_voice() {
        let script = build_ps_tts_script("it's fine", None);
        assert!(script.contains("System.Speech"), "{script}");
        assert!(script.contains("$s.Speak('it''s fine')"), "{script}");
        assert!(!script.contains("SelectVoice"), "{script}");

        let script = build_ps_tts_script("hi", Some("Microsoft Huihui"));
        assert!(script.contains("SelectVoice('Microsoft Huihui')"), "{script}");
        assert!(script.contains("$s.Speak('hi')"), "{script}");
    }

    #[test]
    fn language_list_has_enough_entries_and_core_codes() {
        let langs = list_translate_languages();
        assert!(langs.len() >= 10, "{}", langs.len());
        assert!(langs.iter().any(|l| l.code == "zh-CN"));
        assert!(langs.iter().any(|l| l.code == "en"));
        assert!(langs.iter().any(|l| l.code == "zh-TW"));
        assert!(langs.iter().any(|l| l.code == "ja"));
        // 名称必须是中文名，不能是 code
        assert!(langs.iter().any(|l| l.name == "中文简体"));
    }

    #[test]
    fn engine_list_and_status_are_consistent() {
        let engines = list_translate_engines();
        assert_eq!(engines.len(), 3);
        assert!(engines.iter().any(|e| e.id == "bing"));
        assert!(engines.iter().any(|e| e.id == "google"));
        assert!(engines.iter().any(|e| e.id == "youdao"));

        let status = translate_engine_status();
        assert_eq!(status.len(), 3);
        assert!(status.iter().all(|s| s.available));
        assert!(status.iter().all(|s| !s.note.is_empty()));
    }

    #[test]
    fn abuse_helper_token_is_parsed_from_page() {
        let page = r#"xx params_AbusePreventionHelper = [1798781108729,"CpsrqMDqZ3efJli9dvXKUu0mdjJlHRV4",3600000] yy"#;
        let (key, token) = parse_abuse_helper(page).expect("应解析出令牌");
        assert_eq!(key, "1798781108729");
        assert_eq!(token, "CpsrqMDqZ3efJli9dvXKUu0mdjJlHRV4");
    }

    #[test]
    fn abuse_helper_missing_returns_none() {
        assert!(parse_abuse_helper("<html>没有令牌</html>").is_none());
        assert!(parse_abuse_helper("params_AbusePreventionHelper = [,]").is_none());
    }

    #[test]
    fn ig_is_parsed_from_page() {
        let page = r#"IG:"2828732119DE447BA969351B12B3A4CC",data-iid="translator.5023""#;
        assert_eq!(
            parse_ig(page).as_deref(),
            Some("2828732119DE447BA969351B12B3A4CC")
        );
        assert!(parse_ig("没有 IG").is_none());
    }

    #[test]
    fn bing_response_reads_translation() {
        let body = r#"[{"translations":[{"text":"你好，世界，这是一个测试。","to":"zh-Hans"}],"detectedLanguage":{"language":"en"}}]"#;
        assert_eq!(
            parse_bing_response(body).unwrap(),
            "你好，世界，这是一个测试。"
        );
    }

    #[test]
    fn bing_response_reports_status_code() {
        // 微软出错时是 {"statusCode":400,...}，不是 HTTP 错误码
        let err = parse_bing_response(r#"{"statusCode":400,"errorMessage":""}"#).unwrap_err();
        assert!(err.contains("400"), "{err}");

        let err = parse_bing_response(r#"{"statusCode":205,"errorMessage":""}"#).unwrap_err();
        assert!(err.contains("205"), "{err}");
    }

    #[test]
    fn bing_response_rejects_broken_body() {
        assert!(parse_bing_response("not json").is_err());
        assert!(parse_bing_response("[]").is_err());
    }

    #[test]
    fn source_language_is_detected_locally() {
        assert_eq!(detect_source_language("Hello world"), "en");
        assert_eq!(detect_source_language("你好世界"), "zh-Hans");
        assert_eq!(detect_source_language("こんにちは、元気ですか"), "ja");
        assert_eq!(detect_source_language("안녕하세요"), "ko");
        assert_eq!(detect_source_language("Привет мир"), "ru");
        assert_eq!(detect_source_language("مرحبا بالعالم"), "ar");
        assert_eq!(detect_source_language("สวัสดีชาวโลก"), "th");
        // 假名优先于汉字：日文里汉字最常见，但只要有假名就判日文
        assert_eq!(detect_source_language("日本語のテスト"), "ja");
    }

    #[test]
    fn bing_language_codes_are_mapped() {
        assert_eq!(bing_lang_code("zh-CN"), "zh-Hans");
        assert_eq!(bing_lang_code("zh-TW"), "zh-Hant");
        assert_eq!(bing_lang_code("en"), "en");
        assert_eq!(bing_lang_code("ja"), "ja");
    }

    #[test]
    fn bing_origin_follows_the_page_redirect() {
        // cn.bing.com 会 302 到 www.bing.com；令牌是跳转后那台机器签发的，
        // 所以 API 主机必须跟着最终 URL 走（打错主机 → 200 + 空 HTML）
        assert_eq!(
            bing_origin("https://www.bing.com/translator?mkt=zh-CN"),
            "https://www.bing.com"
        );
        assert_eq!(
            bing_origin("https://cn.bing.com/translator"),
            "https://cn.bing.com"
        );
        // 解析不了就退回入口域名，不崩
        assert_eq!(bing_origin("not a url"), "https://cn.bing.com");
    }

    #[test]
    fn stop_speaking_is_idempotent() {        // 没有在朗读时反复调用不应报错。
        assert!(stop_speaking().is_ok());
        assert!(stop_speaking().is_ok());
    }
}
