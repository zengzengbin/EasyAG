//! Network-facing functionality ported from the v4 JavaScript backend.
//!
//! Security invariants:
//! - OAuth tokens and predictive API keys only live in memory or request headers.
//! - Errors are deliberately static: reqwest errors and response bodies can contain
//!   credentials (for example when an upstream echoes an Authorization header).
//! - Public quota/predictive results never contain raw upstream credential responses.

use crate::backend::common::AppResult;
use crate::backend::storage;
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::{
    header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, USER_AGENT},
    Client, Method, Proxy, StatusCode,
};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, VecDeque},
    fmt,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    time::{sleep, timeout, Instant},
};
use url::Url;

pub const OAUTH_CLIENT_ID: &str =
    "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const OAUTH_CLIENT_SECRET: &str = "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";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const LOAD_CODE_ASSIST_URLS: &[&str] = &[
    "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist",
    "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
];
const QUOTA_SUMMARY_URLS: &[&str] = &[
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
];
const FETCH_MODELS_URLS: &[&str] = &[
    "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels",
];

pub const BASELINE_HUB_VERSION: &str = "2.36.0";
pub const BASELINE_HUB_CL: &str = "1031268331";
pub const HUB_USER_AGENT: &str =
    "antigravity/hub/2.36.0 (aidev_client; os_type=windows; arch=amd64; cl=1031268331)";
pub const COMMON_PROXY_PORTS: &[u16] = &[7890, 7897, 10808];

const QUOTA_TIMEOUT: Duration = Duration::from_secs(15);
const QUOTA_MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const QUOTA_MIN_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const ACCESS_TOKEN_LIFETIME: Duration = Duration::from_secs(50 * 60);
const ACCESS_TOKEN_REFRESH_SKEW: Duration = Duration::from_secs(60);
const ENDPOINT_RETRY_DELAY: Duration = Duration::from_millis(1500);
const ACCOUNT_THROTTLE_DELAY: Duration = Duration::from_millis(600);
const ASAR_MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
const ASAR_MAX_PACKAGE_BYTES: usize = 256 * 1024;
const LANGUAGE_SERVER_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const LANGUAGE_SERVER_OVERLAP_BYTES: usize = 128;

const PREDICTIVE_TIMEOUT: Duration = Duration::from_millis(13_500);
const PREDICTIVE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const PREDICTIVE_MAX_BODY_BYTES: usize = 512 * 1024;
pub const PREDICTIVE_REASONING_EFFORTS: &[&str] = &["", "none", "minimal", "low", "medium", "high"];

const SYSTEM_PROMPT: &str = concat!(
    "你是 AI 编程助手输入框的“下一步预测输入”引擎。请站在开发者（用户）第一视角，根据最近对话末尾内容，预测用户接下来最可能发送的一句简短跟进指令。\n",
    "规则：\n",
    "1. 若助手末尾提出了确认问题（如是否同步、运行测试、提交代码、选择方案），直接给出最自然、可直接执行的肯定答复（如“好，运行测试并同步到交付目录”）。\n",
    "2. 若助手刚完成代码修改、功能交付、排查或方案说明（包括已验证通过、已提交或待重启生效等收尾汇报），预测最合理的下一步验收或推进动作（如“好，我重启验证一下”“运行测试验证一下”或“按这个方案开始实现”）。\n",
    "3. 仅当助手末尾明确声明“已启动子 Agent / 后台任务 / 定时等待仍在执行中，收到结果后将自动继续”且尚未给出最终结论时，才输出 NONE；普通任务完成或收尾汇报严禁输出 NONE。\n",
    "4. 语言严格跟随用户最近一条消息的语言（中文对话输出中文，英文对话输出英文）。\n",
    "5. 必须紧扣【最近用户消息】与【最近助手回复末尾】的最新进展给出全新跟进，严禁针对已翻篇的【更早助手回复摘要】重复作答。\n",
    "6. 只输出预测的单行纯文本本身（4～26 个字；仅限规则 3 的异步等待中间汇报输出 NONE），严禁换行、引号、书名号、Markdown 标记、前缀（如“用户：”“建议：”）或任何解释。"
);

/// The only credential-bearing input accepted by [`QuotaClient::refresh`].
#[derive(Clone)]
pub struct AccountToken {
    pub email: String,
    pub refresh_token: String,
}

impl AccountToken {
    pub fn new(email: impl Into<String>, refresh_token: impl Into<String>) -> Self {
        Self {
            email: email.into(),
            refresh_token: refresh_token.into(),
        }
    }
}

impl fmt::Debug for AccountToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountToken")
            .field("email", &self.email)
            .field("refresh_token", &"[redacted]")
            .finish()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubFingerprint {
    pub version: String,
    pub cl: String,
    pub user_agent: String,
    pub source: String,
}

pub fn build_hub_user_agent(version: &str, cl: &str) -> String {
    format!("antigravity/hub/{version} (aidev_client; os_type=windows; arch=amd64; cl={cl})")
}

fn valid_hub_version(version: &str) -> bool {
    let mut parts = version.split('.');
    matches!(parts.next(), Some("2"))
        && matches!(parts.next(), Some(minor) if !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit()))
        && matches!(parts.next(), Some(patch) if !patch.is_empty() && patch.bytes().all(|b| b.is_ascii_digit()))
        && parts.next().is_none()
}

fn parse_hub_package_version(raw: &[u8]) -> Option<String> {
    let package: Value = serde_json::from_slice(raw).ok()?;
    if package
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|name| name.to_ascii_lowercase().contains("ide"))
    {
        return None;
    }
    let version = package.get("version")?.as_str()?.trim();
    valid_hub_version(version).then(|| version.to_string())
}

fn read_local_hub_version(app_dir: &Path) -> Option<String> {
    let asar_path = app_dir.join("resources").join("app.asar");
    if asar_path.is_file() {
        return read_version_from_asar(&asar_path);
    }
    let package_path = app_dir.join("resources").join("app").join("package.json");
    std::fs::read(&package_path)
        .ok()
        .and_then(|bytes| parse_hub_package_version(&bytes))
}

fn read_version_from_asar(asar_path: &Path) -> Option<String> {
    let mut file = File::open(asar_path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut preamble = [0_u8; 16];
    file.read_exact(&mut preamble).ok()?;
    let header_size = u32::from_le_bytes(preamble[4..8].try_into().ok()?) as u64;
    let json_size = u32::from_le_bytes(preamble[12..16].try_into().ok()?) as usize;
    if json_size == 0
        || json_size > ASAR_MAX_JSON_BYTES
        || 8_u64.saturating_add(header_size) > file_len
    {
        return None;
    }

    let mut toc_bytes = vec![0_u8; json_size];
    file.seek(SeekFrom::Start(16)).ok()?;
    file.read_exact(&mut toc_bytes).ok()?;
    while toc_bytes.last() == Some(&0) {
        toc_bytes.pop();
    }
    let toc: Value = serde_json::from_slice(&toc_bytes).ok()?;
    let entry = toc.get("files")?.get("package.json")?.as_object()?;
    if entry
        .get("unpacked")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let unpacked = asar_path
            .parent()
            .and_then(Path::parent)
            .map(|resources| resources.join("app.asar.unpacked").join("package.json"));
        return unpacked
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| parse_hub_package_version(&bytes));
    }

    let size = entry
        .get("size")?
        .as_u64()
        .filter(|size| *size > 0 && *size <= ASAR_MAX_PACKAGE_BYTES as u64)?;
    let offset = entry
        .get("offset")?
        .as_u64()
        .or_else(|| entry.get("offset")?.as_str()?.parse().ok())?;
    let data_start = 8_u64.checked_add(header_size)?.checked_add(offset)?;
    if data_start < 16 || data_start.saturating_add(size) > file_len {
        return None;
    }
    let mut package_bytes = vec![0_u8; size as usize];
    file.seek(SeekFrom::Start(data_start)).ok()?;
    file.read_exact(&mut package_bytes).ok()?;
    parse_hub_package_version(&package_bytes)
}

pub fn find_language_server_path(app_dir: &Path) -> Option<PathBuf> {
    [
        "resources/bin/language_server.exe",
        "resources/bin/language_server_windows_x64.exe",
        "resources/bin/language_server",
        "bin/language_server.exe",
        "bin/language_server",
    ]
    .into_iter()
    .map(|relative| app_dir.join(relative))
    .find(|candidate| candidate.is_file())
}

fn cl_from_window(window: &[u8], at_chunk_end: bool) -> Option<String> {
    const NEEDLE: &[u8] = b"changelist ";
    let mut search_from = 0;
    while search_from + NEEDLE.len() <= window.len() {
        let relative = window[search_from..]
            .windows(NEEDLE.len())
            .position(|candidate| candidate == NEEDLE)?;
        let digits_start = search_from + relative + NEEDLE.len();
        let mut end = digits_start;
        while end < window.len() && end - digits_start < 13 && window[end].is_ascii_digit() {
            end += 1;
        }
        if end == window.len() && at_chunk_end {
            return None;
        }
        let length = end - digits_start;
        let next_is_digit = window.get(end).is_some_and(u8::is_ascii_digit);
        if (8..=12).contains(&length) && !next_is_digit {
            return Some(String::from_utf8_lossy(&window[digits_start..end]).into_owned());
        }
        search_from = digits_start.max(search_from + 1);
    }
    None
}

pub fn extract_cl_from_binary(file_path: &Path) -> Option<String> {
    let mut file = File::open(file_path).ok()?;
    let mut chunk = vec![0_u8; LANGUAGE_SERVER_CHUNK_BYTES];
    let mut carry = Vec::new();
    loop {
        let count = file.read(&mut chunk).ok()?;
        if count == 0 {
            break;
        }
        let mut window = Vec::with_capacity(carry.len() + count);
        window.extend_from_slice(&carry);
        window.extend_from_slice(&chunk[..count]);
        let at_chunk_end = count == LANGUAGE_SERVER_CHUNK_BYTES;
        if let Some(cl) = cl_from_window(&window, at_chunk_end) {
            return Some(cl);
        }
        if !at_chunk_end {
            break;
        }
        let keep = window.len().min(LANGUAGE_SERVER_OVERLAP_BYTES);
        carry = window[window.len() - keep..].to_vec();
    }
    None
}

