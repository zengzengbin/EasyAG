use crate::backend::accounts::Accounts;
use crate::backend::cdp::{BridgeEvent, CdpHub, RendererSettings};
use crate::backend::common::{ok, AppResult};
use crate::backend::config::SettingsStore;
use crate::backend::credential::{CredentialProvider, WindowsCredentialProvider};
use crate::backend::events::{EventLog, EventSink, LogEntry};
use crate::backend::language_service::{LanguageService, MetadataWindow, StepWindow};
use crate::backend::session::{LaunchOptions, Phase, Session};
use crate::backend::storage;
use crate::backend::usage::{SkillUsage, TokenUsage};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

struct TauriEventSink {
    app: AppHandle,
    log: Arc<EventLog>,
}

impl EventSink for TauriEventSink {
    fn log(&self, scope: &str, message: &str, tag: &str) {
        self.log.log(scope, message, tag);
        let _ = self.app.emit(
            "backend:event",
            json!({
                "category": scope,
                "message": message,
                "cls": tag,
                "at": chrono::Utc::now().to_rfc3339()
            }),
        );
    }
}

struct RuntimeConversationService {
    service: Arc<LanguageService>,
    runtime: tokio::runtime::Handle,
}

impl crate::backend::features::ConversationService for RuntimeConversationService {
    fn list_conversations(&mut self, request: Value) -> Result<Value, String> {
        let page_size = request
            .get("pageSize")
            .and_then(Value::as_u64)
            .unwrap_or(100)
            .min(u32::MAX as u64) as u32;
        let page_token = request
            .get("pageToken")
            .and_then(Value::as_str)
            .unwrap_or("");
        let include_archived = request
            .get("includeArchived")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let parent = request.get("parentConversationId").and_then(Value::as_str);
        self.runtime.block_on(self.service.list_conversations(
            page_size,
            page_token,
            include_archived,
            parent,
        ))
    }

    fn delete_conversation(&mut self, conversation_id: &str) -> Result<Value, String> {
        self.runtime
            .block_on(self.service.delete_conversation(conversation_id))
    }
}

static DICTIONARY_ENTRIES: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

pub struct AppState {
    data_dir: PathBuf,
    settings: SettingsStore,
    accounts: Accounts,
    token_usage: TokenUsage,
    skill_usage: SkillUsage,
    session: Session,
    events: Arc<EventLog>,
    sink: Arc<TauriEventSink>,
    quota: tokio::sync::Mutex<crate::backend::network::QuotaClient>,
    predictive_secret: Mutex<Value>,
    cdp: tokio::sync::Mutex<Option<CdpHub>>,
    language: tokio::sync::Mutex<Option<Arc<LanguageService>>>,
    metadata_windows: tokio::sync::Mutex<std::collections::HashMap<String, MetadataWindow>>,
    step_windows: tokio::sync::Mutex<std::collections::HashMap<String, StepWindow>>,
    predictive_states: Mutex<std::collections::HashMap<String, (std::time::Instant, bool)>>,
    predictive_cache: Mutex<std::collections::HashMap<String, Option<String>>>,
    predictive_sessions: Mutex<std::collections::HashMap<String, Value>>,
    cdp_generation: std::sync::atomic::AtomicU64,
    cdp_status: Mutex<Value>,
    auto_archive_status: Mutex<Value>,
    auto_archive_checked: std::sync::atomic::AtomicBool,
    test_mode: bool,
}

impl AppState {
    pub fn new(data_dir: PathBuf, app: AppHandle) -> AppResult<Self> {
        let events = Arc::new(EventLog::new());
        let sink = Arc::new(TauriEventSink {
            app,
            log: events.clone(),
        });
        let settings = SettingsStore::new(data_dir.join("settings.json"));
        let credential: Arc<dyn CredentialProvider> = Arc::new(WindowsCredentialProvider);
        let accounts = Accounts::new(&data_dir, credential.clone(), sink.clone());
        let home = dirs::home_dir().ok_or("无法确定用户目录")?;
        let test_mode = std::env::var("EASYAG_TEST_MODE").as_deref() == Ok("1");
        let brain_dir = if test_mode {
            data_dir.join("mock-brain")
        } else {
            home.join(".gemini/antigravity/brain")
        };
        let skills_dir = if test_mode {
            data_dir.join("mock-skills")
        } else {
            home.join(".gemini/config/skills")
        };
        let token_usage = TokenUsage::new(data_dir.clone(), brain_dir.clone(), None);
        let skill_usage = SkillUsage::new(data_dir.clone(), brain_dir, skills_dir, None);
        let predictive_secret = storage::read_json_value_or(
            &data_dir.join("predictive-secret.json"),
            json!({"apiKey":""}),
        );
        let quota = crate::backend::network::QuotaClient::new(data_dir.clone());
        Ok(Self {
            data_dir,
            settings,
            accounts,
            token_usage,
            skill_usage,
            session: Session::new(),
            events,
            sink,
            quota: tokio::sync::Mutex::new(quota),
            predictive_secret: Mutex::new(predictive_secret),
            cdp: tokio::sync::Mutex::new(None),
            language: tokio::sync::Mutex::new(None),
            metadata_windows: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            step_windows: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            predictive_states: Mutex::new(std::collections::HashMap::new()),
            predictive_cache: Mutex::new(std::collections::HashMap::new()),
            predictive_sessions: Mutex::new(std::collections::HashMap::new()),
            cdp_generation: std::sync::atomic::AtomicU64::new(0),
            cdp_status: Mutex::new(json!({"cdpSockets":0,"cdpTargets":0,"cdpError":null})),
            auto_archive_status: Mutex::new(
                json!({"autoArchiveLastAt":null,"autoArchiveLastCount":0}),
            ),
            auto_archive_checked: std::sync::atomic::AtomicBool::new(false),
            test_mode,
        })
    }

    pub fn log(&self, scope: &str, message: &str, tag: &str) {
        self.sink.log(scope, message, tag);
    }

