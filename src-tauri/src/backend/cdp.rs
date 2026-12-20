//! Minimal Chrome DevTools Protocol client used by the AG renderer bridge.
//!
//! The wire protocol deliberately carries only protocol data. Expressions, page
//! URLs and event payloads are never logged (the renderer bridge may contain
//! conversation identifiers or CSRF tokens).

use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc, oneshot, watch, Mutex},
    time::timeout,
};
use tokio_tungstenite::{connect_async_with_config, tungstenite::Message};
use tracing::warn;
use url::Url;

pub const CONNECT_TIMEOUT: Duration = Duration::from_millis(3000);
pub const COMMAND_TIMEOUT: Duration = Duration::from_millis(3000);
const DISCOVERY_TIMEOUT: Duration = Duration::from_millis(2500);
const MAX_HTTP_BYTES: usize = 2 * 1024 * 1024;
const MAX_WS_BYTES: usize = 4 * 1024 * 1024;
pub const DISPOSE_SOURCE: &str = "window.__easyagMountGeneration = (window.__easyagMountGeneration || 0) + 1; window.__easyagI18n?.dispose(); window.__easyagContext?.dispose(); window.__easyagPredictive?.dispose();";

type PendingMap = Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct Inner {
    url: String,
    generation: AtomicU64,
    closed: watch::Sender<bool>,
    pending: PendingMap,
    sender: mpsc::Sender<String>,
    events: broadcast::Sender<Value>,
    event_receiver: Mutex<broadcast::Receiver<Value>>,
}

/// Cloneable CDP connection. Commands can be issued concurrently; responses are
/// matched by their CDP request id rather than arrival order.
#[derive(Clone)]
pub struct CdpClient {
    inner: Arc<Inner>,
}

impl CdpClient {
    pub async fn connect(endpoint: impl AsRef<str>) -> Result<Self, String> {
        Self::connect_with_timeout(endpoint, CONNECT_TIMEOUT).await
    }

    pub async fn connect_with_timeout(
        endpoint: impl AsRef<str>,
        connect_timeout: Duration,
    ) -> Result<Self, String> {
        let endpoint = endpoint.as_ref();
        validate_socket_url(endpoint)?;
        let mut websocket_config =
            tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        websocket_config.max_message_size = Some(MAX_WS_BYTES);
        websocket_config.max_frame_size = Some(MAX_WS_BYTES);
        let (stream, _) = timeout(
            connect_timeout,
            connect_async_with_config(endpoint, Some(websocket_config), false),
        )
        .await
        .map_err(|_| "CDP 连接超时".to_owned())?
        .map_err(|_| "CDP 连接失败".to_owned())?;
        let (sink, mut source) = stream.split();
        let sink = Arc::new(Mutex::new(sink));
        let (sender, mut receiver) = mpsc::channel::<String>(64);
        let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
        let (closed_tx, closed_rx) = watch::channel(false);
        let (events, event_receiver) = broadcast::channel(256);
        let inner = Arc::new(Inner {
            url: endpoint.to_owned(),
            generation: AtomicU64::new(0),
            closed: closed_tx,
            pending: Arc::clone(&pending),
            sender: sender.clone(),
            events,
            event_receiver: Mutex::new(event_receiver),
        });

        let writer_inner = Arc::clone(&inner);
        let writer_sink = Arc::clone(&sink);
        tokio::spawn(async move {
            let mut closed = writer_inner.closed.subscribe();
            loop {
                tokio::select! {
                    biased;
                    _ = closed.changed() => break,
                    outgoing = receiver.recv() => {
                        let Some(outgoing) = outgoing else { break };
                        if writer_sink.lock().await.send(Message::Text(outgoing.into())).await.is_err() {
                            writer_inner.disconnect("CDP 已断开");
                            break;
                        }
                    }
                }
            }
        });

        let reader_inner = Arc::clone(&inner);
        let reader_pending = Arc::clone(&pending);
        let reader_sink = Arc::clone(&sink);
        let mut reader_closed = closed_rx;
        tokio::spawn(async move {
            loop {
                let incoming = tokio::select! {
                    biased;
                    _ = reader_closed.changed() => break,
                    incoming = source.next() => incoming,
                };
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if !reader_inner.receive_text(&text, &reader_pending) {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        if reader_sink
                            .lock()
                            .await
                            .send(Message::Pong(data))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    // Binary, Pong and continuation frames do not carry CDP
                    // command responses. A fragmented text message is assembled
                    // by tungstenite before it reaches this branch.
                    _ => {}
                }
            }
            reader_inner.disconnect("CDP 已断开");
        });
        // Keep the channel alive until the reader/writer terminate. Otherwise a
        // writer task ending would make every future command fail immediately.
        drop(sender);
        Ok(Self { inner })
    }

    pub fn url(&self) -> &str {
        &self.inner.url
    }

    pub fn generation(&self) -> u64 {
        self.inner.generation.load(Ordering::Acquire)
    }

    pub fn is_connected(&self) -> bool {
        !*self.inner.closed.borrow()
    }

    /// Subscribe to future CDP events. Multiple consumers are supported. If a
    /// slow consumer falls behind, `broadcast::error::RecvError::Lagged` means
    /// that some events were dropped rather than delaying protocol commands.
    pub fn subscribe_events(&self) -> broadcast::Receiver<Value> {
        self.inner.events.subscribe()
    }

    /// Wait for the next CDP event, or return `None` after disconnect.
    pub async fn next_event(&self) -> Option<Value> {
        let mut events = self.subscribe_events();
        let mut closed = self.inner.closed.subscribe();
        loop {
            tokio::select! {
                biased;
                _ = closed.changed() => return None,
                event = events.recv() => match event {
                    Ok(event) => return Some(event),
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                },
            }
        }
    }