pub fn detect_local_hub_fingerprint(app_dir: &Path) -> Option<HubFingerprint> {
    let version = read_local_hub_version(app_dir)?;
    let language_server = find_language_server_path(app_dir)?;
    let cl = extract_cl_from_binary(&language_server)?;
    Some(HubFingerprint {
        user_agent: build_hub_user_agent(&version, &cl),
        version,
        cl,
        source: "local".to_string(),
    })
}

pub fn resolve_hub_fingerprint(app_dir: Option<&Path>) -> HubFingerprint {
    app_dir
        .and_then(detect_local_hub_fingerprint)
        .unwrap_or_else(|| HubFingerprint {
            version: BASELINE_HUB_VERSION.to_string(),
            cl: BASELINE_HUB_CL.to_string(),
            user_agent: HUB_USER_AGENT.to_string(),
            source: "baseline".to_string(),
        })
}

fn stat_part(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(metadata) => {
            let modified = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| value.as_nanos())
                .unwrap_or_default();
            format!("{}:{modified}", metadata.len())
        }
        Err(_) => "missing".to_string(),
    }
}

fn hub_files_signature(app_dir: Option<&Path>) -> String {
    let Some(app_dir) = app_dir else {
        return "none".to_string();
    };
    let asar = app_dir.join("resources").join("app.asar");
    let package = if asar.is_file() {
        asar
    } else {
        app_dir.join("resources").join("app").join("package.json")
    };
    let language_server = find_language_server_path(app_dir);
    format!(
        "{}|{}|{}:{}",
        app_dir.display(),
        stat_part(&package),
        language_server
            .as_deref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "missing".to_string()),
        language_server
            .as_deref()
            .map(stat_part)
            .unwrap_or_else(|| "missing".to_string())
    )
}

#[derive(Clone, Debug)]
struct CachedHubFingerprint {
    signature: String,
    value: HubFingerprint,
}

#[derive(Clone, Debug)]
struct QuotaEndpoints {
    token: String,
    load_code_assist: Vec<String>,
    quota_summary: Vec<String>,
    fetch_models: Vec<String>,
}

impl Default for QuotaEndpoints {
    fn default() -> Self {
        Self {
            token: TOKEN_URL.to_string(),
            load_code_assist: LOAD_CODE_ASSIST_URLS
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
            quota_summary: QUOTA_SUMMARY_URLS
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
            fetch_models: FETCH_MODELS_URLS
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
        }
    }
}

struct CachedAccessToken {
    value: String,
    expires_at: Instant,
}

/// Manual quota refresh and the on-disk quota snapshot cache.
pub struct QuotaClient {
    data_dir: PathBuf,
    proxy_port: Option<u16>,
    hub_app_dir: Option<PathBuf>,
    hub_user_agent: Option<String>,
    min_refresh_interval: Duration,
    endpoints: QuotaEndpoints,
    token_cache: Mutex<HashMap<String, CachedAccessToken>>,
    fingerprint_cache: Mutex<Option<CachedHubFingerprint>>,
    refresh_lock: tokio::sync::Mutex<()>,
    last_refresh_at: Mutex<Option<Instant>>,
    last_result: Mutex<Option<Value>>,
}

