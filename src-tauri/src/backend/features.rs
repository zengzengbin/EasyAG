//! Backend feature ports for log cleanup, safe conversation maintenance, and
//! context metadata parsing.
//!
//! RPC access is intentionally expressed as a small trait or closure. This keeps
//! the safety rules independent of the concrete LanguageService implementation.

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_LIST_PAGES: usize = 50;
pub const MAX_ARCHIVES_PER_PASS: usize = 500;
pub const LOG_MIN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CHILD_DEPTH: usize = 6;
const ORPHAN_MIN_AGE_MS: i64 = 10 * 60 * 1000;
const MAX_CHILDREN_PER_ROOT: usize = 100;
const PRIMARY_DB_RETRIES: usize = 4;
const PRIMARY_DB_RETRY_DELAY: Duration = Duration::from_millis(100);

fn normalize_guid(value: &Value) -> Option<String> {
    let raw = value.as_str()?.trim();
    let bytes = raw.as_bytes();
    if bytes.len() != 36
        || bytes[8] != b'-'
        || bytes[13] != b'-'
        || bytes[18] != b'-'
        || bytes[23] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 8 | 13 | 18 | 23) || byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some(raw.to_ascii_lowercase())
}

fn normalized_ids(ids: &[String]) -> HashSet<String> {
    ids.iter()
        .filter_map(|id| normalize_guid(&Value::String(id.clone())))
        .collect()
}

/// Parses the timestamp forms accepted by the desktop language service.
pub fn parse_timestamp_ms(value: &Value) -> Option<i64> {
    if let Some(raw) = value.as_str() {
        if let Ok(date) = DateTime::parse_from_rfc3339(raw) {
            return Some(date.timestamp_millis());
        }
        if let Ok(date) = NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S%.f") {
            return Some(date.and_utc().timestamp_millis());
        }
        if let Ok(date) = NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
            return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
        }
        return None;
    }
    let object = value.as_object()?;
    let seconds = number_i64(field(object, "seconds")?)?;
    let nanos = match field(object, "nanos") {
        None => 0,
        Some(value) => number_u64(value)? as i64,
    };
    if seconds <= 0 || nanos < 0 || nanos >= 1_000_000_000 {
        return None;
    }
    seconds
        .checked_mul(1000)?
        .checked_add(nanos.div_euclid(1_000_000))
}

fn field<'a>(object: &'a Map<String, Value>, camel: &str) -> Option<&'a Value> {
    object.get(camel).or_else(|| {
        let mut snake = String::with_capacity(camel.len());
        for character in camel.chars() {
            if character.is_ascii_uppercase() {
                snake.push('_');
                snake.push(character.to_ascii_lowercase());
            } else {
                snake.push(character);
            }
        }
        object.get(&snake)
    })
}

fn number_i64(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return Some(number);
    }
    if let Some(number) = value.as_u64() {
        return i64::try_from(number).ok();
    }
    let raw = value.as_str()?;
    if raw.is_empty()
        || !raw
            .bytes()
            .all(|byte| byte == b'-' || byte.is_ascii_digit())
    {
        return None;
    }
    raw.parse().ok()
}