    pub fn log_entries(&self, limit: usize) -> Vec<LogEntry> {
        self.events.snapshot(limit)
    }

    fn dictionary_entries(&self) -> usize {
        *DICTIONARY_ENTRIES.get_or_init(|| {
            let first: Value = serde_json::from_str(include_str!("../../../dicts/ui_v2.json"))
                .unwrap_or(Value::Null);
            let second: Value = serde_json::from_str(include_str!("../../../dicts/common.json"))
                .unwrap_or(Value::Null);
            let mut keys = std::collections::HashSet::new();
            for value in [first, second] {
                if let Some(map) = value.as_object() {
                    keys.extend(map.keys().cloned());
                }
            }
            keys.len()
        })
    }

    fn targets(&self, settings: &Value) -> Value {
        crate::backend::discovery::discover_installations(
            settings.get("customHubPath").and_then(Value::as_str),
            settings.get("customIdePath").and_then(Value::as_str),
        )
    }

    fn resolve_target(&self, settings: &Value) -> Value {
        if let Some(target) = self.session.active_target() {
            return target;
        }
        let targets = self.targets(settings);
        let requested = settings
            .get("targetApp")
            .and_then(Value::as_str)
            .unwrap_or("auto");
        let chosen = match requested {
            "ide" => "ide",
            "hub" => "hub",
            _ if targets
                .pointer("/hub/exists")
                .and_then(Value::as_bool)
                .unwrap_or(false) =>
            {
                "hub"
            }
            _ => "ide",
        };
        targets
            .get(chosen)
            .cloned()
            .unwrap_or_else(|| json!({"id":chosen,"name":"Antigravity","exists":false,"appExe":""}))
    }

    pub fn status(&self) -> Value {
        let settings = self.settings.get();
        let targets = self.targets(&settings);
        let target = self.resolve_target(&settings);
        let mut status = self.session.snapshot();
        if let Some(map) = status.as_object_mut() {
            for (key, value) in settings.as_object().into_iter().flatten() {
                map.insert(key.clone(), value.clone());
            }
            let secret = self
                .predictive_secret
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let key = secret
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            map.insert("version".into(), json!(env!("CARGO_PKG_VERSION")));
            map.insert("edition".into(), json!("rust"));
            map.insert("dictEntries".into(), json!(self.dictionary_entries()));
            // The selected installation also drives the idle launch button.
            map.insert("activeTarget".into(), target["id"].clone());
            map.insert("targetName".into(), target["name"].clone());
            map.insert("targets".into(), targets.clone());
            map.insert(
                "capabilities".into(),
                target
                    .get("capabilities")
                    .cloned()
                    .unwrap_or_else(|| json!({"cdp":true})),
            );
            map.insert(
                "bothInstalled".into(),
                json!(
                    targets
                        .pointer("/hub/exists")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        && targets
                            .pointer("/ide/exists")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                ),
            );
            map.insert("predictiveKeyConfigured".into(), json!(!key.is_empty()));
            let masked = {
                let chars: Vec<char> = key.chars().collect();
                if chars.len() > 8 {
                    format!(
                        "{}••••{}",
                        chars[..4].iter().collect::<String>(),
                        chars[chars.len() - 4..].iter().collect::<String>()
                    )
                } else if chars.is_empty() {
                    String::new()
                } else {
                    "••••".into()
                }
            };
            map.insert("predictiveKeyMasked".into(), json!(masked));
            drop(secret);
            if let Some(cdp) = self
                .cdp_status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_object()
            {
                for (key, value) in cdp {
                    map.insert(key.clone(), value.clone());
                }
            }
            if let Some(auto) = self
                .auto_archive_status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_object()
            {
                for (key, value) in auto {
                    map.insert(key.clone(), value.clone());
                }
            }
        }
        status
    }