impl QuotaClient {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            proxy_port: None,
            hub_app_dir: None,
            hub_user_agent: None,
            min_refresh_interval: QUOTA_MIN_REFRESH_INTERVAL,
            endpoints: QuotaEndpoints::default(),
            token_cache: Mutex::new(HashMap::new()),
            fingerprint_cache: Mutex::new(None),
            refresh_lock: tokio::sync::Mutex::new(()),
            last_refresh_at: Mutex::new(None),
            last_result: Mutex::new(None),
        }
    }

    pub fn with_proxy_port(mut self, port: u16) -> Self {
        self.proxy_port = Some(port);
        self
    }

    pub fn set_proxy_port(&mut self, port: Option<u16>) {
        self.proxy_port = port;
    }

    pub fn with_hub_app_dir(mut self, app_dir: impl Into<PathBuf>) -> Self {
        self.hub_app_dir = Some(app_dir.into());
        self
    }

    pub fn set_hub_app_dir(&mut self, app_dir: impl Into<PathBuf>) {
        self.hub_app_dir = Some(app_dir.into());
    }

    pub fn with_hub_user_agent(mut self, user_agent: impl Into<String>) -> Self {
        self.hub_user_agent = Some(user_agent.into());
        self
    }

    pub fn with_min_refresh_interval(mut self, interval: Duration) -> Self {
        self.min_refresh_interval = interval;
        self
    }

    fn cache_path(&self) -> PathBuf {
        self.data_dir.join("quota-cache.json")
    }

    /// Read and normalize the cache. Unknown fields (including credential-like
    /// fields from a damaged/legacy file) are discarded.
    pub fn read_cache(&self) -> Value {
        sanitize_cache_document(&storage::read_json_value_or(
            &self.cache_path(),
            empty_quota_cache(),
        ))
    }

    pub fn write_cache(&self, document: &Value) -> AppResult<()> {
        storage::write_json(&self.cache_path(), &sanitize_cache_document(document))
    }

    pub fn cached(&self, email: &str) -> Option<Value> {
        let email = normalize_email(email);
        if email.is_empty() {
            return None;
        }
        let document = self.read_cache();
        let snapshot = document.get("accounts")?.get(email)?;
        let sampled_at = snapshot.get("sampledAt")?.as_str()?;
        let groups = snapshot
            .get("groups")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let models = snapshot
            .get("models")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Some(json!({
            "sampledAt": sampled_at,
            "view": build_quota_view(&json!({ "groups": groups, "models": models })),
            "error": snapshot.get("error").and_then(Value::as_str),
        }))
    }

    /// Attach cached quota snapshots to an accounts-state response.
    pub fn decorate(&self, mut state: Value) -> Value {
        let Some(object) = state.as_object_mut() else {
            return json!({ "accounts": [], "quotaRetryAfterMs": self.retry_after_ms() });
        };
        let accounts = object
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|mut account| {
                if let Some(account_object) = account.as_object_mut() {
                    if let Some(email) = account_object.get("email").and_then(Value::as_str) {
                        account_object
                            .insert("quota".to_string(), self.cached(email).into_or_null());
                    }
                }
                account
            })
            .collect();
        object.insert("accounts".to_string(), Value::Array(accounts));
        object.insert(
            "quotaRetryAfterMs".to_string(),
            json!(self.retry_after_ms()),
        );
        state
    }

    pub fn forget(&self, email: &str) -> AppResult<()> {
        let email = normalize_email(email);
        if email.is_empty() {
            return Ok(());
        }
        self.token_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&email);
        let mut document = self.read_cache();
        let Some(accounts) = document.get_mut("accounts").and_then(Value::as_object_mut) else {
            return Ok(());
        };
        if accounts.remove(&email).is_none() {
            return Ok(());
        }
        self.write_cache(&document)
    }

    pub fn retry_after_ms(&self) -> u64 {
        if self.refresh_lock.try_lock().is_err() {
            return 0;
        }
        self.retry_after_ms_locked()
    }

    fn retry_after_ms_locked(&self) -> u64 {
        if self.min_refresh_interval.is_zero() {
            return 0;
        }
        let now = Instant::now();
        let last = self
            .last_refresh_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .copied();
        last.map(|last| {
            self.min_refresh_interval
                .saturating_sub(now.duration_since(last))
        })
        .unwrap_or(Duration::ZERO)
        .as_millis()
        .min(u64::MAX as u128) as u64
    }

    pub fn current_hub_fingerprint(&self) -> HubFingerprint {
        if let Some(custom) = self
            .hub_user_agent
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return HubFingerprint {
                version: String::new(),
                cl: String::new(),
                user_agent: custom.to_string(),
                source: "custom".to_string(),
            };
        }
        let signature = hub_files_signature(self.hub_app_dir.as_deref());
        let mut cache = self
            .fingerprint_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cached) = cache
            .as_ref()
            .filter(|cached| cached.signature == signature)
        {
            return cached.value.clone();
        }
        let value = resolve_hub_fingerprint(self.hub_app_dir.as_deref());
        *cache = Some(CachedHubFingerprint {
            signature,
            value: value.clone(),
        });
        value
    }

    /// Refresh all supplied accounts. Per-account failures are isolated and only
    /// safe status messages are returned.
    pub async fn refresh(&self, accounts: &[AccountToken]) -> AppResult<Value> {
        let _guard = match self.refresh_lock.try_lock() {
            Ok(guard) => guard,
            Err(_) => return Ok(self.throttled_result(0)),
        };
        let retry_after = self.retry_after_ms_locked();
        if retry_after > 0 {
            return Ok(self.throttled_result(retry_after));
        }
        *self
            .last_refresh_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
        let result = self.collect_all(accounts).await;
        *self
            .last_result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(result.clone());
        Ok(result)
    }

    fn throttled_result(&self, retry_after_ms: u64) -> Value {
        let mut result = self
            .last_result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .unwrap_or_else(|| json!({ "results": [], "failed": 0, "total": 0 }));
        if let Some(object) = result.as_object_mut() {
            object.insert("ok".to_string(), json!(true));
            object.insert("throttled".to_string(), json!(true));
            object.insert("retryAfterMs".to_string(), json!(retry_after_ms));
        }
        result
    }

    async fn collect_all(&self, accounts: &[AccountToken]) -> Value {
        let mut cached_accounts = self
            .read_cache()
            .get("accounts")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let user_agent = self.current_hub_fingerprint().user_agent;
        let mut results = Vec::new();
        for account in accounts {
            let email = normalize_email(&account.email);
            if email.is_empty() {
                continue;
            }
            if !results.is_empty() {
                sleep(ACCOUNT_THROTTLE_DELAY).await;
            }
            let sampled_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            match self.fetch_for(account, &user_agent).await {
                Ok(snapshot) => {
                    let mut snapshot = snapshot;
                    if let Some(object) = snapshot.as_object_mut() {
                        object.insert("sampledAt".to_string(), json!(sampled_at));
                        object.remove("error");
                    }
                    cached_accounts.insert(email.clone(), snapshot);
                    results.push(json!({ "email": email, "state": "live" }));
                }
                Err(error) => {
                    cached_accounts.insert(
                        email.clone(),
                        json!({
                            "sampledAt": sampled_at,
                            "description": "",
                            "groups": [],
                            "error": error,
                        }),
                    );
                    results.push(json!({ "email": email, "state": "error", "error": error }));
                }
            }
        }
        let mut document = empty_quota_cache();
        document["accounts"] = Value::Object(cached_accounts);
        let _ = self.write_cache(&document);
        let failed = results
            .iter()
            .filter(|result| result.get("state").and_then(Value::as_str) == Some("error"))
            .count();
        json!({
            "ok": true,
            "results": results,
            "failed": failed,
            "total": results.len(),
        })
    }

    async fn access_token(&self, account: &AccountToken, force_refresh: bool) -> AppResult<String> {
        if account.refresh_token.trim().is_empty() {
            return Err("账号档案中无可用登录凭证，请重新保存该账号".to_string());
        }
        let email = normalize_email(&account.email);
        if !force_refresh {
            let hit = self
                .token_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&email)
                .filter(|hit| hit.expires_at > Instant::now() + ACCESS_TOKEN_REFRESH_SKEW)
                .map(|hit| hit.value.clone());
            if let Some(token) = hit {
                return Ok(token);
            }
        }
        let user_agent = self.current_hub_fingerprint().user_agent;
        let token = self
            .refresh_access_token(&account.refresh_token, &user_agent)
            .await?;
        self.token_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                email,
                CachedAccessToken {
                    value: token.clone(),
                    expires_at: Instant::now() + ACCESS_TOKEN_LIFETIME,
                },
            );
        Ok(token)
    }

    async fn refresh_access_token(
        &self,
        refresh_token: &str,
        user_agent: &str,
    ) -> AppResult<String> {
        let body = {
            let mut form = url::form_urlencoded::Serializer::new(String::new());
            form.append_pair("client_id", OAUTH_CLIENT_ID)
                .append_pair("client_secret", OAUTH_CLIENT_SECRET)
                .append_pair("refresh_token", refresh_token)
                .append_pair("grant_type", "refresh_token");
            form.finish()
        };
        let mut last = None;
        for attempt in 0..2 {
            if attempt == 1 {
                sleep(ENDPOINT_RETRY_DELAY).await;
            }
            match self
                .post_form(&self.endpoints.token, &body, user_agent)
                .await
            {
                Ok(response) => {
                    last = Some(response);
                    break;
                }
                Err(_) if attempt == 0 => continue,
                Err(_) => return Err("凭证刷新失败".to_string()),
            }
        }
        let response = last.ok_or_else(|| "凭证刷新失败".to_string())?;
        let status = response.status.unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        if status == StatusCode::OK {
            if let Some(token) = response
                .data
                .as_ref()
                .and_then(|data| data.get("access_token"))
                .and_then(Value::as_str)
                .filter(|token| !token.is_empty())
            {
                return Ok(token.to_string());
            }
        }
        if status == StatusCode::BAD_REQUEST
            && response
                .data
                .as_ref()
                .and_then(|data| data.get("error"))
                .and_then(Value::as_str)
                .is_some_and(|code| code == "invalid_grant" || code == "token_expired")
        {
            return Err("登录凭证已失效，请重新登录并保存该账号".to_string());
        }
        if status == StatusCode::UNAUTHORIZED
            || response
                .data
                .as_ref()
                .and_then(|data| data.get("error"))
                .and_then(Value::as_str)
                == Some("invalid_client")
        {
            return Err("凭证刷新被拒绝".to_string());
        }
        Err("凭证刷新失败".to_string())
    }

    async fn fetch_for(&self, account: &AccountToken, user_agent: &str) -> AppResult<Value> {
        let mut attempt = 0_u8;
        loop {
            let access_token = self.access_token(account, attempt > 0).await?;
            let (project_result, models_result) = tokio::join!(
                self.fetch_project_id(&access_token, user_agent),
                self.fetch_available_models(&access_token, user_agent)
            );
            let mut unauthorized = false;
            let project = match project_result {
                Ok(project) => project,
                Err(error) if error.code == "UNAUTHORIZED" => {
                    unauthorized = true;
                    None
                }
                Err(_) => None,
            };
            let raw_models = match models_result {
                Ok(models) => models,
                Err(error) if error.code == "UNAUTHORIZED" => {
                    unauthorized = true;
                    None
                }
                Err(_) => None,
            };
            if unauthorized && attempt == 0 {
                self.token_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&normalize_email(&account.email));
                attempt = 1;
                continue;
            }
            if unauthorized {
                return Err("访问令牌被拒绝".to_string());
            }

            let mut summary_error = None;
            let mut retry_unauthorized = false;
            let summary = match self
                .fetch_quota_summary(&access_token, project.as_deref(), user_agent)
                .await
            {
                Ok(raw) => {
                    let clean = redact_value_secrets(raw, &[&access_token, &account.refresh_token]);
                    Some(normalize_quota_summary(&clean))
                }
                Err(error) => {
                    summary_error = Some(error.message);
                    if error.code == "UNAUTHORIZED" {
                        retry_unauthorized = true;
                    }
                    None
                }
            };
            let models = raw_models
                .map(|raw| {
                    let clean = redact_value_secrets(raw, &[&access_token, &account.refresh_token]);
                    normalize_models(&clean)
                })
                .unwrap_or_default();
            if retry_unauthorized && summary.is_none() && models.is_empty() && attempt == 0 {
                self.token_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&normalize_email(&account.email));
                attempt = 1;
                continue;
            }
            if retry_unauthorized && summary.is_none() && models.is_empty() {
                return Err("访问令牌被拒绝".to_string());
            }
            if summary.is_none() && models.is_empty() {
                return Err(summary_error.unwrap_or("额度接口无响应").to_string());
            }
            let summary = summary.unwrap_or_else(|| json!({ "description": "", "groups": [] }));
            return Ok(json!({
                "description": summary.get("description").cloned().unwrap_or_else(|| json!("")),
                "groups": summary.get("groups").cloned().unwrap_or_else(|| json!([])),
                "models": models,
            }));
        }
    }

    async fn fetch_project_id(
        &self,
        access_token: &str,
        user_agent: &str,
    ) -> Result<Option<String>, QuotaCallError> {
        let response = self
            .post_with_fallback(
                &self.endpoints.load_code_assist,
                &json!({ "metadata": { "ideType": "ANTIGRAVITY" } }),
                Some(access_token),
                user_agent,
            )
            .await;
        match response.status {
            Some(status) if status == StatusCode::UNAUTHORIZED => {
                Err(QuotaCallError::unauthorized())
            }
            Some(status) if status == StatusCode::FORBIDDEN => Err(QuotaCallError::forbidden()),
            Some(status) if status != StatusCode::OK => {
                Err(QuotaCallError::new("PROJECT_FAILED", "项目信息获取失败"))
            }
            _ => Ok(response
                .data
                .as_ref()
                .and_then(|data| data.get("cloudaicompanionProject"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|project| !project.is_empty())
                .map(str::to_string)),
        }
    }

    async fn fetch_quota_summary(
        &self,
        access_token: &str,
        project: Option<&str>,
        user_agent: &str,
    ) -> Result<Value, QuotaCallError> {
        let mut project = project;
        loop {
            let body = project
                .map(|project| json!({ "project": project }))
                .unwrap_or_else(|| json!({}));
            let response = self
                .post_with_fallback(
                    &self.endpoints.quota_summary,
                    &body,
                    Some(access_token),
                    user_agent,
                )
                .await;
            match response.status {
                Some(status) if status == StatusCode::UNAUTHORIZED => {
                    return Err(QuotaCallError::unauthorized());
                }
                Some(status) if status == StatusCode::FORBIDDEN => {
                    if project.is_some() {
                        project = None;
                        continue;
                    }
                    return Err(QuotaCallError::forbidden());
                }
                Some(status) if status != StatusCode::OK => {
                    return Err(QuotaCallError::new("QUOTA_FAILED", "额度查询失败"));
                }
                _ => {
                    return response
                        .data
                        .ok_or_else(|| QuotaCallError::new("QUOTA_FAILED", "额度查询失败"));
                }
            }
        }
    }

    async fn fetch_available_models(
        &self,
        access_token: &str,
        user_agent: &str,
    ) -> Result<Option<Value>, QuotaCallError> {
        let response = self
            .post_with_fallback(
                &self.endpoints.fetch_models,
                &json!({}),
                Some(access_token),
                user_agent,
            )
            .await;
        match response.status {
            Some(status) if status == StatusCode::UNAUTHORIZED => {
                Err(QuotaCallError::unauthorized())
            }
            Some(status) if status != StatusCode::OK => Ok(None),
            _ => Ok(response.data),
        }
    }

    async fn post_with_fallback(
        &self,
        urls: &[String],
        body: &Value,
        access_token: Option<&str>,
        user_agent: &str,
    ) -> ResponseEnvelope {
        let mut last = ResponseEnvelope::default();
        for round in 0..2 {
            if round == 1 {
                sleep(ENDPOINT_RETRY_DELAY).await;
            }
            for url in urls {
                match self.post_json(url, body, access_token, user_agent).await {
                    Ok(response) => {
                        if matches!(
                            response.status,
                            Some(StatusCode::OK | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
                        ) {
                            return response;
                        }
                        last = response;
                    }
                    Err(_) => last = ResponseEnvelope::default(),
                }
            }
        }
        last
    }

    async fn post_json(
        &self,
        url: &str,
        body: &Value,
        access_token: Option<&str>,
        user_agent: &str,
    ) -> Result<ResponseEnvelope, TransportError> {
        let payload = serde_json::to_vec(body).map_err(|_| TransportError::InvalidBody)?;
        let headers = build_quota_headers(access_token, user_agent)?;
        let client = build_client(self.proxy_port, QUOTA_TIMEOUT)?;
        send_request(
            client,
            Method::POST,
            url,
            &payload,
            "application/json",
            headers,
            QUOTA_TIMEOUT,
            QUOTA_MAX_BODY_BYTES,
        )
        .await
    }

    async fn post_form(
        &self,
        url: &str,
        body: &str,
        user_agent: &str,
    ) -> Result<ResponseEnvelope, TransportError> {
        let headers = build_quota_headers(None, user_agent)?;
        let client = build_client(self.proxy_port, QUOTA_TIMEOUT)?;
        send_request(
            client,
            Method::POST,
            url,
            body.as_bytes(),
            "application/x-www-form-urlencoded",
            headers,
            QUOTA_TIMEOUT,
            QUOTA_MAX_BODY_BYTES,
        )
        .await
    }
}

trait IntoOrNull {
    fn into_or_null(self) -> Value;
}
impl IntoOrNull for Option<Value> {
    fn into_or_null(self) -> Value {
        self.unwrap_or(Value::Null)
    }
}

#[derive(Clone, Copy, Debug)]
struct QuotaCallError {
    code: &'static str,
    message: &'static str,
}

impl QuotaCallError {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }

    fn unauthorized() -> Self {
        Self::new("UNAUTHORIZED", "访问令牌被拒绝")
    }

    fn forbidden() -> Self {
        Self::new("FORBIDDEN", "额度接口拒绝访问")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TransportError {
    Timeout,
    Connect,
    Request,
    BodyTooLarge,
    InvalidHeader,
    InvalidBody,
}

impl TransportError {
    fn message(self, context: &str) -> String {
        match self {
            Self::Timeout => format!("{context}请求超时"),
            Self::Connect => format!("{context}连接失败"),
            Self::BodyTooLarge => format!("{context}响应过大"),
            Self::Request | Self::InvalidHeader | Self::InvalidBody => format!("{context}请求失败"),
        }
    }
}

#[derive(Debug, Default)]
struct ResponseEnvelope {
    status: Option<StatusCode>,
    data: Option<Value>,
}

fn map_reqwest_error(error: reqwest::Error) -> TransportError {
    if error.is_timeout() {
        TransportError::Timeout
    } else if error.is_connect() {
        TransportError::Connect
    } else {
        TransportError::Request
    }
}

fn build_client(
    proxy_port: Option<u16>,
    request_timeout: Duration,
) -> Result<Client, TransportError> {
    let mut builder = Client::builder()
        .connect_timeout(request_timeout.min(PREDICTIVE_CONNECT_TIMEOUT))
        .timeout(request_timeout);
    if let Some(port) = proxy_port.filter(|port| *port > 0) {
        builder = builder.proxy(
            Proxy::all(format!("http://127.0.0.1:{port}"))
                .map_err(|_| TransportError::InvalidHeader)?,
        );
    } else {
        // "Direct" must not silently inherit HTTP(S)_PROXY from the environment.
        builder = builder.no_proxy();
    }
    builder.build().map_err(|_| TransportError::Request)
}

fn header_value(value: &str) -> Result<HeaderValue, TransportError> {
    HeaderValue::from_str(value).map_err(|_| TransportError::InvalidHeader)
}

fn build_quota_headers(
    access_token: Option<&str>,
    user_agent: &str,
) -> Result<HeaderMap, TransportError> {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, header_value(user_agent)?);
    if let Some(token) = access_token {
        headers.insert(AUTHORIZATION, header_value(&format!("Bearer {token}"))?);
    }
    Ok(headers)
}

#[allow(clippy::too_many_arguments)]
async fn send_request(
    client: Client,
    method: Method,
    url: &str,
    body: &[u8],
    content_type: &str,
    headers: HeaderMap,
    hard_timeout: Duration,
    max_body_bytes: usize,
) -> Result<ResponseEnvelope, TransportError> {
    let request = client
        .request(method, url)
        .headers(headers)
        .header(CONTENT_TYPE, content_type)
        .body(body.to_vec());
    let operation = async move {
        let mut response = request.send().await.map_err(map_reqwest_error)?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? {
            if bytes.len().saturating_add(chunk.len()) > max_body_bytes {
                return Err(TransportError::BodyTooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        let data = if bytes.is_empty() {
            None
        } else {
            serde_json::from_slice(&bytes).ok()
        };
        Ok(ResponseEnvelope {
            status: Some(status),
            data,
        })
    };
    timeout(hard_timeout, operation)
        .await
        .map_err(|_| TransportError::Timeout)?
}

fn empty_quota_cache() -> Value {
    json!({ "version": 1, "accounts": {} })
}

fn normalize_email(value: &str) -> String {
    value.trim().to_lowercase()
}

fn sensitive_key(key: &str) -> bool {
    let compact = key
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "token",
        "refreshtoken",
        "accesstoken",
        "idtoken",
        "secret",
        "apikey",
        "authorization",
        "password",
    ]
    .iter()
    .any(|sensitive| compact == *sensitive || compact.ends_with(sensitive))
}

fn strip_sensitive_keys(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut clean = Map::new();
            for (key, value) in object {
                if !sensitive_key(key) {
                    clean.insert(key.clone(), strip_sensitive_keys(value));
                }
            }
            Value::Object(clean)
        }
        Value::Array(values) => Value::Array(values.iter().map(strip_sensitive_keys).collect()),
        _ => value.clone(),
    }
}

fn sanitize_cache_document(document: &Value) -> Value {
    let mut clean = empty_quota_cache();
    let Some(accounts) = document.get("accounts").and_then(Value::as_object) else {
        return clean;
    };
    let mut clean_accounts = Map::new();
    for (email, snapshot) in accounts {
        let Some(snapshot) = snapshot.as_object() else {
            continue;
        };
        let mut entry = Map::new();
        for key in ["sampledAt", "description", "groups", "models", "error"] {
            if let Some(value) = snapshot.get(key) {
                entry.insert(key.to_string(), strip_sensitive_keys(value));
            }
        }
        clean_accounts.insert(normalize_email(email), Value::Object(entry));
    }
    clean["accounts"] = Value::Object(clean_accounts);
    clean
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        Value::String(value) if !value.trim().is_empty() => value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite()),
        _ => None,
    }
}