    /// Wait specifically for a Runtime.bindingCalled event. Payloads larger
    /// than the renderer bridge limit are discarded without being logged.
    pub async fn next_binding_event(&self, name: &str) -> Option<Value> {
        let mut events = self.subscribe_events();
        let mut closed = self.inner.closed.subscribe();
        loop {
            tokio::select! {
                biased;
                _ = closed.changed() => return None,
                event = events.recv() => match event {
                    Ok(event) => {
                        if event.get("method").and_then(Value::as_str) == Some("Runtime.bindingCalled")
                            && event.pointer("/params/name").and_then(Value::as_str) == Some(name)
                            && event.pointer("/params/payload").and_then(Value::as_str).map_or(false, |payload| payload.len() < 20000)
                        { return Some(event); }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                },
            }
        }
    }

    /// Non-blocking drain for callers that already own the connection (for
    /// example an AppState event loop). Do not combine this with a HubSession
    /// drain on the same client, since both compete for events.
    pub fn poll_binding_events(&self, name: &str) -> Vec<Value> {
        let mut events = Vec::new();
        loop {
            let event = match self.inner.event_receiver.try_lock() {
                Ok(mut receiver) => match receiver.try_recv() {
                    Ok(event) => event,
                    Err(
                        broadcast::error::TryRecvError::Empty
                        | broadcast::error::TryRecvError::Closed,
                    ) => break,
                    Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                },
                Err(_) => break,
            };
            if event.get("method").and_then(Value::as_str) == Some("Runtime.bindingCalled")
                && event.pointer("/params/name").and_then(Value::as_str) == Some(name)
                && event
                    .pointer("/params/payload")
                    .and_then(Value::as_str)
                    .map_or(false, |payload| payload.len() < 20000)
            {
                events.push(event);
            }
        }
        events
    }

    pub async fn evaluate(&self, expression: impl Into<String>) -> Result<Value, String> {
        self.call(
            "Runtime.evaluate",
            json!({ "expression": expression.into(), "returnByValue": true }),
        )
        .await
    }

    pub async fn evaluate_value(&self, expression: impl Into<String>) -> Result<Value, String> {
        let result = self.evaluate(expression).await?;
        if result.get("exceptionDetails").is_some() {
            return Err("AG 页面组件初始化失败".to_owned());
        }
        Ok(result
            .get("result")
            .and_then(|result| result.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.call_with_timeout(method, params, COMMAND_TIMEOUT)
            .await
    }

    pub async fn call_with_timeout(
        &self,
        method: &str,
        params: Value,
        command_timeout: Duration,
    ) -> Result<Value, String> {
        if !self.is_connected() {
            return Err("CDP 已断开".to_owned());
        }
        let generation = self.generation();
        // A u64 id is monotonic for the lifetime of this connection. No ids are
        // reused after disconnect/reconnect.
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().unwrap().insert(id, tx);
        let command = json!({ "id": id, "method": method, "params": params });
        let command =
            serde_json::to_string(&command).map_err(|_| "CDP 参数无法序列化".to_owned())?;
        let response = timeout(command_timeout, async {
            if self.inner.sender.send(command).await.is_err() {
                return Err("CDP 已断开".to_owned());
            }
            rx.await.map_err(|_| "CDP 已断开".to_owned())?
        })
        .await;
        let response: Result<Value, String> = match response {
            Ok(Ok(response)) => Ok(response),
            Ok(Err(error)) => Err(error),
            Err(_) => {
                self.inner.pending.lock().unwrap().remove(&id);
                Err(format!("CDP 超时: {method}"))
            }
        };
        if self.generation() != generation {
            return Err("CDP 已断开".to_owned());
        }
        response
    }

    /// Fail every outstanding command and permanently retire this connection.
    pub fn close(&self) {
        self.inner.disconnect("CDP 已断开");
    }
}

impl Inner {
    fn disconnect(&self, reason: &str) {
        // Compare-exchange prevents a second close path from reusing a
        // generation and lets callers detect stale async work.
        let previous = self.generation.fetch_add(1, Ordering::AcqRel);
        if previous != 0 {
            // Multiple tasks may race during teardown; idempotence is enough.
            self.closed.send_replace(true);
            return;
        }
        self.closed.send_replace(true);
        let pending = std::mem::take(&mut *self.pending.lock().unwrap());
        for (_, request) in pending {
            let _ = request.send(Err(reason.to_owned()));
        }
    }

    fn receive_text(&self, text: &str, pending: &PendingMap) -> bool {
        if text.len() > MAX_WS_BYTES {
            return false;
        }
        let Ok(message) = serde_json::from_str::<Value>(text) else {
            return true;
        };
        if let Some(id) = message.get("id").and_then(Value::as_u64) {
            let Some(request) = pending.lock().unwrap().remove(&id) else {
                return true;
            };
            if let Some(error) = message.get("error") {
                let detail = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("CDP 协议错误");
                let _ = request.send(Err(detail.to_owned()));
            } else {
                let _ = request.send(Ok(message
                    .get("result")
                    .cloned()
                    .unwrap_or_else(|| json!({}))));
            }
        } else {
            let _ = self.events.send(message);
        }
        true
    }
}

fn validate_socket_url(endpoint: &str) -> Result<(), String> {
    let url = Url::parse(endpoint).map_err(|_| "无效的 CDP 地址".to_owned())?;
    if url.scheme() != "ws"
        || !url.host_str().map(loopback_host).unwrap_or(false)
        || url.port().is_none()
    {
        return Err("CDP 必须使用本机 ws 地址".to_owned());
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct RendererSettings {
    pub enable_i18n: bool,
    pub enable_context_monitor: bool,
    pub enable_predictive_input: bool,
}

impl Default for RendererSettings {
    fn default() -> Self {
        Self {
            enable_i18n: true,
            enable_context_monitor: true,
            enable_predictive_input: true,
        }
    }
}

/// Build the renderer bootstrap without a Node runtime. DOM behavior is copied
/// verbatim from the existing feature function declarations, not reimplemented.
pub fn renderer_source(binding: &str, target: &str, settings: &RendererSettings) -> String {
    let i18n = function_declaration(include_str!("../../../features/i18n.js"), "installI18n");
    let context = function_declaration(
        include_str!("../../../features/context-widget.js"),
        "installContextWidget",
    );
    let predictive = function_declaration(
        include_str!("../../../features/predictive-widget.js"),
        "installPredictiveWidget",
    );
    let read_cid = function_declaration(
        include_str!("../../../features/conversation-context.js"),
        "currentConversationId",
    );
    let dictionary = merged_dictionary();
    let binding_json = serde_json::to_string(binding).unwrap_or_else(|_| "\"\"".into());
    let target_json = serde_json::to_string(target).unwrap_or_else(|_| "\"hub\"".into());
    let dictionary_json = serde_json::to_string(&dictionary).unwrap_or_else(|_| "{}".into());
    let settings_json = serde_json::to_string(&json!({
        "enableI18n": settings.enable_i18n,
        "enableContextMonitor": settings.enable_context_monitor,
        "enablePredictiveInput": settings.enable_predictive_input,
    }))
    .unwrap_or_else(|_| "{}".into());
    let localize = if target == "ide" {
        "window.__easyagI18n?.dispose();".to_owned()
    } else {
        format!("({i18n})(window, document, {dictionary_json}, {settings_json}.enableI18n);")
    };
    format!(
        r#"(() => {{
  if (window !== window.top) return;
  const generation = (window.__easyagMountGeneration || 0) + 1;
  window.__easyagMountGeneration = generation;
  function mount() {{
    if (window.__easyagMountGeneration !== generation) return;
    const send = event => {{
      if (typeof window[{binding_json}] === 'function') window[{binding_json}](JSON.stringify(event));
    }};
    const readCid = (win, doc) => ({read_cid})(win, doc, {target_json});
    {localize}
    ({context})(window, document, {settings_json}.enableContextMonitor === true, send, readCid);
    ({predictive})(window, document, {settings_json}.enablePredictiveInput === true, send, readCid);
  }}
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {{ once: true }});
  else mount();
  try {{
    return (window.__APP_CONFIG__ && window.__APP_CONFIG__.csrfToken)
      || (window.localStorage && window.localStorage.getItem && window.localStorage.getItem('agy_session_csrf_token'))
      || '';
  }} catch {{ return ''; }}
}})()"#
    )
}

fn function_declaration<'a>(source: &'a str, name: &str) -> &'a str {
    let marker = format!("function {name}(");
    let start = source
        .find(&marker)
        .unwrap_or_else(|| panic!("missing renderer function {name}"));
    let end = source[start..]
        .find("module.exports")
        .map(|offset| start + offset)
        .unwrap_or(source.len());
    source[start..end].trim_end()
}