fn number_u64(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    if let Some(number) = value.as_i64() {
        return u64::try_from(number).ok();
    }
    let raw = value.as_str()?;
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveReason {
    Invalid,
    Open,
    Archived,
    Protected,
    Child,
    Running,
    MissingTime,
    Recent,
    Eligible,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveCheck {
    pub eligible: bool,
    pub id: Option<String>,
    pub updated_ms: Option<i64>,
    pub reason: ArchiveReason,
}

/// Pure auto-archive safety predicate. Missing or malformed state fails closed.
pub fn evaluate_archivable(
    conversation: &Value,
    cutoff_ms: i64,
    active_ids: &HashSet<String>,
) -> ArchiveCheck {
    let rejected = |reason| ArchiveCheck {
        eligible: false,
        id: None,
        updated_ms: None,
        reason,
    };
    let Some(id) = normalize_guid(conversation.get("id").unwrap_or(&Value::Null)) else {
        return rejected(ArchiveReason::Invalid);
    };
    if active_ids.contains(&id) {
        return rejected(ArchiveReason::Open);
    }
    let annotations = conversation.get("annotations").and_then(Value::as_object);
    if annotations
        .and_then(|annotations| annotations.get("archived"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return rejected(ArchiveReason::Archived);
    }
    let protected = ["pinned", "starred"].iter().any(|key| {
        annotations
            .and_then(|annotations| annotations.get(*key))
            .and_then(Value::as_bool)
            == Some(true)
    });
    if protected {
        return rejected(ArchiveReason::Protected);
    }
    let metadata = conversation.get("metadata").and_then(Value::as_object);
    let has_parent = metadata
        .and_then(|metadata| metadata.get("parentConversationId"))
        .is_some_and(|parent| !parent.is_null() && parent.as_str() != Some(""));
    let has_foreign_root = metadata
        .and_then(|metadata| metadata.get("rootConversationId"))
        .is_some_and(|root| match root.as_str() {
            Some(root) => !root.trim().is_empty() && !root.trim().eq_ignore_ascii_case(&id),
            None => !root.is_null(),
        });
    if has_parent || has_foreign_root {
        return rejected(ArchiveReason::Child);
    }
    let running = conversation
        .get("state")
        .and_then(|state| state.get("runState"))
        .is_some_and(|state| !state.is_null() && state.as_str() != Some("RUN_STATE_IDLE"));
    if running {
        return rejected(ArchiveReason::Running);
    }
    let Some(updated_ms) = conversation
        .get("state")
        .and_then(|state| state.get("updateTime"))
        .and_then(parse_timestamp_ms)
    else {
        return rejected(ArchiveReason::MissingTime);
    };
    if updated_ms > cutoff_ms {
        return rejected(ArchiveReason::Recent);
    }
    ArchiveCheck {
        eligible: true,
        id: Some(id),
        updated_ms: Some(updated_ms),
        reason: ArchiveReason::Eligible,
    }
}

/// Returns deterministic, de-duplicated `{ id, updatedMs }` candidates.
pub fn archive_candidates(
    conversations: &[Value],
    active_ids: &[String],
    cutoff_ms: i64,
) -> Vec<Value> {
    let active = normalized_ids(active_ids);
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for conversation in conversations {
        let check = evaluate_archivable(conversation, cutoff_ms, &active);
        if !check.eligible {
            continue;
        }
        let id = check.id.expect("eligible conversation has an id");
        if !seen.insert(id.clone()) {
            continue;
        }
        candidates.push(json!({ "id": id, "updatedMs": check.updated_ms }));
        if candidates.len() == MAX_ARCHIVES_PER_PASS {
            break;
        }
    }
    candidates
}

/// One-shot soft archiving. `update` is the official UpdateConversation RPC
/// adapter and must return `Err` when the RPC did not succeed.
pub struct AutoArchive;

impl AutoArchive {
    pub fn run<F>(days: i64, conversations: &[Value], active_ids: &[String], mut update: F) -> Value
    where
        F: FnMut(&str) -> Result<(), String>,
    {
        if !matches!(days, 7 | 14 | 30) {
            return json!({
                "ok": false,
                "error": "请先选择自动归档周期（7 / 14 / 30 天）",
                "days": days,
                "scanned": 0,
                "archived": 0,
                "protectedCount": 0,
                "failed": 0
            });
        }
        let now = Utc::now().timestamp_millis();
        let Some(cutoff_ms) = now.checked_sub(days.checked_mul(DAY_MS).unwrap_or(i64::MAX)) else {
            return json!({ "ok": false, "error": "归档周期超出有效范围", "days": days });
        };
        let active = normalized_ids(active_ids);
        let candidates = archive_candidates(conversations, active_ids, cutoff_ms);
        let mut protected_count = 0usize;
        for conversation in conversations {
            let check = evaluate_archivable(conversation, cutoff_ms, &active);
            if matches!(
                check.reason,
                ArchiveReason::Open | ArchiveReason::Protected | ArchiveReason::Running
            ) {
                protected_count += 1;
            }
        }
        let mut archived = 0usize;
        let mut failures = Vec::new();
        for candidate in &candidates {
            let id = candidate["id"].as_str().expect("candidate id is a string");
            match update(id) {
                Ok(()) => archived += 1,
                Err(error) => failures.push(json!({ "id": id, "error": error })),
            }
        }
        let failed = failures.len();
        json!({
            "ok": failed == 0,
            "days": days,
            "scanned": conversations.len(),
            "archived": archived,
            "protectedCount": protected_count,
            "failed": failed,
            "failures": failures
        })
    }
}

/// The narrow RPC surface needed by archived-conversation cleanup.
///
/// Implementations must translate transport/protocol failures into `Err`.
/// `list_conversations` accepts the same request object as the JS client,
/// including `includeArchived` and `parentConversationId`.
pub trait ConversationService {
    fn list_conversations(&mut self, request: Value) -> Result<Value, String>;
    fn delete_conversation(&mut self, conversation_id: &str) -> Result<Value, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CleanupReason {
    InvalidId,
    NotFound,
    NotArchived,
    Active,
    Protected,
    Running,
    ChildConversation,
    HasChildren,
    Ambiguous,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CleanupSkip {
    pub id: String,
    pub reason: CleanupReason,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct CleanupPlan {
    pub eligible: Vec<String>,
    pub skipped: Vec<CleanupSkip>,
}

fn is_child_conversation(conversation: &Value, id: &str) -> bool {
    let Some(metadata) = conversation.get("metadata").and_then(Value::as_object) else {
        return false;
    };
    let has_parent = metadata
        .get("parentConversationId")
        .is_some_and(|parent| !parent.is_null() && parent.as_str() != Some(""));
    let has_foreign_root =
        metadata
            .get("rootConversationId")
            .is_some_and(|root| match root.as_str() {
                Some(root) => !root.trim().is_empty() && !root.trim().eq_ignore_ascii_case(id),
                None => !root.is_null(),
            });
    has_parent || has_foreign_root
}

fn references_id(conversation: &Value, id: &str) -> bool {
    let Some(metadata) = conversation.get("metadata").and_then(Value::as_object) else {
        return false;
    };
    ["parentConversationId", "rootConversationId"]
        .iter()
        .any(|key| {
            metadata
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|reference| reference.trim().eq_ignore_ascii_case(id))
        })
}

fn cleanup_root_reason(
    conversation: &Value,
    id: &str,
    active: &HashSet<String>,
) -> Option<CleanupReason> {
    if active.contains(id) {
        return Some(CleanupReason::Active);
    }
    let annotations = conversation.get("annotations").and_then(Value::as_object);
    if annotations
        .and_then(|value| value.get("archived"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Some(CleanupReason::NotArchived);
    }
    let protected = ["pinned", "starred"].iter().any(|key| {
        annotations
            .and_then(|annotations| annotations.get(*key))
            .and_then(Value::as_bool)
            == Some(true)
    });
    if protected {
        return Some(CleanupReason::Protected);
    }
    let running = conversation
        .get("state")
        .and_then(|state| state.get("runState"))
        .is_some_and(|state| !state.is_null() && state.as_str() != Some("RUN_STATE_IDLE"));
    if running {
        return Some(CleanupReason::Running);
    }
    if is_child_conversation(conversation, id) {
        return Some(CleanupReason::ChildConversation);
    }
    None
}

/// Pure cleanup planning. A root is eligible only when it is archived, idle,
/// unprotected, open nowhere, and has no child reference in the supplied snapshot.
/// Callers must additionally enumerate descendants through the official RPC.
pub fn cleanup_plan(
    conversations: &[Value],
    requested_ids: &[String],
    active_ids: &[String],
) -> CleanupPlan {
    let active = normalized_ids(active_ids);
    let mut by_id: HashMap<String, Vec<&Value>> = HashMap::new();
    for conversation in conversations {
        if let Some(id) = normalize_guid(conversation.get("id").unwrap_or(&Value::Null)) {
            by_id.entry(id).or_default().push(conversation);
        }
    }
    let mut seen = HashSet::new();
    let mut plan = CleanupPlan::default();
    for requested in requested_ids {
        let Some(id) = normalize_guid(&Value::String(requested.clone())) else {
            plan.skipped.push(CleanupSkip {
                id: requested.clone(),
                reason: CleanupReason::InvalidId,
            });
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let matches = by_id.get(&id).cloned().unwrap_or_default();
        if matches.is_empty() {
            plan.skipped.push(CleanupSkip {
                id,
                reason: CleanupReason::NotFound,
            });
            continue;
        }
        if matches.len() != 1 {
            plan.skipped.push(CleanupSkip {
                id,
                reason: CleanupReason::Ambiguous,
            });
            continue;
        }
        if let Some(reason) = cleanup_root_reason(matches[0], &id, &active) {
            plan.skipped.push(CleanupSkip { id, reason });
            continue;
        }
        if conversations.iter().any(|conversation| {
            normalize_guid(conversation.get("id").unwrap_or(&Value::Null)).as_deref()
                != Some(id.as_str())
                && references_id(conversation, &id)
        }) {
            plan.skipped.push(CleanupSkip {
                id,
                reason: CleanupReason::HasChildren,
            });
            continue;
        }
        plan.eligible.push(id);
    }
    plan
}

fn ensure_rpc_ok(response: &Value) -> Result<(), String> {
    if response.get("ok").and_then(Value::as_bool) == Some(false)
        || response.get("error").is_some_and(|error| !error.is_null())
    {
        return Err("官方会话接口返回失败".to_string());
    }
    Ok(())
}

fn list_all_conversations(service: &mut impl ConversationService) -> Result<Vec<Value>, String> {
    let mut conversations = Vec::new();
    let mut seen_tokens = HashSet::new();
    let mut page_token = String::new();
    for _ in 0..MAX_LIST_PAGES {
        let response = service.list_conversations(json!({
            "pageSize": 100,
            "pageToken": page_token,
            "includeArchived": true
        }))?;
        ensure_rpc_ok(&response)?;
        let items = response
            .get("conversations")
            .and_then(Value::as_array)
            .ok_or_else(|| "官方会话列表响应格式无效".to_string())?;
        for conversation in items {
            if normalize_guid(conversation.get("id").unwrap_or(&Value::Null)).is_some() {
                conversations.push(conversation.clone());
            }
        }
        let next = response
            .get("nextPageToken")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if next.is_empty() {
            return Ok(conversations);
        }
        if !seen_tokens.insert(next.to_string()) {
            return Err("官方会话列表分页令牌重复，无法完整枚举".to_string());
        }
        page_token = next.to_string();
    }
    Err("官方会话列表分页超过上限，无法完整枚举".to_string())
}

fn list_direct_children(
    service: &mut impl ConversationService,
    parent_id: &str,
) -> Result<Vec<Value>, String> {
    let mut children = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_tokens = HashSet::new();
    let mut page_token = String::new();
    for _ in 0..MAX_LIST_PAGES {
        let response = service.list_conversations(json!({
            "pageSize": 100,
            "pageToken": page_token,
            "includeArchived": true,
            "parentConversationId": parent_id
        }))?;
        ensure_rpc_ok(&response)?;
        let items = response
            .get("conversations")
            .and_then(Value::as_array)
            .ok_or_else(|| "官方子会话列表响应格式无效".to_string())?;
        for child in items {
            let child_id = normalize_guid(child.get("id").unwrap_or(&Value::Null))
                .ok_or_else(|| "子会话标识无效，已停止清理".to_string())?;
            if child_id == parent_id {
                return Err("子会话查询结果与父会话不符，已停止清理".to_string());
            }
            let actual_parent = child
                .get("metadata")
                .and_then(|metadata| metadata.get("parentConversationId"))
                .and_then(Value::as_str)
                .and_then(|value| normalize_guid(&Value::String(value.to_string())));
            if actual_parent.as_deref() != Some(parent_id) {
                return Err("子会话查询结果与父会话不符，已停止清理".to_string());
            }
            if seen_ids.insert(child_id) {
                children.push(child.clone());
            }
        }
        let next = response
            .get("nextPageToken")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if next.is_empty() {
            return Ok(children);
        }
        if !seen_tokens.insert(next.to_string()) {
            return Err("子会话分页令牌重复，无法完整枚举".to_string());
        }
        page_token = next.to_string();
    }
    Err("子会话分页超过上限，无法完整枚举".to_string())
}

fn collect_descendants(
    service: &mut impl ConversationService,
    root_id: &str,
) -> Result<Vec<Value>, String> {
    let mut visited = HashSet::from([root_id.to_string()]);
    let mut descendants = Vec::new();
    let mut frontier = vec![root_id.to_string()];
    let mut depth = 1;
    while !frontier.is_empty() {
        let mut next_frontier = Vec::new();
        for parent_id in &frontier {
            for child in list_direct_children(service, parent_id)? {
                let child_id = normalize_guid(child.get("id").unwrap_or(&Value::Null))
                    .ok_or_else(|| "子会话标识无效，已停止清理".to_string())?;
                if !visited.insert(child_id.clone()) {
                    continue;
                }
                if depth > MAX_CHILD_DEPTH {
                    return Err("子会话层级超过上限，无法完整枚举".to_string());
                }
                if descendants.len() >= MAX_CHILDREN_PER_ROOT {
                    return Err("子会话数量超过上限，无法完整枚举".to_string());
                }
                descendants.push(child);
                next_frontier.push(child_id);
            }
        }
        frontier = next_frontier;
        depth += 1;
    }
    Ok(descendants)
}

fn has_any_children(
    service: &mut impl ConversationService,
    parent_id: &str,
) -> Result<bool, String> {
    Ok(!list_direct_children(service, parent_id)?.is_empty())
}

/// Windows junctions and other reparse points must be treated as links even
/// when `Metadata::is_symlink` does not report them as symbolic links.
#[cfg(windows)]
fn metadata_is_link(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.is_symlink() || metadata.file_attributes() & 0x0000_0400 != 0
}

#[cfg(not(windows))]
fn metadata_is_link(metadata: &Metadata) -> bool {
    metadata.is_symlink()
}

fn lstat(path: &Path) -> io::Result<Metadata> {
    fs::symlink_metadata(path)
}

fn safe_lstat(path: &Path) -> Option<Metadata> {
    lstat(path)
        .ok()
        .filter(|metadata| !metadata_is_link(metadata))
}

fn safe_direct_child_metadata(directory: &Path, name: &str) -> Option<Metadata> {
    if !safe_lstat(directory)?.is_dir() {
        return None;
    }
    safe_lstat(&direct_child(directory, name)?)
}

fn direct_child(directory: &Path, name: &str) -> Option<PathBuf> {
    let relative = Path::new(name);
    let mut components = relative.components();
    match components.next() {
        Some(std::path::Component::Normal(_)) if components.next().is_none() => {
            Some(directory.join(relative))
        }
        _ => None,
    }
}

fn remove_file_no_follow(path: &Path) -> Result<bool, String> {
    if !path
        .parent()
        .and_then(safe_lstat)
        .is_some_and(|metadata| metadata.is_dir())
    {
        return Err("父目录不是普通目录（已跳过链接）".to_string());
    }
    let metadata = match lstat(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    if metadata_is_link(&metadata) || !metadata.is_file() {
        return Err("路径不是普通文件（已跳过链接）".to_string());
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn remove_directory_contents_no_follow(directory: &Path, depth: usize) -> Result<(), String> {
    if depth > MAX_CHILD_DEPTH {
        return Err("产物目录层级过深，已停止清理".to_string());
    }
    let entries = fs::read_dir(directory).map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let metadata = lstat(&path).map_err(|error| error.to_string())?;
        if metadata_is_link(&metadata) {
            // Never traverse or remove a link. Leaving it also prevents the
            // final remove_dir from succeeding while a link remains inside.
            continue;
        }
        if metadata.is_dir() {
            remove_directory_contents_no_follow(&path, depth + 1)?;
        } else if metadata.is_file() {
            remove_file_no_follow(&path)?;
        } else {
            return Err("产物目录包含非常规文件，已停止清理".to_string());
        }
    }
    fs::remove_dir(directory).map_err(|error| error.to_string())
}

fn remove_directory_no_follow(path: &Path) -> Result<bool, String> {
    if !path
        .parent()
        .and_then(safe_lstat)
        .is_some_and(|metadata| metadata.is_dir())
    {
        return Err("父目录不是普通目录（已跳过链接）".to_string());
    }
    let metadata = match lstat(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    if metadata_is_link(&metadata) || !metadata.is_dir() {
        return Err("路径不是普通目录（已跳过链接）".to_string());
    }
    remove_directory_contents_no_follow(path, 0)?;
    Ok(true)
}

fn directory_bytes_no_follow(path: &Path, depth: usize) -> u64 {
    if depth > MAX_CHILD_DEPTH
        || !path
            .parent()
            .and_then(safe_lstat)
            .is_some_and(|metadata| metadata.is_dir())
    {
        return 0;
    }
    let Some(metadata) = safe_lstat(path) else {
        return 0;
    };
    if !metadata.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let Some(metadata) = safe_lstat(&entry.path()) else {
            continue;
        };
        if metadata.is_dir() {
            bytes = bytes.saturating_add(directory_bytes_no_follow(&entry.path(), depth + 1));
        } else if metadata.is_file() {
            bytes = bytes.saturating_add(metadata.len());
        }
    }
    bytes
}

fn conversation_disk_breakdown(data_dir: &Path, id: &str) -> (u64, u64, u64) {
    let mut db_bytes = 0u64;
    let mut extra_bytes = 0u64;
    for suffix in [".db", ".db-wal", ".db-shm", ".pb"] {
        if direct_child(&data_dir.join("conversations"), &format!("{id}{suffix}")).is_some() {
            if let Some(metadata) = safe_direct_child_metadata(
                &data_dir.join("conversations"),
                &format!("{id}{suffix}"),
            ) {
                if metadata.is_file() {
                    db_bytes = db_bytes.saturating_add(metadata.len());
                }
            }
        }
    }
    let brain_bytes = direct_child(&data_dir.join("brain"), id)
        .map(|path| directory_bytes_no_follow(&path, 0))
        .unwrap_or(0);
    for (directory, suffix) in [("annotations", ".pbtxt"), ("presence", ".lock")] {
        if direct_child(&data_dir.join(directory), &format!("{id}{suffix}")).is_some() {
            if let Some(metadata) =
                safe_direct_child_metadata(&data_dir.join(directory), &format!("{id}{suffix}"))
            {
                if metadata.is_file() {
                    extra_bytes = extra_bytes.saturating_add(metadata.len());
                }
            }
        }
    }
    (db_bytes, brain_bytes, extra_bytes)
}

fn conversation_disk_bytes(data_dir: &Path, id: &str) -> u64 {
    let (db_bytes, brain_bytes, extra_bytes) = conversation_disk_breakdown(data_dir, id);
    db_bytes
        .saturating_add(brain_bytes)
        .saturating_add(extra_bytes)
}

fn wait_for_primary_db_gone(primary: &Path) -> bool {
    if !primary
        .parent()
        .and_then(safe_lstat)
        .is_some_and(|metadata| metadata.is_dir())
    {
        return false;
    }
    for _ in 0..PRIMARY_DB_RETRIES {
        match lstat(primary) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return true,
            _ => std::thread::sleep(PRIMARY_DB_RETRY_DELAY),
        }
    }
    matches!(lstat(primary), Err(error) if error.kind() == io::ErrorKind::NotFound)
}

fn cleanup_residual_files(data_dir: &Path, id: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    for suffix in [".db-wal", ".db-shm", ".pb"] {
        if let Some(path) = direct_child(&data_dir.join("conversations"), &format!("{id}{suffix}"))
        {
            if let Err(error) = remove_file_no_follow(&path) {
                warnings.push(format!("{id} {suffix}: {error}"));
            }
        }
    }
    if let Some(path) = direct_child(&data_dir.join("brain"), id) {
        if let Err(error) = remove_directory_no_follow(&path) {
            warnings.push(format!("{id} brain: {error}"));
        }
    }
    for (directory, suffix) in [("annotations", ".pbtxt"), ("presence", ".lock")] {
        if let Some(path) = direct_child(&data_dir.join(directory), &format!("{id}{suffix}")) {
            if let Err(error) = remove_file_no_follow(&path) {
                warnings.push(format!("{id} {suffix}: {error}"));
            }
        }
    }
    warnings
}

fn cleanup_result(
    deleted: usize,
    freed_bytes: u64,
    skipped: Vec<CleanupSkip>,
    failures: Vec<Value>,
    warnings: Vec<String>,
) -> Value {
    let ok = failures.is_empty();
    json!({
        "ok": ok,
        "deletedConversations": deleted,
        "freedBytes": freed_bytes,
        "skipped": skipped,
        "failed": failures,
        "warnings": warnings,
        "error": failures.first().and_then(|failure| failure.get("error")).cloned()
    })
}

fn conversation_title(conversation: &Value, id: &str) -> String {
    for candidate in [
        conversation
            .get("annotations")
            .and_then(|annotations| annotations.get("title")),
        conversation.get("title"),
        conversation.get("name"),
        conversation
            .get("state")
            .and_then(|state| state.get("summary")),
    ] {
        if let Some(candidate) = candidate.and_then(Value::as_str) {
            let title = candidate.split_whitespace().collect::<Vec<_>>().join(" ");
            if !title.is_empty() {
                return title.chars().take(80).collect();
            }
        }
    }
    id.to_string()
}

fn timestamp_to_iso(timestamp_ms: i64) -> Option<String> {
    if timestamp_ms <= 0 {
        return None;
    }
    DateTime::from_timestamp_millis(timestamp_ms).map(|timestamp| timestamp.to_rfc3339())
}

fn modified_timestamp_ms(metadata: &Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
}

fn cleanup_reason_label(conversation: &Value, reason: CleanupReason) -> &'static str {
    match reason {
        CleanupReason::Active => "当前打开中",
        CleanupReason::Protected => {
            let annotations = conversation.get("annotations").and_then(Value::as_object);
            let pinned = annotations
                .and_then(|annotations| annotations.get("pinned"))
                .and_then(Value::as_bool)
                == Some(true);
            let starred = annotations
                .and_then(|annotations| annotations.get("starred"))
                .and_then(Value::as_bool)
                == Some(true);
            match (pinned, starred) {
                (true, true) => "已置顶且星标",
                (true, false) => "已置顶",
                (false, true) => "已星标",
                _ => "受保护",
            }
        }
        CleanupReason::Running => "运行中",
        CleanupReason::ChildConversation => "子会话",
        CleanupReason::HasChildren => "存在子会话",
        CleanupReason::Ambiguous => "会话记录重复",
        CleanupReason::NotArchived => "未归档",
        CleanupReason::NotFound => "会话不存在",
        CleanupReason::InvalidId => "会话标识无效",
    }
}

/// Missing official records alone do not prove an artifact is orphaned.
/// Index all GUID-prefixed trajectory files, including unknown future formats.
fn orphan_exclusions(
    data_dir: &Path,
    known_ids: &HashSet<String>,
    active_ids: &HashSet<String>,
) -> Option<HashSet<String>> {
    if !safe_lstat(data_dir)?.is_dir() || !safe_lstat(&data_dir.join("brain"))?.is_dir() {
        return None;
    }
    let conversations = data_dir.join("conversations");
    if !safe_lstat(&conversations)?.is_dir() {
        return None;
    }
    let mut excluded: HashSet<_> = known_ids.union(active_ids).cloned().collect();
    for entry in fs::read_dir(conversations).ok()? {
        let name = entry.ok()?.file_name();
        if let Some((id, _)) = name.to_str()?.split_once('.') {
            if let Some(id) = normalize_guid(&json!(id)) {
                excluded.insert(id);
            }
        }
    }
    Some(excluded)
}

fn orphan_tree_stats(path: &Path, depth: usize) -> Option<(u64, i64)> {
    let metadata = safe_lstat(path)?;
    let mut updated_ms = modified_timestamp_ms(&metadata)?;
    if depth != 0 && metadata.is_file() {
        return Some((metadata.len(), updated_ms));
    }
    if depth > MAX_CHILD_DEPTH || !metadata.is_dir() {
        return None;
    }
    let mut bytes = 0u64;
    for entry in fs::read_dir(path).ok()? {
        let (size, updated) = orphan_tree_stats(&entry.ok()?.path(), depth + 1)?;
        bytes = bytes.saturating_add(size);
        updated_ms = updated_ms.max(updated);
    }
    Some((bytes, updated_ms))
}

/// Shared by listing and deletion. Never remove trajectory files here.
fn orphan_candidate(
    data_dir: &Path,
    id: &str,
    excluded: &HashSet<String>,
) -> Result<(PathBuf, u64, i64), &'static str> {
    if excluded.contains(id) {
        return Err("该目录仍关联现有会话，已跳过");
    }
    let brain_dir = data_dir.join("brain");
    let conversations = data_dir.join("conversations");
    for path in [data_dir, brain_dir.as_path(), conversations.as_path()] {
        if !safe_lstat(path).is_some_and(|metadata| metadata.is_dir()) {
            return Err("数据目录不可用或包含链接，已跳过");
        }
    }
    let brain = direct_child(&brain_dir, id).ok_or("无效产物目录路径")?;
    let (size, updated) = orphan_tree_stats(&brain, 0).ok_or("目录不可读或包含链接，已跳过")?;
    if updated > Utc::now().timestamp_millis() - ORPHAN_MIN_AGE_MS {
        return Err("目录近期刚有写入，安全保护已跳过");
    }
    // Re-check the current file formats after walking the tree.
    for suffix in [".db", ".db-wal", ".db-shm", ".pb"] {
        if !matches!(lstat(&conversations.join(format!("{id}{suffix}"))), Err(e) if e.kind()==io::ErrorKind::NotFound)
        {
            return Err("轨迹文件仍存在或状态不明，已跳过");
        }
    }
    Ok((brain, size, updated))
}

fn scan_orphan_brains(
    data_dir: &Path,
    known_ids: &HashSet<String>,
    active_ids: &HashSet<String>,
) -> Vec<Value> {
    let Some(excluded) = orphan_exclusions(data_dir, known_ids, active_ids) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(data_dir.join("brain")) else {
        return Vec::new();
    };
    let mut orphans = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(id) = normalize_guid(&json!(name)) else {
            continue;
        };
        if !name.eq_ignore_ascii_case(&id) {
            continue;
        }
        let Ok((_, size_bytes, updated_ms)) = orphan_candidate(data_dir, &id, &excluded) else {
            continue;
        };
        orphans.push((
            size_bytes,
            updated_ms,
            json!({
                "id": id,
                "sizeBytes": size_bytes,
                "updatedMs": updated_ms,
                "updatedAt": timestamp_to_iso(updated_ms)
            }),
        ));
    }
    orphans.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    orphans.into_iter().map(|(_, _, item)| item).collect()
}

/// Lists archived root conversations using the same protection decisions as
/// permanent cleanup. Disk inspection and orphan discovery never follow links.
pub fn list_archived(
    data_dir: &Path,
    active_ids: &[String],
    mut service: impl ConversationService,
) -> Value {
    let snapshot = match list_all_conversations(&mut service) {
        Ok(snapshot) => snapshot,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let active = normalized_ids(active_ids);
    let mut roots: HashMap<String, Vec<&Value>> = HashMap::new();
    for conversation in &snapshot {
        let Some(id) = normalize_guid(conversation.get("id").unwrap_or(&Value::Null)) else {
            continue;
        };
        let archived = conversation
            .get("annotations")
            .and_then(|annotations| annotations.get("archived"))
            .and_then(Value::as_bool)
            == Some(true);
        if archived && !is_child_conversation(conversation, &id) {
            roots.entry(id).or_default().push(conversation);
        }
    }
    let known_ids: HashSet<String> = snapshot
        .iter()
        .filter_map(|conversation| normalize_guid(conversation.get("id").unwrap_or(&Value::Null)))
        .collect();
    let mut items = Vec::new();
    for (id, matches) in roots {
        let conversation = matches[0];
        let plan = cleanup_plan(&snapshot, &[id.clone()], active_ids);
        let mut protected_reason = plan
            .skipped
            .first()
            .map(|skip| cleanup_reason_label(conversation, skip.reason).to_string());
        let known_child_count = snapshot
            .iter()
            .filter(|candidate| {
                normalize_guid(candidate.get("id").unwrap_or(&Value::Null)).as_deref()
                    != Some(id.as_str())
                    && references_id(candidate, &id)
            })
            .count();
        let (descendants, child_count) = match collect_descendants(&mut service, &id) {
            Ok(descendants) => {
                let count = descendants.len();
                if count > 0 && protected_reason.is_none() {
                    protected_reason = Some("存在子会话".to_string());
                }
                (descendants, count)
            }
            Err(_) => {
                if protected_reason.is_none() {
                    protected_reason = Some("子会话查询失败".to_string());
                }
                (Vec::new(), known_child_count)
            }
        };
        let mut db_bytes = 0u64;
        let mut brain_bytes = 0u64;
        let mut extra_bytes = 0u64;
        for member in std::iter::once(conversation).chain(descendants.iter()) {
            if let Some(member_id) = normalize_guid(member.get("id").unwrap_or(&Value::Null)) {
                let (db, brain, extra) = conversation_disk_breakdown(data_dir, &member_id);
                db_bytes = db_bytes.saturating_add(db);
                brain_bytes = brain_bytes.saturating_add(brain);
                extra_bytes = extra_bytes.saturating_add(extra);
            }
        }
        let total_bytes = db_bytes
            .saturating_add(brain_bytes)
            .saturating_add(extra_bytes);
        let updated_ms = conversation
            .get("state")
            .and_then(|state| state.get("updateTime"))
            .and_then(parse_timestamp_ms)
            .or_else(|| {
                conversation
                    .get("metadata")
                    .and_then(|metadata| metadata.get("createTime"))
                    .and_then(parse_timestamp_ms)
            })
            .filter(|timestamp| *timestamp > 0)
            .unwrap_or(0);
        items.push((
            updated_ms,
            json!({
                "id": id,
                "title": conversation_title(conversation, &id),
                "updatedAt": timestamp_to_iso(updated_ms),
                "childCount": child_count,
                "dbBytes": db_bytes,
                "brainBytes": brain_bytes,
                "totalBytes": total_bytes,
                "protected": protected_reason.is_some(),
                "protectedReason": protected_reason
            }),
        ));
    }
    items.sort_by(|left, right| {
        right.1["totalBytes"]
            .as_u64()
            .cmp(&left.1["totalBytes"].as_u64())
            .then_with(|| left.0.cmp(&right.0))
            .then_with(|| left.1["id"].as_str().cmp(&right.1["id"].as_str()))
    });
    let items: Vec<Value> = items.into_iter().map(|(_, item)| item).collect();
    let total_bytes = items
        .iter()
        .filter_map(|item| item["totalBytes"].as_u64())
        .fold(0u64, u64::saturating_add);
    let orphan_brains = scan_orphan_brains(data_dir, &known_ids, &active);
    let orphan_total_bytes = orphan_brains
        .iter()
        .filter_map(|item| item["sizeBytes"].as_u64())
        .fold(0u64, u64::saturating_add);
    json!({
        "ok": true,
        "items": items,
        "totalBytes": total_bytes,
        "orphanBrains": orphan_brains,
        "orphanTotalBytes": orphan_total_bytes,
        "scannedAt": Utc::now().timestamp_millis()
    })
}

/// Permanent cleanup of explicitly selected, already-archived root conversations.
///
/// Safety order: validate IDs, sync the token ledger, list a fresh snapshot,
/// apply the pure plan, enumerate children live, call official DeleteConversation,
/// verify `<id>.db` is gone, and only then remove residual artifacts. Disk links
/// and reparse points are never followed.
pub struct ArchiveCleanup;

impl ArchiveCleanup {
    pub fn run(
        data_dir: &Path,
        requested_ids: &[String],
        active_ids: &[String],
        sync_token_usage: impl FnOnce() -> Result<(), String>,
        mut service: impl ConversationService,
    ) -> Value {
        let mut requested = Vec::new();
        let mut seen = HashSet::new();
        let mut invalid = Vec::new();
        for raw in requested_ids {
            if let Some(id) = normalize_guid(&Value::String(raw.clone())) {
                if seen.insert(id.clone()) {
                    requested.push(id);
                }
            } else {
                invalid.push(CleanupSkip {
                    id: raw.clone(),
                    reason: CleanupReason::InvalidId,
                });
            }
        }
        if requested.is_empty() {
            return json!({
                "ok": false,
                "error": "请先勾选要彻底删除的已归档会话",
                "deletedConversations": 0,
                "freedBytes": 0,
                "skipped": invalid,
                "failed": [],
                "warnings": []
            });
        }
        if let Err(error) = sync_token_usage() {
            return cleanup_result(
                0,
                0,
                invalid,
                vec![json!({ "stage": "token-ledger", "error": error })],
                vec![],
            );
        }
        let snapshot = match list_all_conversations(&mut service) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                return cleanup_result(
                    0,
                    0,
                    invalid,
                    vec![json!({ "stage": "list", "error": error })],
                    vec![],
                )
            }
        };
        let plan = cleanup_plan(&snapshot, &requested, active_ids);
        let mut deleted = 0usize;
        let mut freed_bytes = 0u64;
        let mut failures = Vec::new();
        let disk_root_safe = safe_lstat(data_dir).is_some_and(|metadata| metadata.is_dir());
        let mut warnings = if lstat(data_dir).is_ok() && !disk_root_safe {
            vec!["数据目录不是普通目录，已跳过所有磁盘操作".to_string()]
        } else {
            Vec::new()
        };
        let mut skipped = invalid;
        skipped.extend(plan.skipped);
        for id in plan.eligible {
            match has_any_children(&mut service, &id) {
                Ok(true) => {
                    skipped.push(CleanupSkip {
                        id,
                        reason: CleanupReason::HasChildren,
                    });
                    continue;
                }
                Ok(false) => {}
                Err(error) => {
                    failures.push(json!({ "id": id, "stage": "children", "error": error }));
                    continue;
                }
            }
            let before = if disk_root_safe {
                conversation_disk_bytes(data_dir, &id)
            } else {
                0
            };
            if let Err(error) = service.delete_conversation(&id) {
                failures.push(json!({ "id": id, "stage": "rpc", "error": error }));
                continue;
            }
            deleted += 1;
            let primary = direct_child(&data_dir.join("conversations"), &format!("{id}.db"));
            let db_gone =
                disk_root_safe && primary.as_deref().is_some_and(wait_for_primary_db_gone);
            if db_gone {
                warnings.extend(cleanup_residual_files(data_dir, &id));
            } else if disk_root_safe {
                warnings.push(format!("{id} 轨迹库仍被占用，暂未清理产物目录"));
            }
            let after = if disk_root_safe {
                conversation_disk_bytes(data_dir, &id)
            } else {
                0
            };
            freed_bytes = freed_bytes.saturating_add(before.saturating_sub(after));
        }
        cleanup_result(deleted, freed_bytes, skipped, failures, warnings)
    }
}

/// Deletes orphan artifacts only after a fresh official listing proves that
/// the conversation no longer exists. Invalid IDs, list failures, and any link
/// ambiguity fail closed before disk deletion.
pub fn cleanup_orphans(
    data_dir: &Path,
    requested_ids: &[String],
    active_ids: &[String],
    mut service: impl ConversationService,
) -> Value {
    let mut requested = Vec::new();
    let mut seen = HashSet::new();
    let mut invalid = Vec::new();
    for raw in requested_ids {
        if let Some(id) = normalize_guid(&Value::String(raw.clone())) {
            if seen.insert(id.clone()) {
                requested.push(id);
            }
        } else {
            invalid.push(json!({ "id": raw, "stage": "validate", "error": "无效 GUID" }));
        }
    }
    if requested.is_empty() && invalid.is_empty() {
        invalid.push(json!({ "stage": "validate", "error": "请先勾选孤儿产物目录" }));
    }
    if !invalid.is_empty() {
        return json!({
            "ok": false,
            "deletedOrphanBrains": 0, "deletedOrphans": 0,
            "freedBytes": 0,
            "failed": invalid,
            "warnings": []
        });
    }
    let snapshot = match list_all_conversations(&mut service) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            return json!({
                "ok": false,
                "deletedOrphanBrains": 0, "deletedOrphans": 0,
                "freedBytes": 0,
                "failed": [{ "stage": "list", "error": error }],
                "warnings": []
            })
        }
    };
    let known_ids: HashSet<String> = snapshot
        .iter()
        .filter_map(|conversation| normalize_guid(conversation.get("id").unwrap_or(&Value::Null)))
        .collect();
    let excluded = orphan_exclusions(data_dir, &known_ids, &normalized_ids(active_ids));
    let mut deleted_orphan_brains = 0u64;
    let mut freed_bytes = 0u64;
    let mut failed = Vec::new();
    for id in requested {
        let check = excluded
            .as_ref()
            .ok_or("无法确认轨迹文件状态，已跳过")
            .and_then(|excluded| orphan_candidate(data_dir, &id, excluded));
        let (brain_path, before, _) = match check {
            Ok(state) => state,
            Err(error) => {
                failed.push(json!({ "id": id, "stage": "orphan-validate", "error": error }));
                continue;
            }
        };
        match remove_directory_no_follow(&brain_path) {
            Ok(true) => {
                deleted_orphan_brains += 1;
                freed_bytes = freed_bytes.saturating_add(before);
            }
            _ => failed
                .push(json!({ "id": id, "stage": "orphan-remove", "error": "产物目录删除失败" })),
        }
    }
    json!({
        "ok": failed.is_empty(),
        "deletedOrphanBrains": deleted_orphan_brains,
        "deletedOrphans": deleted_orphan_brains,
        "freedBytes": freed_bytes,
        "failed": failed,
        "warnings": []
    })
}

/// Safe cleanup of direct-child `*.log` files strictly larger than 64 MiB.
/// The caller must guarantee AG stays stopped for the duration of this call.
pub struct LogCleaner;

impl LogCleaner {
    pub fn run(log_dir: &Path, running: bool) -> Value {
        if running {
            return json!({ "ok": true, "skipped": "running", "removed": 0, "bytes": 0, "failed": 0 });
        }
        let root = match lstat(log_dir) {
            Ok(metadata) if !metadata_is_link(&metadata) && metadata.is_dir() => metadata,
            Ok(_) => {
                return json!({ "ok": false, "removed": 0, "bytes": 0, "failed": 0, "error": "日志路径不是普通目录" })
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return json!({ "ok": true, "skipped": "missing", "removed": 0, "bytes": 0, "failed": 0 })
            }
            Err(error) => {
                return json!({ "ok": false, "removed": 0, "bytes": 0, "failed": 0, "error": error.to_string() })
            }
        };
        drop(root);
        let entries = match fs::read_dir(log_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return json!({ "ok": true, "skipped": "missing", "removed": 0, "bytes": 0, "failed": 0 })
            }
            Err(error) => {
                return json!({ "ok": false, "removed": 0, "bytes": 0, "failed": 0, "error": error.to_string() })
            }
        };
        let mut candidates = Vec::new();
        for entry in entries {
            let Ok(entry) = entry else { continue };
            if !entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".log")
            {
                continue;
            }
            let Some(metadata) = safe_lstat(&entry.path()) else {
                continue;
            };
            if metadata.is_file() && metadata.len() > LOG_MIN_BYTES {
                candidates.push((entry.path(), metadata.len()));
            }
        }
        if candidates.is_empty() {
            return json!({ "ok": true, "skipped": "threshold", "removed": 0, "bytes": 0, "failed": 0 });
        }
        let mut removed = 0u64;
        let mut bytes = 0u64;
        let mut failed = 0u64;
        for (path, size) in candidates {
            match safe_lstat(&path) {
                Some(metadata) if metadata.is_file() && metadata.len() > LOG_MIN_BYTES => {}
                _ => continue,
            }
            match remove_file_no_follow(&path) {
                Ok(true) => {
                    removed += 1;
                    bytes = bytes.saturating_add(size);
                }
                Ok(false) => {}
                Err(_) => failed += 1,
            }
        }
        json!({
            "ok": failed == 0,
            "removed": removed,
            "bytes": bytes,
            "failed": failed,
            "skipped": if removed == 0 { Some("failed") } else { None }
        })
    }
}