pub fn finite_fraction(value: Option<&Value>) -> Option<f64> {
    finite_number(value).map(|value| value.clamp(0.0, 1.0))
}

pub fn timestamp_iso(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(value) => DateTime::parse_from_rfc3339(value).ok().map(|date| {
            date.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        }),
        Value::Object(object) => {
            let seconds = finite_number(object.get("seconds").or_else(|| object.get("sec")))?;
            let nanos = finite_number(object.get("nanos")).unwrap_or(0.0);
            if seconds.fract() != 0.0
                || nanos.fract() != 0.0
                || !(0.0..1_000_000_000.0).contains(&nanos)
            {
                return None;
            }
            DateTime::<Utc>::from_timestamp(seconds as i64, nanos as u32)
                .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        }
        _ => None,
    }
}

fn fraction_or_exhausted(raw_fraction: Option<&Value>, raw_reset: Option<&Value>) -> Option<f64> {
    finite_fraction(raw_fraction).or_else(|| timestamp_iso(raw_reset).map(|_| 0.0))
}

fn text(value: Option<&Value>, limit: usize) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .map(|value| value.chars().take(limit).collect())
        .unwrap_or_default()
}

fn camel_or_snake<'a>(
    object: &'a Map<String, Value>,
    camel: &'a str,
    snake: &'a str,
) -> Option<&'a Value> {
    object.get(camel).or_else(|| object.get(snake))
}

pub fn normalize_bucket(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let id = text(camel_or_snake(object, "bucketId", "bucket_id"), 80);
    let name = text(camel_or_snake(object, "displayName", "display_name"), 80);
    let name = if name.is_empty() { id.clone() } else { name };
    if id.is_empty() && name.is_empty() {
        return None;
    }
    let reset = camel_or_snake(object, "resetTime", "reset_time");
    Some(json!({
        "id": if id.is_empty() { name.clone() } else { id },
        "name": name,
        "description": text(object.get("description"), 200),
        "window": text(object.get("window"), 40),
        "remainingFraction": fraction_or_exhausted(
            camel_or_snake(object, "remainingFraction", "remaining_fraction"),
            reset,
        ),
        "remainingAmount": finite_number(camel_or_snake(object, "remainingAmount", "remaining_amount")),
        "disabled": object.get("disabled").and_then(Value::as_bool).unwrap_or(false),
        "resetAt": timestamp_iso(reset),
    }))
}

pub fn normalize_group(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let name = text(camel_or_snake(object, "displayName", "display_name"), 80);
    let buckets: Vec<Value> = object
        .get("buckets")
        .and_then(Value::as_array)
        .map(|buckets| buckets.iter().filter_map(normalize_bucket).collect())
        .unwrap_or_default();
    if name.is_empty() && buckets.is_empty() {
        return None;
    }
    Some(json!({
        "name": name,
        "description": text(object.get("description"), 200),
        "buckets": buckets,
    }))
}

fn response_payload(value: &Value) -> &Value {
    value
        .get("response")
        .filter(|response| response.is_object())
        .unwrap_or(value)
}

pub fn normalize_quota_summary(raw: &Value) -> Value {
    let payload = response_payload(raw);
    let groups: Vec<Value> = payload
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| groups.iter().filter_map(normalize_group).collect())
        .unwrap_or_default();
    json!({
        "description": text(payload.get("description"), 200),
        "groups": groups,
    })
}