    pub fn configure(&self, input: Value) -> AppResult<Value> {
        let previous = self.settings.get();
        crate::backend::config::assert_launch_mutable(
            &input,
            &previous,
            self.session.phase().as_str(),
        )?;
        let next = self.settings.update(input)?;
        if matches!(self.session.phase(), Phase::Running | Phase::Launching) {
            let app = self.sink.app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = app.state::<AppState>().restart_cdp().await;
            });
        }
        self.log("SYSTEM", "设置已更新", "tag-proxy");
        self.publish_status();
        Ok(next)
    }

    fn publish_status(&self) {
        let _ = self.sink.app.emit("backend:event", self.status());
    }

    fn cleanup_logs_if_idle(&self) {
        if self.test_mode
            || !self
                .settings
                .get()
                .get("enableLogCleanup")
                .and_then(Value::as_bool)
                .unwrap_or(true)
        {
            return;
        }
        if crate::backend::discovery::is_process_running(&[
            "Antigravity.exe".to_string(),
            "Antigravity IDE.exe".to_string(),
        ])
        .unwrap_or(true)
        {
            return;
        }
        if let Some(appdata) = std::env::var_os("APPDATA").map(std::path::PathBuf::from) {
            let result =
                crate::backend::features::LogCleaner::run(&appdata.join("Antigravity/logs"), false);
            if result.get("removed").and_then(Value::as_u64).unwrap_or(0) > 0 {
                self.log("SYSTEM", "已清理超限 AG 日志", "tag-proxy");
            }
        }
    }

    fn renderer_settings(settings: &Value) -> RendererSettings {
        RendererSettings {
            enable_i18n: settings
                .get("enableI18n")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            enable_context_monitor: settings
                .get("enableContextMonitor")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            enable_predictive_input: settings
                .get("enablePredictiveInput")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }

    pub async fn start_cdp(&self) {
        self.stop_cdp().await;
        let settings = self.settings.get();
        let target = self.resolve_target(&settings);
        let target_kind = target
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("hub")
            .to_string();
        let profile = target
            .get("profile")
            .and_then(Value::as_str)
            .map(std::path::PathBuf::from);
        let hub = CdpHub::with_renderer(
            9333,
            PathBuf::from(target.get("appDir").and_then(Value::as_str).unwrap_or("")),
            profile,
            target_kind,
            &Self::renderer_settings(&settings),
        );
        *self.cdp.lock().await = Some(hub);
        let generation = self
            .cdp_generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let app = self.sink.app.clone();
        tauri::async_runtime::spawn(async move { Self::cdp_loop(app, generation).await });
        self.log("SYSTEM", "增强功能正在连接 Antigravity", "tag-proxy");
    }

    pub async fn stop_cdp(&self) {
        self.cdp_generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(mut hub) = self.cdp.lock().await.take() {
            hub.close().await;
        }
        if let Some(service) = self.language.lock().await.take() {
            service.reset();
        }
        self.metadata_windows.lock().await.clear();
        self.step_windows.lock().await.clear();
        self.predictive_states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.predictive_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.predictive_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.auto_archive_checked
            .store(false, std::sync::atomic::Ordering::SeqCst);
        *self.cdp_status.lock().unwrap_or_else(|e| e.into_inner()) =
            json!({"cdpSockets":0,"cdpTargets":0,"cdpError":null});
    }

    pub async fn restart_cdp(&self) {
        if matches!(self.session.phase(), Phase::Running | Phase::Launching) {
            self.start_cdp().await;
        }
    }

    async fn cdp_loop(app: AppHandle, generation: u64) {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let state = app.state::<AppState>();
            if state
                .cdp_generation
                .load(std::sync::atomic::Ordering::SeqCst)
                != generation
                || !matches!(state.session.phase(), Phase::Running | Phase::Launching)
            {
                break;
            }
            let refreshed = {
                let mut hub = state.cdp.lock().await;
                match hub.as_mut() {
                    Some(hub) => hub.refresh().await,
                    None => break,
                }
            };
            let events = match refreshed {
                Ok(events) => events,
                Err(error) => {
                    *state.cdp_status.lock().unwrap_or_else(|e| e.into_inner()) =
                        json!({"cdpSockets":0,"cdpTargets":0,"cdpError":error});
                    continue;
                }
            };
            let (_, csrf) = {
                let hub = state.cdp.lock().await;
                match hub.as_ref() {
                    Some(hub) => hub.sample_context().await,
                    None => break,
                }
            };
            state.ensure_language(csrf.as_deref(), generation).await;
            for event in events {
                if !state.cdp_current(generation) {
                    return;
                }
                if let Err(error) = state.handle_bridge_event(event, generation).await {
                    state.log("SYSTEM", &error, "tag-warn");
                }
            }
            if !state.cdp_current(generation) {
                break;
            }
            let (sockets, targets) = {
                let hub = state.cdp.lock().await;
                hub.as_ref()
                    .map(|hub| (hub.sessions().len(), hub.sessions().len()))
                    .unwrap_or((0, 0))
            };
            *state.cdp_status.lock().unwrap_or_else(|e| e.into_inner()) =
                json!({"cdpSockets":sockets,"cdpTargets":targets,"cdpError":null});
            if sockets > 0
                && state
                    .language
                    .lock()
                    .await
                    .as_ref()
                    .is_some_and(|service| service.available())
                && state
                    .settings
                    .get()
                    .get("autoArchiveDays")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    > 0
                && !state
                    .auto_archive_checked
                    .swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(3500)).await;
                    if !app.state::<AppState>().cdp_current(generation) {
                        return;
                    }
                    if let Err(error) = app.state::<AppState>().run_auto_archive(None).await {
                        app.state::<AppState>().log(
                            "SYSTEM",
                            &format!("自动归档未执行: {error}"),
                            "tag-warn",
                        );
                    }
                });
            }
        }
    }

    fn cdp_current(&self, generation: u64) -> bool {
        self.cdp_generation
            .load(std::sync::atomic::Ordering::SeqCst)
            == generation
            && matches!(self.session.phase(), Phase::Running | Phase::Launching)
    }

    async fn ensure_language(&self, csrf: Option<&str>, generation: u64) {
        let Some(csrf) = csrf else { return };
        if !self.cdp_current(generation)
            || self
                .language
                .lock()
                .await
                .as_ref()
                .is_some_and(|service| service.available())
        {
            return;
        }
        let target = self.resolve_target(&self.settings.get());
        let (Some(profile), Some(app_dir)) = (
            target.get("profile").and_then(Value::as_str),
            target
                .get("appDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        ) else {
            return;
        };
        let ide = target.get("id").and_then(Value::as_str) == Some("ide");
        if let Some(service) =
            LanguageService::discover(Path::new(app_dir), Path::new(profile), ide, csrf).await
        {
            let mut language = self.language.lock().await;
            if self.cdp_current(generation) {
                *language = Some(Arc::new(service));
                self.log("SYSTEM", "AG 本地统计接口已连接", "tag-proxy");
            }
        }
    }

    async fn send_cdp_result(
        &self,
        session_key: &str,
        context_id: u64,
        widget: &str,
        request_id: &str,
        conversation_id: &str,
        payload: Value,
    ) -> Result<(), String> {
        let mut hub = self.cdp.lock().await;
        let hub = hub.as_mut().ok_or("CDP 已断开")?;
        let expression = hub.guarded_receive_expression(
            session_key,
            widget,
            request_id,
            conversation_id,
            &payload,
        );
        hub.evaluate_in_session(session_key, context_id, &expression)
            .await
            .map(|_| ())
    }

    async fn handle_bridge_event(&self, event: BridgeEvent, generation: u64) -> Result<(), String> {
        {
            let hub = self.cdp.lock().await;
            let Some(hub) = hub.as_ref() else {
                return Ok(());
            };
            if !hub.event_is_current(&event).await || !self.cdp_current(generation) {
                return Ok(());
            }
        }
        match event {
            BridgeEvent::ContextMetrics {
                session_key,
                context_id,
                conversation_id,
                request_id,
            } => {
                let payload = self.context_metrics(&conversation_id).await;
                if !self.cdp_current(generation) {
                    return Ok(());
                }
                self.send_cdp_result(
                    &session_key,
                    context_id,
                    "context",
                    &request_id,
                    &conversation_id,
                    payload,
                )
                .await
            }
            BridgeEvent::PredictiveSuggest {
                session_key,
                context_id,
                conversation_id,
                request_id,
                known_turn_key,
            } => {
                let payload = self
                    .predictive_suggest(&conversation_id, &known_turn_key, generation)
                    .await;
                if !self.cdp_current(generation) {
                    return Ok(());
                }
                self.send_cdp_result(
                    &session_key,
                    context_id,
                    "predictive",
                    &request_id,
                    &conversation_id,
                    payload,
                )
                .await
            }
            BridgeEvent::PredictiveActivity {
                conversation_id, ..
            } => {
                let now = chrono::Utc::now().timestamp_millis();
                self.predictive_sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .entry(conversation_id)
                    .and_modify(|session| {
                        if let Some(map) = session.as_object_mut() {
                            map.insert("activeSinceMs".into(), json!(now));
                        }
                    })
                    .or_insert_with(|| json!({"seenKey":null,"staleKey":null,"activeSinceMs":now}));
                Ok(())
            }
            BridgeEvent::PredictiveInsert {
                session_key,
                context_id,
                text,
                ..
            } => {
                let mut hub = self.cdp.lock().await;
                let hub = hub.as_mut().ok_or("CDP 已断开")?;
                hub.insert_text_in_session(&session_key, context_id, &text)
                    .await
            }
        }
    }

    fn account_scope(status: &Value) -> Option<String> {
        use sha2::{Digest, Sha256};
        let email = status
            .pointer("/userStatus/email")
            .and_then(Value::as_str)?
            .trim()
            .to_lowercase();
        Some(format!("{:x}", Sha256::digest(email.as_bytes())))
    }

    fn model_map(status: &Value) -> std::collections::HashMap<String, String> {
        let mut map = std::collections::HashMap::new();
        if let Some(configs) = status
            .pointer("/userStatus/cascadeModelConfigData/clientModelConfigs")
            .and_then(Value::as_array)
        {
            for item in configs {
                let Some(label) = item
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                else {
                    continue;
                };
                for key in ["modelOrAlias", "model"] {
                    if let Some(value) = item
                        .pointer(&format!("/{key}/model"))
                        .or_else(|| item.pointer(&format!("/{key}/alias")))
                        .or_else(|| item.get(key))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        map.insert(value.to_string(), label.to_string());
                    }
                }
            }
        }
        map
    }

    async fn context_metrics(&self, conversation_id: &str) -> Value {
        let unavailable = || json!({"conversationId":conversation_id,"state":"unavailable","context":null,"speed":null});
        let Some(service) = self.language.lock().await.clone() else {
            return unavailable();
        };
        let before = match service.call("GetUserStatus", json!({})).await {
            Ok(value) => value,
            Err(_) => return unavailable(),
        };
        let Some(identity) = Self::account_scope(&before) else {
            return unavailable();
        };
        let mut windows = self.metadata_windows.lock().await;
        let mut window = windows.entry(conversation_id.to_string()).or_default();
        let metadata = match service.metadata(conversation_id, &mut window).await {
            Ok(value) => value,
            Err(_) => return unavailable(),
        };
        let after = match service.call("GetUserStatus", json!({})).await {
            Ok(value) => value,
            Err(_) => return unavailable(),
        };
        if Self::account_scope(&after).as_deref() != Some(identity.as_str()) {
            return unavailable();
        }
        let stats = crate::backend::features::parse_context_stats(
            &json!({"generators":metadata}),
            &Self::model_map(&before),
        );
        json!({
            "conversationId": conversation_id,
            "state": "live",
            "sampledAt": chrono::Utc::now().timestamp_millis(),
            "context": stats.context,
            "speed": stats.speed,
            "cache": stats.cache
        })
    }

    async fn predictive_suggest(
        &self,
        conversation_id: &str,
        _known_turn_key: &str,
        generation: u64,
    ) -> Value {
        let settings = self.settings.get();
        if !settings
            .get("enablePredictiveInput")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return json!({"conversationId":conversation_id,"state":"disabled","turnKey":null,"suggestion":""});
        }
        let key = self
            .predictive_secret
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get("apiKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let local_endpoint = url::Url::parse(
            settings
                .get("predictiveBaseUrl")
                .and_then(Value::as_str)
                .unwrap_or(""),
        )
        .map(|url| {
            matches!(
                url.host_str(),
                Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
            )
        })
        .unwrap_or(false);
        if key.is_empty() && !local_endpoint {
            return json!({"conversationId":conversation_id,"state":"unconfigured","turnKey":null,"suggestion":""});
        }
        let now = std::time::Instant::now();
        {
            let states = self
                .predictive_states
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some((at, busy)) = states.get(conversation_id) {
                if *busy || now.duration_since(*at) < Duration::from_millis(900) {
                    return json!({"conversationId":conversation_id,"state":"throttled","turnKey":null,"suggestion":""});
                }
            }
        }
        self.predictive_states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(conversation_id.to_string(), (now, true));
        let result = async {
            let Some(service) = self.language.lock().await.clone() else {
                return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""});
            };
            let before = match service.call("GetUserStatus", json!({})).await { Ok(value) => value, Err(_) => return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""}) };
            let Some(identity) = Self::account_scope(&before) else {
                return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""});
            };
            let mut windows = self.step_windows.lock().await;
            let mut window = windows.entry(format!("{identity}:{conversation_id}")).or_default();
            let turn = match service.recent_turn(conversation_id, &mut window).await { Ok(turn) => turn, Err(_) => return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""}) };
            drop(windows);
            if !turn.idle || turn.turn_key.is_none() || turn.last_assistant_text.is_empty() {
                return json!({"conversationId":conversation_id,"state":"waiting","turnKey":null,"suggestion":""});
            }
            let turn_key = turn.turn_key.clone().unwrap_or_default();
            let cache_key = format!("{identity}:{conversation_id}:{turn_key}");
            if let Some(cached) = self.predictive_cache.lock().unwrap_or_else(|e| e.into_inner()).get(&cache_key).cloned() {
                let suggestion = cached.unwrap_or_default();
                return json!({"conversationId":conversation_id,"state":if suggestion.is_empty(){"empty"}else{"ready"},"turnKey":turn_key,"suggestion":suggestion});
            }
            let fresh = turn.finished_at_ms.map(|ms| {
                let age = chrono::Utc::now().timestamp_millis() - ms as i64;
                (-10_000..=120_000).contains(&age)
            }).unwrap_or(false);
            if !fresh {
                return json!({"conversationId":conversation_id,"state":"stale","turnKey":turn_key,"suggestion":""});
            }
            let after = service.call("GetUserStatus", json!({})).await.ok().and_then(|status| Self::account_scope(&status));
            if after.as_ref() != Some(&identity) || !self.cdp_current(generation) {
                return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""});
            }
            let turn_value = serde_json::to_value(&turn).unwrap_or(Value::Null);
            let mut client = crate::backend::network::PredictiveClient::new();
            if settings.get("enableProxy").and_then(Value::as_bool).unwrap_or(true) {
                client = client.with_proxy_port(settings.get("port").and_then(Value::as_u64).unwrap_or(7890) as u16);
            }
            let suggestion = client.complete(&settings, &key, &turn_value).await.unwrap_or_default();
            if !self.cdp_current(generation) {
                return json!({"conversationId":conversation_id,"state":"unavailable","turnKey":null,"suggestion":""});
            }
            let mut cache = self.predictive_cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.insert(cache_key, Some(suggestion.clone()));
            while cache.len() > 256 {
                let oldest = cache.keys().next().cloned();
                if let Some(oldest) = oldest { cache.remove(&oldest); } else { break; }
            }
            json!({"conversationId":conversation_id,"state":if suggestion.is_empty(){"empty"}else{"ready"},"turnKey":turn_key,"suggestion":suggestion})
        }.await;
        if let Some((_, busy)) = self
            .predictive_states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(conversation_id)
        {
            *busy = false;
        }
        result
    }

    pub async fn launch(&self) -> AppResult<Value> {
        self.launch_inner(false).await
    }

    async fn launch_inner(&self, allow_switching: bool) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会启动 Antigravity".into());
        }
        if !allow_switching && self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        let settings = self.settings.get();
        let target = self.resolve_target(&settings);
        let executable = target
            .get("appExe")
            .or_else(|| target.get("path"))
            .and_then(Value::as_str)
            .ok_or("未找到 Antigravity 可执行文件")?;
        if target.get("exists").and_then(Value::as_bool) != Some(true) {
            return Err("未找到 Antigravity 可执行文件，请在设置中指定路径".into());
        }
        if crate::backend::discovery::is_process_running(&[
            "Antigravity.exe".to_string(),
            "Antigravity IDE.exe".to_string(),
        ])? {
            return Err(
                "检测到已有 Antigravity 进程，请先退出；如窗口已经关闭，可清理后重新启动。".into(),
            );
        }
        let options = LaunchOptions {
            executable: Path::new(executable),
            target: target.clone(),
            settings: &settings,
            events: self.sink.as_ref(),
        };
        let result = if allow_switching {
            self.session.launch_for_switch(options).await
        } else {
            self.session.launch(options).await
        };
        match &result {
            Ok(response) if response["alreadyRunning"] != true => {
                if let Some(generation) = self.session.running_generation() {
                    self.start_cdp().await;
                    self.watch_exit(generation, PathBuf::from(executable));
                }
            }
            Ok(_) => {}
            Err(error) => self.log("SYSTEM", error, "tag-alert"),
        }
        self.publish_status();
        result
    }

    fn watch_exit(&self, generation: u64, executable: PathBuf) {
        use crate::backend::session::Watch;
        let app = self.sink.app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let state = app.state::<AppState>();
                match state.session.poll_exit(generation, || {
                    crate::backend::process_control::target_running(&executable)
                }) {
                    Watch::Running => continue,
                    Watch::Superseded => break,
                    Watch::Exited => {
                        state.stop_cdp().await;
                        if state.session.finish_cleaning(generation, true) {
                            state.cleanup_logs_if_idle();
                            state.log("SYSTEM", "Antigravity 已关闭", "tag-proxy");
                            state.publish_status();
                        }
                        break;
                    }
                }
            }
        });
    }

    pub async fn clean_and_launch(&self) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会清理或启动 Antigravity".into());
        }
        self.stop_for_switch("清理并重新启动", false, false).await?;
        self.launch().await
    }

    async fn stop_for_switch(
        &self,
        reason: &str,
        allow_switching: bool,
        force: bool,
    ) -> AppResult<()> {
        let generation = self.session.try_begin_cleaning(allow_switching, force)?;
        let target = self.resolve_target(&self.settings.get());
        let executable = PathBuf::from(target["appExe"].as_str().unwrap_or(""));
        self.stop_cdp().await;
        // Process termination and polling are blocking Win32 operations.
        let result = tokio::task::spawn_blocking(move || {
            let result = crate::backend::process_control::stop_target(&executable)?;
            if result["ok"] != true {
                return Err(format!("仍有进程未退出，已停止操作: {result}"));
            }
            if !force
                && crate::backend::discovery::is_process_running(&[
                    "Antigravity.exe".to_string(),
                    "Antigravity IDE.exe".to_string(),
                ])?
            {
                return Err(
                    "仍检测到同名进程，已停止操作，请先退出其他 Antigravity 实例".to_owned(),
                );
            }
            Ok(())
        })
        .await
        .unwrap_or_else(|_| Err("进程清理未完成，请稍后重试".to_owned()));
        if !self.session.finish_cleaning(generation, result.is_ok()) {
            return Err("清理已取消".into());
        }
        if let Err(error) = result {
            self.log("SYSTEM", &format!("{reason}失败: {error}"), "tag-alert");
            self.publish_status();
            return Err(error);
        }
        self.log(
            "SYSTEM",
            &format!("{reason}: Antigravity 进程已清理"),
            "tag-proxy",
        );
        Ok(())
    }

    pub async fn attach_existing(&self) -> AppResult<()> {
        if self.test_mode {
            self.log("SYSTEM", "测试模式：已跳过真实 AG 附加", "tag-proxy");
            return Ok(());
        }
        let settings = self.settings.get();
        let targets = self.targets(&settings);
        let preferred = settings["targetApp"].as_str().unwrap_or("auto");
        for kind in ["hub", "ide"] {
            let target = &targets[kind];
            if (preferred != "auto" && preferred != kind) || target["exists"] != true {
                continue;
            }
            let executable = PathBuf::from(target["appExe"].as_str().unwrap_or(""));
            if !crate::backend::process_control::target_running(&executable)? {
                continue;
            }
            if let Some(generation) = self.session.try_attach(target.clone()) {
                self.log("SYSTEM", "已连接现有 Antigravity 实例", "tag-proxy");
                self.start_cdp().await;
                self.watch_exit(generation, executable);
                self.publish_status();
            }
            return Ok(());
        }
        self.cleanup_logs_if_idle();
        Ok(())
    }

    pub fn account_summary(&self) -> Value {
        if self.test_mode {
            return json!({"supported":true,"current":null,"accounts":[],"errors":[]});
        }
        self.accounts.list()
    }

    pub async fn accounts(&self) -> AppResult<Value> {
        let quota = self.quota.lock().await;
        Ok(quota.decorate(self.account_summary()))
    }

    pub async fn capture_account(&self, email: Option<String>) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会读取或写入真实账号凭证".into());
        }
        if self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        match self.accounts.capture_detailed(email.as_deref()) {
            Ok(value) => Ok(value),
            Err(error) if error.code == Some("ACCOUNT_EMAIL_REQUIRED") => Ok(json!({
                "ok": false, "code": error.code, "error": error.message, "suggestion": error.suggestion
            })),
            Err(error) => Err(error.message),
        }
    }

    pub fn set_account_meta(&self, args: &Value) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会修改真实账号档案".into());
        }
        if self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        let id = args
            .get("id")
            .and_then(Value::as_str)
            .ok_or("缺少账号 ID")?;
        self.accounts.set_meta(
            id,
            args.get("alias").and_then(Value::as_str),
            args.get("note").and_then(Value::as_str),
        )
    }

    pub async fn switch_account(&self, id: &str) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会切换真实账号".into());
        }
        self.session.try_begin_switch()?;
        self.publish_status();
        let result = async {
            let state = self.accounts.list();
            let target = state
                .get("accounts")
                .and_then(Value::as_array)
                .and_then(|rows| {
                    rows.iter()
                        .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
                })
                .cloned()
                .ok_or("账号档案不存在")?;
            let current = state
                .pointer("/current/email")
                .and_then(Value::as_str)
                .unwrap_or("");
            let email = target.get("email").and_then(Value::as_str).unwrap_or("");
            if !current.is_empty() && current.eq_ignore_ascii_case(email) {
                return Ok(ok(json!({"already":true,"email":email})));
            }
            // Resolve predictable failures before stopping the user's running AG.
            let prepared = self.accounts.prepare_switch(id)?;
            let settings = self.settings.get();
            let installation = self.resolve_target(&settings);
            if !installation
                .get("appExe")
                .and_then(Value::as_str)
                .is_some_and(|path| Path::new(path).is_file())
            {
                return Err("未找到 Antigravity 可执行文件，请在设置中指定路径".into());
            }
            if settings["enableProxy"].as_bool().unwrap_or(true) {
                let port = settings["port"].as_u64().unwrap_or(7890) as u16;
                self.session.assert_proxy_reachable(port).await?;
            }
            self.stop_for_switch("账号切换", true, false).await?;
            // A same-name process outside the allowed cleanup paths still blocks launch.
            if crate::backend::discovery::is_process_running(&[
                "Antigravity.exe".to_string(),
                "Antigravity IDE.exe".to_string(),
            ])? {
                return Err("仍有 Antigravity 同名进程未退出，未切换账号".into());
            }
            self.accounts.switch_to(id, prepared)?;
            match self.launch_inner(true).await {
                Ok(value) => {
                    let mut value = value;
                    if let Some(map) = value.as_object_mut() {
                        map.insert("relaunched".into(), Value::Bool(true));
                        map.insert("email".into(), json!(email));
                        map.insert("switchedEmail".into(), json!(email));
                    }
                    Ok(value)
                }
                Err(error) => Err(format!("账号已切换，但启动 Antigravity 失败: {error}")),
            }
        }
        .await;
        self.session.end_switch();
        self.publish_status();
        result
    }

    pub async fn remove_account(&self, id: &str) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会删除真实账号档案".into());
        }
        if self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        let result = self.accounts.remove(id)?;
        let email = result.get("email").and_then(Value::as_str).unwrap_or("");
        self.quota.lock().await.forget(email)?;
        Ok(result)
    }

    pub fn import_account(&self, path: &str) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会导入真实账号档案".into());
        }
        if self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        self.accounts.import_from(Path::new(path))
    }

    pub fn export_account(&self, id: &str, path: &str) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会导出真实账号凭证".into());
        }
        self.accounts.export_to(id, Path::new(path))
    }

    pub async fn refresh_quota(&self) -> AppResult<Value> {
        if self.test_mode {
            return Err("测试模式不会使用真实账号刷新额度".into());
        }
        if self.session.is_switching() {
            return Err("正在切换账号，请稍后再试".into());
        }
        let state = self.accounts.list();
        let mut tokens = Vec::new();
        for account in state
            .get("accounts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = account.get("id").and_then(Value::as_str).unwrap_or("");
            let email = account.get("email").and_then(Value::as_str).unwrap_or("");
            // Keep unreadable profiles in the denominator. The client reports a
            // per-account error without issuing a request for an empty token.
            let token = self.accounts.token_for(id).unwrap_or(Value::Null);
            tokens.push(crate::backend::network::AccountToken::new(
                email,
                token["refreshToken"].as_str().unwrap_or_default(),
            ));
        }
        let settings = self.settings.get();
        let targets = self.targets(&settings);
        let mut client = self.quota.lock().await;
        client.set_proxy_port(
            if settings
                .get("enableProxy")
                .and_then(Value::as_bool)
                .unwrap_or(true)
            {
                Some(settings.get("port").and_then(Value::as_u64).unwrap_or(7890) as u16)
            } else {
                None
            },
        );
        if let Some(app_dir) = targets.pointer("/hub/appDir").and_then(Value::as_str) {
            client.set_hub_app_dir(app_dir);
        }
        let result = client.refresh(&tokens).await?;
        self.log("QUOTA", "额度已刷新", "tag-proxy");
        Ok(result)
    }

    pub fn configure_predictive(&self, input: Value) -> AppResult<Value> {
        let mut patch = serde_json::Map::new();
        for (source, target) in [
            ("baseUrl", "predictiveBaseUrl"),
            ("model", "predictiveModel"),
            ("reasoningEffort", "predictiveReasoningEffort"),
            ("enablePredictiveInput", "enablePredictiveInput"),
        ] {
            if let Some(value) = input.get(source) {
                patch.insert(target.into(), value.clone());
            }
        }
        if !patch.is_empty() {
            self.settings.update(Value::Object(patch))?;
        }
        let mut secret = self
            .predictive_secret
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if input
            .get("clearKey")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            *secret = json!({"apiKey":"","updatedAt":chrono::Utc::now().to_rfc3339()});
            storage::write_json(&self.data_dir.join("predictive-secret.json"), &secret)?;
        } else if let Some(key) = input
            .get("apiKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|key| !key.is_empty())
        {
            *secret = json!({"apiKey":key,"updatedAt":chrono::Utc::now().to_rfc3339()});
            storage::write_json(&self.data_dir.join("predictive-secret.json"), &secret)?;
        }
        drop(secret);
        self.log("SYSTEM", "预测输入配置已更新", "tag-proxy");
        Ok(ok(
            json!({"settings":self.settings.get(),"status":self.status()}),
        ))
    }

    pub async fn test_predictive(&self, input: Value) -> AppResult<Value> {
        let settings = self.settings.get();
        let mut config = settings;
        for (source, target) in [
            ("baseUrl", "predictiveBaseUrl"),
            ("model", "predictiveModel"),
            ("reasoningEffort", "predictiveReasoningEffort"),
        ] {
            if let Some(value) = input.get(source) {
                if let Some(map) = config.as_object_mut() {
                    map.insert(target.into(), value.clone());
                }
            }
        }
        let key = input
            .get("apiKey")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                self.predictive_secret
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get("apiKey")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            });
        crate::backend::network::PredictiveClient::test(&config, &key).await
    }

    pub fn token_usage(&self, force: bool) -> AppResult<Value> {
        self.token_usage.collect(force)
    }

    pub fn skill_usage(&self, force: bool) -> AppResult<Value> {
        self.skill_usage.collect(force)
    }

    fn ag_data_dir() -> std::path::PathBuf {
        dirs::home_dir()
            .unwrap_or_default()
            .join(".gemini/antigravity")
    }

    async fn active_conversation_ids(&self) -> Vec<String> {
        let hub = self.cdp.lock().await;
        match hub.as_ref() {
            Some(hub) => hub.sample_context().await.0.into_iter().collect(),
            None => Vec::new(),
        }
    }

    async fn collect_conversations(
        service: &LanguageService,
        include_archived: bool,
    ) -> Result<Vec<Value>, String> {
        let mut conversations = Vec::new();
        let mut page_token = String::new();
        for _ in 0..50 {
            let page = service
                .list_conversations(100, &page_token, include_archived, None)
                .await?;
            if let Some(rows) = page.get("conversations").and_then(Value::as_array) {
                conversations.extend(rows.iter().cloned());
            }
            page_token = page
                .get("nextPageToken")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if page_token.is_empty() {
                break;
            }
        }
        Ok(conversations)
    }

    pub async fn run_auto_archive(&self, days: Option<u64>) -> AppResult<Value> {
        let days = days.unwrap_or_else(|| {
            self.settings
                .get()
                .get("autoArchiveDays")
                .and_then(Value::as_u64)
                .unwrap_or(0)
        }) as i64;
        if !matches!(days, 7 | 14 | 30) {
            return Err("自动归档周期仅支持 7 / 14 / 30 天".into());
        }
        let Some(service) = self.language.lock().await.clone() else {
            return Err("请先启动 Antigravity 并等待增强连接就绪".into());
        };
        let conversations = Self::collect_conversations(service.as_ref(), false).await?;
        let active_ids = self.active_conversation_ids().await;
        let candidates = crate::backend::features::archive_candidates(
            &conversations,
            &active_ids,
            chrono::Utc::now().timestamp_millis() - days * 86_400_000,
        );
        let mut archived = 0usize;
        let mut failures = Vec::new();
        for candidate in &candidates {
            let id = candidate.get("id").and_then(Value::as_str).unwrap_or("");
            match service.archive_conversation(id).await {
                Ok(_) => archived += 1,
                Err(error) => failures.push(json!({"id":id,"error":error})),
            }
        }
        let cutoff = chrono::Utc::now().timestamp_millis() - days * 86_400_000;
        let active_set: std::collections::HashSet<String> =
            active_ids.iter().map(|id| id.to_lowercase()).collect();
        let protected_count = conversations
            .iter()
            .filter(|conversation| {
                matches!(
                    crate::backend::features::evaluate_archivable(
                        conversation,
                        cutoff,
                        &active_set
                    )
                    .reason,
                    crate::backend::features::ArchiveReason::Open
                        | crate::backend::features::ArchiveReason::Protected
                        | crate::backend::features::ArchiveReason::Running
                )
            })
            .count();
        let result = json!({
            "ok": failures.is_empty(),
            "days": days,
            "scanned": conversations.len(),
            "archived": archived,
            "protectedCount": protected_count,
            "failed": failures.len(),
            "failures": failures
        });
        *self
            .auto_archive_status
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = json!({
            "autoArchiveLastAt": chrono::Utc::now().timestamp_millis(),
            "autoArchiveLastCount": archived
        });
        self.publish_status();
        Ok(result)
    }

    pub async fn list_archived_cleanup(&self) -> AppResult<Value> {
        let Some(service) = self.language.lock().await.clone() else {
            return Err("请先启动 Antigravity 并等待增强连接就绪".into());
        };
        let active_ids = self.active_conversation_ids().await;
        let data_dir = Self::ag_data_dir();
        let runtime = tokio::runtime::Handle::current();
        let result = tokio::task::spawn_blocking(move || {
            crate::backend::features::list_archived(
                &data_dir,
                &active_ids,
                RuntimeConversationService { service, runtime },
            )
        })
        .await
        .map_err(|error| format!("归档清单任务失败: {error}"))?;
        Ok(result)
    }

    pub async fn delete_archived_cleanup(&self, args: Value) -> AppResult<Value> {
        let Some(service) = self.language.lock().await.clone() else {
            return Err("请先启动 Antigravity 并等待增强连接就绪".into());
        };
        let conversation_ids: Vec<String> = args
            .get("conversationIds")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let orphan_ids: Vec<String> = args
            .get("orphanBrainIds")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if conversation_ids.is_empty() && orphan_ids.is_empty() {
            return Ok(
                json!({"ok":false,"error":"请先勾选要彻底删除的已归档会话","deletedConversations":0,"freedBytes":0,"skipped":[],"failed":[],"warnings":[]}),
            );
        }
        if self.token_usage(false)?["ledgerPersistent"] != true
            || self.skill_usage(false)?["ledgerPersistent"] != true
        {
            return Err("用量账本未能保存，已取消归档清理，请检查磁盘空间和写入权限".into());
        }
        let active_ids = self.active_conversation_ids().await;
        let data_dir = Self::ag_data_dir();
        let runtime = tokio::runtime::Handle::current();
        let conversation_service = service.clone();
        let orphan_service = service;
        let conversation_data = data_dir.clone();
        let orphan_data = data_dir;
        let active_for_cleanup = active_ids.clone();
        let (conversations, orphans) = tokio::task::spawn_blocking(move || {
            let conversations = if conversation_ids.is_empty() {
                Value::Null
            } else {
                crate::backend::features::ArchiveCleanup::run(
                    &conversation_data,
                    &conversation_ids,
                    &active_for_cleanup,
                    || Ok(()),
                    RuntimeConversationService {
                        service: conversation_service,
                        runtime: runtime.clone(),
                    },
                )
            };
            let orphans = if orphan_ids.is_empty() {
                Value::Null
            } else {
                crate::backend::features::cleanup_orphans(
                    &orphan_data,
                    &orphan_ids,
                    &active_for_cleanup,
                    RuntimeConversationService {
                        service: orphan_service,
                        runtime,
                    },
                )
            };
            (conversations, orphans)
        })
        .await
        .map_err(|error| format!("归档清理任务失败: {error}"))?;
        let mut result = serde_json::Map::new();
        for value in [&conversations, &orphans] {
            if let Some(map) = value.as_object() {
                for (key, value) in map {
                    // Both cleanup paths report skipped/failed items and warnings.
                    if let (Some(Value::Array(previous)), Value::Array(new)) =
                        (result.get_mut(key), value)
                    {
                        previous.extend_from_slice(new);
                    } else {
                        result.insert(key.clone(), value.clone());
                    }
                }
            }
        }
        let ok = conversations
            .get("ok")
            .and_then(Value::as_bool)
            .unwrap_or(true)
            && orphans.get("ok").and_then(Value::as_bool).unwrap_or(true);
        let freed = conversations
            .get("freedBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            + orphans
                .get("freedBytes")
                .and_then(Value::as_u64)
                .unwrap_or(0);
        result.insert("ok".into(), json!(ok));
        result.insert(
            "deletedConversations".into(),
            conversations
                .get("deletedConversations")
                .cloned()
                .unwrap_or(json!(0)),
        );
        result.insert(
            "deletedOrphanBrains".into(),
            orphans
                .get("deletedOrphanBrains")
                .cloned()
                .unwrap_or(json!(0)),
        );
        result.insert(
            "deletedOrphans".into(),
            orphans.get("deletedOrphans").cloned().unwrap_or(json!(0)),
        );
        result.insert("freedBytes".into(), json!(freed));
        Ok(Value::Object(result))
    }

    pub async fn shutdown(&self) -> AppResult<Value> {
        self.log("SYSTEM", "正在退出 EasyAG", "tag-warn");
        self.stop_cdp().await;
        if !self.test_mode
            && matches!(
                self.session.phase(),
                crate::backend::session::Phase::Running | crate::backend::session::Phase::Launching
            )
        {
            let _ = self.stop_for_switch("退出清理", false, true).await;
        }
        self.session.set_phase(crate::backend::session::Phase::Idle);
        self.cleanup_logs_if_idle();
        Ok(ok(json!({})))
    }
}