fn token_count(value: &Value) -> Option<u64> {
    number_u64(value).filter(|value| *value <= 9_007_199_254_740_991)
}

fn signed_int(value: &Value) -> Option<i64> {
    number_i64(value).filter(|value| value.unsigned_abs() <= 9_007_199_254_740_991)
}

/// `checkpointIndex == -1` means no compaction; otherwise the count is N + 1.
pub fn resolve_compaction_count(chat_start: Option<&Value>) -> Option<i64> {
    let chat_start = chat_start?.as_object()?;
    let raw_checkpoint = field(chat_start, "checkpointIndex").filter(|value| !value.is_null());
    let raw_start_step = field(chat_start, "startStepIndex").filter(|value| !value.is_null());
    if raw_checkpoint.is_none() && raw_start_step.is_none() {
        return None;
    }
    let checkpoint = raw_checkpoint.and_then(signed_int);
    let start_step = raw_start_step.and_then(signed_int);
    if raw_checkpoint.is_some() && !matches!(checkpoint, Some(-1..=100_000)) {
        return None;
    }
    if start_step.is_some_and(|value| value < 0) {
        return None;
    }
    match checkpoint {
        Some(-1) => Some(0),
        Some(value) => value.checked_add(1),
        None => start_step.filter(|value| *value > 0).map(|_| 1),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub hit_rate: f64,
    pub cache_read_tokens: u64,
    pub total_input_tokens: u64,
}

/// Host usage splits input into non-cached input plus cache-read tokens.
pub fn resolve_cache_stats(usage: &Value) -> Option<CacheStats> {
    let usage = usage.as_object()?;
    let raw_input = field(usage, "inputTokens").filter(|value| !value.is_null());
    let raw_cache_read = field(usage, "cacheReadTokens").filter(|value| !value.is_null());
    if raw_input.is_none() && raw_cache_read.is_none() {
        return None;
    }
    let input = match raw_input {
        None => 0,
        Some(value) => token_count(value)?,
    };
    let cache_read = match raw_cache_read {
        None => 0,
        Some(value) => token_count(value)?,
    };
    let total = input.checked_add(cache_read)?;
    if total == 0 || total > 9_007_199_254_740_991 {
        return None;
    }
    Some(CacheStats {
        hit_rate: cache_read as f64 / total as f64,
        cache_read_tokens: cache_read,
        total_input_tokens: total,
    })
}

pub fn seconds(value: &Value) -> Option<f64> {
    if let Some(raw) = value.as_str() {
        let raw = raw.strip_suffix('s').unwrap_or(raw);
        let valid = if let Some((whole, fraction)) = raw.split_once('.') {
            !whole.is_empty()
                && !fraction.is_empty()
                && whole.bytes().all(|byte| byte.is_ascii_digit())
                && fraction.bytes().all(|byte| byte.is_ascii_digit())
        } else {
            !raw.is_empty() && raw.bytes().all(|byte| byte.is_ascii_digit())
        };
        if !valid {
            return None;
        }
        let seconds = raw.parse::<f64>().ok()?;
        return (seconds.is_finite() && seconds >= 0.0).then_some(seconds);
    }
    if let Some(object) = value.as_object() {
        let whole = field(object, "seconds")
            .filter(|value| !value.is_null())
            .map(token_count)
            .unwrap_or(Some(0))?;
        let nanos = field(object, "nanos")
            .filter(|value| !value.is_null())
            .map(token_count)
            .unwrap_or(Some(0))?;
        if nanos >= 1_000_000_000
            || (field(object, "seconds").is_none() && field(object, "nanos").is_none())
        {
            return None;
        }
        let seconds = whole as f64 + nanos as f64 / 1_000_000_000.0;
        return (seconds.is_finite() && seconds >= 0.0).then_some(seconds);
    }
    let seconds = value.as_f64()?;
    (seconds.is_finite() && seconds >= 0.0).then_some(seconds)
}

fn clean_display(value: &str, max_chars: usize) -> String {
    value.trim().chars().take(max_chars).collect()
}

fn valid_endpoint_model(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 100
        && !value
            .chars()
            .any(|character| character.is_control() || matches!(character, '<' | '>'))
        && !value.to_ascii_uppercase().starts_with("MODEL_PLACEHOLDER_")
}

fn resolve_model_name(chat: &Value, model_map: &HashMap<String, String>) -> Option<String> {
    let direct = [
        chat.get("modelDisplayName"),
        chat.get("modelName"),
        chat.get("usage")
            .and_then(|usage| usage.get("modelDisplayName")),
        chat.get("usage").and_then(|usage| usage.get("modelName")),
        chat.get("chatStartMetadata")
            .and_then(|metadata| metadata.get("modelDisplayName")),
    ];
    for value in direct.into_iter().flatten() {
        if let Some(value) = value.as_str().filter(|value| !value.trim().is_empty()) {
            return Some(clean_display(value, 100));
        }
    }
    let candidates = [
        chat.get("model"),
        chat.get("usage").and_then(|usage| usage.get("model")),
        chat.get("chatStartMetadata")
            .and_then(|metadata| metadata.get("model")),
        chat.get("modelOrAlias")
            .and_then(|alias| alias.get("model")),
        chat.get("modelOrAlias")
            .and_then(|alias| alias.get("alias")),
    ];
    for value in candidates.into_iter().flatten() {
        let Some(value) = value
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if let Some(label) = model_map.get(value) {
            return Some(clean_display(label, 100));
        }
        if !value.to_ascii_uppercase().starts_with("MODEL_PLACEHOLDER_") {
            return Some(clean_display(
                value.strip_prefix("MODEL_").unwrap_or(value),
                100,
            ));
        }
    }
    None
}

fn resolve_endpoint_model(item: &Value) -> Option<String> {
    let chat = item.get("chatModel")?;
    let direct = [
        chat.get("responseModel"),
        chat.get("response_model"),
        chat.get("usage")
            .and_then(|usage| usage.get("responseModel")),
        chat.get("usage")
            .and_then(|usage| usage.get("response_model")),
        chat.get("chatStartMetadata")
            .and_then(|metadata| metadata.get("responseModel")),
        chat.get("chatStartMetadata")
            .and_then(|metadata| metadata.get("response_model")),
        chat.get("servedModel"),
        chat.get("served_model"),
        chat.get("modelEndpoint"),
        chat.get("endpointModel"),
        chat.get("actualModel"),
        chat.get("backendModel"),
        chat.get("modelId"),
        item.get("responseModel"),
        item.get("response_model"),
    ];
    for value in direct.into_iter().flatten() {
        if let Some(value) = value
            .as_str()
            .map(str::trim)
            .filter(|value| valid_endpoint_model(value))
        {
            return Some(value.to_string());
        }
    }
    let candidates = [
        chat.get("usage").and_then(|usage| usage.get("model")),
        chat.get("model"),
        chat.get("chatStartMetadata")
            .and_then(|metadata| metadata.get("model")),
        chat.get("modelOrAlias")
            .and_then(|alias| alias.get("model")),
    ];
    for value in candidates.into_iter().flatten() {
        let Some(value) = value
            .as_str()
            .map(str::trim)
            .filter(|value| valid_endpoint_model(value))
        else {
            continue;
        };
        let generic = value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'/' | b'-')
        }) && value.bytes().any(|byte| byte.is_ascii_alphabetic())
            && value.bytes().any(|byte| matches!(byte, b'-' | b'/' | b':'));
        if generic && !value.to_ascii_uppercase().starts_with("MODEL_") {
            return Some(value.to_string());
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindow {
    pub used_tokens: u64,
    pub max_tokens: Option<u64>,
    pub used_fraction: Option<f64>,
    pub compaction_count: Option<i64>,
    pub model: Option<String>,
    pub endpoint_model: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpeedBasis {
    Response,
    AllOutput,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationSpeed {
    pub tokens_per_second: f64,
    pub ttft_seconds: Option<f64>,
    pub basis: SpeedBasis,
    pub short_sample: bool,
    pub model: Option<String>,
    pub endpoint_model: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextStats {
    pub context: Option<ContextWindow>,
    pub speed: Option<GenerationSpeed>,
    pub cache: Option<CacheStats>,
}

/// Parse the metadata response without reading message contents.
pub fn parse_context_stats(metadata: &Value, model_map: &HashMap<String, String>) -> ContextStats {
    let generators = metadata
        .get("generators")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let latest = generators
        .iter()
        .rev()
        .find(|item| item.get("chatModel").is_some());
    let latest_chat = latest.and_then(|item| item.get("chatModel"));
    let chat_start = latest_chat.and_then(|chat| {
        chat.get("chatStartMetadata")
            .or_else(|| chat.get("chat_start_metadata"))
    });
    let raw_context = chat_start.and_then(|chat| {
        chat.get("contextWindowMetadata")
            .or_else(|| chat.get("context_window_metadata"))
    });
    let used = raw_context
        .and_then(|context| {
            context
                .get("estimatedTokensUsed")
                .or_else(|| context.get("estimated_tokens_used"))
        })
        .and_then(token_count);
    let max = raw_context
        .and_then(|context| {
            context
                .get("maxContextTokens")
                .or_else(|| context.get("max_context_tokens"))
        })
        .and_then(token_count)
        .filter(|max| *max > 0);
    let fallback_model = latest_chat
        .and_then(|chat| resolve_model_name(chat, model_map))
        .or_else(|| {
            generators.iter().rev().find_map(|item| {
                item.get("chatModel")
                    .and_then(|chat| resolve_model_name(chat, model_map))
            })
        });
    let context = used.map(|used_tokens| ContextWindow {
        used_tokens,
        max_tokens: max,
        used_fraction: max.map(|max| used_tokens as f64 / max as f64),
        compaction_count: resolve_compaction_count(chat_start),
        model: fallback_model.clone(),
        endpoint_model: latest.and_then(resolve_endpoint_model),
    });

    let mut seen = HashSet::new();
    let mut speed = None;
    let mut cache = None;
    for (index, item) in generators.iter().enumerate() {
        let Some(chat) = item.get("chatModel") else {
            continue;
        };
        let Some(usage) = chat.get("usage") else {
            continue;
        };
        let identity = usage
            .get("messageId")
            .or_else(|| usage.get("message_id"))
            .or_else(|| item.get("executionId"))
            .or_else(|| item.get("execution_id"))
            .cloned()
            .unwrap_or_else(|| json!(index));
        let identity = match identity {
            Value::String(value) => format!("s:{value}"),
            Value::Number(value) => format!("n:{value}"),
            other => other.to_string(),
        };
        if !seen.insert(identity) {
            continue;
        }
        if let Some(next_cache) = resolve_cache_stats(usage) {
            cache = Some(next_cache);
        }
        let visible = usage
            .get("responseOutputTokens")
            .or_else(|| usage.get("response_output_tokens"))
            .and_then(token_count);
        let output = usage
            .get("outputTokens")
            .or_else(|| usage.get("output_tokens"))
            .and_then(token_count);
        let thinking = usage
            .get("thinkingOutputTokens")
            .or_else(|| usage.get("thinking_output_tokens"))
            .and_then(token_count);
        let tokens = visible.or_else(|| match (output, thinking) {
            (Some(output), Some(thinking)) => Some(output.saturating_sub(thinking)),
            (Some(output), None) => Some(output),
            _ => None,
        });
        let Some(tokens) = tokens else { continue };
        let Some(duration) = chat
            .get("streamingDuration")
            .or_else(|| chat.get("streaming_duration"))
            .and_then(seconds)
            .filter(|value| *value > 0.0)
        else {
            continue;
        };
        let tokens_per_second = tokens as f64 / duration;
        if !tokens_per_second.is_finite() {
            continue;
        }
        speed = Some(GenerationSpeed {
            tokens_per_second,
            ttft_seconds: chat
                .get("timeToFirstToken")
                .or_else(|| chat.get("time_to_first_token"))
                .and_then(seconds),
            basis: if visible.is_some() || (output.is_some() && thinking.is_some()) {
                SpeedBasis::Response
            } else {
                SpeedBasis::AllOutput
            },
            short_sample: duration < 1.0,
            model: resolve_model_name(chat, model_map).or_else(|| fallback_model.clone()),
            endpoint_model: resolve_endpoint_model(item),
        });
    }
    ContextStats {
        context,
        speed,
        cache,
    }
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64;
    let units = ["KB", "MB", "GB"];
    let mut index = 0;
    while value >= 1024.0 && index < units.len() - 1 {
        value /= 1024.0;
        index += 1;
    }
    format!("{value:.1} {}", units[index])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::fs::File;
    use std::rc::Rc;
    use tempfile::tempdir;

    const ID: &str = "11111111-1111-1111-1111-111111111111";
    const ID2: &str = "22222222-2222-2222-2222-222222222222";
    const ID3: &str = "33333333-3333-3333-3333-333333333333";
    const ID4: &str = "44444444-4444-4444-4444-444444444444";

    fn conversation(id: &str, archived: bool) -> Value {
        json!({
            "id": id,
            "annotations": { "archived": archived },
            "metadata": { "rootConversationId": id },
            "state": { "runState": "RUN_STATE_IDLE", "updateTime": "2020-01-01T00:00:00Z" }
        })
    }

    fn active(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| (*id).to_string()).collect()
    }

    #[test]
    fn guid_validation_rejects_traversal_and_malformed_values() {
        for value in [
            "",
            "../x",
            "11111111-1111-1111-1111-11111111111",
            "g1111111-1111-1111-1111-111111111111",
        ] {
            assert!(normalize_guid(&json!(value)).is_none());
        }
        assert_eq!(
            normalize_guid(&json!(ID.to_uppercase())).as_deref(),
            Some(ID)
        );
        assert_eq!(
            normalize_guid(&json!(format!("  {ID}  "))).as_deref(),
            Some(ID)
        );
        assert_eq!(direct_child(Path::new("root"), "../escape"), None);
        assert_eq!(direct_child(Path::new("root"), "nested/file"), None);
        assert_eq!(
            direct_child(Path::new("root"), ID),
            Some(PathBuf::from("root").join(ID))
        );
    }

    #[test]
    fn archive_filters_every_protected_state() {
        let active_ids = HashSet::new();
        let cutoff = DateTime::parse_from_rfc3339("2021-01-01T00:00:00Z")
            .unwrap()
            .timestamp_millis();
        let cases = [
            (json!({ "id": "../bad" }), ArchiveReason::Invalid),
            (
                json!({ "id": ID, "annotations": { "archived": true } }),
                ArchiveReason::Archived,
            ),
            (
                json!({ "id": ID, "annotations": { "pinned": true } }),
                ArchiveReason::Protected,
            ),
            (
                json!({ "id": ID, "annotations": { "starred": true } }),
                ArchiveReason::Protected,
            ),
            (
                json!({ "id": ID, "metadata": { "parentConversationId": ID2 } }),
                ArchiveReason::Child,
            ),
            (
                json!({ "id": ID, "metadata": { "parentConversationId": 123 } }),
                ArchiveReason::Child,
            ),
            (
                json!({ "id": ID, "metadata": { "rootConversationId": 123 } }),
                ArchiveReason::Child,
            ),
            (
                json!({ "id": ID, "state": { "runState": "RUN_STATE_RUNNING" } }),
                ArchiveReason::Running,
            ),
            (
                json!({ "id": ID, "state": { "runState": "RUN_STATE_CANCELLING" } }),
                ArchiveReason::Running,
            ),
            (
                json!({ "id": ID, "state": { "runState": "UNKNOWN" } }),
                ArchiveReason::Running,
            ),
            (json!({ "id": ID, "state": {} }), ArchiveReason::MissingTime),
            (
                json!({ "id": ID, "state": { "updateTime": "not-a-date" } }),
                ArchiveReason::MissingTime,
            ),
            (
                json!({ "id": ID, "state": { "updateTime": "2022-01-01T00:00:00Z" } }),
                ArchiveReason::Recent,
            ),
        ];
        for (conversation, reason) in cases {
            assert_eq!(
                evaluate_archivable(&conversation, cutoff, &active_ids).reason,
                reason
            );
        }
        let idle = conversation(ID, false);
        let check = evaluate_archivable(&idle, cutoff, &HashSet::new());
        assert!(check.eligible);
        assert_eq!(check.id.as_deref(), Some(ID));
        assert!(
            evaluate_archivable(&idle, check.updated_ms.unwrap(), &HashSet::new()).eligible,
            "cutoff is inclusive"
        );
        assert_eq!(
            evaluate_archivable(&idle, cutoff, &HashSet::from([ID.to_string()])).reason,
            ArchiveReason::Open
        );
    }

    #[test]
    fn archive_candidates_normalize_deduplicate_and_cap() {
        let cutoff = DateTime::parse_from_rfc3339("2021-01-01T00:00:00Z")
            .unwrap()
            .timestamp_millis();
        let mut conversations = vec![
            conversation(ID, false),
            conversation(ID.to_uppercase().as_str(), false),
        ];
        for index in 0..MAX_ARCHIVES_PER_PASS + 10 {
            conversations.push(conversation(
                &format!("{index:08x}-1111-1111-1111-111111111111"),
                false,
            ));
        }
        let candidates = archive_candidates(&conversations, &[], cutoff);
        assert_eq!(candidates.len(), MAX_ARCHIVES_PER_PASS);
        assert_eq!(candidates[0]["id"], ID);
        let unique: HashSet<_> = candidates
            .iter()
            .map(|value| value["id"].as_str().unwrap())
            .collect();
        assert_eq!(unique.len(), candidates.len());
    }

    #[test]
    fn auto_archive_validates_days_and_counts_rpc_failures() {
        let old = conversation(ID, false);
        let result = AutoArchive::run(0, &[old.clone()], &[], |_| Ok(()));
        assert_eq!(result["ok"], false);
        let calls = Rc::new(RefCell::new(Vec::new()));
        let recorded = calls.clone();
        let result = AutoArchive::run(7, &[old], &[], move |id| {
            recorded.borrow_mut().push(id.to_string());
            if id == ID {
                Err("rpc failed".to_string())
            } else {
                Ok(())
            }
        });
        assert_eq!(result["scanned"], 1);
        assert_eq!(result["archived"], 0);
        assert_eq!(result["failed"], 1);
        assert_eq!(result["ok"], false);
        assert_eq!(calls.borrow().as_slice(), &[ID]);
    }

    #[test]
    fn cleanup_plan_fails_closed_for_all_unsafe_states() {
        let cases = [
            (conversation(ID, false), CleanupReason::NotArchived),
            (
                json!({ "id": ID, "annotations": { "archived": true, "pinned": true } }),
                CleanupReason::Protected,
            ),
            (
                json!({ "id": ID, "annotations": { "archived": true, "starred": true } }),
                CleanupReason::Protected,
            ),
            (
                json!({ "id": ID, "annotations": { "archived": true }, "state": { "runState": "RUN_STATE_RUNNING" } }),
                CleanupReason::Running,
            ),
            (
                json!({ "id": ID, "annotations": { "archived": true }, "metadata": { "parentConversationId": ID2 } }),
                CleanupReason::ChildConversation,
            ),
            (
                json!({ "id": ID, "annotations": { "archived": true }, "metadata": { "rootConversationId": ID2 } }),
                CleanupReason::ChildConversation,
            ),
        ];
        for (conversation, reason) in cases {
            let plan = cleanup_plan(&[conversation], &active(&[ID]), &[]);
            assert!(plan.eligible.is_empty());
            assert_eq!(plan.skipped[0].reason, reason);
        }
        assert_eq!(
            cleanup_plan(&[conversation(ID, true)], &active(&[ID]), &active(&[ID])).skipped[0]
                .reason,
            CleanupReason::Active
        );
        assert_eq!(
            cleanup_plan(&[], &active(&[ID]), &[]).skipped[0].reason,
            CleanupReason::NotFound
        );
        assert_eq!(
            cleanup_plan(&[conversation(ID, true)], &active(&["../bad"]), &[]).skipped[0].reason,
            CleanupReason::InvalidId
        );
        let plan = cleanup_plan(
            &[conversation(ID, true), conversation(ID, true)],
            &active(&[ID]),
            &[],
        );
        assert_eq!(plan.skipped[0].reason, CleanupReason::Ambiguous);
        let child = json!({ "id": ID2, "metadata": { "parentConversationId": ID.to_uppercase() } });
        let plan = cleanup_plan(&[conversation(ID, true), child], &active(&[ID]), &[]);
        assert_eq!(plan.skipped[0].reason, CleanupReason::HasChildren);
        let root_child = json!({ "id": ID2, "metadata": { "rootConversationId": ID } });
        assert_eq!(
            cleanup_plan(&[conversation(ID, true), root_child], &active(&[ID]), &[]).skipped[0]
                .reason,
            CleanupReason::HasChildren
        );
    }

    #[test]
    fn cleanup_plan_accepts_only_a_safe_root_and_deduplicates_requests() {
        let plan = cleanup_plan(
            &[conversation(ID, true)],
            &active(&[ID, ID, "invalid"]),
            &[],
        );
        assert_eq!(plan.eligible, vec![ID.to_string()]);
        assert_eq!(plan.skipped.len(), 1);
        assert_eq!(plan.skipped[0].reason, CleanupReason::InvalidId);
    }

    #[derive(Default)]
    struct MockService {
        conversations: Vec<Value>,
        pages: VecDeque<Value>,
        deleted: Vec<String>,
        children: HashMap<String, Vec<Value>>,
        fail_delete: bool,
        leave_primary: bool,
        endless_child_pages: bool,
        page_counter: usize,
        data_dir: Option<PathBuf>,
        events: Rc<RefCell<Vec<String>>>,
    }

    impl ConversationService for MockService {
        fn list_conversations(&mut self, request: Value) -> Result<Value, String> {
            if let Some(parent) = request.get("parentConversationId").and_then(Value::as_str) {
                if self.endless_child_pages {
                    self.page_counter += 1;
                    return Ok(json!({
                        "conversations": [],
                        "nextPageToken": format!("page-{}", self.page_counter)
                    }));
                }
                return Ok(
                    json!({ "conversations": self.children.get(parent).cloned().unwrap_or_default() }),
                );
            }
            if let Some(page) = self.pages.pop_front() {
                return Ok(page);
            }
            Ok(json!({ "conversations": self.conversations.clone() }))
        }

        fn delete_conversation(&mut self, id: &str) -> Result<Value, String> {
            self.events.borrow_mut().push(format!("delete:{id}"));
            if self.fail_delete {
                return Err("rpc failed".to_string());
            }
            self.deleted.push(id.to_string());
            if !self.leave_primary {
                if let Some(directory) = &self.data_dir {
                    let _ =
                        fs::remove_file(directory.join("conversations").join(format!("{id}.db")));
                }
            }
            Ok(json!({ "ok": true }))
        }
    }

    fn disk_fixture(root: &Path, id: &str) {
        for directory in ["conversations", "brain", "annotations", "presence"] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        fs::write(root.join("conversations").join(format!("{id}.db")), b"db").unwrap();
        fs::write(
            root.join("conversations").join(format!("{id}.db-wal")),
            b"wal",
        )
        .unwrap();
        fs::write(root.join("annotations").join(format!("{id}.pbtxt")), b"ann").unwrap();
        fs::write(root.join("presence").join(format!("{id}.lock")), b"lock").unwrap();
        fs::create_dir_all(root.join("brain").join(id).join("nested")).unwrap();
        fs::write(
            root.join("brain").join(id).join("nested").join("artifact"),
            b"brain",
        )
        .unwrap();
    }

    #[test]
    fn archive_cleanup_syncs_ledger_before_rpc_and_cleans_only_after_primary_gone() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let events = Rc::new(RefCell::new(Vec::new()));
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            data_dir: Some(directory.path().to_path_buf()),
            events: events.clone(),
            ..Default::default()
        };
        let sync_events = events.clone();
        let result = ArchiveCleanup::run(
            directory.path(),
            &active(&[ID]),
            &[],
            move || {
                sync_events.borrow_mut().push("sync".to_string());
                Ok(())
            },
            service,
        );
        assert_eq!(result["deletedConversations"], 1);
        assert_eq!(events.borrow()[0], "sync");
        assert_eq!(events.borrow()[1], format!("delete:{ID}"));
        assert!(result["warnings"].as_array().unwrap().is_empty());
        assert!(!directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
        assert!(!directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db-wal"))
            .exists());
        assert!(!directory.path().join("brain").join(ID).exists());
        assert!(!directory
            .path()
            .join("annotations")
            .join(format!("{ID}.pbtxt"))
            .exists());
        assert!(!directory
            .path()
            .join("presence")
            .join(format!("{ID}.lock"))
            .exists());
    }

    #[test]
    fn archive_cleanup_aborts_before_rpc_or_disk_when_ledger_sync_fails() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            ..Default::default()
        };
        let result = ArchiveCleanup::run(
            directory.path(),
            &active(&[ID]),
            &[],
            || Err("ledger failed".to_string()),
            service,
        );
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "token-ledger");
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
        assert!(directory.path().join("brain").join(ID).exists());
    }

    #[test]
    fn archive_cleanup_keeps_residuals_when_primary_db_remains() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            leave_primary: true,
            data_dir: Some(directory.path().to_path_buf()),
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["deletedConversations"], 1);
        assert!(!result["warnings"].as_array().unwrap().is_empty());
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db-wal"))
            .exists());
        assert!(directory.path().join("brain").join(ID).exists());
    }

    #[test]
    fn archive_cleanup_rpc_failure_never_touches_disk() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            fail_delete: true,
            data_dir: Some(directory.path().to_path_buf()),
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["deletedConversations"], 0);
        assert_eq!(result["failed"][0]["stage"], "rpc");
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
        assert!(directory.path().join("brain").join(ID).exists());
    }

    #[test]
    fn archive_cleanup_blocks_children_and_untrusted_child_queries() {
        let directory = tempdir().unwrap();
        let child = json!({ "id": ID2, "metadata": { "parentConversationId": ID } });
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            children: HashMap::from([(ID.to_string(), vec![child])]),
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["deletedConversations"], 0);
        assert_eq!(result["skipped"][0]["reason"], "has_children");

        let unrelated = json!({ "id": ID2, "metadata": { "parentConversationId": ID3 } });
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            children: HashMap::from([(ID.to_string(), vec![unrelated])]),
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "children");
    }

    #[test]
    fn archive_cleanup_rejects_repeated_pagination_tokens() {
        let service = MockService {
            pages: VecDeque::from([
                json!({ "conversations": [conversation(ID, true)], "nextPageToken": "same" }),
                json!({ "conversations": [], "nextPageToken": "same" }),
            ]),
            ..Default::default()
        };
        let result =
            ArchiveCleanup::run(Path::new("unused"), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "list");
    }

    #[test]
    fn archive_cleanup_rejects_incomplete_child_pagination() {
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            endless_child_pages: true,
            ..Default::default()
        };
        let result =
            ArchiveCleanup::run(Path::new("unused"), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "children");
        assert_eq!(result["deletedConversations"], 0);
    }

    #[test]
    fn archive_cleanup_requires_an_explicit_selection() {
        let service = MockService::default();
        let result = ArchiveCleanup::run(Path::new("unused"), &[], &[], || Ok(()), service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["deletedConversations"], 0);
    }

    #[cfg(unix)]
    #[test]
    fn archive_cleanup_does_not_follow_residual_directory_symlinks() {
        use std::os::unix::fs::symlink;
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let outside = tempdir().unwrap();
        let marker = outside.path().join("marker");
        fs::write(&marker, b"keep").unwrap();
        let link = directory.path().join("brain").join(ID).join("link");
        symlink(outside.path(), &link).unwrap();
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            data_dir: Some(directory.path().to_path_buf()),
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["deletedConversations"], 1);
        assert!(!result["warnings"].as_array().unwrap().is_empty());
        assert!(marker.exists(), "linked target must not be deleted");
        assert!(
            symlink_metadata(&link).is_ok(),
            "the link itself must be left alone"
        );
    }

    #[cfg(unix)]
    #[test]
    fn archive_cleanup_does_not_traverse_linked_data_subdirectories() {
        use std::os::unix::fs::symlink;
        let directory = tempdir().unwrap();
        fs::create_dir(directory.path().join("brain")).unwrap();
        let outside = tempdir().unwrap();
        let conversations = outside.path().join("conversations");
        fs::create_dir(&conversations).unwrap();
        fs::write(conversations.join(format!("{ID}.db")), b"keep-db").unwrap();
        fs::write(conversations.join(format!("{ID}.db-wal")), b"keep-wal").unwrap();
        symlink(&conversations, directory.path().join("conversations")).unwrap();
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            ..Default::default()
        };
        let result = ArchiveCleanup::run(directory.path(), &active(&[ID]), &[], || Ok(()), service);
        assert_eq!(result["deletedConversations"], 1);
        assert!(!result["warnings"].as_array().unwrap().is_empty());
        assert!(conversations.join(format!("{ID}.db")).exists());
        assert!(conversations.join(format!("{ID}.db-wal")).exists());
    }

    #[test]
    fn list_archived_returns_v4_shape_and_discovers_only_unrecorded_orphans() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        old_brain_fixture(directory.path(), ID4);
        let mut pinned = conversation(ID2, true);
        pinned["annotations"]["pinned"] = json!(true);
        pinned["name"] = json!("  Pinned   title  ");
        let service = MockService {
            conversations: vec![conversation(ID, true), pinned, conversation(ID3, false)],
            ..Default::default()
        };
        let result = list_archived(directory.path(), &[], service);
        assert_eq!(result["ok"], true);
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        let safe = items.iter().find(|item| item["id"] == ID).unwrap();
        assert_eq!(safe["title"], ID);
        assert_eq!(safe["childCount"], 0);
        assert_eq!(safe["dbBytes"], 5);
        assert_eq!(safe["brainBytes"], 5);
        assert_eq!(safe["totalBytes"], 17);
        assert_eq!(safe["protected"], false);
        assert_eq!(safe["protectedReason"], Value::Null);
        assert!(safe["updatedAt"].is_string());
        let pinned = items.iter().find(|item| item["id"] == ID2).unwrap();
        assert_eq!(pinned["title"], "Pinned title");
        assert_eq!(pinned["protected"], true);
        assert_eq!(pinned["protectedReason"], "已置顶");
        assert_eq!(result["totalBytes"], 17);
        let orphans = result["orphanBrains"].as_array().unwrap();
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0]["id"], ID4);
        assert_eq!(orphans[0]["sizeBytes"], 5);
        assert!(orphans[0]["updatedAt"].is_string());
        assert_eq!(result["orphanTotalBytes"], 5);
        assert!(result["scannedAt"].is_number());
    }

    #[test]
    fn list_archived_counts_children_and_protects_the_whole_tree() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        disk_fixture(directory.path(), ID2);
        let mut child = conversation(ID2, true);
        child["metadata"] = json!({ "parentConversationId": ID, "rootConversationId": ID });
        let service = MockService {
            conversations: vec![conversation(ID, true), child.clone()],
            children: HashMap::from([(ID.to_string(), vec![child])]),
            ..Default::default()
        };
        let result = list_archived(directory.path(), &[], service);
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], ID);
        assert_eq!(items[0]["childCount"], 1);
        assert_eq!(items[0]["protected"], true);
        assert_eq!(items[0]["protectedReason"], "存在子会话");
        assert_eq!(items[0]["totalBytes"], 34);
    }

    #[test]
    fn list_archived_uses_delete_protection_for_active_roots() {
        let directory = tempdir().unwrap();
        let service = MockService {
            conversations: vec![conversation(ID, true)],
            ..Default::default()
        };
        let result = list_archived(directory.path(), &active(&[ID]), service);
        assert_eq!(result["items"][0]["protected"], true);
        assert_eq!(result["items"][0]["protectedReason"], "当前打开中");
    }

    #[test]
    fn list_archived_fails_closed_on_official_list_errors() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService {
            pages: VecDeque::from([json!({ "conversations": "invalid" })]),
            ..Default::default()
        };
        let result = list_archived(directory.path(), &[], service);
        assert_eq!(result["ok"], false);
        assert!(result["error"].is_string());
    }

    fn old_brain_fixture(root: &Path, id: &str) -> PathBuf {
        fs::create_dir_all(root.join("conversations")).unwrap();
        let brain = root.join("brain").join(id);
        let nested = brain.join("nested");
        let artifact = nested.join("artifact");
        fs::create_dir_all(&nested).unwrap();
        fs::write(&artifact, b"hello").unwrap();
        let old = SystemTime::now() - Duration::from_secs(1200);
        for path in [&artifact, &nested, &brain] {
            #[cfg(windows)]
            let file = {
                use std::os::windows::fs::OpenOptionsExt;
                // FILE_WRITE_ATTRIBUTES and FILE_FLAG_BACKUP_SEMANTICS for directories.
                fs::OpenOptions::new()
                    .read(true)
                    .access_mode(0x100)
                    .custom_flags(0x02000000)
                    .open(path)
                    .unwrap()
            };
            #[cfg(not(windows))]
            let file = File::open(path).unwrap();
            file.set_modified(old).unwrap();
        }
        brain
    }

    #[test]
    fn cleanup_orphans_removes_only_old_unrecorded_brain_without_trajectory() {
        let directory = tempdir().unwrap();
        let brain = old_brain_fixture(directory.path(), ID);
        let result = cleanup_orphans(
            directory.path(),
            &active(&[ID]),
            &[],
            MockService::default(),
        );
        assert_eq!(result["ok"], true);
        assert_eq!(result["deletedOrphanBrains"], 1);
        assert_eq!(result["deletedOrphans"], 1);
        assert_eq!(result["freedBytes"], 5);
        assert_eq!(result["failed"].as_array().unwrap().len(), 0);
        assert!(!brain.exists());
    }

    #[test]
    fn orphan_listing_and_cleanup_reject_trajectory_even_after_listing() {
        for suffix in [".db", ".db-wal", ".db-shm", ".pb", ".DB", ".future"] {
            let directory = tempdir().unwrap();
            let root = directory.path();
            let brain = old_brain_fixture(root, ID);
            assert_eq!(
                list_archived(root, &[], MockService::default())["orphanBrains"][0]["id"],
                ID
            );
            let trajectory = root.join("conversations").join(format!("{ID}{suffix}"));
            fs::write(&trajectory, b"keep").unwrap();
            assert_eq!(
                list_archived(root, &[], MockService::default())["orphanBrains"],
                json!([])
            );
            let result = cleanup_orphans(root, &active(&[ID]), &[], MockService::default());
            assert_eq!(result["ok"], false);
            assert_eq!(result["deletedOrphans"], 0);
            assert_eq!(result["freedBytes"], 0);
            assert!(brain.join("nested/artifact").exists());
            assert_eq!(fs::read(trajectory).unwrap(), b"keep");
        }
    }

    #[test]
    fn orphan_listing_and_cleanup_reject_recent_writes_and_open_conversations() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let open = old_brain_fixture(root, ID);
        let recent = old_brain_fixture(root, ID2);
        fs::write(recent.join("nested/artifact"), b"just updated").unwrap();
        let active_ids = active(&[ID]);
        assert_eq!(
            list_archived(root, &active_ids, MockService::default())["orphanBrains"],
            json!([])
        );
        let result = cleanup_orphans(
            root,
            &active(&[ID, ID2]),
            &active_ids,
            MockService::default(),
        );
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"].as_array().unwrap().len(), 2);
        assert_eq!(result["deletedOrphans"], 0);
        assert!(open.exists());
        assert!(recent.exists());
    }

    #[test]
    fn cleanup_orphans_rejects_invalid_ids_and_existing_official_records() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService::default();
        let result = cleanup_orphans(directory.path(), &active(&["../bad", ID]), &[], service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "validate");
        assert!(directory.path().join("brain").join(ID).exists());

        let service = MockService {
            conversations: vec![conversation(ID, false)],
            ..Default::default()
        };
        let result = cleanup_orphans(directory.path(), &active(&[ID]), &[], service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "orphan-validate");
        assert!(directory.path().join("brain").join(ID).exists());
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
    }

    #[test]
    fn cleanup_orphans_aborts_before_disk_on_official_list_failure() {
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let service = MockService {
            pages: VecDeque::from([json!({ "conversations": "invalid" })]),
            ..Default::default()
        };
        let result = cleanup_orphans(directory.path(), &active(&[ID]), &[], service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "list");
        assert!(directory.path().join("brain").join(ID).exists());
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_orphans_fails_closed_on_link_ambiguity() {
        use std::os::unix::fs::symlink;
        let directory = tempdir().unwrap();
        disk_fixture(directory.path(), ID);
        let outside = tempdir().unwrap();
        let marker = outside.path().join("marker");
        fs::write(&marker, b"keep").unwrap();
        symlink(
            outside.path(),
            directory.path().join("brain").join(ID).join("link"),
        )
        .unwrap();
        let service = MockService::default();
        let result = cleanup_orphans(directory.path(), &active(&[ID]), &[], service);
        assert_eq!(result["ok"], false);
        assert_eq!(result["failed"][0]["stage"], "orphan-validate");
        assert!(marker.exists());
        assert!(directory
            .path()
            .join("conversations")
            .join(format!("{ID}.db"))
            .exists());
        assert!(directory.path().join("brain").join(ID).exists());
    }

    #[test]
    fn log_cleaner_skips_when_running_or_missing() {
        let directory = tempdir().unwrap();
        let log = directory.path().join("large.log");
        File::create(&log)
            .unwrap()
            .set_len(LOG_MIN_BYTES + 1)
            .unwrap();
        let result = LogCleaner::run(directory.path(), true);
        assert_eq!(result["skipped"], "running");
        assert!(log.exists());
        let missing = LogCleaner::run(&directory.path().join("missing"), false);
        assert_eq!(missing["skipped"], "missing");
    }

    #[test]
    fn log_cleaner_only_removes_direct_regular_logs_strictly_over_threshold() {
        let directory = tempdir().unwrap();
        let exact = directory.path().join("exact.log");
        let large = directory.path().join("large.LOG");
        let small = directory.path().join("small.log");
        let other = directory.path().join("large.txt");
        File::create(&exact)
            .unwrap()
            .set_len(LOG_MIN_BYTES)
            .unwrap();
        File::create(&large)
            .unwrap()
            .set_len(LOG_MIN_BYTES + 1)
            .unwrap();
        File::create(&small).unwrap().set_len(1).unwrap();
        File::create(&other)
            .unwrap()
            .set_len(LOG_MIN_BYTES + 1)
            .unwrap();
        let nested = directory.path().join("nested");
        fs::create_dir(&nested).unwrap();
        let nested_log = nested.join("large.log");
        File::create(&nested_log)
            .unwrap()
            .set_len(LOG_MIN_BYTES + 1)
            .unwrap();
        fs::create_dir(directory.path().join("directory.log")).unwrap();

        let result = LogCleaner::run(directory.path(), false);
        assert_eq!(result["removed"], 1);
        assert_eq!(result["bytes"], LOG_MIN_BYTES + 1);
        assert_eq!(result["failed"], 0);
        assert!(exact.exists());
        assert!(small.exists());
        assert!(other.exists());
        assert!(nested_log.exists());
        assert!(!large.exists());
    }

    #[cfg(unix)]
    #[test]
    fn log_cleaner_does_not_follow_file_or_root_symlinks() {
        use std::os::unix::fs::symlink;
        let directory = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let target = outside.path().join("target.log");
        File::create(&target)
            .unwrap()
            .set_len(LOG_MIN_BYTES + 1)
            .unwrap();
        symlink(&target, directory.path().join("linked.log")).unwrap();
        let root_link = outside.path().join("logs");
        symlink(directory.path(), &root_link).unwrap();
        assert_eq!(LogCleaner::run(directory.path(), false)["removed"], 0);
        assert_eq!(LogCleaner::run(&root_link, false)["ok"], false);
        assert!(target.exists());
    }

    #[test]
    fn timestamp_and_compaction_boundaries_match_protobuf_semantics() {
        assert_eq!(
            parse_timestamp_ms(&json!({ "seconds": "2", "nanos": 345000000 })),
            Some(2345)
        );
        assert_eq!(
            parse_timestamp_ms(&json!({ "seconds": 2, "nanos": 1000000000 })),
            None
        );
        assert_eq!(parse_timestamp_ms(&json!({ "seconds": 0 })), None);
        assert_eq!(parse_timestamp_ms(&json!(2)), None);
        assert_eq!(resolve_compaction_count(Some(&json!({}))), None);
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "checkpointIndex": -1 }))),
            Some(0)
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "checkpointIndex": 0 }))),
            Some(1)
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "checkpoint_index": 4 }))),
            Some(5)
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "startStepIndex": 3 }))),
            Some(1)
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "startStepIndex": 0 }))),
            None
        );
        assert_eq!(
            resolve_compaction_count(Some(
                &json!({ "checkpointIndex": null, "startStepIndex": 2 })
            )),
            Some(1)
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "checkpointIndex": -2 }))),
            None
        );
        assert_eq!(
            resolve_compaction_count(Some(&json!({ "checkpointIndex": 100001 }))),
            None
        );
    }

    #[test]
    fn cache_stats_validate_tokens_and_overflow() {
        let stats = resolve_cache_stats(&json!({ "inputTokens": "30", "cache_read_tokens": "70" }))
            .unwrap();
        assert_eq!(stats.total_input_tokens, 100);
        assert_eq!(stats.cache_read_tokens, 70);
        assert!((stats.hit_rate - 0.7).abs() < f64::EPSILON);
        assert_eq!(
            resolve_cache_stats(&json!({ "inputTokens": 10 }))
                .unwrap()
                .hit_rate,
            0.0
        );
        assert_eq!(
            resolve_cache_stats(&json!({ "inputTokens": null, "cacheReadTokens": 1 }))
                .unwrap()
                .hit_rate,
            1.0
        );
        assert!(resolve_cache_stats(&json!({})).is_none());
        assert!(resolve_cache_stats(&json!({ "inputTokens": 0 })).is_none());
        assert!(resolve_cache_stats(&json!({ "inputTokens": -1 })).is_none());
        assert!(resolve_cache_stats(&json!({ "inputTokens": 1.5 })).is_none());
        assert!(
            resolve_cache_stats(&json!({ "inputTokens": u64::MAX, "cacheReadTokens": 1 }))
                .is_none()
        );
    }

    #[test]
    fn context_stats_parse_latest_compaction_and_latest_unique_cache_and_speed() {
        let metadata = json!({
            "generators": [
                { "executionId": "a", "chatModel": {
                    "usage": { "messageId": "a", "inputTokens": 10, "cacheReadTokens": 10 },
                    "model": "MODEL_PLACEHOLDER_X"
                }},
                { "executionId": "b", "chatModel": {
                    "chatStartMetadata": {
                        "checkpointIndex": 1,
                        "contextWindowMetadata": { "estimatedTokensUsed": "250", "maxContextTokens": 1000 },
                        "modelDisplayName": "Model B"
                    },
                    "usage": { "messageId": "b", "inputTokens": 25, "cacheReadTokens": 75, "responseOutputTokens": "12" },
                    "responseOutputTokens": "12",
                    "streamingDuration": "2s",
                    "timeToFirstToken": { "seconds": "0", "nanos": 500000000 },
                    "responseModel": "provider/model-b"
                }},
                { "executionId": "c", "chatModel": {
                    "chatStartMetadata": {
                        "checkpointIndex": 1,
                        "contextWindowMetadata": { "estimatedTokensUsed": 250, "maxContextTokens": 1000 },
                        "modelDisplayName": "Model C"
                    },
                    "usage": { "messageId": "b", "inputTokens": 0, "cacheReadTokens": 100, "outputTokens": 8, "thinkingOutputTokens": 3 },
                    "streamingDuration": "0.5s",
                    "modelName": "Model C",
                    "responseModel": "provider/model-c"
                }}
            ]
        });
        let stats = parse_context_stats(&metadata, &HashMap::new());
        let context = stats.context.unwrap();
        assert_eq!(context.used_tokens, 250);
        assert_eq!(context.max_tokens, Some(1000));
        assert_eq!(context.used_fraction, Some(0.25));
        assert_eq!(context.compaction_count, Some(2));
        assert_eq!(context.model.as_deref(), Some("Model C"));
        assert_eq!(context.endpoint_model.as_deref(), Some("provider/model-c"));
        let cache = stats.cache.unwrap();
        assert_eq!(cache.cache_read_tokens, 75);
        assert_eq!(cache.hit_rate, 0.75);
        assert_eq!(
            json!(cache),
            json!({"hitRate":0.75,"cacheReadTokens":75,"totalInputTokens":100})
        );
        let speed = stats.speed.unwrap();
        assert_eq!(speed.tokens_per_second, 6.0);
        assert_eq!(speed.ttft_seconds, Some(0.5));
        assert_eq!(speed.basis, SpeedBasis::Response);
        assert!(!speed.short_sample);
        assert_eq!(speed.model.as_deref(), Some("Model B"));
        assert_eq!(speed.endpoint_model.as_deref(), Some("provider/model-b"));
    }

    #[test]
    fn context_stats_handle_absent_invalid_and_aliased_fields() {
        assert_eq!(
            parse_context_stats(&json!({}), &HashMap::new()),
            ContextStats::default()
        );
        let metadata = json!({ "generators": [{ "chatModel": {
            "chatStartMetadata": {
                "checkpoint_index": -1,
                "context_window_metadata": { "estimated_tokens_used": 0, "max_context_tokens": 0 }
            },
            "usage": { "input_tokens": 0, "cache_read_tokens": 0 },
            "modelOrAlias": { "model": "MODEL_INTERNAL" },
            "streamingDuration": "0s",
            "timeToFirstToken": "-1s"
        }}] });
        let model_map =
            HashMap::from([("MODEL_INTERNAL".to_string(), "Friendly Model".to_string())]);
        let stats = parse_context_stats(&metadata, &model_map);
        let context = stats.context.as_ref().unwrap();
        assert_eq!(context.model.as_deref(), Some("Friendly Model"));
        assert_eq!(context.compaction_count, Some(0));
        assert!(stats.cache.is_none());
        assert!(stats.speed.is_none());
        assert!(seconds(&json!({ "seconds": 1, "nanos": 1000000000 })).is_none());
        assert!(seconds(&json!({})).is_none());
        assert_eq!(seconds(&json!("1.25s")), Some(1.25));
    }
}