pub fn normalize_models(raw: &Value) -> Vec<Value> {
    let Some(models) = raw.get("models").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut normalized = Vec::new();
    for (key, info) in models {
        let lower = key.to_ascii_lowercase();
        if !["gemini", "claude", "gpt", "image", "imagen"]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
        {
            continue;
        }
        let quota = info.get("quotaInfo");
        let fraction = fraction_or_exhausted(
            quota.and_then(|quota| quota.get("remainingFraction")),
            quota.and_then(|quota| quota.get("resetTime")),
        );
        let Some(fraction) = fraction else {
            continue;
        };
        let name = text(info.get("displayName"), 80);
        let name = if name.is_empty() {
            key.chars().take(80).collect::<String>()
        } else {
            name
        };
        normalized.push(json!({
            "name": name,
            "remainingFraction": fraction,
            "resetAt": timestamp_iso(quota.and_then(|quota| quota.get("resetTime"))),
        }));
    }
    normalized.sort_by(|left, right| {
        left.get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .cmp(
                right
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )
    });
    normalized
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum QuotaFamily {
    ClaudeGpt,
    Gemini,
}

impl QuotaFamily {
    fn order(self) -> u8 {
        match self {
            Self::ClaudeGpt => 0,
            Self::Gemini => 1,
        }
    }

    fn key(self) -> &'static str {
        match self {
            Self::ClaudeGpt => "claude-gpt",
            Self::Gemini => "gemini",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::ClaudeGpt => "Claude/GPT",
            Self::Gemini => "Gemini",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        let lower = value.to_ascii_lowercase();
        if ["claude", "gpt", "oss"]
            .iter()
            .any(|needle| lower.contains(needle))
        {
            Some(Self::ClaudeGpt)
        } else if ["gemini", "imagen"]
            .iter()
            .any(|needle| lower.contains(needle))
            || lower.starts_with("image")
        {
            Some(Self::Gemini)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy)]
enum QuotaWindow {
    FiveHour,
    Weekly,
}

#[derive(Default)]
struct QuotaWindowAccumulator {
    fraction: Option<f64>,
    reset_at: Option<String>,
    count: usize,
}

impl QuotaWindowAccumulator {
    fn merge(&mut self, fraction: f64, reset_at: Option<&str>) {
        self.fraction = Some(
            self.fraction
                .map_or(fraction, |current| current.min(fraction)),
        );
        if let Some(reset_at) = reset_at {
            let replace = self.reset_at.as_deref().is_none_or(|current| {
                DateTime::parse_from_rfc3339(reset_at)
                    .ok()
                    .zip(DateTime::parse_from_rfc3339(current).ok())
                    .is_none_or(|(new, old)| new <= old)
            });
            if replace {
                self.reset_at = Some(reset_at.to_string());
            }
        }
        self.count += 1;
    }

    fn value(&self) -> Value {
        if self.count == 0 {
            Value::Null
        } else {
            json!({ "remainingFraction": self.fraction, "resetAt": self.reset_at })
        }
    }
}

#[derive(Default)]
struct QuotaFamilyAccumulator {
    five_hour: QuotaWindowAccumulator,
    weekly: QuotaWindowAccumulator,
}

pub fn build_quota_view(input: &Value) -> Value {
    let mut rows: HashMap<QuotaFamily, QuotaFamilyAccumulator> = HashMap::new();
    if let Some(groups) = input.get("groups").and_then(Value::as_array) {
        for group in groups {
            let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
                continue;
            };
            for bucket in buckets {
                if bucket
                    .get("disabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    continue;
                }
                let mut combined = String::new();
                for key in ["name", "description"] {
                    if let Some(value) = group.get(key).and_then(Value::as_str) {
                        combined.push(' ');
                        combined.push_str(value);
                    }
                }
                for key in ["id", "name", "description", "window"] {
                    if let Some(value) = bucket.get(key).and_then(Value::as_str) {
                        combined.push(' ');
                        combined.push_str(value);
                    }
                }
                let Some(family) = QuotaFamily::from_text(&combined) else {
                    continue;
                };
                let Some(fraction) = bucket.get("remainingFraction").and_then(Value::as_f64) else {
                    continue;
                };
                let hint = format!(
                    "{} {}",
                    bucket.get("id").and_then(Value::as_str).unwrap_or_default(),
                    bucket
                        .get("window")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                )
                .to_ascii_lowercase();
                let has_window = bucket
                    .get("window")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty());
                let window = if hint.contains("week")
                    || hint.contains("7d")
                    || (!has_window && combined.to_ascii_lowercase().contains("week"))
                {
                    QuotaWindow::Weekly
                } else {
                    QuotaWindow::FiveHour
                };
                let row = rows.entry(family).or_default();
                let accumulator = match window {
                    QuotaWindow::FiveHour => &mut row.five_hour,
                    QuotaWindow::Weekly => &mut row.weekly,
                };
                accumulator.merge(fraction, bucket.get("resetAt").and_then(Value::as_str));
            }
        }
    }
    if let Some(models) = input.get("models").and_then(Value::as_array) {
        for model in models {
            let Some(family) = model
                .get("name")
                .and_then(Value::as_str)
                .and_then(QuotaFamily::from_text)
            else {
                continue;
            };
            let Some(fraction) = model.get("remainingFraction").and_then(Value::as_f64) else {
                continue;
            };
            rows.entry(family)
                .or_default()
                .five_hour
                .merge(fraction, model.get("resetAt").and_then(Value::as_str));
        }
    }
    let mut rows = rows.into_iter().collect::<Vec<_>>();
    rows.sort_by_key(|(family, _)| family.order());
    Value::Array(
        rows.into_iter()
            .map(|(family, row)| {
                json!({
                    "family": family.key(),
                    "familyLabel": family.label(),
                    "fiveHour": row.five_hour.value(),
                    "weekly": row.weekly.value(),
                })
            })
            .collect(),
    )
}

fn redact_secret(value: &str, secret: &str) -> String {
    if secret.is_empty() {
        value.to_string()
    } else {
        value.replace(secret, "[redacted]")
    }
}