fn merged_dictionary() -> Map<String, Value> {
    let mut merged = Map::new();
    for source in [
        include_str!("../../../dicts/ui_v2.json"),
        include_str!("../../../dicts/common.json"),
    ] {
        let Ok(Value::Object(entries)) = serde_json::from_str(source) else {
            continue;
        };
        for (key, value) in entries {
            if key.chars().count() <= 2000
                && value
                    .as_str()
                    .map(|text| text.chars().count() <= 2000)
                    .unwrap_or(false)
            {
                merged.insert(key, value);
            }
        }
    }
    merged
}

#[derive(Clone, Debug)]
pub struct CdpTarget {
    pub id: String,
    pub url: String,
    pub websocket_url: String,
}

/// Discover and filter AG pages. `target` mirrors the JS hub (`hub`) or `ide`
/// selection; only loopback page targets on the discovery port are accepted.
pub async fn discover_targets(
    port: u16,
    profile: Option<&std::path::Path>,
    target: &str,
    app_dir: Option<&std::path::Path>,
) -> Result<Vec<CdpTarget>, String> {
    let mut actual_port = port;
    if let Some(profile) = profile {
        if let Ok(contents) = tokio::fs::read_to_string(profile.join("DevToolsActivePort")).await {
            if let Some(found) = contents
                .lines()
                .next()
                .and_then(|line| line.parse::<u16>().ok())
            {
                if found > 0 {
                    actual_port = found;
                }
            }
        }
    }
    let fetch = |port| async move {
        if let Some(app_dir) = app_dir {
            let exe = if target == "ide" {
                "Antigravity IDE.exe"
            } else {
                "Antigravity.exe"
            };
            if !super::process_control::verify_listening_port_owner(
                port,
                &[exe.to_owned()],
                &[app_dir.to_owned()],
            ) {
                return Err("等待 Antigravity 调试端口".to_owned());
            }
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(DISCOVERY_TIMEOUT)
            .build()
            .map_err(|_| "CDP HTTP 客户端初始化失败".to_owned())?;
        let response = client
            .get(format!("http://127.0.0.1:{port}/json/list"))
            .send()
            .await
            .map_err(|_| "CDP 连接超时".to_owned())?
            .error_for_status()
            .map_err(|_| "CDP 不可用".to_owned())?;
        let mut bytes = Vec::new();
        let mut response = response;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "CDP 响应读取失败".to_owned())?
        {
            if bytes.len() + chunk.len() > MAX_HTTP_BYTES {
                return Err("CDP 响应过大".to_owned());
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<Value>(&bytes).map_err(|_| "CDP 页面列表无法解析".to_owned())
    };
    let listing = match fetch(actual_port).await {
        Ok(listing) => listing,
        Err(error) if actual_port != port => {
            actual_port = port;
            fetch(port).await.map_err(|_| error)?
        }
        Err(error) => return Err(error),
    };
    let targets = listing
        .as_array()
        .ok_or_else(|| "无效的 CDP 页面列表".to_owned())?;
    Ok(targets
        .iter()
        .filter_map(|value| {
            if value.get("type")?.as_str()? != "page" {
                return None;
            }
            let candidate = CdpTarget {
                id: value.get("id")?.as_str()?.to_owned(),
                url: value.get("url")?.as_str()?.to_owned(),
                websocket_url: value.get("webSocketDebuggerUrl")?.as_str()?.to_owned(),
            };
            valid_target(&candidate, actual_port, target).then_some(candidate)
        })
        .collect())
}

fn loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

pub fn valid_target(target: &CdpTarget, port: u16, target_kind: &str) -> bool {
    let Ok(page) = Url::parse(&target.url) else {
        return false;
    };
    let Ok(socket) = Url::parse(&target.websocket_url) else {
        return false;
    };
    let local_page = matches!(page.scheme(), "file" | "vscode-file" | "app")
        || (matches!(page.scheme(), "http" | "https")
            && page.host_str().map(loopback_host).unwrap_or(false));
    let ide_page =
        matches!(page.scheme(), "vscode-file" | "file") && page.path().ends_with("/workbench.html");
    local_page
        && socket.scheme() == "ws"
        && socket.host_str().map(loopback_host).unwrap_or(false)
        && socket.port() == Some(port)
        && (target_kind == "ide") == ide_page
}

pub struct CdpHub {
    port: u16,
    app_dir: Option<std::path::PathBuf>,
    profile: Option<std::path::PathBuf>,
    target_kind: String,
    renderer_source: String,
    binding: String,
    sessions: HashMap<String, HubSession>,
}

pub struct HubSession {
    client: CdpClient,
    binding: String,
    page_url: String,
    frame_id: String,
    script_id: Option<String>,
    contexts: HashSet<u64>,
}

/// A bounded, already shape-checked renderer bridge event. Raw payloads and
/// arbitrary page messages are intentionally not exposed.
#[derive(Clone, Debug)]
pub enum BridgeEvent {
    ContextMetrics {
        session_key: String,
        context_id: u64,
        conversation_id: String,
        request_id: String,
    },
    PredictiveSuggest {
        session_key: String,
        context_id: u64,
        conversation_id: String,
        request_id: String,
        known_turn_key: String,
    },
    PredictiveActivity {
        session_key: String,
        context_id: u64,
        conversation_id: String,
    },
    PredictiveInsert {
        session_key: String,
        context_id: u64,
        conversation_id: String,
        text: String,
    },
}

impl CdpHub {
    pub fn new(
        port: u16,
        profile: Option<std::path::PathBuf>,
        target: impl Into<String>,
        renderer_source: impl Into<String>,
    ) -> Self {
        let target = target.into();
        let binding = format!("__easyagReport_{}", uuid::Uuid::new_v4().simple());
        Self {
            port,
            app_dir: None,
            profile,
            target_kind: target,
            renderer_source: renderer_source.into(),
            binding,
            sessions: HashMap::new(),
        }
    }

    pub fn with_renderer(
        port: u16,
        app_dir: std::path::PathBuf,
        profile: Option<std::path::PathBuf>,
        target: impl Into<String>,
        settings: &RendererSettings,
    ) -> Self {
        let target = target.into();
        let binding = format!("__easyagReport_{}", uuid::Uuid::new_v4().simple());
        let renderer_source = renderer_source(&binding, &target, settings);
        Self {
            port,
            app_dir: Some(app_dir),
            profile,
            target_kind: target,
            renderer_source,
            binding,
            sessions: HashMap::new(),
        }
    }

    pub fn binding(&self) -> &str {
        &self.binding
    }

    /// Re-check the originating page immediately before reading a conversation
    /// or inserting text; an event may be queued while the user navigates.
    pub async fn event_is_current(&self, event: &BridgeEvent) -> bool {
        let (session_key, context_id, conversation_id) = match event {
            BridgeEvent::ContextMetrics {
                session_key,
                context_id,
                conversation_id,
                ..
            }
            | BridgeEvent::PredictiveSuggest {
                session_key,
                context_id,
                conversation_id,
                ..
            }
            | BridgeEvent::PredictiveActivity {
                session_key,
                context_id,
                conversation_id,
            }
            | BridgeEvent::PredictiveInsert {
                session_key,
                context_id,
                conversation_id,
                ..
            } => (session_key, *context_id, conversation_id),
        };
        let Some(session) = self.sessions.get(session_key) else {
            return false;
        };
        if !session.contexts.contains(&context_id) {
            return false;
        }
        let read_cid = function_declaration(
            include_str!("../../../features/conversation-context.js"),
            "currentConversationId",
        );
        let page_url = json!(session.page_url);
        let target = json!(self.target_kind);
        let cid = json!(conversation_id);
        let expression = format!("(() => {{ const page = new URL(location.href); const initial = new URL({page_url}); if (page.origin !== initial.origin || page.protocol !== initial.protocol) return false; return ({read_cid})(window, document, {target}) === {cid}; }})()");
        self.evaluate_in_session(session_key, context_id, &expression)
            .await
            .ok()
            .is_some_and(|response| {
                response.pointer("/result/value").and_then(Value::as_bool) == Some(true)
            })
    }

    /// Build a guarded renderer callback for an asynchronous metrics or
    /// predictive result. Navigation within the same origin is allowed, but a
    /// different origin/protocol or active conversation fails closed.
    pub fn guarded_receive_expression(
        &self,
        session_key: &str,
        widget: &str,
        request_id: &str,
        conversation_id: &str,
        payload: &Value,
    ) -> String {
        let Some(session) = self.sessions.get(session_key) else {
            return "(() => false)()".to_owned();
        };
        let receiver = match widget {
            "context" | "__easyagContext" => "window.__easyagContext?.receive?.",
            "predictive" | "__easyagPredictive" => "window.__easyagPredictive?.receive?.",
            _ => return "(() => false)()".to_owned(),
        };
        let read_cid = function_declaration(
            include_str!("../../../features/conversation-context.js"),
            "currentConversationId",
        );
        let page_url = serde_json::to_string(&session.page_url).unwrap_or_else(|_| "\"\"".into());
        let target = serde_json::to_string(&self.target_kind).unwrap_or_else(|_| "\"hub\"".into());
        let request_id = serde_json::to_string(request_id).unwrap_or_else(|_| "\"\"".into());
        let conversation_id =
            serde_json::to_string(conversation_id).unwrap_or_else(|_| "\"\"".into());
        let payload = serde_json::to_string(payload).unwrap_or_else(|_| "null".into());
        format!(
            "(() => {{ try {{ const page = new URL(location.href); const initial = new URL({page_url}); if (page.origin !== initial.origin || page.protocol !== initial.protocol) return false; const readCid = {read_cid}; if (readCid(window, document, {target}) !== {conversation_id}) return false; return !!({receiver}({request_id}, {payload})); }} catch {{ return false; }} }})()"
        )
    }

    pub fn sessions(&self) -> &HashMap<String, HubSession> {
        &self.sessions
    }

    /// One reconnect tick. The caller owns the 2-second scheduling loop so a
    /// stopped hub never leaves a background task behind.
    pub async fn refresh(&mut self) -> Result<Vec<BridgeEvent>, String> {
        let targets = discover_targets(
            self.port,
            self.profile.as_deref(),
            &self.target_kind,
            self.app_dir.as_deref(),
        )
        .await?;
        let active: HashSet<_> = targets
            .iter()
            .map(|target| target.websocket_url.clone())
            .collect();
        let stale: Vec<_> = self
            .sessions
            .iter()
            .filter(|(url, session)| !active.contains(*url) || !session.client.is_connected())
            .map(|(url, _)| url.clone())
            .collect();
        for url in stale {
            if let Some(session) = self.sessions.remove(&url) {
                session.detach(&self.binding).await;
            }
        }
        let mut events = Vec::new();
        for target in targets {
            if self.sessions.contains_key(&target.websocket_url) {
                continue;
            }
            match self.attach(&target).await {
                Ok(session) => {
                    self.sessions.insert(target.websocket_url, session);
                }
                Err(error) => warn!(error = %error, "CDP page attach failed"),
            }
        }
        for (session_key, session) in self.sessions.iter_mut() {
            events.extend(session.drain_events(session_key));
        }
        Ok(events)
    }

    async fn attach(&self, target: &CdpTarget) -> Result<HubSession, String> {
        let client = CdpClient::connect(&target.websocket_url).await?;
        let mut session = HubSession {
            client,
            binding: self.binding.clone(),
            page_url: target.url.clone(),
            frame_id: String::new(),
            script_id: None,
            contexts: HashSet::new(),
        };
        if let Err(error) = session
            .initialize(&self.renderer_source, &self.binding)
            .await
        {
            session.detach(&self.binding).await;
            return Err(error);
        }
        Ok(session)
    }

    /// Drain already validated binding events without doing network I/O.
    pub fn poll_bridge_events(&mut self) -> Vec<BridgeEvent> {
        let mut events = Vec::new();
        for (session_key, session) in self.sessions.iter_mut() {
            events.extend(session.drain_events(session_key));
        }
        events
    }

    /// Evaluate in the exact renderer context that produced a BridgeEvent.
    pub async fn evaluate_in_session(
        &self,
        session_key: &str,
        context_id: u64,
        expression: &str,
    ) -> Result<Value, String> {
        let session = self
            .sessions
            .get(session_key)
            .ok_or_else(|| "CDP 会话已断开".to_owned())?;
        session
            .client
            .call(
                "Runtime.evaluate",
                json!({
                    "contextId": context_id,
                    "expression": expression,
                    "returnByValue": true,
                }),
            )
            .await
    }

    /// Insert text only after the originating session has been verified.
    pub async fn insert_text_in_session(
        &self,
        session_key: &str,
        context_id: u64,
        text: &str,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get(session_key)
            .ok_or_else(|| "CDP 会话已断开".to_owned())?;
        // Input.insertText targets the focused element and has no contextId
        // parameter; the context id identifies the event's source to AppState.
        let _ = context_id;
        session
            .client
            .call("Input.insertText", json!({ "text": text }))
            .await?;
        Ok(())
    }

    pub async fn refresh_injection(&mut self) -> Result<(), String> {
        let mut last_error = None;
        for session in self.sessions.values_mut() {
            if let Err(error) = session.inject(&self.renderer_source, &self.binding).await {
                session.client.close();
                last_error = Some(error);
            }
        }
        last_error.map_or(Ok(()), Err)
    }

    /// Read the active conversation id and CSRF from each live renderer. CSRF is
    /// returned in memory for the language service and is never logged.
    pub async fn sample_context(&self) -> (HashSet<String>, Option<String>) {
        let mut ids = HashSet::new();
        let mut csrf = None;
        for session in self.sessions.values() {
            if !session.client.is_connected() {
                continue;
            }
            let read_cid = function_declaration(
                include_str!("../../../features/conversation-context.js"),
                "currentConversationId",
            );
            let target_json =
                serde_json::to_string(&self.target_kind).unwrap_or_else(|_| "\"hub\"".into());
            let expression = format!("(() => {{ const readCid = {read_cid}; return {{ cid: readCid(window, document, {target_json}), csrf: (window.__APP_CONFIG__ && window.__APP_CONFIG__.csrfToken) || (window.localStorage && window.localStorage.getItem('agy_session_csrf_token')) || '' }}; }})()");
            let Ok(value) = session.client.evaluate_value(expression).await else {
                continue;
            };
            if let Some(token) = value
                .get("csrf")
                .and_then(Value::as_str)
                .and_then(super::language_service::session_csrf_token)
            {
                csrf = Some(token.to_owned());
            }
            if let Some(cid) = value.get("cid").and_then(Value::as_str) {
                ids.insert(cid.to_ascii_lowercase());
            }
        }
        (ids, csrf)
    }

    pub async fn close(&mut self) {
        for (_, session) in self.sessions.drain() {
            session.detach(&self.binding).await;
        }
    }
}

impl HubSession {
    pub fn client(&self) -> &CdpClient {
        &self.client
    }

    async fn initialize(&mut self, source: &str, binding: &str) -> Result<(), String> {
        let tree = self.client.call("Page.getFrameTree", json!({})).await?;
        self.frame_id = tree
            .pointer("/frameTree/frame/id")
            .and_then(Value::as_str)
            .ok_or_else(|| "未找到 AG 主页面".to_owned())?
            .to_owned();
        self.client.call("Runtime.enable", json!({})).await?;
        self.client.call("Page.enable", json!({})).await?;
        self.client
            .call("Runtime.addBinding", json!({ "name": binding }))
            .await?;
        self.inject(source, binding).await
    }

    async fn inject(&mut self, source: &str, binding: &str) -> Result<(), String> {
        if !self.client.is_connected() {
            return Err("CDP 已断开".to_owned());
        }
        let generation = self.client.generation();
        if let Some(identifier) = &self.script_id {
            let _ = self
                .client
                .call(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    json!({ "identifier": identifier }),
                )
                .await;
        }
        let added = self
            .client
            .call(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({ "source": source }),
            )
            .await?;
        let identifier = added
            .get("identifier")
            .and_then(Value::as_str)
            .ok_or_else(|| "AG 页面脚本注册失败".to_owned())?;
        self.script_id = Some(identifier.to_owned());
        let params = match self.default_context() {
            0 => json!({ "expression": source, "returnByValue": true }),
            context_id => {
                json!({ "expression": source, "returnByValue": true, "contextId": context_id })
            }
        };
        let result = self.client.call("Runtime.evaluate", params).await?;
        if result.get("exceptionDetails").is_some() {
            return Err("AG 页面组件初始化失败".to_owned());
        }
        if !self.client.is_connected() || self.client.generation() != generation {
            return Err("CDP 已断开".to_owned());
        }
        // The binding name is included only in this internal command. Renderer
        // source itself captures the name through the closure supplied by JS.
        let _ = binding;
        Ok(())
    }

    fn default_context(&self) -> u64 {
        self.contexts.iter().copied().min().unwrap_or(0)
    }

    fn drain_events(&mut self, session_key: &str) -> Vec<BridgeEvent> {
        let mut events = Vec::new();
        loop {
            let message = match self.client.inner.event_receiver.try_lock() {
                Ok(mut receiver) => match receiver.try_recv() {
                    Ok(message) => message,
                    Err(
                        broadcast::error::TryRecvError::Empty
                        | broadcast::error::TryRecvError::Closed,
                    ) => break,
                    Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                },
                Err(_) => break,
            };
            let Value::Object(message) = message else {
                continue;
            };
            let method = message.get("method").and_then(Value::as_str).unwrap_or("");
            let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
            match method {
                "Runtime.executionContextCreated" => {
                    let default = params
                        .pointer("/context/auxData/isDefault")
                        .and_then(Value::as_bool)
                        == Some(true);
                    let frame = params
                        .pointer("/context/auxData/frameId")
                        .and_then(Value::as_str)
                        == Some(self.frame_id.as_str());
                    if default && frame {
                        if let Some(id) = params.pointer("/context/id").and_then(Value::as_u64) {
                            self.contexts.insert(id);
                        }
                    }
                }
                "Runtime.executionContextsCleared" => self.contexts.clear(),
                "Runtime.executionContextDestroyed" => {
                    if let Some(id) = params.get("executionContextId").and_then(Value::as_u64) {
                        self.contexts.remove(&id);
                    }
                }
                "Runtime.bindingCalled" => {
                    if params.get("name").and_then(Value::as_str) != Some(self.binding_name()) {
                        continue;
                    }
                    let Some(context) = params.get("executionContextId").and_then(Value::as_u64)
                    else {
                        continue;
                    };
                    if !self.contexts.contains(&context) {
                        continue;
                    }
                    let Some(payload) = params.get("payload").and_then(Value::as_str) else {
                        continue;
                    };
                    if payload.len() >= 20000 {
                        continue;
                    }
                    if let Some(event) = parse_bridge_event(payload, session_key, context) {
                        events.push(event);
                    }
                }
                _ => {}
            }
        }
        events
    }

    fn binding_name(&self) -> &str {
        &self.binding
    }

    async fn detach(mut self, binding: &str) {
        let _ = self.client.evaluate(DISPOSE_SOURCE).await;
        if let Some(identifier) = self.script_id.take() {
            let _ = self
                .client
                .call(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    json!({ "identifier": identifier }),
                )
                .await;
        }
        let _ = self
            .client
            .call("Runtime.removeBinding", json!({ "name": binding }))
            .await;
        self.client.close();
    }
}

fn parse_bridge_event(payload: &str, session_key: &str, context_id: u64) -> Option<BridgeEvent> {
    let value: Value = serde_json::from_str(payload).ok()?;
    let cid = value.get("conversationId")?.as_str()?.to_ascii_lowercase();
    if !super::language_service::is_guid(&cid) {
        return None;
    }
    let request_id = || {
        let id = value.get("requestId")?.as_str()?;
        (!id.is_empty() && id.len() <= 10 && id.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| id.to_owned())
    };
    match value.get("type")?.as_str()? {
        "context-metrics" => Some(BridgeEvent::ContextMetrics {
            session_key: session_key.to_owned(),
            context_id,
            conversation_id: cid,
            request_id: request_id()?,
        }),
        "predictive-suggest" => {
            let known_turn_key = value
                .get("knownTurnKey")
                .and_then(Value::as_str)
                .map(|key| key.chars().take(160).collect())
                .unwrap_or_default();
            Some(BridgeEvent::PredictiveSuggest {
                session_key: session_key.to_owned(),
                context_id,
                conversation_id: cid,
                request_id: request_id()?,
                known_turn_key,
            })
        }
        "predictive-activity" => Some(BridgeEvent::PredictiveActivity {
            session_key: session_key.to_owned(),
            context_id,
            conversation_id: cid,
        }),
        "predictive-insert" => {
            let text = value.get("text")?.as_str()?;
            (!text.is_empty() && text.encode_utf16().count() <= 200).then(|| {
                BridgeEvent::PredictiveInsert {
                    session_key: session_key.to_owned(),
                    context_id,
                    conversation_id: cid,
                    text: text.to_owned(),
                }
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::accept_async;

    #[tokio::test]
    async fn stale_active_port_falls_back_to_configured_port_and_skips_non_pages() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let profile = tempfile::tempdir().unwrap();
        let stale = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            profile.path().join("DevToolsActivePort"),
            stale.local_addr().unwrap().port().to_string(),
        )
        .unwrap();
        drop(stale);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.read(&mut [0; 1024]).await.unwrap();
            let target = |kind: &str| json!({"type":kind, "id":kind,"url":"file:///index.html","webSocketDebuggerUrl": format!("ws://127.0.0.1:{port}/devtools/page/{kind}")});
            let body = json!([target("worker"), target("page")]).to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let pages = discover_targets(port, Some(profile.path()), "hub", None)
            .await
            .unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].id, "page");
        server.await.unwrap();
    }

    #[test]
    fn filters_non_loopback_and_wrong_target_kind() {
        let target = CdpTarget {
            id: "1".into(),
            url: "file:///workbench.html".into(),
            websocket_url: "ws://127.0.0.1:9333/devtools/page/1".into(),
        };
        assert!(valid_target(&target, 9333, "ide"));
        assert!(!valid_target(&target, 9333, "hub"));
        assert!(!valid_target(&target, 9334, "ide"));
        let remote = CdpTarget {
            websocket_url: "ws://example.com:9333/x".into(),
            ..target
        };
        assert!(!valid_target(&remote, 9333, "ide"));
    }

    #[test]
    fn renderer_reuses_existing_feature_functions_and_generation_semantics() {
        let source = renderer_source("__binding_test", "hub", &RendererSettings::default());
        for name in [
            "installI18n",
            "installContextWidget",
            "installPredictiveWidget",
            "currentConversationId",
        ] {
            assert!(
                source.contains(&format!("function {name}(")),
                "missing {name}"
            );
        }
        assert!(source.contains("window.__easyagMountGeneration = generation"));
        assert!(source.contains("window.__APP_CONFIG__"));
        assert!(!source.contains("require("));
        assert!(!source.contains("module.exports"));
        assert!(source.contains("function currentConversationId"));
        let ide = renderer_source("__binding_test", "ide", &RendererSettings::default());
        assert!(ide.contains("window.__easyagI18n?.dispose();"));
        assert!(!ide.contains("function installI18n("));
        assert!(ide.contains("function currentConversationId"));
    }

    #[tokio::test]
    async fn binding_events_can_be_subscribed_without_polling_network() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            while let Some(Ok(message)) = socket.next().await {
                if let Message::Text(text) = message {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    socket
                        .send(Message::Text(
                            json!({"id": request["id"], "result": {}})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                    socket.send(Message::Text(json!({"method": "Runtime.bindingCalled", "params": {"name": "bridge", "executionContextId": 1, "payload": "{\"type\":\"predictive-activity\"}"}}).to_string().into())).await.unwrap();
                    while socket.next().await.is_some() {}
                    break;
                }
            }
        });
        let client = CdpClient::connect(endpoint).await.unwrap();
        let mut events = client.subscribe_events();
        client
            .call("Runtime.addBinding", json!({"name": "bridge"}))
            .await
            .unwrap();
        let event = timeout(Duration::from_secs(1), async {
            loop {
                if let Ok(event) = events.recv().await {
                    if event["method"] == "Runtime.bindingCalled" {
                        break event;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(event["params"]["name"], "bridge");
        client.close();
        task.abort();
    }

    async fn mock_server() -> (String, mpsc::Receiver<String>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let (seen_tx, seen_rx) = mpsc::channel(8);
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let first = socket.next().await.unwrap().unwrap();
            let first_text = first.to_text().unwrap().to_owned();
            let second = socket.next().await.unwrap().unwrap();
            let second_text = second.to_text().unwrap().to_owned();
            seen_tx.send(first_text.clone()).await.unwrap();
            seen_tx.send(second_text.clone()).await.unwrap();
            let first: Value = serde_json::from_str(&first_text).unwrap();
            let second: Value = serde_json::from_str(&second_text).unwrap();
            // Respond in reverse order to prove id-based association.
            for request in [second, first] {
                let id = request["id"].as_u64().unwrap();
                let method = request["method"].as_str().unwrap();
                let result = if method == "Runtime.evaluate" {
                    json!({"result": {"type": "string", "value": method}})
                } else {
                    json!({"value": id})
                };
                socket
                    .send(Message::Text(
                        json!({"id": id, "result": result}).to_string().into(),
                    ))
                    .await
                    .unwrap();
            }
            while socket.next().await.is_some() {}
        });
        (endpoint, seen_rx, task)
    }

    #[test]
    fn bridge_events_preserve_session_and_execution_context() {
        let key = "ws://127.0.0.1:9333/devtools/page/source";
        let cases = [
            (
                r#"{"type":"context-metrics","conversationId":"01234567-89ab-cdef-0123-456789abcdef","requestId":"1"}"#,
                0,
            ),
            (
                r#"{"type":"predictive-suggest","conversationId":"01234567-89ab-cdef-0123-456789abcdef","requestId":"2","knownTurnKey":"turn-2"}"#,
                1,
            ),
            (
                r#"{"type":"predictive-activity","conversationId":"01234567-89ab-cdef-0123-456789abcdef"}"#,
                2,
            ),
            (
                r#"{"type":"predictive-insert","conversationId":"01234567-89ab-cdef-0123-456789abcdef","text":"hello"}"#,
                3,
            ),
        ];
        for (payload, expected_kind) in cases {
            let event = parse_bridge_event(payload, key, 42).unwrap();
            match event {
                BridgeEvent::ContextMetrics {
                    session_key,
                    context_id,
                    ..
                } => {
                    assert_eq!(expected_kind, 0);
                    assert_eq!(session_key, key);
                    assert_eq!(context_id, 42);
                }
                BridgeEvent::PredictiveSuggest {
                    session_key,
                    context_id,
                    known_turn_key,
                    ..
                } => {
                    assert_eq!(expected_kind, 1);
                    assert_eq!(session_key, key);
                    assert_eq!(context_id, 42);
                    assert_eq!(known_turn_key, "turn-2");
                }
                BridgeEvent::PredictiveActivity {
                    session_key,
                    context_id,
                    ..
                } => {
                    assert_eq!(expected_kind, 2);
                    assert_eq!(session_key, key);
                    assert_eq!(context_id, 42);
                }
                BridgeEvent::PredictiveInsert {
                    session_key,
                    context_id,
                    ..
                } => {
                    assert_eq!(expected_kind, 3);
                    assert_eq!(session_key, key);
                    assert_eq!(context_id, 42);
                }
            }
        }
        for known_turn_key in [None, Some("轮".repeat(200))] {
            let mut payload = json!({
                "type": "predictive-suggest",
                "conversationId": "01234567-89ab-cdef-0123-456789abcdef",
                "requestId": "3"
            });
            if let Some(key) = &known_turn_key {
                payload["knownTurnKey"] = json!(key);
            }
            let event = parse_bridge_event(&payload.to_string(), key, 42).unwrap();
            let BridgeEvent::PredictiveSuggest {
                known_turn_key: parsed,
                ..
            } = event
            else {
                panic!("expected predictive suggestion");
            };
            if let Some(key) = known_turn_key {
                assert_eq!(parsed.chars().count(), 160);
                assert_eq!(parsed, key.chars().take(160).collect::<String>());
            } else {
                assert!(parsed.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn session_scoped_commands_use_the_originating_client_and_context() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let (seen_tx, mut seen) = mpsc::channel(8);
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let request: Value = serde_json::from_str(&text).unwrap();
                seen_tx.send(text.to_string()).await.unwrap();
                socket
                    .send(Message::Text(
                        json!({"id": request["id"], "result": {}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            }
        });
        let client = CdpClient::connect(endpoint).await.unwrap();
        let key = "ws://127.0.0.1:9333/devtools/page/source";
        let session = HubSession {
            client: client.clone(),
            binding: "bridge".into(),
            page_url: "https://antigravity.example/c/initial".into(),
            frame_id: "frame".into(),
            script_id: None,
            contexts: HashSet::from([42]),
        };
        let hub = CdpHub {
            port: 9333,
            app_dir: None,
            profile: None,
            target_kind: "hub".into(),
            renderer_source: String::new(),
            binding: "bridge".into(),
            sessions: HashMap::from([(key.to_owned(), session)]),
        };
        let event = BridgeEvent::PredictiveInsert {
            session_key: key.into(),
            context_id: 41,
            conversation_id: "01234567-89ab-cdef-0123-456789abcdef".into(),
            text: "x".into(),
        };
        assert!(!hub.event_is_current(&event).await);
        assert!(hub.evaluate_in_session("missing", 42, "1").await.is_err());
        assert!(hub
            .insert_text_in_session("missing", 42, "x")
            .await
            .is_err());
        hub.evaluate_in_session(key, 42, "document.title")
            .await
            .unwrap();
        hub.insert_text_in_session(key, 42, "hello").await.unwrap();
        let evaluate: Value = serde_json::from_str(&seen.recv().await.unwrap()).unwrap();
        assert_eq!(evaluate["method"], "Runtime.evaluate");
        assert_eq!(evaluate["params"]["contextId"], 42);
        assert_eq!(evaluate["params"]["expression"], "document.title");
        assert_eq!(evaluate["params"]["returnByValue"], true);
        let insert: Value = serde_json::from_str(&seen.recv().await.unwrap()).unwrap();
        assert_eq!(insert["method"], "Input.insertText");
        assert_eq!(insert["params"]["text"], "hello");
        let cid = "01234567-89ab-cdef-0123-456789abcdef";
        let context =
            hub.guarded_receive_expression(key, "context", "7", cid, &json!({"used": 123}));
        assert!(context.contains("page.origin !== initial.origin"));
        assert!(context.contains("function currentConversationId("));
        assert!(context.contains("window.__easyagContext?.receive?."));
        assert!(context.contains("\"used\":123"));
        let predictive =
            hub.guarded_receive_expression(key, "predictive", "8", cid, &json!({"state": "ready"}));
        assert!(predictive.contains("window.__easyagPredictive?.receive?."));
        assert_eq!(
            hub.guarded_receive_expression("missing", "context", "7", cid, &json!({})),
            "(() => false)()"
        );
        assert_eq!(
            hub.guarded_receive_expression(key, "unknown", "7", cid, &json!({})),
            "(() => false)()"
        );
        client.close();
        task.abort();
    }

    #[tokio::test]
    async fn correlates_out_of_order_ids_and_evaluate_returns_remote_object_value() {
        let (endpoint, _seen, task) = mock_server().await;
        let client = CdpClient::connect(endpoint).await.unwrap();
        let (one, two) = tokio::join!(client.call("One", json!({})), client.evaluate("1 + 1"));
        assert!(one.unwrap()["value"].is_u64());
        assert_eq!(two.unwrap()["result"]["value"], "Runtime.evaluate");
        client.close();
        task.abort();
    }

    #[tokio::test]
    async fn close_rejects_pending_commands_and_invalidates_generation() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            while socket.next().await.is_some() {}
        });
        let client = CdpClient::connect(endpoint).await.unwrap();
        let pending = client.call("Hang", json!({}));
        tokio::task::yield_now().await;
        client.close();
        assert_eq!(pending.await.unwrap_err(), "CDP 已断开");
        assert!(!client.is_connected());
        assert!(client.call("AfterClose", json!({})).await.is_err());
        task.abort();
    }

    #[tokio::test]
    async fn times_out_and_protocol_errors_are_reported() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let first = socket.next().await.unwrap().unwrap();
            let first: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
            assert_eq!(first["method"], "NeverReplied");
            let request = socket.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
            socket.send(Message::Text(json!({"id": request["id"], "error": {"code": -32601, "message": "mock method missing"}}).to_string().into())).await.unwrap();
            while socket.next().await.is_some() {}
        });
        let client = CdpClient::connect(endpoint).await.unwrap();
        let error = client
            .call_with_timeout("NeverReplied", json!({}), Duration::from_millis(30))
            .await
            .unwrap_err();
        assert!(error.contains("超时"));
        let error = client.call("Missing", json!({})).await.unwrap_err();
        assert_eq!(error, "mock method missing");
        client.close();
        task.abort();
    }
}
