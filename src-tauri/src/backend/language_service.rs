//! Read-only Antigravity language-server RPC client and bounded trajectory
//! sampling. Only explicit Connect RPC routes are accepted.

use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tokio::{sync::watch, time::timeout};

use super::process_control::language_service_ports;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const TAIL_WINDOW: usize = 8;
const TAIL_PAGES: usize = 4;
const TAIL_LIMIT: usize = 256;
const STEP_TAIL_WINDOW: usize = 20;
const STEP_TAIL_ANCHOR: usize = 6;
const STEP_TAIL_PAGES: usize = 6;
const STEP_TAIL_LIMIT: usize = 160;
const LANGUAGE_SERVICE: &str = "/exa.language_server_pb.LanguageServerService/";
const CONVERSATION_SERVICE: &str = "/product.v1.ConversationService/";

#[derive(Clone)]
pub struct Server {
    pub pid: u32,
    pub port: u16,
    pub csrf: String,
}

pub fn session_csrf_token(value: &str) -> Option<&str> {
    let token = value.trim();
    (token.len() >= 16
        && token.len() <= 200
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')))
    .then_some(token)
}

pub fn is_guid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[derive(Debug, Default, Clone)]
pub struct MetadataWindow {
    pub total: usize,
    pub tail_start: usize,
    pub tail_ids: Vec<Option<String>>,
}

#[derive(Debug, Default, Clone)]
pub struct StepWindow {
    pub total: usize,
    pub tail_start: usize,
    pub tail_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecentTurn {
    pub idle: bool,
    pub total_steps: usize,
    pub turn_key: Option<String>,
    pub finished_at_ms: Option<u64>,
    pub last_user_text: String,
    pub last_assistant_text: String,
    pub previous_user_text: String,
    pub previous_assistant_text: String,
}

pub struct LanguageService {
    server: Mutex<Option<Server>>,
    http: reqwest::Client,
    generation: AtomicU64,
    reset_tx: watch::Sender<u64>,
}

impl LanguageService {
    /// Create a client from an explicitly verified language-server endpoint.
    pub fn new(server: Server) -> Result<Self, String> {
        validate_server(&server)?;
        let (reset_tx, _) = watch::channel(0);
        Ok(Self {
            server: Mutex::new(Some(server)),
            http: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(REQUEST_TIMEOUT)
                .build()
                .map_err(|_| "统计 HTTP 客户端初始化失败".to_owned())?,
            generation: AtomicU64::new(0),
            reset_tx,
        })
    }

    /// A log hint alone never authorizes an RPC. If it rotated out, probe only
    /// loopback sockets of this installation's unique, current-user service.
    pub async fn discover(app_dir: &Path, profile: &Path, ide: bool, csrf: &str) -> Option<Self> {
        let csrf = session_csrf_token(csrf)?;
        let (pid, mut ports) = language_service_ports(app_dir, ide)?;
        let hint = if ide {
            None
        } else {
            discover_log_port(profile).await
        };
        ports.sort_by_key(|port| Some(*port) != hint);
        let mut result = None;
        for port in ports {
            let (current, owned) = language_service_ports(app_dir, ide)?;
            if current != pid || !owned.contains(&port) {
                return None;
            }
            let service = Self::new(Server {
                pid,
                port,
                csrf: csrf.to_owned(),
            })
            .ok()?;
            let Ok(status) = service
                .call_with_timeout("GetUserStatus", json!({}), Duration::from_millis(2500))
                .await
            else {
                continue;
            };
            if !status
                .pointer("/userStatus/email")
                .and_then(Value::as_str)
                .is_some_and(|email| !email.trim().is_empty())
            {
                continue;
            }
            if Some(port) == hint {
                return Some(service);
            }
            if result.is_some() {
                return None;
            }
            result = Some(service);
        }
        result
    }

    pub fn available(&self) -> bool {
        self.server.lock().unwrap().is_some()
    }

    pub fn server(&self) -> Option<Server> {
        self.server.lock().unwrap().clone()
    }

    /// `path` may be a method name on the language-server service or an exact
    /// whitelisted Connect path. Other paths fail closed before any I/O.
    pub async fn call(&self, path: &str, body: Value) -> Result<Value, String> {
        self.call_with_timeout(path, body, REQUEST_TIMEOUT).await
    }

    pub async fn call_with_timeout(
        &self,
        path: &str,
        body: Value,
        request_timeout: Duration,
    ) -> Result<Value, String> {
        let route = resolve_route(path)?;
        let generation = self.generation.load(Ordering::Acquire);
        let server = self
            .server
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "等待 AG 本地统计接口".to_owned())?;
        let result = self
            .request(&server, &route, body, generation, request_timeout)
            .await;
        if result.is_err() && generation == self.generation.load(Ordering::Acquire) {
            *self.server.lock().unwrap() = None;
        }
        result
    }

    async fn request(
        &self,
        server: &Server,
        route: &str,
        body: Value,
        generation: u64,
        request_timeout: Duration,
    ) -> Result<Value, String> {
        timeout(
            request_timeout,
            self.request_inner(server, route, body, generation),
        )
        .await
        .map_err(|_| "统计连接超时".to_owned())?
    }

    async fn request_inner(
        &self,
        server: &Server,
        route: &str,
        body: Value,
        generation: u64,
    ) -> Result<Value, String> {
        validate_server(server)?;
        let data = serde_json::to_vec(&body).map_err(|_| "统计请求无法序列化".to_owned())?;
        let mut reset = self.reset_tx.subscribe();
        let request = self
            .http
            .post(format!("http://127.0.0.1:{}{route}", server.port))
            .header("Content-Type", "application/json")
            .header("Connect-Protocol-Version", "1")
            .header("x-codeium-csrf-token", &server.csrf)
            .header("x-antigravity-csrf-token", &server.csrf)
            .body(data)
            .send();
        let send = tokio::select! {
            biased;
            changed = reset.changed() => {
                let _ = changed;
                return Err("采集已取消".to_owned());
            }
            response = request => response,
        };
        let mut response = send.map_err(|_| "AG 统计采集暂不可用".to_owned())?;
        let status = response.status();
        let mut bytes = Vec::new();
        loop {
            let chunk = tokio::select! {
                biased;
                changed = reset.changed() => {
                    let _ = changed;
                    return Err("采集已取消".to_owned());
                }
                chunk = response.chunk() => chunk,
            };
            let chunk = chunk.map_err(|_| "统计连接中断".to_owned())?;
            let Some(chunk) = chunk else { break };
            if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err("统计数据过大".to_owned());
            }
            bytes.extend_from_slice(&chunk);
        }
        if generation != self.generation.load(Ordering::Acquire) {
            return Err("采集已取消".to_owned());
        }
        if !status.is_success() {
            return Err(format!(
                "当前 AG 统计接口不可用 ({})",
                detail(status.as_u16(), &bytes)
            ));
        }
        serde_json::from_slice(&bytes).map_err(|_| "AG 统计数据无法解析".to_owned())
    }

    /// Invalidate cached endpoints and cancel work waiting on the network.
    pub fn reset(&self) {
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        *self.server.lock().unwrap() = None;
        let _ = self.reset_tx.send(generation);
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub async fn metadata(
        &self,
        id: &str,
        window: &mut MetadataWindow,
    ) -> Result<Vec<Value>, String> {
        validate_id(id)?;
        if is_tail_window(window) {
            if let Some(items) = self.tail_metadata(id, window).await? {
                return Ok(items);
            }
        }
        let items = self.full_metadata(id).await?;
        update_metadata_window(window, &items, items.len());
        Ok(items)
    }

    async fn tail_metadata(
        &self,
        id: &str,
        window: &mut MetadataWindow,
    ) -> Result<Option<Vec<Value>>, String> {
        let anchor = window.total.saturating_sub(TAIL_WINDOW);
        let mut items = Vec::new();
        let mut offset = anchor;
        let mut complete = false;
        for page in 0..TAIL_PAGES {
            let response = self
                .call(
                    "GetCascadeTrajectoryGeneratorMetadata",
                    json!({ "cascadeId": id, "generatorMetadataOffset": offset }),
                )
                .await?;
            let entries = generator_entries(&response);
            if entries.is_empty() {
                complete = true;
                break;
            }
            if page == 0 && !same_metadata_tail(&entries, window, offset) {
                return Ok(None);
            }
            items.extend(entries);
            // Use the number of entries actually returned, not cumulative size.
            offset = anchor + items.len();
            if items.len() > TAIL_LIMIT {
                return Ok(None);
            }
        }
        if !complete || items.is_empty() {
            return Ok(None);
        }
        update_metadata_window(window, &items, anchor + items.len());
        Ok(Some(items))
    }

    async fn full_metadata(&self, id: &str) -> Result<Vec<Value>, String> {
        let first = self
            .call(
                "GetCascadeTrajectory",
                json!({ "cascadeId": id, "trajectoryVerbosity": 2 }),
            )
            .await?;
        if first
            .pointer("/trajectory/cascadeId")
            .and_then(Value::as_str)
            .map(|value| value.eq_ignore_ascii_case(id))
            != Some(true)
        {
            return Err("对话统计不匹配".to_owned());
        }
        let mut items = first
            .pointer("/trajectory/generatorMetadata")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total = first
            .get("numTotalGeneratorMetadata")
            .and_then(value_as_usize)
            .unwrap_or(items.len());
        if total < items.len() || total > 10000 {
            return Err("统计样本范围不支持".to_owned());
        }
        let mut pages = 0;
        while items.len() < total {
            pages += 1;
            if pages > 32 {
                return Err("统计分页超过上限".to_owned());
            }
            let page = self
                .call(
                    "GetCascadeTrajectoryGeneratorMetadata",
                    json!({ "cascadeId": id, "generatorMetadataOffset": items.len() }),
                )
                .await?;
            let entries = generator_entries(&page);
            if entries.is_empty() || items.len() + entries.len() > total {
                return Err("统计分页不完整".to_owned());
            }
            items.extend(entries);
        }
        Ok(items)
    }

    pub async fn recent_turn(
        &self,
        id: &str,
        window: &mut StepWindow,
    ) -> Result<RecentTurn, String> {
        validate_id(id)?;
        if is_step_window(window) {
            if let Some((steps, total)) = self.tail_steps(id, window).await? {
                return Ok(summarize_recent_steps(&steps, total, true));
            }
        }
        let first = self
            .call(
                "GetCascadeTrajectory",
                json!({ "cascadeId": id, "trajectoryVerbosity": 2 }),
            )
            .await?;
        if first
            .pointer("/trajectory/cascadeId")
            .and_then(Value::as_str)
            .map(|value| value.eq_ignore_ascii_case(id))
            != Some(true)
        {
            return Err("对话轨迹不匹配".to_owned());
        }
        let cascade_idle = first
            .get("status")
            .and_then(Value::as_str)
            .map_or(true, |status| status == "CASCADE_RUN_STATUS_IDLE");
        let initial = first
            .pointer("/trajectory/steps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total = first
            .get("numTotalSteps")
            .and_then(value_as_usize)
            .unwrap_or(initial.len());
        if total > 50000 {
            return Err("对话步数超出支持范围".to_owned());
        }
        if total == 0 {
            return Ok(RecentTurn {
                idle: cascade_idle,
                ..RecentTurn::default()
            });
        }
        let mut tail_offset = 0;
        let mut tail = initial;
        if tail.len() < total {
            tail_offset = total.saturating_sub(STEP_TAIL_WINDOW);
            tail = Vec::new();
            let mut offset = tail_offset;
            let mut pages = 0;
            while offset < total && pages < STEP_TAIL_PAGES {
                pages += 1;
                let page = self
                    .call(
                        "GetCascadeTrajectorySteps",
                        json!({ "cascadeId": id, "stepOffset": offset }),
                    )
                    .await?;
                let Some(entries) = page.get("steps").and_then(Value::as_array) else {
                    break;
                };
                if entries.is_empty() {
                    break;
                }
                let count = entries.len();
                tail.extend(entries.iter().cloned());
                offset += count;
            }
        } else if tail.len() > STEP_TAIL_WINDOW {
            tail_offset = tail.len() - STEP_TAIL_WINDOW;
            tail = tail.split_off(tail_offset);
        }
        let actual_total = total.max(tail_offset + tail.len());
        if cascade_idle && !tail.is_empty() {
            update_step_window(window, &tail, tail_offset, actual_total);
        } else if !cascade_idle {
            *window = StepWindow::default();
        }
        Ok(summarize_recent_steps(&tail, actual_total, cascade_idle))
    }

    async fn tail_steps(
        &self,
        id: &str,
        window: &mut StepWindow,
    ) -> Result<Option<(Vec<Value>, usize)>, String> {
        let anchor = window.total.saturating_sub(STEP_TAIL_ANCHOR);
        let mut steps = Vec::new();
        let mut complete = false;
        for page in 0..STEP_TAIL_PAGES {
            let response = self
                .call(
                    "GetCascadeTrajectorySteps",
                    json!({ "cascadeId": id, "stepOffset": anchor + steps.len() }),
                )
                .await?;
            let entries = response
                .get("steps")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if entries.is_empty() {
                complete = true;
                break;
            }
            if page == 0 && !same_step_anchor(&entries, window) {
                return Ok(None);
            }
            steps.extend(entries);
            if steps.len() > STEP_TAIL_LIMIT {
                return Ok(None);
            }
        }
        if !complete || steps.is_empty() {
            return Ok(None);
        }
        let total = anchor + steps.len();
        let slice_offset = steps.len().saturating_sub(STEP_TAIL_WINDOW);
        let kept = if slice_offset > 0 {
            steps.split_off(slice_offset)
        } else {
            steps
        };
        update_step_window(window, &kept, anchor + slice_offset, total);
        Ok(Some((kept, total)))
    }

    pub async fn list_conversations(
        &self,
        page_size: u32,
        page_token: &str,
        include_archived: bool,
        parent_conversation_id: Option<&str>,
    ) -> Result<Value, String> {
        let mut body = Map::new();
        body.insert("pageSize".into(), json!(page_size.clamp(1, 100)));
        body.insert("includeArchived".into(), json!(include_archived));
        if !page_token.trim().is_empty() {
            body.insert("pageToken".into(), json!(page_token.trim()));
        }
        if let Some(parent) = parent_conversation_id
            .map(str::trim)
            .filter(|parent| is_guid(parent))
        {
            body.insert(
                "parentConversationId".into(),
                json!(parent.to_ascii_lowercase()),
            );
        }
        let child_query = body.contains_key("parentConversationId");
        let reply = self
            .call(
                &format!("{CONVERSATION_SERVICE}ListConversations"),
                Value::Object(body),
            )
            .await?;
        Ok(normalize_conversation_page(reply, child_query))
    }

    pub async fn archive_conversation(&self, id: &str) -> Result<Value, String> {
        validate_id(id)?;
        self.call(
            &format!("{CONVERSATION_SERVICE}UpdateConversation"),
            json!({
                "conversationId": id.to_ascii_lowercase(), "annotations": { "archived": true }
            }),
        )
        .await
    }

    pub async fn delete_conversation(&self, id: &str) -> Result<Value, String> {
        validate_id(id)?;
        self.call(
            &format!("{CONVERSATION_SERVICE}DeleteConversation"),
            json!({ "conversationId": id.to_ascii_lowercase() }),
        )
        .await
    }
}

// Connect JSON omits empty repeated fields. Only a successful, exactly
// empty child reply has this meaning. The root inventory stays fail-closed.
fn normalize_conversation_page(reply: Value, child_query: bool) -> Value {
    if child_query && reply.as_object().is_some_and(Map::is_empty) {
        json!({"conversations": []})
    } else {
        reply
    }
}

fn validate_server(server: &Server) -> Result<(), String> {
    if server.port == 0 || session_csrf_token(&server.csrf).is_none() {
        return Err("AG 本地接口凭据不可用".to_owned());
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if is_guid(id) {
        Ok(())
    } else {
        Err("无效的对话 ID".to_owned())
    }
}

fn resolve_route(path: &str) -> Result<String, String> {
    let route = if path.starts_with('/') {
        path.to_owned()
    } else if path.starts_with(CONVERSATION_SERVICE) {
        path.to_owned()
    } else {
        format!("{LANGUAGE_SERVICE}{path}")
    };
    let method = route.rsplit('/').next().unwrap_or("");
    let allowed = if let Some(method) = route.strip_prefix(LANGUAGE_SERVICE) {
        matches!(
            method,
            "GetUserStatus"
                | "GetCascadeTrajectory"
                | "GetCascadeTrajectoryGeneratorMetadata"
                | "GetCascadeTrajectorySteps"
        )
    } else if let Some(method) = route.strip_prefix(CONVERSATION_SERVICE) {
        matches!(
            method,
            "ListConversations" | "UpdateConversation" | "DeleteConversation"
        )
    } else {
        false
    };
    if !allowed || method.is_empty() || route.contains(['?', '#', '\\']) {
        return Err("不支持的统计接口".to_owned());
    }
    Ok(route)
}

fn detail(status: u16, body: &[u8]) -> String {
    let parsed = serde_json::from_slice::<Value>(body).ok();
    let code = parsed
        .as_ref()
        .and_then(|value| value.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let message = parsed
        .as_ref()
        .and_then(|value| value.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let text = [code, message]
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(": ");
    let text: String = text
        .chars()
        .filter(|character| !character.is_control())
        .take(160)
        .collect();
    if text.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status} {text}")
    }
}

async fn discover_log_port(profile: &Path) -> Option<u16> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    const LOG_TAIL: u64 = 1024 * 1024;
    let mut file = tokio::fs::File::open(profile.join("logs/language_server.log"))
        .await
        .ok()?;
    let offset = file.metadata().await.ok()?.len().saturating_sub(LOG_TAIL);
    file.seek(std::io::SeekFrom::Start(offset)).await.ok()?;
    let mut contents = Vec::new();
    file.take(LOG_TAIL).read_to_end(&mut contents).await.ok()?;
    http_port_in_log(&String::from_utf8_lossy(&contents))
}

fn http_port_in_log(contents: &str) -> Option<u16> {
    contents.lines().rev().find_map(|line| {
        let (_, rest) = line.split_once("listening on random port at ")?;
        let mut fields = rest.split_whitespace();
        let port = fields.next()?.parse::<u16>().ok()?;
        (port != 0 && fields.next()? == "for" && fields.next()? == "HTTP").then_some(port)
    })
}

fn value_as_usize(value: &Value) -> Option<usize> {
    value
        .as_u64()
        .and_then(|number| usize::try_from(number).ok())
        .or_else(|| value.as_str()?.parse().ok())
}

fn generator_entries(response: &Value) -> Vec<Value> {
    response
        .get("generatorMetadata")
        .or_else(|| response.get("generatorMetadatas"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn is_tail_window(window: &MetadataWindow) -> bool {
    window.total > 0
        && window.tail_start < window.total
        && !window.tail_ids.is_empty()
        && window.tail_ids.len() <= TAIL_WINDOW
}

fn execution_id(entry: &Value) -> Option<String> {
    entry
        .get("executionId")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn same_metadata_tail(entries: &[Value], window: &MetadataWindow, _offset: usize) -> bool {
    window.tail_ids.iter().enumerate().all(|(index, expected)| {
        entries.get(index).and_then(execution_id).as_ref() == expected.as_ref()
    })
}

fn update_metadata_window(window: &mut MetadataWindow, items: &[Value], total: usize) {
    if items.is_empty() {
        return;
    }
    let start = items.len().saturating_sub(TAIL_WINDOW);
    let tail = &items[start..];
    window.total = total;
    window.tail_ids = tail.iter().map(execution_id).collect();
    window.tail_start = total.saturating_sub(tail.len());
}

fn is_step_window(window: &StepWindow) -> bool {
    window.total > 0
        && window.tail_start < window.total
        && !window.tail_ids.is_empty()
        && window.tail_ids.len() <= STEP_TAIL_ANCHOR
}

fn step_identity(step: &Value) -> String {
    step.pointer("/metadata/executionId")
        .and_then(Value::as_str)
        .or_else(|| {
            step.pointer("/plannerResponse/messageId")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            step.pointer("/userInput/clientMessageId")
                .and_then(Value::as_str)
        })
        .map(str::to_owned)
        .unwrap_or_else(|| {
            format!(
                "{}:{}",
                step.get("type").and_then(Value::as_str).unwrap_or(""),
                step.pointer("/metadata/createdAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            )
        })
}

fn same_step_anchor(entries: &[Value], window: &StepWindow) -> bool {
    window
        .tail_ids
        .iter()
        .enumerate()
        .all(|(index, expected)| entries.get(index).map(step_identity).as_ref() == Some(expected))
}

fn update_step_window(
    window: &mut StepWindow,
    steps: &[Value],
    steps_start_offset: usize,
    total: usize,
) {
    if steps.is_empty() {
        return;
    }
    let start = steps.len().saturating_sub(STEP_TAIL_ANCHOR);
    let tail = &steps[start..];
    window.total = total;
    window.tail_ids = tail.iter().map(step_identity).collect();
    window.tail_start = steps_start_offset + start;
}

fn extract_user_step_text(step: &Value, max_chars: usize) -> String {
    let from_items = step
        .pointer("/userInput/items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    let raw = if from_items.is_empty() {
        step.pointer("/userInput/userResponse")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned()
    } else {
        from_items.trim().to_owned()
    };
    if raw.is_empty() {
        return String::new();
    }
    let raw = raw
        .split_once("<ADDITIONAL_METADATA>")
        .map_or(raw.clone(), |(head, _)| head.to_owned());
    let raw = raw
        .split_once("<SYSTEM_MESSAGE>")
        .map_or(raw.clone(), |(head, _)| head.to_owned());
    let raw = raw
        .replace("</USER_REQUEST>", "")
        .replace("<USER_REQUEST>", "")
        .trim()
        .to_owned();
    truncate_chars(&raw, max_chars, true)
}

fn extract_assistant_step_text(step: &Value, max_chars: usize) -> String {
    let raw = step
        .pointer("/plannerResponse/response")
        .and_then(Value::as_str)
        .or_else(|| step.pointer("/notifyUser/message").and_then(Value::as_str))
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= max_chars {
        return raw.to_owned();
    }
    let head = max_chars * 22 / 100;
    let tail = max_chars.saturating_sub(head + 5);
    let head_text: String = chars[..head].iter().collect();
    let tail_text: String = chars[chars.len() - tail..].iter().collect();
    format!("{}\n…\n{}", head_text.trim(), tail_text.trim())
}

fn truncate_chars(text: &str, max_chars: usize, ellipsis: bool) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut result: String = text.chars().take(max_chars).collect();
    if ellipsis {
        result.push('…');
    }
    result.trim().to_owned()
}

fn parse_timestamp_ms(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    if let Some(text) = value.as_str() {
        return DateTime::parse_from_rfc3339(text)
            .ok()
            .and_then(|date| u64::try_from(date.timestamp_millis()).ok())
            .filter(|ms| *ms > 0);
    }
    let numeric = |value: &Value| {
        value
            .as_f64()
            .or_else(|| value.as_str()?.parse::<f64>().ok())
            .filter(|n| n.is_finite())
    };
    let seconds = numeric(value.get("seconds")?)?;
    let nanos = match value.get("nanos") {
        Some(raw) => numeric(raw)?,
        None => 0.0,
    };
    (seconds > 0.0 && (0.0..1e9).contains(&nanos))
        .then(|| (seconds * 1000.0 + nanos / 1e6).floor() as u64)
}

fn extract_step_finished_at_ms(step: &Value) -> Option<u64> {
    [
        "/metadata/finishedGeneratingAt",
        "/metadata/finished_generating_at",
        "/metadata/completedAt",
        "/metadata/completed_at",
        "/plannerResponse/finishedGeneratingAt",
        "/plannerResponse/completedAt",
        "/metadata/updatedAt",
        "/metadata/createdAt",
        "/metadata/created_at",
    ]
    .into_iter()
    .find_map(|path| parse_timestamp_ms(step.pointer(path)))
}

fn terminal_status(step: &Value) -> bool {
    step.get("status")
        .and_then(Value::as_str)
        .map_or(true, |status| {
            matches!(
                status,
                "CORTEX_STEP_STATUS_DONE"
                    | "CORTEX_STEP_STATUS_CANCELED"
                    | "CORTEX_STEP_STATUS_CANCELLED"
                    | "CORTEX_STEP_STATUS_ERROR"
                    | "CORTEX_STEP_STATUS_FAILED"
                    | "CORTEX_STEP_STATUS_INVALID"
            )
        })
}

fn summarize_recent_steps(steps: &[Value], total_steps: usize, cascade_idle: bool) -> RecentTurn {
    let mut result = RecentTurn {
        total_steps,
        ..RecentTurn::default()
    };
    if !cascade_idle || steps.is_empty() || !steps.iter().all(terminal_status) {
        return result;
    }
    let mut last_assistant_idx = None;
    for index in (0..steps.len()).rev() {
        let step = &steps[index];
        if matches!(
            step.get("type").and_then(Value::as_str),
            Some("CORTEX_STEP_TYPE_GENERIC" | "CORTEX_STEP_TYPE_SYSTEM_MESSAGE")
        ) {
            continue;
        }
        let response_type = matches!(
            step.get("type").and_then(Value::as_str),
            Some("CORTEX_STEP_TYPE_PLANNER_RESPONSE" | "CORTEX_STEP_TYPE_NOTIFY_USER")
        );
        let canceled = matches!(
            step.get("status").and_then(Value::as_str),
            Some("CORTEX_STEP_STATUS_CANCELED" | "CORTEX_STEP_STATUS_CANCELLED")
        );
        let has_tools = step
            .pointer("/plannerResponse/toolCalls")
            .and_then(Value::as_array)
            .map_or(false, |tools| !tools.is_empty());
        if response_type
            && !canceled
            && !(step.get("type").and_then(Value::as_str)
                == Some("CORTEX_STEP_TYPE_PLANNER_RESPONSE")
                && has_tools)
            && !extract_assistant_step_text(step, 80).is_empty()
        {
            last_assistant_idx = Some(index);
        }
        break;
    }
    let Some(last_assistant_idx) = last_assistant_idx else {
        return result;
    };
    let last_step = &steps[last_assistant_idx];
    result.last_assistant_text = extract_assistant_step_text(last_step, 950);
    if let Some(last_user_idx) = (0..last_assistant_idx).rev().find(|index| {
        steps[*index].get("type").and_then(Value::as_str) == Some("CORTEX_STEP_TYPE_USER_INPUT")
            && !extract_user_step_text(&steps[*index], 80).is_empty()
    }) {
        result.last_user_text = extract_user_step_text(&steps[last_user_idx], 450);
        for index in (0..last_user_idx).rev() {
            if result.previous_assistant_text.is_empty()
                && steps[index].get("type").and_then(Value::as_str)
                    == Some("CORTEX_STEP_TYPE_PLANNER_RESPONSE")
            {
                result.previous_assistant_text = extract_assistant_step_text(&steps[index], 280);
            } else if !result.previous_assistant_text.is_empty()
                && steps[index].get("type").and_then(Value::as_str)
                    == Some("CORTEX_STEP_TYPE_USER_INPUT")
            {
                result.previous_user_text = extract_user_step_text(&steps[index], 220);
                if !result.previous_user_text.is_empty() {
                    break;
                }
            }
        }
    }
    let marker = last_step
        .pointer("/plannerResponse/messageId")
        .and_then(Value::as_str)
        .or_else(|| {
            last_step
                .pointer("/metadata/executionId")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            last_step
                .pointer("/metadata/finishedGeneratingAt")
                .and_then(Value::as_str)
        })
        .map(str::to_owned)
        .unwrap_or_else(|| total_steps.to_string());
    result.idle = true;
    result.turn_key = Some(format!("{total_steps}:{marker}"));
    result.finished_at_ms = extract_step_finished_at_ms(last_step);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_discovery_chooses_latest_http_not_https_or_unrelated_listener() {
        let log = "listening on random port at 8734 for HTTP\r\nI200 listening on random port at 7788 for HTTP\nlistening on random port at 4321 for HTTPS\nlistening on random port at 6732 for gRPC\n";
        assert_eq!(http_port_in_log(log), Some(7788));
        assert_eq!(
            http_port_in_log("listening on random port at 4321 for HTTPS"),
            None
        );
    }

    #[test]
    fn predictive_turn_timestamp_accepts_protobuf_int64_string() {
        assert_eq!(
            parse_timestamp_ms(Some(&json!({"seconds":"1712345678","nanos":123000000}))),
            Some(1712345678123)
        );
    }

    #[test]
    fn only_empty_successful_child_pages_normalize_to_an_empty_list() {
        assert_eq!(
            normalize_conversation_page(json!({}), true),
            json!({"conversations": []})
        );
        assert_eq!(normalize_conversation_page(json!({}), false), json!({}));
        for page in [
            Value::Null,
            json!({"error":"failed"}),
            json!({"nextPageToken":"more"}),
            json!({"conversations":null}),
            json!({"conversations":[{"id":"child"}]}),
        ] {
            assert_eq!(normalize_conversation_page(page.clone(), true), page);
        }
    }

    #[test]
    fn validates_csrf_guid_and_routes_without_network() {
        assert!(session_csrf_token("  abcdefghijklmnop  ").is_some());
        assert!(session_csrf_token("short").is_none());
        assert!(session_csrf_token("abcdefghijklmnop\r\nX: y").is_none());
        assert!(is_guid("01234567-89ab-cdef-0123-456789abcdef"));
        assert!(!is_guid("../secret"));
        for method in [
            "GetUserStatus",
            "GetCascadeTrajectory",
            "GetCascadeTrajectoryGeneratorMetadata",
            "GetCascadeTrajectorySteps",
        ] {
            assert!(resolve_route(method).is_ok());
        }
        for method in [
            "ListConversations",
            "UpdateConversation",
            "DeleteConversation",
        ] {
            assert!(resolve_route(&format!("{CONVERSATION_SERVICE}{method}")).is_ok());
        }
        assert!(resolve_route("GetCascadeTrajectory/../DeleteConversation").is_err());
        assert!(resolve_route("http://127.0.0.1/GetUserStatus").is_err());
    }

    #[test]
    fn step_summary_discards_metadata_and_bounds_text() {
        let steps = vec![
            json!({"type": "CORTEX_STEP_TYPE_USER_INPUT", "userInput": {"userResponse": "<USER_REQUEST>hello<ADDITIONAL_METADATA>secret"}}),
            json!({"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE", "plannerResponse": {"response": "answer", "messageId": "m1"}, "metadata": {"createdAt": "2026-01-01T00:00:00Z"}}),
        ];
        let summary = summarize_recent_steps(&steps, 2, true);
        assert!(summary.idle);
        assert_eq!(summary.last_user_text, "hello");
        assert_eq!(summary.last_assistant_text, "answer");
        assert_eq!(summary.turn_key.as_deref(), Some("2:m1"));
        assert_eq!(summary.finished_at_ms, Some(1767225600000));
        let inactive = summarize_recent_steps(&steps, 2, false);
        assert!(!inactive.idle);
        assert!(inactive.last_assistant_text.is_empty());
    }

    #[tokio::test]
    async fn failed_rpc_marks_cached_service_unavailable_for_rediscovery() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let service = LanguageService::new(Server {
            pid: 1,
            port,
            csrf: "abcdefghijklmnop".to_owned(),
        })
        .unwrap();
        let reject = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            drop(stream);
        });
        assert!(service.available());
        assert!(service.call("GetUserStatus", json!({})).await.is_err());
        assert!(!service.available());
        reject.await.unwrap();
    }

    #[tokio::test]
    async fn reset_invalidates_generation() {
        let service = LanguageService::new(Server {
            pid: 1,
            port: 1,
            csrf: "abcdefghijklmnop".into(),
        })
        .unwrap();
        assert_eq!(service.generation(), 0);
        assert!(service.available());
        service.reset();
        assert!(!service.available());
        assert_eq!(service.generation(), 1);
        assert!(service.server().is_none());
        assert!(service.call("DeleteConversation", json!({})).await.is_err());
    }
}