fn redact_value_secrets(value: Value, secrets: &[&str]) -> Value {
    match value {
        Value::String(value) => {
            let mut value = value;
            for secret in secrets {
                value = redact_secret(&value, secret);
            }
            Value::String(value)
        }
        Value::Array(values) => Value::Array(
            values
                .into_iter()
                .map(|value| redact_value_secrets(value, secrets))
                .collect(),
        ),
        Value::Object(object) => Value::Object(
            object
                .into_iter()
                .map(|(key, value)| {
                    let mut key = key;
                    for secret in secrets {
                        key = redact_secret(&key, secret);
                    }
                    (key, redact_value_secrets(value, secrets))
                })
                .collect(),
        ),
        _ => value,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RoutePreference {
    Direct,
    Proxy,
}

#[derive(Default)]
struct RoutePreferences {
    map: HashMap<String, RoutePreference>,
    order: VecDeque<String>,
}

impl RoutePreferences {
    fn get(&self, key: &str) -> Option<RoutePreference> {
        self.map.get(key).copied()
    }

    fn remember(&mut self, key: &str, route: RoutePreference) {
        if self.map.insert(key.to_string(), route).is_none() {
            self.order.push_back(key.to_string());
        }
        while self.order.len() > 32 {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
    }
}

#[derive(Clone, Debug)]
struct PredictiveConfig {
    base_url: String,
    model: String,
    reasoning_effort: String,
    proxy_port: Option<u16>,
}

/// OpenAI-compatible predictive-input client with direct-first sticky routing.
pub struct PredictiveClient {
    proxy_port: Option<u16>,
}

static PREDICTIVE_ROUTES: OnceLock<Mutex<RoutePreferences>> = OnceLock::new();

fn predictive_routes() -> &'static Mutex<RoutePreferences> {
    PREDICTIVE_ROUTES.get_or_init(|| Mutex::new(RoutePreferences::default()))
}

pub fn reset_route_preference() {
    *predictive_routes()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = RoutePreferences::default();
}

impl Default for PredictiveClient {
    fn default() -> Self {
        Self::new()
    }
}

impl PredictiveClient {
    pub fn new() -> Self {
        Self { proxy_port: None }
    }

    pub fn with_proxy_port(mut self, port: u16) -> Self {
        self.proxy_port = Some(port);
        self
    }

    pub fn set_proxy_port(&mut self, port: Option<u16>) {
        self.proxy_port = port;
    }

    /// Test an OpenAI-compatible endpoint. Expected connection/configuration
    /// failures are returned as `{ ok: false, error }`, never as credential data.
    pub async fn test(config: &Value, secret: &str) -> AppResult<Value> {
        let client = Self::new();
        let started = Instant::now();
        let result = client.test_inner(config, secret).await;
        match result {
            Ok((model, reasoning_effort, sample)) => Ok(json!({
                "ok": true,
                "latencyMs": started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
                "model": redact_secret(&model, secret.trim()),
                "reasoningEffort": reasoning_effort,
                "sample": sample,
            })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        }
    }

    async fn test_inner(
        &self,
        config: &Value,
        secret: &str,
    ) -> AppResult<(String, String, String)> {
        let config = parse_predictive_config(config, self.proxy_port)?;
        validate_predictive_secret(secret, &config.base_url)?;
        let messages = json!([
            { "role": "system", "content": SYSTEM_PROMPT },
            {
                "role": "user",
                "content": "【最近用户消息】\n帮我把预测输入写好\n\n【最近助手回复末尾】\n已完成预测输入功能实现，需要我现在运行单元测试并同步交付目录吗？"
            }
        ]);
        let sample = self.call_model(&config, secret, &messages).await?;
        if sample.is_empty() {
            return Err("接口连通但未返回有效预测文本".to_string());
        }
        Ok((config.model, config.reasoning_effort, sample))
    }

    /// Predict the next user turn from the same trailing-turn object used by v4.
    pub async fn complete(&self, config: &Value, secret: &str, turn: &Value) -> AppResult<String> {
        let config = parse_predictive_config(config, self.proxy_port)?;
        validate_predictive_secret(secret, &config.base_url)?;
        let messages = json!([
            { "role": "system", "content": SYSTEM_PROMPT },
            { "role": "user", "content": build_user_prompt(turn) }
        ]);
        self.call_model(&config, secret, &messages).await
    }

    async fn call_model(
        &self,
        config: &PredictiveConfig,
        secret: &str,
        messages: &Value,
    ) -> AppResult<String> {
        let endpoint = normalize_endpoint_url(&config.base_url)?;
        let max_tokens = match config.reasoning_effort.as_str() {
            "none" => 120,
            "medium" => 1024,
            "high" => 2048,
            _ => 512,
        };
        let mut body = json!({
            "model": config.model,
            "temperature": 0.25,
            "max_tokens": max_tokens,
            "messages": messages,
        });
        if !config.reasoning_effort.is_empty() {
            body["reasoning_effort"] = json!(config.reasoning_effort);
        }
        let payload = serde_json::to_vec(&body).map_err(|_| "预测模型请求失败".to_string())?;
        let headers =
            build_predictive_headers(secret).map_err(|error| error.message("预测模型"))?;
        let response = self
            .post_chat_completion(&endpoint, &payload, headers, config.proxy_port)
            .await
            .map_err(|error| error.message("预测模型"))?;
        let status = response
            .status
            .ok_or_else(|| "预测模型请求失败".to_string())?;
        if status != StatusCode::OK {
            return Err(format!("预测模型返回错误 (HTTP {})", status.as_u16()));
        }
        let data = response
            .data
            .ok_or_else(|| "预测模型返回格式不支持".to_string())?;
        parse_chat_suggestion(&data, secret)
    }

    async fn post_chat_completion(
        &self,
        endpoint: &str,
        payload: &[u8],
        headers: HeaderMap,
        proxy_port: Option<u16>,
    ) -> Result<ResponseEnvelope, TransportError> {
        let parsed = Url::parse(endpoint).map_err(|_| TransportError::InvalidBody)?;
        let use_proxy = parsed.scheme() == "https"
            && proxy_port.is_some()
            && !is_loopback_host(parsed.host_str().unwrap_or_default());
        if !use_proxy {
            let response =
                send_predictive_request(None, endpoint, payload, headers.clone()).await?;
            if proxy_port.is_some() {
                self.remember_route(&parsed, RoutePreference::Direct);
            }
            return Ok(response);
        }

        let route_key = predictive_route_key(&parsed);
        let preferred = predictive_routes()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&route_key)
            .unwrap_or(RoutePreference::Direct);
        let first_route = preferred;
        let second_route = match preferred {
            RoutePreference::Direct => RoutePreference::Proxy,
            RoutePreference::Proxy => RoutePreference::Direct,
        };
        let first = send_predictive_request(
            (first_route == RoutePreference::Proxy)
                .then_some(proxy_port)
                .flatten(),
            endpoint,
            payload,
            headers.clone(),
        )
        .await;
        match first {
            Ok(response) => {
                self.remember_route(&parsed, first_route);
                Ok(response)
            }
            Err(_) => {
                let second = send_predictive_request(
                    (second_route == RoutePreference::Proxy)
                        .then_some(proxy_port)
                        .flatten(),
                    endpoint,
                    payload,
                    headers,
                )
                .await?;
                self.remember_route(&parsed, second_route);
                Ok(second)
            }
        }
    }

    fn remember_route(&self, url: &Url, route: RoutePreference) {
        predictive_routes()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remember(&predictive_route_key(url), route);
    }
}

async fn send_predictive_request(
    proxy_port: Option<u16>,
    endpoint: &str,
    payload: &[u8],
    headers: HeaderMap,
) -> Result<ResponseEnvelope, TransportError> {
    let client = build_client(proxy_port, PREDICTIVE_TIMEOUT)?;
    send_request(
        client,
        Method::POST,
        endpoint,
        payload,
        "application/json",
        headers,
        PREDICTIVE_TIMEOUT,
        PREDICTIVE_MAX_BODY_BYTES,
    )
    .await
}

fn parse_predictive_config(
    config: &Value,
    fallback_proxy: Option<u16>,
) -> AppResult<PredictiveConfig> {
    let base_url = config
        .get("predictiveBaseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "请填写接口地址（Base URL）".to_string())?;
    if base_url.chars().count() > 300 {
        return Err("预测模型接口地址过长".to_string());
    }
    normalize_endpoint_url(base_url)?;
    let model = config
        .get("predictiveModel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "请填写模型名称".to_string())?;
    if model.chars().count() > 120 {
        return Err("预测模型名称过长".to_string());
    }
    let reasoning_effort = match config.get("predictiveReasoningEffort") {
        None | Some(Value::Null) => "low".to_string(),
        Some(Value::String(value)) => value.trim().to_ascii_lowercase(),
        _ => return Err("预测模型思考强度无效".to_string()),
    };
    if !PREDICTIVE_REASONING_EFFORTS.contains(&reasoning_effort.as_str()) {
        return Err("预测模型思考强度无效".to_string());
    }
    let proxy_port = if config.get("enableProxy").and_then(Value::as_bool) == Some(false) {
        None
    } else {
        let configured = config
            .get("proxyPort")
            .or_else(|| config.get("port"))
            .and_then(Value::as_u64)
            .map(|port| u16::try_from(port).ok())
            .unwrap_or(fallback_proxy);
        configured.filter(|port| *port > 0)
    };
    Ok(PredictiveConfig {
        base_url: base_url.to_string(),
        model: model.to_string(),
        reasoning_effort,
        proxy_port,
    })
}

fn validate_predictive_secret(secret: &str, base_url: &str) -> AppResult<()> {
    let secret = secret.trim();
    if secret.len() > 512 {
        return Err("API Key 长度超出限制".to_string());
    }
    if secret.contains(['\r', '\n']) {
        return Err("API Key 格式无效".to_string());
    }
    if secret.is_empty() {
        let parsed = Url::parse(base_url).map_err(|_| "预测模型接口地址格式无效".to_string())?;
        if !is_loopback_host(parsed.host_str().unwrap_or_default()) {
            return Err("未配置预测模型 API Key".to_string());
        }
    }
    Ok(())
}

pub fn normalize_endpoint_url(base_url: &str) -> AppResult<String> {
    let base_url = base_url.trim();
    if base_url.is_empty() {
        return Err("未配置预测模型接口地址".to_string());
    }
    let mut parsed = Url::parse(base_url).map_err(|_| "预测模型接口地址格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("预测模型接口地址仅支持 http/https".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("预测模型接口地址不能包含账号信息".to_string());
    }
    let clean_path = parsed.path().trim_end_matches('/').to_string();
    if clean_path
        .to_ascii_lowercase()
        .ends_with("/chat/completions")
    {
        parsed.set_path(&clean_path);
    } else {
        parsed.set_path(&format!("{clean_path}/chat/completions"));
    }
    Ok(parsed.to_string())
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(address)) => address.is_loopback(),
        Ok(std::net::IpAddr::V6(address)) => address.is_loopback(),
        Err(_) => false,
    }
}

fn predictive_route_key(url: &Url) -> String {
    let port = url
        .port()
        .unwrap_or_else(|| if url.scheme() == "https" { 443 } else { 80 });
    format!(
        "{}:{port}",
        url.host_str().unwrap_or_default().to_ascii_lowercase()
    )
}

fn build_predictive_headers(secret: &str) -> Result<HeaderMap, TransportError> {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, header_value("EasyAG/5.0.0")?);
    let secret = secret.trim();
    if !secret.is_empty() {
        headers.insert(AUTHORIZATION, header_value(&format!("Bearer {secret}"))?);
    }
    Ok(headers)
}

pub fn sanitize_suggestion(raw: &str) -> String {
    static THINK: OnceLock<regex::Regex> = OnceLock::new();
    static FENCE: OnceLock<regex::Regex> = OnceLock::new();
    static PREFIX: OnceLock<regex::Regex> = OnceLock::new();
    static LIST_MARKER: OnceLock<regex::Regex> = OnceLock::new();
    let think = THINK.get_or_init(|| regex::Regex::new(r"(?is)<think>.*?</think>").unwrap());
    let fence = FENCE.get_or_init(|| regex::Regex::new(r"(?s)```.*?```").unwrap());
    let prefix = PREFIX.get_or_init(|| {
        regex::Regex::new(
            r"(?i)^(?:用户|建议|预测|下一步|回复|User|Prompt|Suggestion|Next)\s*[:：]\s*",
        )
        .unwrap()
    });
    let list_marker = LIST_MARKER.get_or_init(|| regex::Regex::new(r"^[-*•>\d.)\s]+").unwrap());
    let without_think = think.replace_all(raw, "");
    let without_fence = fence.replace_all(&without_think, "");
    let first_line = without_fence
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let text = prefix.replace(first_line, "");
    let text = text.replace("**", "").replace("__", "");
    let text = list_marker.replace(&text, "");
    let text = text.trim_matches(|character| {
        matches!(
            character,
            '"' | '\'' | '“' | '”' | '‘' | '’' | '「' | '」' | '『' | '』' | '`'
        )
    });
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if ["none", "<none>", "[none]", "null", "n/a"]
        .iter()
        .any(|value| text.eq_ignore_ascii_case(value))
        || text.chars().count() < 2
    {
        return String::new();
    }
    text.chars().take(72).collect::<String>().trim().to_string()
}

pub fn build_user_prompt(turn: &Value) -> String {
    let mut parts = Vec::new();
    let previous_user = turn
        .get("previousUserText")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let previous_assistant = turn
        .get("previousAssistantText")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !previous_user.is_empty() || !previous_assistant.is_empty() {
        if !previous_user.is_empty() {
            parts.push(format!("【更早用户消息】\n{previous_user}"));
        }
        if !previous_assistant.is_empty() {
            parts.push(format!("【更早助手回复摘要】\n{previous_assistant}"));
        }
    }
    if let Some(last_user) = turn
        .get("lastUserText")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        parts.push(format!("【最近用户消息】\n{last_user}"));
    }
    if let Some(last_assistant) = turn
        .get("lastAssistantText")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        parts.push(format!("【最近助手回复末尾】\n{last_assistant}"));
    }
    parts.join("\n\n")
}

fn parse_chat_suggestion(data: &Value, secret: &str) -> AppResult<String> {
    let choice = data
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .ok_or_else(|| "预测模型返回格式不支持".to_string())?;
    if choice.get("finish_reason").and_then(Value::as_str) == Some("length") {
        return Err("预测模型思考过程耗尽输出长度，建议调低思考强度".to_string());
    }
    let raw = choice
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .ok_or_else(|| "预测模型返回格式不支持".to_string())?;
    Ok(sanitize_suggestion(&redact_secret(raw, secret.trim())))
}

#[derive(Clone, Debug)]
pub struct ProxyLaunch {
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

/// Build Chromium proxy flags and child-process environment variables.
pub fn build_proxy_launch(
    proxy_port: u16,
    cdp_port: u16,
    environment: &HashMap<String, String>,
    enable_proxy: bool,
) -> ProxyLaunch {
    let mut args = vec![
        format!("--remote-debugging-port={cdp_port}"),
        "--remote-debugging-address=127.0.0.1".to_string(),
    ];
    let mut env = environment.clone();
    if enable_proxy && proxy_port > 0 {
        let proxy = format!("http://127.0.0.1:{proxy_port}");
        let bypass = "localhost,127.0.0.1,::1,[::1]";
        args.push(format!("--proxy-server={proxy}"));
        args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]".to_string());
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "http_proxy",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
        ] {
            env.insert(key.to_string(), proxy.clone());
        }
        env.insert("NO_PROXY".to_string(), bypass.to_string());
        env.insert("no_proxy".to_string(), bypass.to_string());
    }
    ProxyLaunch { args, env }
}

pub async fn probe_proxy_port(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    timeout(
        Duration::from_secs(1),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .is_ok_and(|result| result.is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::oneshot,
    };

    fn write_fake_asar(path: &Path, package: &Value) {
        let package_bytes = serde_json::to_vec(package).unwrap();
        let toc = json!({
            "files": {
                "package.json": { "size": package_bytes.len(), "offset": "0" }
            }
        });
        let toc_bytes = serde_json::to_vec(&toc).unwrap();
        let aligned = (toc_bytes.len() + 3) & !3;
        let header_string_size = 4 + aligned;
        let header_size = 4 + header_string_size;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&4_u32.to_le_bytes());
        bytes.extend_from_slice(&(header_size as u32).to_le_bytes());
        bytes.extend_from_slice(&(header_string_size as u32).to_le_bytes());
        bytes.extend_from_slice(&(toc_bytes.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&toc_bytes);
        bytes.resize(16 + aligned, 0);
        bytes.extend_from_slice(&package_bytes);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, bytes).unwrap();
    }

    async fn read_http_request(stream: &mut TcpStream) -> (String, Vec<u8>) {
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 4096];
        let header_end = loop {
            let count = stream.read(&mut buffer).await.unwrap();
            if count == 0 {
                break bytes.len();
            }
            bytes.extend_from_slice(&buffer[..count]);
            if let Some(index) = bytes.windows(4).position(|value| value == b"\r\n\r\n") {
                break index + 4;
            }
        };
        let head = String::from_utf8_lossy(&bytes[..header_end]).to_string();
        let content_length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().unwrap_or(0))
            })
            .unwrap_or(0);
        while bytes.len() < header_end + content_length {
            let count = stream.read(&mut buffer).await.unwrap();
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
        }
        (
            head,
            bytes[header_end..header_end + content_length].to_vec(),
        )
    }

    fn http_response(status: &str, body: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    async fn spawn_one_shot_server(
        status: &'static str,
        body: &'static str,
        delay: Duration,
    ) -> (
        std::net::SocketAddr,
        tokio::task::JoinHandle<()>,
        oneshot::Receiver<(String, Vec<u8>)>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (sender, receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut stream).await;
            let _ = sender.send(request);
            if !delay.is_zero() {
                sleep(delay).await;
            }
            let _ = stream.write_all(&http_response(status, body)).await;
        });
        (address, task, receiver)
    }

    #[test]
    fn endpoint_and_suggestion_parsing_is_bounded_and_sanitized() {
        assert_eq!(
            normalize_endpoint_url("https://example.test/v1/").unwrap(),
            "https://example.test/v1/chat/completions"
        );
        assert_eq!(
            normalize_endpoint_url("http://127.0.0.1:11434/v1/chat/completions").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert!(normalize_endpoint_url("ftp://example.test/v1").is_err());
        assert!(normalize_endpoint_url("https://user:pass@example.test/v1").is_err());
        assert_eq!(
            sanitize_suggestion("<think>hidden</think>\n\"运行测试并同步交付\""),
            "运行测试并同步交付"
        );
        assert_eq!(
            sanitize_suggestion("用户：「好，按方案 A 继续」\n解释"),
            "好，按方案 A 继续"
        );
        assert_eq!(sanitize_suggestion("NONE"), "");
        assert_eq!(sanitize_suggestion("a"), "");
        assert!(build_user_prompt(&json!({
            "previousUserText": "old user",
            "previousAssistantText": "old assistant",
            "lastUserText": "new user",
            "lastAssistantText": "new assistant"
        }))
        .contains("【最近助手回复末尾】\nnew assistant"));
        assert_eq!(
            parse_chat_suggestion(
                &json!({ "choices": [{ "message": { "content": "sk-secret-value" } }] }),
                "sk-secret-value"
            )
            .unwrap(),
            "[redacted]"
        );
        assert!(parse_chat_suggestion(
            &json!({ "choices": [{ "finish_reason": "length", "message": { "content": "half" } }] }),
            ""
        )
        .is_err());
    }

    #[test]
    fn headers_and_models_are_parsed_without_leaking_secrets() {
        let headers = build_predictive_headers("  sk-test  ").unwrap();
        assert_eq!(headers[AUTHORIZATION], "Bearer sk-test");
        assert!(build_predictive_headers("bad\r\nkey").is_err());
        let models = normalize_models(&json!({
            "models": {
                "gemini-3-pro": { "displayName": "Gemini 3 Pro", "quotaInfo": { "remainingFraction": "0.64", "resetTime": "2026-11-25T00:00:00Z" } },
                "claude-dead": { "displayName": "Claude Dead", "quotaInfo": { "resetTime": "2026-11-25T00:00:00Z" } },
                "internal": { "displayName": "Internal", "quotaInfo": { "remainingFraction": 0.9 } },
                "gemini-unknown": { "displayName": "Unknown", "quotaInfo": {} }
            }
        }));
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["name"], "Claude Dead");
        assert_eq!(models[0]["remainingFraction"], 0.0);
        assert_eq!(models[1]["name"], "Gemini 3 Pro");
        assert_eq!(models[1]["resetAt"], "2026-11-25T00:00:00.000Z");
        let summary = normalize_quota_summary(&json!({
            "response": { "groups": [{ "display_name": "Gemini", "buckets": [
                { "bucket_id": "gemini-5h", "window": "FIVE_HOURS", "remaining_fraction": 1.4 },
                { "bucket_id": "gemini-week", "window": "WEEKLY", "remaining_fraction": 0.31 }
            ] }] }
        }));
        assert_eq!(summary["groups"][0]["buckets"][0]["remainingFraction"], 1.0);
        let view = build_quota_view(&json!({ "groups": summary["groups"], "models": models }));
        let gemini = view
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["family"] == "gemini")
            .unwrap();
        assert_eq!(gemini["fiveHour"]["remainingFraction"], 0.64);
        assert_eq!(gemini["weekly"]["remainingFraction"], 0.31);
    }

    #[test]
    fn quota_cache_round_trip_decorates_and_forgets() {
        let directory = tempfile::tempdir().unwrap();
        let client = QuotaClient::new(directory.path()).with_min_refresh_interval(Duration::ZERO);
        client
            .write_cache(&json!({
                "version": 999,
                "access_token": "must-not-persist",
                "accounts": {
                    " A@Example.test ": {
                        "sampledAt": "2026-11-25T00:00:00.000Z",
                        "description": "ok",
                        "groups": [],
                        "models": [{ "name": "Gemini 3 Pro", "remainingFraction": 0.5, "accessToken": "must-not-persist" }],
                        "error": null
                    }
                }
            }))
            .unwrap();
        let raw = std::fs::read_to_string(directory.path().join("quota-cache.json")).unwrap();
        assert!(!raw.contains("must-not-persist"));
        assert_eq!(
            client.cached("a@example.test").unwrap()["view"][0]["fiveHour"]["remainingFraction"],
            0.5
        );
        let decorated =
            client.decorate(json!({ "accounts": [{ "email": "A@example.test" }], "other": 1 }));
        assert_eq!(
            decorated["accounts"][0]["quota"]["sampledAt"],
            "2026-11-25T00:00:00.000Z"
        );
        assert_eq!(decorated["other"], 1);
        client.forget("A@EXAMPLE.TEST").unwrap();
        assert!(client.cached("a@example.test").is_none());
    }

    #[test]
    fn asar_and_language_server_fingerprint_are_paired_and_cached() {
        let directory = tempfile::tempdir().unwrap();
        let app_dir = directory.path().join("app");
        let asar = app_dir.join("resources").join("app.asar");
        let language_server = app_dir
            .join("resources")
            .join("bin")
            .join("language_server.exe");
        std::fs::create_dir_all(language_server.parent().unwrap()).unwrap();
        write_fake_asar(
            &asar,
            &json!({ "name": "antigravity", "version": "2.40.1" }),
        );
        assert!(detect_local_hub_fingerprint(&app_dir).is_none());
        std::fs::write(
            &language_server,
            b"meta changelist 1044556677 with baseline 1044000000",
        )
        .unwrap();
        let fingerprint = detect_local_hub_fingerprint(&app_dir).unwrap();
        assert_eq!(fingerprint.source, "local");
        assert_eq!(
            fingerprint.user_agent,
            build_hub_user_agent("2.40.1", "1044556677")
        );

        write_fake_asar(
            &asar,
            &json!({ "name": "antigravity-ide", "version": "4.3.0" }),
        );
        assert_eq!(resolve_hub_fingerprint(Some(&app_dir)).source, "baseline");
        write_fake_asar(
            &asar,
            &json!({ "name": "antigravity", "version": "2.41.0" }),
        );
        std::fs::write(
            &language_server,
            b"updated changelist 1055667788 with baseline 1055000000",
        )
        .unwrap();
        let client = QuotaClient::new(directory.path()).with_hub_app_dir(&app_dir);
        assert_eq!(client.current_hub_fingerprint().version, "2.41.0");
        assert_eq!(client.current_hub_fingerprint().cl, "1055667788");

        let cross_path = directory.path().join("cross.bin");
        let mut cross = vec![0_u8; LANGUAGE_SERVER_CHUNK_BYTES + 128];
        let marker = b"changelist 1099887766 with baseline";
        let start = LANGUAGE_SERVER_CHUNK_BYTES - 5;
        cross[start..start + marker.len()].copy_from_slice(marker);
        std::fs::write(&cross_path, cross).unwrap();
        assert_eq!(
            extract_cl_from_binary(&cross_path).as_deref(),
            Some("1099887766")
        );
    }

    #[test]
    fn proxy_launch_builds_flags_and_environment() {
        let environment = HashMap::from([("KEEP".to_string(), "yes".to_string())]);
        let disabled = build_proxy_launch(7890, 9222, &environment, false);
        assert_eq!(
            disabled.args,
            vec![
                "--remote-debugging-port=9222",
                "--remote-debugging-address=127.0.0.1"
            ]
        );
        assert_eq!(disabled.env["KEEP"], "yes");
        assert!(!disabled.env.contains_key("HTTP_PROXY"));
        let enabled = build_proxy_launch(7897, 9222, &environment, true);
        assert!(enabled
            .args
            .iter()
            .any(|arg| arg == "--proxy-server=http://127.0.0.1:7897"));
        assert_eq!(enabled.env["HTTPS_PROXY"], "http://127.0.0.1:7897");
        assert_eq!(enabled.env["NO_PROXY"], "localhost,127.0.0.1,::1,[::1]");
    }

    #[tokio::test]
    async fn predictive_http_mock_checks_url_headers_body_and_secret_redaction() {
        let (address, task, request) = spawn_one_shot_server(
            "200 OK",
            r#"{"choices":[{"message":{"content":"用户：\"好，运行测试并同步交付\""}}]}"#,
            Duration::ZERO,
        )
        .await;
        let result = PredictiveClient::test(
            &json!({
                "predictiveBaseUrl": format!("http://{address}/v1/"),
                "predictiveModel": "mock-model",
                "predictiveReasoningEffort": "none"
            }),
            "sk-local-secret",
        )
        .await
        .unwrap();
        task.await.unwrap();
        let (head, body) = request.await.unwrap();
        assert!(head.starts_with("POST /v1/chat/completions HTTP/1.1"));
        assert!(head
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-local-secret"));
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["model"], "mock-model");
        assert_eq!(body["reasoning_effort"], "none");
        assert_eq!(body["max_tokens"], 120);
        assert_eq!(result["ok"], true);
        assert_eq!(result["sample"], "好，运行测试并同步交付");
        assert!(!result.to_string().contains("sk-local-secret"));
    }

    #[tokio::test]
    async fn predictive_http_errors_never_echo_the_key() {
        let (address, task, _) = spawn_one_shot_server(
            "401 Unauthorized",
            r#"{"error":{"message":"invalid sk-echo-secret"}}"#,
            Duration::ZERO,
        )
        .await;
        let result = PredictiveClient::test(
            &json!({
                "predictiveBaseUrl": format!("http://{address}/v1"),
                "predictiveModel": "mock-model"
            }),
            "sk-echo-secret",
        )
        .await
        .unwrap();
        task.await.unwrap();
        assert_eq!(result["ok"], false);
        assert!(!result["error"].as_str().unwrap().contains("sk-echo-secret"));
    }

    #[tokio::test]
    async fn quota_http_mock_refreshes_caches_and_isolates_bad_accounts() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let token_calls = Arc::new(AtomicUsize::new(0));
        let server_token_calls = token_calls.clone();
        let server = tokio::spawn(async move {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let (head, body) = read_http_request(&mut stream).await;
                let path = head
                    .lines()
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap();
                let body_text = String::from_utf8_lossy(&body);
                let (status, response) = if path == "/token" {
                    server_token_calls.fetch_add(1, Ordering::SeqCst);
                    if body_text.contains("RT-BAD") {
                        ("400 Bad Request", r#"{"error":"invalid_grant"}"#)
                    } else {
                        ("200 OK", r#"{"access_token":"AT-GOOD","expires_in":3600}"#)
                    }
                } else if path == "/loadCodeAssist" {
                    ("200 OK", r#"{"cloudaicompanionProject":"project-1"}"#)
                } else if path == "/retrieveUserQuotaSummary" {
                    (
                        "200 OK",
                        r#"{"groups":[{"displayName":"Gemini","buckets":[{"bucketId":"gemini-week","window":"WEEKLY","remainingFraction":0.42}]}]}"#,
                    )
                } else {
                    (
                        "200 OK",
                        r#"{"models":{"gemini-3-pro":{"displayName":"Gemini 3 Pro","quotaInfo":{"remainingFraction":0.6}}}}"#,
                    )
                };
                let _ = stream.write_all(&http_response(status, response)).await;
            }
        });
        let directory = tempfile::tempdir().unwrap();
        let mut client =
            QuotaClient::new(directory.path()).with_min_refresh_interval(Duration::ZERO);
        client.endpoints = QuotaEndpoints {
            token: format!("http://{address}/token"),
            load_code_assist: vec![format!("http://{address}/loadCodeAssist")],
            quota_summary: vec![format!("http://{address}/retrieveUserQuotaSummary")],
            fetch_models: vec![format!("http://{address}/fetchAvailableModels")],
        };
        let accounts = vec![
            AccountToken::new(" GOOD@example.test ", "RT-GOOD"),
            AccountToken::new("bad@example.test", "RT-BAD"),
        ];
        let result = client.refresh(&accounts).await.unwrap();
        server.await.unwrap();
        assert_eq!(result["total"], 2);
        assert_eq!(result["failed"], 1);
        assert_eq!(token_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            client.cached("good@example.test").unwrap()["view"][0]["weekly"]["remainingFraction"],
            0.42
        );
        assert!(client.cached("bad@example.test").unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("失效"));
        let raw = std::fs::read_to_string(directory.path().join("quota-cache.json")).unwrap();
        assert!(!raw.contains("RT-GOOD"));
        assert!(!raw.contains("RT-BAD"));
        assert!(!raw.contains("AT-GOOD"));
        assert!(!result.to_string().contains("RT-GOOD"));
        assert!(!result.to_string().contains("AT-GOOD"));
    }

    #[tokio::test]
    async fn hard_timeout_and_connect_tunnel_are_enforced() {
        let (address, task, _) =
            spawn_one_shot_server("200 OK", "{}", Duration::from_millis(500)).await;
        let client = build_client(None, Duration::from_millis(50)).unwrap();
        let error = send_request(
            client,
            Method::POST,
            &format!("http://{address}/slow"),
            b"{}",
            "application/json",
            HeaderMap::new(),
            Duration::from_millis(50),
            1024,
        )
        .await
        .unwrap_err();
        assert_eq!(error, TransportError::Timeout);
        task.abort();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_address = listener.local_addr().unwrap();
        let (sender, receiver) = oneshot::channel();
        let proxy = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let (head, _) = read_http_request(&mut stream).await;
            let _ = sender.send(head);
            let _ = stream
                .write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
        });
        let client = build_client(Some(proxy_address.port()), Duration::from_secs(1)).unwrap();
        let result = send_request(
            client,
            Method::POST,
            "https://example.invalid/v1",
            b"{}",
            "application/json",
            HeaderMap::new(),
            Duration::from_secs(1),
            1024,
        )
        .await;
        assert!(result.is_err());
        let connect = receiver.await.unwrap();
        assert!(connect.starts_with("CONNECT example.invalid:443 HTTP/1.1"));
        proxy.await.unwrap();
    }

    #[tokio::test]
    async fn unreadable_profile_counts_as_failed_even_with_cached_access() {
        let directory = tempfile::tempdir().unwrap();
        let client = QuotaClient::new(directory.path());
        let email = "missing@example.test";
        client.token_cache.lock().unwrap().insert(
            email.into(),
            CachedAccessToken {
                value: "stale".into(),
                expires_at: Instant::now() + ACCESS_TOKEN_LIFETIME,
            },
        );
        let missing = AccountToken::new(email, "");
        assert!(client.access_token(&missing, false).await.is_err());
        let result = client.refresh(&[missing]).await.unwrap();
        assert_eq!(result["total"], 1);
        assert_eq!(result["failed"], 1);
        assert_eq!(result["results"][0]["state"], "error");
        assert!(client.cached(email).unwrap()["error"].is_string());
        client.forget(email).unwrap();
        assert!(client.token_cache.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn refresh_cooldown_returns_last_result_without_network() {
        let directory = tempfile::tempdir().unwrap();
        let client = QuotaClient::new(directory.path());
        let first = client.refresh(&[]).await.unwrap();
        assert_ne!(first["throttled"], true);
        let second = client.refresh(&[]).await.unwrap();
        assert_eq!(second["throttled"], true);
        assert!(second["retryAfterMs"].as_u64().unwrap() > 0);
        assert!(client.retry_after_ms() > 0);
    }

    #[test]
    fn quota_endpoint_order_matches_daily_sandbox_contract() {
        let endpoints = QuotaEndpoints::default();
        assert_eq!(endpoints.load_code_assist.len(), 3);
        assert!(endpoints.load_code_assist[0].contains("daily-cloudcode-pa.googleapis.com"));
        assert!(endpoints.load_code_assist[1].contains("daily-cloudcode-pa.sandbox.googleapis.com"));
        assert!(endpoints.load_code_assist[2].contains("cloudcode-pa.googleapis.com"));
        assert!(endpoints
            .quota_summary
            .iter()
            .all(|url| !url.contains("sandbox") || url.contains("daily-cloudcode-pa.sandbox")));
        assert!(endpoints
            .quota_summary
            .iter()
            .all(|url| url.contains("daily-cloudcode-pa")));
        assert!(endpoints
            .fetch_models
            .iter()
            .all(|url| url.contains("daily-cloudcode-pa")));
    }

    #[test]
    fn route_affinity_is_sticky_and_bounded() {
        let mut routes = RoutePreferences::default();
        assert_eq!(routes.get("example.test:443"), None);
        routes.remember("example.test:443", RoutePreference::Proxy);
        assert_eq!(routes.get("example.test:443"), Some(RoutePreference::Proxy));
        routes.remember("example.test:443", RoutePreference::Direct);
        assert_eq!(
            routes.get("example.test:443"),
            Some(RoutePreference::Direct)
        );
        for index in 0..40 {
            routes.remember(&format!("host-{index}:443"), RoutePreference::Direct);
        }
        assert!(routes.map.len() <= 32);
    }
}
