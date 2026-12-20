use crate::backend::common::AppResult;
use crate::backend::storage;
use chrono::{DateTime, Duration, NaiveDate, TimeZone, Utc};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const TOKEN_LEDGER_SCHEMA: u64 = 2;
const SKILL_LEDGER_SCHEMA: u64 = 1;
const MAX_DAILY_DAYS: usize = 30;
const FRONTMATTER_READ_BYTES: usize = 4096;

/// Split a model identifier into the family and effort labels used by the v4 API.
pub fn normalize_model_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(*c as u32, 0..=0x1f | 0x7f) && *c != '<' && *c != '>')
        .take(100)
        .collect::<String>()
        .to_lowercase();
    if cleaned.is_empty() {
        "unknown".into()
    } else {
        cleaned
    }
}

pub fn format_base_model_name(base_id: &str) -> String {
    let base = base_id.trim().to_lowercase();
    if base.is_empty() || base == "unknown" {
        return "未标注（子代理/早期记录）".into();
    }
    let claude = Regex::new(r"^(claude-(?:opus|sonnet|haiku))-(\d+)-(\d+)$").unwrap();
    let base = claude.replace(&base, "$1-$2.$3").into_owned();
    let gemini = Regex::new(r"^(gemini)-(\d+)-(\d+)(.*)$").unwrap();
    let base = gemini.replace(&base, "$1-$2.$3$4").into_owned();
    let gpt = Regex::new(r"^(gpt)-(\d+)-(\d+)$").unwrap();
    let base = gpt.replace(&base, "$1-$2.$3").into_owned();
    let words: Vec<String> = base
        .split(['-', '_'])
        .filter(|word| !word.is_empty())
        .map(|word| {
            if matches!(word, "gpt" | "o1" | "o3" | "o4") {
                word.to_uppercase()
            } else if word.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                word.into()
            } else {
                let mut chars = word.chars();
                chars
                    .next()
                    .map(|c| c.to_uppercase().collect::<String>() + chars.as_str())
                    .unwrap_or_default()
            }
        })
        .collect();
    words.join(" ")
}

pub fn parse_model_and_effort(raw_model: &str) -> Value {
    let id = normalize_model_id(raw_model);
    if id == "unknown" {
        return json!({
            "familyKey": "unknown",
            "familyLabel": "未标注（子代理/早期记录）",
            "effortKey": "unrecorded",
            "effortLabel": "未记录强度"
        });
    }
    let levels = ["xhigh", "high", "medium", "low", "minimal", "none"];
    let labels = ["XHigh", "High", "Medium", "Low", "Minimal", "None"];
    for (index, level) in levels.iter().enumerate() {
        let tiered_suffix = format!("-tiered-{level}");
        let suffix = format!("-{level}");
        if let Some(base) = id
            .strip_suffix(&tiered_suffix)
            .filter(|base| !base.is_empty())
        {
            return json!({
                "familyKey": base,
                "familyLabel": format_base_model_name(base),
                "effortKey": format!("tiered-{level}"),
                "effortLabel": format!("Tiered {}", labels[index])
            });
        }
        if let Some(base) = id.strip_suffix(&suffix).filter(|base| !base.is_empty()) {
            return json!({
                "familyKey": base,
                "familyLabel": format_base_model_name(base),
                "effortKey": level,
                "effortLabel": labels[index]
            });
        }
    }
    json!({
        "familyKey": id,
        "familyLabel": format_base_model_name(&id),
        "effortKey": "default",
        "effortLabel": "默认挡位"
    })
}

pub fn format_model_label(model_id: &str) -> String {
    let parsed = parse_model_and_effort(model_id);
    if parsed["familyKey"] == "unknown" || parsed["effortKey"] == "default" {
        parsed["familyLabel"].as_str().unwrap_or_default().into()
    } else {
        format!(
            "{} ({})",
            parsed["familyLabel"].as_str().unwrap_or_default(),
            parsed["effortLabel"].as_str().unwrap_or_default()
        )
    }
}

/// In v4 a null offset selects the local calendar, including historical DST.
pub fn local_date_key(ms: i64, tz_offset_minutes: Option<i32>) -> String {
    let shifted = ms.saturating_add(i64::from(tz_offset_minutes.unwrap_or(0)) * 60_000);
    DateTime::<Utc>::from_timestamp_millis(shifted)
        .map(|dt| match tz_offset_minutes {
            Some(_) => dt.date_naive(),
            None => dt.with_timezone(&chrono::Local).date_naive(),
        })
        .map(|date| date.to_string())
        .unwrap_or_else(|| "1970-01-01".into())
}

pub fn shift_date_key(date_key: &str, delta_days: i64) -> String {
    let date = NaiveDate::parse_from_str(date_key, "%Y-%m-%d")
        .unwrap_or_else(|_| NaiveDate::from_ymd_opt(1970, 1, 1).unwrap());
    (date + Duration::days(delta_days))
        .format("%Y-%m-%d")
        .to_string()
}

pub fn safe_token_int(value: &Value) -> u64 {
    match value {
        Value::Number(number) => number
            .as_u64()
            .filter(|value| *value <= 9_007_199_254_740_991)
            .unwrap_or(0),
        Value::String(text) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => text
            .parse::<u64>()
            .ok()
            .filter(|value| *value <= 9_007_199_254_740_991)
            .unwrap_or(0),
        _ => 0,
    }
}

fn fallback_millis(fallback_ms: f64) -> i64 {
    if fallback_ms.is_finite() {
        fallback_ms.floor() as i64
    } else {
        0
    }
}

fn parse_timestamp(value: Option<&Value>, fallback_ms: f64) -> i64 {
    let parsed = value
        .and_then(Value::as_str)
        .and_then(|text| {
            DateTime::parse_from_rfc3339(text)
                .map(|dt| dt.timestamp_millis())
                .ok()
                .or_else(|| {
                    NaiveDate::parse_from_str(text, "%Y-%m-%d")
                        .ok()
                        .map(|date| {
                            date.and_hms_opt(0, 0, 0)
                                .unwrap()
                                .and_utc()
                                .timestamp_millis()
                        })
                })
                .or_else(|| {
                    chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f")
                        .ok()
                        .and_then(|dt| {
                            chrono::Local
                                .from_local_datetime(&dt)
                                .single()
                                .or_else(|| chrono::Local.from_local_datetime(&dt).earliest())
                                .map(|dt| dt.timestamp_millis())
                        })
                })
        })
        .filter(|ms| *ms > 0);
    parsed.unwrap_or_else(|| fallback_millis(fallback_ms))
}

pub fn parse_transcript_buckets(
    content: &str,
    fallback_ms: f64,
    tz_offset_minutes: Option<i32>,
) -> Vec<Value> {
    let mut buckets: BTreeMap<(String, String), Value> = BTreeMap::new();
    for line in content.lines() {
        if !(line.contains("tokens") || line.contains("Tokens")) {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(row) = row.as_object() else { continue };
        if ![
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
        ]
        .iter()
        .any(|key| row.contains_key(*key))
        {
            continue;
        }
        let field = |snake: &str, camel: &str| {
            row.get(snake)
                .or_else(|| row.get(camel))
                .unwrap_or(&Value::Null)
        };
        let input = safe_token_int(field("input_tokens", "inputTokens"));
        let cache_read = safe_token_int(field("cache_read_tokens", "cacheReadTokens"));
        let output = safe_token_int(field("output_tokens", "outputTokens"));
        if input + cache_read + output == 0 {
            continue;
        }
        let raw_ts = row.get("created_at").or_else(|| row.get("createdAt"));
        let ts_ms = parse_timestamp(raw_ts, fallback_ms);
        let model =
            normalize_model_id(row.get("model").and_then(Value::as_str).unwrap_or_default());
        let day = local_date_key(ts_ms, tz_offset_minutes);
        let bucket = buckets.entry((day.clone(), model)).or_insert_with(|| json!({
            "d": day, "m": row.get("model").map(|v| normalize_model_id(v.as_str().unwrap_or_default())).unwrap_or_else(|| "unknown".into()),
            "n": 0, "i": 0, "c": 0, "o": 0
        }));
        for (key, increment) in [("n", 1), ("i", input), ("c", cache_read), ("o", output)] {
            bucket[key] = json!(bucket[key].as_u64().unwrap_or(0).saturating_add(increment));
        }
    }
    buckets.into_values().collect()
}

fn transcript_path(brain_dir: &Path, conversation: &str) -> PathBuf {
    brain_dir
        .join(conversation)
        .join(".system_generated/logs/transcript.jsonl")
}

fn list_transcripts(brain_dir: Option<&Path>) -> Vec<(String, PathBuf, fs::Metadata, String)> {
    let Some(brain_dir) = brain_dir else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(brain_dir) else {
        return Vec::new();
    };
    let mut transcripts = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let path = transcript_path(brain_dir, &name);
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let sig = format!("{}:{}", metadata.len(), modified_millis(&metadata));
        transcripts.push((name, path, metadata, sig));
    }
    transcripts
}

fn modified_millis(metadata: &fs::Metadata) -> i64 {
    match metadata.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => (duration.as_secs() as i64)
                .saturating_mul(1000)
                .saturating_add(i64::from(duration.subsec_millis())),
            Err(error) => -(error.duration().as_secs() as i64)
                .saturating_mul(1000)
                .saturating_sub(i64::from(error.duration().subsec_millis())),
        },
        Err(_) => 0,
    }
}

fn load_entries(
    ledger_file: Option<&Path>,
    schema: u64,
    tz_offset_minutes: Option<i32>,
) -> (Map<String, Value>, bool) {
    let Some(path) = ledger_file else {
        return (Map::new(), false);
    };
    let Some(loaded) = storage::read_json::<Value>(path) else {
        return (Map::new(), false);
    };
    if loaded["schema"].as_u64() != Some(schema)
        || loaded["tzOffsetMinutes"] != json!(tz_offset_minutes)
        || !loaded["entries"].is_object()
    {
        return (Map::new(), false);
    }
    (
        loaded["entries"].as_object().cloned().unwrap_or_default(),
        true,
    )
}

// Never replace an existing ledger we could not load. The UI can still show
// an in-memory result, but cleanup must not assume that it was persisted.
fn can_write_ledger(path: Option<&Path>, loaded: bool) -> bool {
    loaded || path.is_some_and(|file| matches!(file.try_exists(), Ok(false)))
}

fn persist_ledger(
    path: Option<&Path>,
    schema: u64,
    tz_offset_minutes: Option<i32>,
    entries: &Map<String, Value>,
) -> bool {
    let Some(path) = path else { return false };
    storage::write_json(
        path,
        &json!({
            "schema": schema,
            "tzOffsetMinutes": tz_offset_minutes,
            "entries": entries
        }),
    )
    .is_ok()
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

// A local calendar change can move a single event to a different date, or
// split/combine entire daily buckets. Compare per-model or per-skill totals
// without the date before taking maxima across two differently grouped scans.
fn series_totals<'a>(buckets: &'a [Value], label: &str) -> HashMap<&'a str, ([u64; 5], i64)> {
    let mut totals = HashMap::new();
    for bucket in buckets {
        let Some(name) = bucket[label].as_str() else {
            continue;
        };
        let (counts, last) = totals.entry(name).or_insert(([0u64; 5], 0i64));
        for (count, field) in counts.iter_mut().zip(["n", "i", "c", "o", "e"]) {
            *count = count.saturating_add(safe_token_int(&bucket[field]));
        }
        *last = (*last).max(bucket["t"].as_i64().unwrap_or(0));
    }
    totals
}

fn rescan_buckets(
    entry: Option<&Value>,
    sig: &str,
    content: &str,
    label: &str,
    parse: impl Fn(&str) -> Vec<Value>,
    merge: fn(&[Value], Vec<Value>) -> Vec<Value>,
) -> Vec<Value> {
    let fresh = parse(content);
    let Some(entry) = entry else { return fresh };
    let Some(old) = entry["buckets"].as_array() else {
        return fresh;
    };
    let merged = merge(old, fresh.clone());
    if merged == fresh {
        return fresh;
    }

    // For an appended transcript, replay only the prior complete JSONL prefix.
    // Do not infer overlap from equal totals alone after a replacement/truncation.
    let previous_sig = entry["sig"].as_str().unwrap_or_default();
    let prefix;
    let replay = if previous_sig == sig {
        &fresh
    } else if let Some(previous) = previous_sig
        .split_once(':')
        .and_then(|(size, _)| size.parse::<usize>().ok())
        .filter(|&size| size > 0 && size < content.len())
        .and_then(|size| content.get(..size))
        .filter(|text| text.ends_with('\n'))
    {
        prefix = parse(previous);
        &prefix
    } else {
        return merged;
    };
    let recorded = series_totals(old, label);
    let replayed = series_totals(replay, label);
    let history: Vec<_> = old
        .iter()
        .filter(|bucket| {
            let Some(name) = bucket[label].as_str() else {
                return true;
            };
            recorded.get(name) != replayed.get(name)
        })
        .cloned()
        .collect();
    drop(replayed);
    if history.is_empty() {
        fresh
    } else {
        merge(&history, fresh)
    }
}

pub struct TokenUsage {
    collect_lock: Mutex<()>,
    brain_dir: Option<PathBuf>,
    tz_offset_minutes: Option<i32>,
    ledger_file: Option<PathBuf>,
    legacy_cache_file: Option<PathBuf>,
}

impl TokenUsage {
    pub fn new<P: AsRef<Path>>(
        data_dir: P,
        brain_dir: impl AsRef<Path>,
        tz_offset_minutes: Option<i32>,
    ) -> Self {
        let data_dir = data_dir.as_ref();
        Self {
            collect_lock: Mutex::new(()),
            brain_dir: Some(brain_dir.as_ref().to_path_buf()),
            tz_offset_minutes,
            ledger_file: Some(data_dir.join("token-usage-ledger.json")),
            legacy_cache_file: Some(data_dir.join("token-usage-cache.json")),
        }
    }

    pub fn collect(&self, force_rescan: bool) -> AppResult<Value> {
        // Serialize the full read/scan/write transaction, not just the rename.
        let _guard = self
            .collect_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (mut entries, ledger_loaded) = load_entries(
            self.ledger_file.as_deref(),
            TOKEN_LEDGER_SCHEMA,
            self.tz_offset_minutes,
        );
        let mut persistent = can_write_ledger(self.ledger_file.as_deref(), ledger_loaded);
        let mut dirty = false;
        // Retire the v1 cache only once a compatible v2 ledger is on disk.
        let legacy = self
            .legacy_cache_file
            .as_deref()
            .filter(|path| !ledger_loaded && path.try_exists().unwrap_or(true));
        if let Some(path) = legacy {
            if let Some(cache) = storage::read_json::<Value>(path)
                .filter(|cache| cache["tzOffsetMinutes"] == json!(self.tz_offset_minutes))
                .and_then(|cache| cache["entries"].as_object().cloned())
            {
                entries = cache;
                dirty = true;
            } else {
                persistent = false;
            }
        }
        for (conversation, path, metadata, sig) in list_transcripts(self.brain_dir.as_deref()) {
            let existing = entries.get(&conversation);
            if !force_rescan
                && existing.and_then(|entry| entry["sig"].as_str()) == Some(sig.as_str())
                && existing.is_some_and(|entry| entry["buckets"].is_array())
            {
                continue;
            }
            let Ok(content) = fs::read_to_string(path) else {
                continue;
            };
            let merged = rescan_buckets(
                existing,
                &sig,
                &content,
                "m",
                |text| {
                    parse_transcript_buckets(
                        text,
                        modified_millis(&metadata) as f64,
                        self.tz_offset_minutes,
                    )
                },
                merge_token_buckets,
            );
            entries.insert(conversation, json!({ "sig": sig, "buckets": merged }));
            dirty = true;
        }
        if dirty && persistent {
            persistent = persist_ledger(
                self.ledger_file.as_deref(),
                TOKEN_LEDGER_SCHEMA,
                self.tz_offset_minutes,
                &entries,
            );
            if let Some(path) = legacy.filter(|_| persistent) {
                let _ = fs::remove_file(path);
            }
        }
        Ok(build_token_result(
            &entries,
            self.tz_offset_minutes,
            now_millis(),
            persistent,
        ))
    }
}

fn merge_token_buckets(existing: &[Value], fresh: Vec<Value>) -> Vec<Value> {
    let mut merged: BTreeMap<(String, String), Value> = BTreeMap::new();
    for bucket in existing.iter().chain(fresh.iter()) {
        let key = (
            bucket["d"].as_str().unwrap_or_default().into(),
            bucket["m"].as_str().unwrap_or_default().into(),
        );
        let row = merged.entry(key).or_insert_with(|| bucket.clone());
        for field in ["n", "i", "c", "o"] {
            let count = safe_token_int(&bucket[field]).max(safe_token_int(&row[field]));
            row[field] = json!(count);
        }
    }
    merged.into_values().collect()
}

fn empty_summary() -> Map<String, Value> {
    Map::from_iter(
        [
            ("todayTokens", 0),
            ("todayInputTokens", 0),
            ("todayCacheReadTokens", 0),
            ("todayOutputTokens", 0),
            ("todayCalls", 0),
            ("last7dTokens", 0),
            ("last7dCalls", 0),
            ("last30dTokens", 0),
            ("last30dCalls", 0),
            ("totalTokens", 0),
            ("inputTokens", 0),
            ("cacheReadTokens", 0),
            ("outputTokens", 0),
            ("totalCalls", 0),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), json!(value))),
    )
}

fn add_counter(map: &mut Map<String, Value>, key: &str, amount: u64) {
    let old = map.get(key).and_then(Value::as_u64).unwrap_or(0);
    map.insert(key.into(), json!(old.saturating_add(amount)));
}

fn token_row() -> Map<String, Value> {
    [
        "totalTokens",
        "inputTokens",
        "cacheReadTokens",
        "outputTokens",
        "calls",
    ]
    .into_iter()
    .map(|key| (key.into(), json!(0)))
    .collect()
}

fn add_token_row(row: &mut Map<String, Value>, input: u64, cache: u64, output: u64, calls: u64) {
    for (key, amount) in [
        (
            "totalTokens",
            input.saturating_add(cache).saturating_add(output),
        ),
        ("inputTokens", input),
        ("cacheReadTokens", cache),
        ("outputTokens", output),
        ("calls", calls),
    ] {
        add_counter(row, key, amount);
    }
}

fn build_token_result(
    entries: &Map<String, Value>,
    tz_offset_minutes: Option<i32>,
    now_ms: i64,
    persistent: bool,
) -> Value {
    let today = local_date_key(now_ms, tz_offset_minutes);
    let since7 = shift_date_key(&today, -6);
    let since30 = shift_date_key(&today, -29);
    let mut summary = empty_summary();
    let mut daily: BTreeMap<String, Value> = BTreeMap::new();
    let mut families: BTreeMap<String, Value> = BTreeMap::new();
    let mut conversation_count = 0u64;
    for entry in entries.values() {
        let Some(buckets) = entry["buckets"].as_array() else {
            continue;
        };
        if buckets.iter().any(|bucket| {
            safe_token_int(&bucket["i"])
                + safe_token_int(&bucket["c"])
                + safe_token_int(&bucket["o"])
                > 0
        }) {
            conversation_count += 1;
        }
        for bucket in buckets {
            let input = safe_token_int(&bucket["i"]);
            let cache = safe_token_int(&bucket["c"]);
            let output = safe_token_int(&bucket["o"]);
            let calls = safe_token_int(&bucket["n"]);
            let total = input.saturating_add(cache).saturating_add(output);
            if total == 0 {
                continue;
            }
            let date = bucket["d"].as_str().unwrap_or_default();
            for key in [
                "totalTokens",
                "inputTokens",
                "cacheReadTokens",
                "outputTokens",
                "totalCalls",
            ] {
                let amount = match key {
                    "totalTokens" => total,
                    "inputTokens" => input,
                    "cacheReadTokens" => cache,
                    "outputTokens" => output,
                    _ => calls,
                };
                add_counter(&mut summary, key, amount);
            }
            if date == today {
                for (key, amount) in [
                    ("todayTokens", total),
                    ("todayInputTokens", input),
                    ("todayCacheReadTokens", cache),
                    ("todayOutputTokens", output),
                    ("todayCalls", calls),
                ] {
                    add_counter(&mut summary, key, amount);
                }
            }
            if date >= since7.as_str() && date <= today.as_str() {
                add_counter(&mut summary, "last7dTokens", total);
                add_counter(&mut summary, "last7dCalls", calls);
            }
            if date >= since30.as_str() && date <= today.as_str() {
                add_counter(&mut summary, "last30dTokens", total);
                add_counter(&mut summary, "last30dCalls", calls);
                let row = daily.entry(date.into()).or_insert_with(|| {
                    let mut row = token_row();
                    row.insert("date".into(), json!(date));
                    Value::Object(row)
                });
                add_token_row(row.as_object_mut().unwrap(), input, cache, output, calls);
            }
            let model = bucket["m"].as_str().unwrap_or("");
            let parsed = parse_model_and_effort(model);
            let family_key = parsed["familyKey"].as_str().unwrap_or("unknown");
            let effort_key = parsed["effortKey"].as_str().unwrap_or("default");
            let family = families.entry(family_key.into()).or_insert_with(|| {
                let mut row = token_row();
                row.insert("model".into(), json!(family_key));
                row.insert("label".into(), parsed["familyLabel"].clone());
                row.insert("share".into(), json!(0));
                row.insert("efforts".into(), json!([]));
                Value::Object(row)
            });
            add_token_row(family.as_object_mut().unwrap(), input, cache, output, calls);
            let efforts = family["efforts"].as_array_mut().unwrap();
            let position = efforts
                .iter()
                .position(|effort| effort["effort"] == effort_key);
            let mut effort = match position {
                Some(index) => efforts[index].as_object().unwrap().clone(),
                None => {
                    let mut row = token_row();
                    row.insert("effort".into(), json!(effort_key));
                    row.insert("label".into(), parsed["effortLabel"].clone());
                    row.insert("shareOfModel".into(), json!(0));
                    row.insert("shareOfTotal".into(), json!(0));
                    row
                }
            };
            add_token_row(&mut effort, input, cache, output, calls);
            if let Some(index) = position {
                efforts[index] = Value::Object(effort);
            } else {
                efforts.push(Value::Object(effort));
            }
        }
    }
    let total_tokens = summary["totalTokens"].as_u64().unwrap_or(0);
    let mut models: Vec<Value> = families
        .into_values()
        .map(|family| {
            let row = family.as_object().unwrap();
            let model_total = row["totalTokens"].as_u64().unwrap_or(0);
            let mut family = row.clone();
            let mut efforts: Vec<Value> = family["efforts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|effort| {
                    let mut effort = effort.as_object().unwrap().clone();
                    let effort_total = effort["totalTokens"].as_u64().unwrap_or(0);
                    effort.insert("shareOfModel".into(), ratio(effort_total, model_total));
                    effort.insert("shareOfTotal".into(), ratio(effort_total, total_tokens));
                    Value::Object(effort)
                })
                .collect();
            efforts.sort_by(token_sort);
            family.insert("efforts".into(), Value::Array(efforts));
            family.insert("share".into(), ratio(model_total, total_tokens));
            Value::Object(family)
        })
        .collect();
    models.sort_by(token_sort);
    let mut daily: Vec<Value> = daily.into_values().collect();
    daily.sort_by(|a, b| {
        b["date"]
            .as_str()
            .unwrap_or_default()
            .cmp(a["date"].as_str().unwrap_or_default())
    });
    json!({
        "ok": true,
        "scope": "device_all_accounts",
        "ledgerPersistent": persistent,
        "updatedAt": DateTime::<Utc>::from_timestamp_millis(now_ms).map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default(),
        "todayDate": today,
        "conversationCount": conversation_count,
        "summary": summary,
        "daily": daily.into_iter().take(MAX_DAILY_DAYS).collect::<Vec<_>>(),
        "models": models
    })
}

fn ratio(numerator: u64, denominator: u64) -> Value {
    json!(if denominator == 0 {
        0.0
    } else {
        numerator as f64 / denominator as f64
    })
}

fn token_sort(a: &Value, b: &Value) -> std::cmp::Ordering {
    b["totalTokens"]
        .as_u64()
        .unwrap_or(0)
        .cmp(&a["totalTokens"].as_u64().unwrap_or(0))
        .then_with(|| {
            b["calls"]
                .as_u64()
                .unwrap_or(0)
                .cmp(&a["calls"].as_u64().unwrap_or(0))
        })
        .then_with(|| {
            match (a["model"].as_str(), b["model"].as_str()) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
            .then_with(|| {
                a["effort"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b["effort"].as_str().unwrap_or_default())
            })
        })
}

pub fn sanitize_skill_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches(['\'', '"', '`']);
    trimmed
        .chars()
        .filter(|c| !matches!(*c as u32, 0..=0x1f | 0x7f) && *c != '<' && *c != '>')
        .take(80)
        .collect()
}

pub fn parse_skill_frontmatter(text: &str) -> Value {
    let src = text.strip_prefix('\u{feff}').unwrap_or(text);
    let frontmatter = Regex::new(r"(?s)\A---\r?\n(.*?)\r?\n---(?:\r?\n|\z)").unwrap();
    let Some(captures) = frontmatter.captures(src) else {
        return json!({ "name": "", "description": "" });
    };
    let body = &captures[1];
    let name = Regex::new(r"(?m)^name:\s*(.+)$").unwrap();
    let description = Regex::new(r"(?m)^description:\s*(.+)$").unwrap();
    let raw_description = description
        .captures(body)
        .map(|captures| captures[1].to_owned())
        .unwrap_or_default();
    let raw_description = raw_description.trim();
    let raw_description = raw_description
        .trim_matches(['\'', '"'])
        .chars()
        .filter(|c| !matches!(*c as u32, 0..=0x1f | 0x7f))
        .take(140)
        .collect::<String>();
    let description = if matches!(raw_description.as_str(), "|" | ">") {
        String::new()
    } else {
        raw_description
    };
    json!({
        "name": sanitize_skill_name(&name.captures(body).map(|captures| captures[1].to_owned()).unwrap_or_default()),
        "description": description
    })
}

pub fn normalize_path_for_compare(raw_path: &str) -> String {
    let cleaned = raw_path.trim().trim_matches(['\'', '"']);
    if cleaned.is_empty() {
        return String::new();
    }
    let mut normalized = cleaned.replace('\\', "/");
    while normalized.contains("//") {
        normalized = normalized.replace("//", "/");
    }
    if normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    if cfg!(windows) || normalized.as_bytes().get(1) == Some(&b':') {
        normalized = normalized.to_lowercase();
    }
    normalized
}

/// Resolve only `<skillsDir>/<one non-hidden directory>/SKILL.md`, rejecting traversal/nesting.
pub fn resolve_global_skill_dir(raw_path: &str, skills_dir: &str) -> Option<Value> {
    let root = normalize_path_for_compare(skills_dir);
    let path = normalize_path_for_compare(raw_path);
    if root.is_empty() || path.is_empty() {
        return None;
    }
    let prefix = format!("{root}/");
    let relative = path.strip_prefix(&prefix)?;
    let mut parts = relative.split('/');
    let dir = parts.next()?;
    let file = parts.next()?;
    if parts.next().is_some()
        || dir.is_empty()
        || dir.starts_with('.')
        || !file.eq_ignore_ascii_case("skill.md")
        || dir == ".."
        || dir == "."
    {
        return None;
    }
    let raw_cleaned = raw_path.trim().trim_matches(['\'', '"']).replace('\\', "/");
    let mut raw_parts: Vec<&str> = raw_cleaned
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let original = raw_parts
        .pop()
        .map(|_| raw_parts.pop().unwrap_or(dir))
        .unwrap_or(dir);
    Some(json!({ "dirKey": dir.to_lowercase(), "originalDirName": original }))
}

#[derive(Default)]
pub struct InstalledSkills {
    pub dir_to_name: HashMap<String, String>,
    pub installed_map: HashMap<String, Value>,
    pub installed_list: Vec<Value>,
}

pub fn scan_installed_skills(skills_dir: &Path) -> InstalledSkills {
    let mut result = InstalledSkills::default();
    let Ok(entries) = fs::read_dir(skills_dir) else {
        return result;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(file) = fs::File::open(entry.path().join("SKILL.md")) else {
            continue;
        };
        let mut bytes = Vec::new();
        use std::io::Read;
        if file
            .take(FRONTMATTER_READ_BYTES as u64)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        let head = String::from_utf8_lossy(&bytes);
        let frontmatter = parse_skill_frontmatter(&head);
        let canonical = frontmatter["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| sanitize_skill_name(&name));
        if canonical.is_empty() {
            continue;
        }
        result
            .dir_to_name
            .insert(name.to_lowercase(), canonical.clone());
        if let Some(existing) = result.installed_map.get_mut(&canonical) {
            existing["dirs"].as_array_mut().unwrap().push(json!(name));
            if existing["description"]
                .as_str()
                .unwrap_or_default()
                .is_empty()
                && !frontmatter["description"]
                    .as_str()
                    .unwrap_or_default()
                    .is_empty()
            {
                existing["description"] = frontmatter["description"].clone();
            }
        } else {
            let mut item = Map::new();
            item.insert("name".into(), json!(canonical));
            item.insert("description".into(), frontmatter["description"].clone());
            item.insert("dirs".into(), json!([name]));
            result.installed_map.insert(canonical, Value::Object(item));
        }
    }
    result.installed_list = result
        .installed_map
        .values()
        .map(|item| {
            json!({
                "name": item["name"], "description": item["description"]
            })
        })
        .collect();
    result.installed_list.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(b["name"].as_str().unwrap_or_default())
    });
    result
}

fn extract_tool_call_path(tool_call: &Value) -> String {
    let Some(args) = tool_call["args"].as_object() else {
        return String::new();
    };
    ["Path", "path", "AbsolutePath", "absolutePath", "file_path"]
        .iter()
        .find_map(|key| args.get(*key))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .into()
}

pub fn parse_transcript_skill_buckets(
    content: &str,
    fallback_ms: f64,
    tz_offset_minutes: Option<i32>,
    skills_dir: &str,
    dir_to_name: &HashMap<String, String>,
) -> Vec<Value> {
    let explicit_pattern = Regex::new(r#"/[\w-]+\s+is a \[Slash Command\]:\s*<SKILL>[\s\S]*?The user requested you read and use the "([^"]+)" skill\. The path to the skill file is:\s*([^\r\n<]+)"#).unwrap();
    let mut bucket_map: BTreeMap<(String, String), Value> = BTreeMap::new();
    let mut turn_explicit = HashSet::new();
    let mut turn_implicit = HashSet::new();
    let mut record = |name: &str, explicit: bool, ts_ms: i64| {
        let day = local_date_key(ts_ms, tz_offset_minutes);
        let bucket = bucket_map
            .entry((day.clone(), name.into()))
            .or_insert_with(|| {
                json!({
                    "d": day, "s": name, "e": 0, "i": 0, "t": 0
                })
            });
        let key = if explicit { "e" } else { "i" };
        bucket[key] = json!(bucket[key].as_u64().unwrap_or(0) + 1);
        if ts_ms > bucket["t"].as_i64().unwrap_or(0) {
            bucket["t"] = json!(ts_ms);
        }
    };
    for line in content.lines() {
        if line.is_empty()
            || (!line.contains("\"USER_INPUT\"")
                && !line.contains("'USER_INPUT'")
                && !line.contains("SKILL.md")
                && !line.contains("skill.md"))
        {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(row) = row.as_object() else { continue };
        let ts_ms = parse_timestamp(
            row.get("created_at").or_else(|| row.get("createdAt")),
            fallback_ms,
        );
        if row.get("type").and_then(Value::as_str) == Some("USER_INPUT") {
            turn_explicit.clear();
            turn_implicit.clear();
            let Some(text) = row.get("content").and_then(Value::as_str) else {
                continue;
            };
            if !text.contains("<SKILL>") {
                continue;
            }
            for captures in explicit_pattern.captures_iter(text) {
                let declared = sanitize_skill_name(&captures[1]);
                let Some(resolved) = resolve_global_skill_dir(captures[2].trim(), skills_dir)
                else {
                    continue;
                };
                let dir_key = resolved["dirKey"].as_str().unwrap_or_default();
                let canonical = dir_to_name.get(dir_key).cloned().unwrap_or_else(|| {
                    let original = sanitize_skill_name(
                        resolved["originalDirName"].as_str().unwrap_or_default(),
                    );
                    if declared.is_empty() {
                        original
                    } else {
                        declared
                    }
                });
                if !canonical.is_empty() && turn_explicit.insert(canonical.clone()) {
                    record(&canonical, true, ts_ms);
                }
            }
            continue;
        }
        if row.get("type").and_then(Value::as_str) == Some("PLANNER_RESPONSE") {
            let Some(tool_calls) = row.get("tool_calls").and_then(Value::as_array) else {
                continue;
            };
            for tool_call in tool_calls {
                let raw_path = extract_tool_call_path(tool_call);
                if raw_path.is_empty()
                    || !raw_path
                        .trim()
                        .to_lowercase()
                        .trim_end_matches(['\'', '"'])
                        .ends_with("skill.md")
                {
                    continue;
                }
                let Some(resolved) = resolve_global_skill_dir(&raw_path, skills_dir) else {
                    continue;
                };
                let dir_key = resolved["dirKey"].as_str().unwrap_or_default();
                let canonical = dir_to_name.get(dir_key).cloned().unwrap_or_else(|| {
                    sanitize_skill_name(resolved["originalDirName"].as_str().unwrap_or_default())
                });
                if !canonical.is_empty()
                    && !turn_explicit.contains(&canonical)
                    && turn_implicit.insert(canonical.clone())
                {
                    record(&canonical, false, ts_ms);
                }
            }
        }
    }
    bucket_map.into_values().collect()
}

fn merge_skill_buckets(existing: &[Value], fresh: Vec<Value>) -> Vec<Value> {
    let mut merged: BTreeMap<(String, String), Value> = BTreeMap::new();
    for bucket in existing.iter().chain(fresh.iter()) {
        let key = (
            bucket["d"].as_str().unwrap_or_default().into(),
            bucket["s"].as_str().unwrap_or_default().into(),
        );
        let row = merged.entry(key).or_insert_with(|| bucket.clone());
        for field in ["e", "i"] {
            let count = safe_token_int(&bucket[field]).max(safe_token_int(&row[field]));
            row[field] = json!(count);
        }
        let timestamp = bucket["t"]
            .as_i64()
            .unwrap_or(0)
            .max(row["t"].as_i64().unwrap_or(0));
        row["t"] = json!(timestamp);
    }
    merged.into_values().collect()
}

fn iso_timestamp(ms: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

pub struct SkillUsage {
    collect_lock: Mutex<()>,
    brain_dir: Option<PathBuf>,
    skills_dir: PathBuf,
    tz_offset_minutes: Option<i32>,
    ledger_file: Option<PathBuf>,
}

impl SkillUsage {
    pub fn new<P: AsRef<Path>>(
        data_dir: P,
        brain_dir: P,
        skills_dir: impl AsRef<Path>,
        tz_offset_minutes: Option<i32>,
    ) -> Self {
        let data_dir = data_dir.as_ref();
        Self {
            collect_lock: Mutex::new(()),
            brain_dir: Some(brain_dir.as_ref().to_path_buf()),
            skills_dir: skills_dir.as_ref().to_path_buf(),
            tz_offset_minutes,
            ledger_file: Some(data_dir.join("skill-usage-ledger.json")),
        }
    }

    pub fn collect(&self, force_rescan: bool) -> AppResult<Value> {
        // Serialize the full read/scan/write transaction, not just the rename.
        let _guard = self
            .collect_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (mut entries, ledger_loaded) = load_entries(
            self.ledger_file.as_deref(),
            SKILL_LEDGER_SCHEMA,
            self.tz_offset_minutes,
        );
        let mut persistent = can_write_ledger(self.ledger_file.as_deref(), ledger_loaded);
        let installed = scan_installed_skills(&self.skills_dir);
        let mut dirty = false;
        for (conversation, path, metadata, sig) in list_transcripts(self.brain_dir.as_deref()) {
            let existing = entries.get(&conversation);
            if !force_rescan
                && existing.and_then(|entry| entry["sig"].as_str()) == Some(sig.as_str())
                && existing.is_some_and(|entry| entry["buckets"].is_array())
            {
                continue;
            }
            let Ok(content) = fs::read_to_string(path) else {
                continue;
            };
            let merged = rescan_buckets(
                existing,
                &sig,
                &content,
                "s",
                |text| {
                    parse_transcript_skill_buckets(
                        text,
                        modified_millis(&metadata) as f64,
                        self.tz_offset_minutes,
                        &self.skills_dir.to_string_lossy(),
                        &installed.dir_to_name,
                    )
                },
                merge_skill_buckets,
            );
            entries.insert(conversation, json!({ "sig": sig, "buckets": merged }));
            dirty = true;
        }
        if dirty && persistent {
            persistent = persist_ledger(
                self.ledger_file.as_deref(),
                SKILL_LEDGER_SCHEMA,
                self.tz_offset_minutes,
                &entries,
            );
        }
        let now_ms = now_millis();
        let today = local_date_key(now_ms, self.tz_offset_minutes);
        let since7 = shift_date_key(&today, -6);
        let since30 = shift_date_key(&today, -29);
        let mut all_time_last_used: HashMap<String, i64> = HashMap::new();
        for entry in entries.values() {
            let Some(buckets) = entry["buckets"].as_array() else {
                continue;
            };
            for bucket in buckets {
                let Some(name) = bucket["s"].as_str() else {
                    continue;
                };
                let ts = bucket["t"].as_i64().unwrap_or(0);
                let latest = all_time_last_used.entry(name.into()).or_insert(0);
                *latest = (*latest).max(ts);
            }
        }
        let all_time_last_used: HashMap<String, String> = all_time_last_used
            .into_iter()
            .filter(|(_, ts)| *ts > 0)
            .filter_map(|(name, ts)| iso_timestamp(ts).map(|ts| (name, ts)))
            .collect();
        let windows = json!({
            "7d": build_skill_window(&entries, Some(&since7), Some(&today), &installed, &all_time_last_used),
            "30d": build_skill_window(&entries, Some(&since30), Some(&today), &installed, &all_time_last_used),
            "all": build_skill_window(&entries, None, None, &installed, &all_time_last_used)
        });
        Ok(json!({
            "ok": true,
            "scope": "global_custom_skills",
            "ledgerPersistent": persistent,
            "updatedAt": iso_timestamp(now_ms).unwrap_or_default(),
            "todayDate": today,
            "installedCount": installed.installed_list.len(),
            "installedSkills": installed.installed_list,
            "windows": windows
        }))
    }
}

#[derive(Default)]
struct SkillWindow {
    skills: BTreeMap<String, Value>,
    conversations: HashSet<String>,
    explicit_conversations: HashSet<String>,
    implicit_conversations: HashSet<String>,
    total_calls: u64,
    explicit_calls: u64,
    implicit_calls: u64,
}

fn build_skill_window(
    entries: &Map<String, Value>,
    min_date: Option<&str>,
    max_date: Option<&str>,
    installed: &InstalledSkills,
    all_time_last_used: &HashMap<String, String>,
) -> Value {
    let mut window = SkillWindow::default();
    for (conversation, entry) in entries {
        let Some(buckets) = entry["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets {
            let date = bucket["d"].as_str().unwrap_or_default();
            if min_date.is_some_and(|min| date < min) || max_date.is_some_and(|max| date > max) {
                continue;
            }
            let explicit = safe_token_int(&bucket["e"]);
            let implicit = safe_token_int(&bucket["i"]);
            let total = explicit.saturating_add(implicit);
            let name = bucket["s"].as_str().unwrap_or_default();
            if total == 0 || name.is_empty() {
                continue;
            }
            let ts = bucket["t"].as_i64().unwrap_or(0);
            window.total_calls = window.total_calls.saturating_add(total);
            window.explicit_calls = window.explicit_calls.saturating_add(explicit);
            window.implicit_calls = window.implicit_calls.saturating_add(implicit);
            window.conversations.insert(conversation.clone());
            if explicit > 0 {
                window.explicit_conversations.insert(conversation.clone());
            }
            if implicit > 0 {
                window.implicit_conversations.insert(conversation.clone());
            }
            let skill = window.skills.entry(name.into()).or_insert_with(|| {
                let meta = installed.installed_map.get(name);
                let mut row = Map::new();
                row.insert("name".into(), json!(name));
                row.insert("totalCalls".into(), json!(0));
                row.insert("explicitCalls".into(), json!(0));
                row.insert("implicitCalls".into(), json!(0));
                row.insert("sessions".into(), json!(0));
                row.insert("explicitSessions".into(), json!(0));
                row.insert("implicitSessions".into(), json!(0));
                row.insert("lastUsedAt".into(), Value::Null);
                row.insert("installed".into(), json!(meta.is_some()));
                row.insert(
                    "description".into(),
                    meta.map(|meta| meta["description"].clone())
                        .unwrap_or_else(|| json!("")),
                );
                row.insert("share".into(), json!(0));
                row.insert("_sessions".into(), json!([]));
                row.insert("_explicitSessions".into(), json!([]));
                row.insert("_implicitSessions".into(), json!([]));
                Value::Object(row)
            });
            let row = skill.as_object_mut().unwrap();
            for (key, amount) in [
                ("totalCalls", total),
                ("explicitCalls", explicit),
                ("implicitCalls", implicit),
            ] {
                add_counter(row, key, amount);
            }
            for (key, should_insert) in [
                ("_sessions", true),
                ("_explicitSessions", explicit > 0),
                ("_implicitSessions", implicit > 0),
            ] {
                if should_insert {
                    let sessions = row[key].as_array_mut().unwrap();
                    if !sessions
                        .iter()
                        .any(|session| session.as_str() == Some(conversation.as_str()))
                    {
                        sessions.push(json!(conversation));
                    }
                }
            }
            if ts > row["lastUsedAt"].as_i64().unwrap_or(0) {
                row.insert("lastUsedAt".into(), json!(ts));
            }
        }
    }
    let mut skills: Vec<Value> = window
        .skills
        .into_values()
        .map(|skill| {
            let mut row = skill.as_object().unwrap().clone();
            let total = row["totalCalls"].as_u64().unwrap_or(0);
            for (internal, output) in [
                ("_sessions", "sessions"),
                ("_explicitSessions", "explicitSessions"),
                ("_implicitSessions", "implicitSessions"),
            ] {
                row.insert(
                    output.into(),
                    json!(row[internal].as_array().unwrap().len()),
                );
                row.remove(internal);
            }
            let ts = row["lastUsedAt"].as_i64().unwrap_or(0);
            row.insert(
                "lastUsedAt".into(),
                iso_timestamp(ts).map(Value::String).unwrap_or(Value::Null),
            );
            row.insert("share".into(), ratio(total, window.total_calls));
            Value::Object(row)
        })
        .collect();
    skills.sort_by(|a, b| {
        b["totalCalls"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["totalCalls"].as_u64().unwrap_or(0))
            .then_with(|| {
                b["sessions"]
                    .as_u64()
                    .unwrap_or(0)
                    .cmp(&a["sessions"].as_u64().unwrap_or(0))
            })
            .then_with(|| {
                b["lastUsedAt"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(a["lastUsedAt"].as_str().unwrap_or_default())
            })
            .then_with(|| {
                a["name"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b["name"].as_str().unwrap_or_default())
            })
    });
    let used: HashSet<&str> = skills
        .iter()
        .filter(|skill| skill["installed"] == true)
        .map(|skill| skill["name"].as_str().unwrap_or_default())
        .collect();
    let mut unused: Vec<Value> = installed.installed_list.iter().filter(|item| !used.contains(item["name"].as_str().unwrap_or_default())).map(|item| json!({
        "name": item["name"], "description": item["description"], "lastUsedAt": all_time_last_used.get(item["name"].as_str().unwrap_or_default()).cloned()
    })).collect();
    unused.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(b["name"].as_str().unwrap_or_default())
    });
    let top = skills.first().map(|skill| {
        json!({
            "name": skill["name"], "totalCalls": skill["totalCalls"],
            "explicitCalls": skill["explicitCalls"], "implicitCalls": skill["implicitCalls"]
        })
    });
    json!({
        "summary": {
            "totalCalls": window.total_calls,
            "explicitCalls": window.explicit_calls,
            "implicitCalls": window.implicit_calls,
            "activeSkills": used.len(),
            "usedSkillsTotal": skills.len(),
            "installedCount": installed.installed_list.len(),
            "conversationCount": window.conversations.len(),
            "explicitConversationCount": window.explicit_conversations.len(),
            "implicitConversationCount": window.implicit_conversations.len(),
            "topSkill": top
        },
        "skills": skills,
        "unused": unused
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_transcript(root: &Path, conversation: &str, body: &str) -> PathBuf {
        let path = transcript_path(root, conversation);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, body).unwrap();
        path
    }

    fn slash_command(name: &str, path: &str) -> String {
        format!("/{name} is a [Slash Command]: <SKILL>The user requested you read and use the \"{name}\" skill. The path to the skill file is:\n{path}")
    }

    fn user_row(content: &str) -> String {
        serde_json::json!({"type":"USER_INPUT","content":content,"created_at":"2026-05-10T00:30:00Z"}).to_string()
    }

    fn planner_row(path: &str) -> String {
        serde_json::json!({"type":"PLANNER_RESPONSE","created_at":"2026-05-10T00:45:00Z","tool_calls":[{"args":{"Path":path}}]}).to_string()
    }

    #[test]
    fn parses_models_efforts_and_normalizes_unsafe_ids() {
        let parsed = parse_model_and_effort(" Claude-Opus-4-5-TIERED-High ");
        assert_eq!(parsed["familyKey"], "claude-opus-4-5");
        assert_eq!(parsed["effortKey"], "tiered-high");
        assert_eq!(parsed["effortLabel"], "Tiered High");
        assert_eq!(
            parse_model_and_effort("gemini-3-1-pro-low")["familyLabel"],
            "Gemini 3.1 Pro"
        );
        assert_eq!(
            parse_model_and_effort("gpt-5-xhigh")["familyLabel"],
            "GPT 5"
        );
        assert_eq!(parse_model_and_effort("o3-minimal")["familyLabel"], "O3");
        assert_eq!(parse_model_and_effort("")["familyKey"], "unknown");
        assert_eq!(
            parse_model_and_effort("\u{0000}<>")["effortKey"],
            "unrecorded"
        );
        assert_eq!(
            format_model_label("gemini-3-pro-high"),
            "Gemini 3 Pro (High)"
        );
    }

    #[test]
    fn local_dates_offsets_midnight_and_leap_days() {
        assert_eq!(local_date_key(0, Some(0)), "1970-01-01");
        for ms in [0, 1_577_923_199_000] {
            assert_eq!(
                local_date_key(ms, None),
                chrono::Local
                    .timestamp_millis_opt(ms)
                    .unwrap()
                    .date_naive()
                    .to_string()
            );
        }
        assert_eq!(local_date_key(0, Some(480)), "1970-01-01");
        assert_eq!(local_date_key(1, Some(-60)), "1969-12-31");
        let ms = DateTime::parse_from_rfc3339("2024-03-01T00:15:00+08:00")
            .unwrap()
            .timestamp_millis();
        assert_eq!(local_date_key(ms, Some(480)), "2024-03-01");
        assert_eq!(local_date_key(ms, Some(-480)), "2024-02-29");
        assert_eq!(shift_date_key("2024-03-01", -1), "2024-02-29");
        assert_eq!(shift_date_key("2026-01-01", -1), "2025-12-31");
    }

    #[test]
    fn transcript_parser_handles_aliases_bad_lines_and_fallback_dates() {
        let content = concat!(
            "not json\n",
            "{\"input_tokens\":3,\"cache_read_tokens\":2,\"output_tokens\":7,\"model\":\"Gemini-3-Pro\",\"created_at\":\"2026-05-10T15:59:00Z\"}\n",
            "{\"inputTokens\":\"4\",\"cacheReadTokens\":5,\"outputTokens\":6,\"model\":\"Gemini-3-Pro\",\"createdAt\":\"bad\"}\n",
            "{\"other_tokens\":99}\n",
            "{\"input_tokens\":-1,\"output_tokens\":2.5}\n"
        );
        let buckets = parse_transcript_buckets(
            content,
            DateTime::parse_from_rfc3339("2026-05-10T15:59:00Z")
                .unwrap()
                .timestamp_millis() as f64,
            Some(480),
        );
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0]["n"], 2);
        assert_eq!(buckets[0]["i"], 7);
        assert_eq!(buckets[0]["c"], 7);
        assert_eq!(buckets[0]["o"], 13);
    }

    #[test]
    fn frontmatter_is_bounded_sanitized_and_supports_bom_crlf() {
        let fm = parse_skill_frontmatter(
            "\u{feff}---\r\nname: \"My Skill\"\r\ndescription: 'hello world'\r\n---\r\nbody",
        );
        assert_eq!(fm["name"], "My Skill");
        assert_eq!(fm["description"], "hello world");
        assert_eq!(
            parse_skill_frontmatter("---\nname: abc\ndescription: |\n---\n")["description"],
            ""
        );
        assert_eq!(parse_skill_frontmatter("no frontmatter")["name"], "");
        let long = parse_skill_frontmatter(&format!(
            "---\nname: {}\ndescription: {}\n---\n",
            "a".repeat(100),
            "b".repeat(200)
        ));
        assert_eq!(long["name"].as_str().unwrap().chars().count(), 80);
        assert_eq!(long["description"].as_str().unwrap().chars().count(), 140);
    }

    #[test]
    fn only_top_level_global_skill_paths_are_accepted() {
        let root = r"C:\Users\me\.gemini\config\skills";
        let valid = resolve_global_skill_dir(
            r#"C:\Users\me\.gemini\config\skills\MySkill\SKILL.md"#,
            root,
        )
        .unwrap();
        assert_eq!(valid["dirKey"], "myskill");
        assert_eq!(valid["originalDirName"], "MySkill");
        assert!(resolve_global_skill_dir(
            r"C:\Users\me\.gemini\config\skills\MySkill\nested\SKILL.md",
            root
        )
        .is_none());
        assert!(resolve_global_skill_dir(
            r"C:\Users\me\.gemini\config\skills\MySkill\..\Other\SKILL.md",
            root
        )
        .is_none());
        assert!(resolve_global_skill_dir(
            r"C:\Users\me\.gemini\config\skills\.hidden\SKILL.md",
            root
        )
        .is_none());
        assert!(resolve_global_skill_dir(
            r"C:\Users\me\.gemini\config\skills-other\MySkill\SKILL.md",
            root
        )
        .is_none());
        assert!(resolve_global_skill_dir(
            r"C:\Users\me\.gemini\config\skills\MySkill\SKILL.md.bak",
            root
        )
        .is_none());
        assert!(resolve_global_skill_dir("/tmp/skills/MySkill/skill.md", "/tmp/skills/").is_some());
    }

    #[test]
    fn installed_scan_reads_only_top_level_skill_markdown() {
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("one")).unwrap();
        fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        fs::create_dir_all(dir.path().join("two/nested")).unwrap();
        fs::write(
            dir.path().join("one/SKILL.md"),
            "---\nname: Canonical\ndescription: first\n---\nsecret body",
        )
        .unwrap();
        fs::write(
            dir.path().join(".hidden/SKILL.md"),
            "---\nname: Hidden\n---",
        )
        .unwrap();
        fs::write(
            dir.path().join("two/nested/SKILL.md"),
            "---\nname: Nested\n---",
        )
        .unwrap();
        let installed = scan_installed_skills(dir.path());
        assert_eq!(
            installed.installed_list,
            vec![json!({"name":"Canonical","description":"first"})]
        );
        assert_eq!(installed.dir_to_name["one"], "Canonical");
    }

    #[test]
    fn skill_explicit_and_implicit_calls_deduplicate_within_each_turn() {
        let skills = r"C:\skills";
        let names = HashMap::from([("alpha".into(), "Canonical Alpha".into())]);
        let content = [
            user_row(&slash_command("ignored", r"C:\skills\alpha\SKILL.md")),
            planner_row(r"C:\skills\alpha\SKILL.md"),
            planner_row(r"C:\skills\alpha\SKILL.md"),
            planner_row(r"C:\skills\beta\SKILL.md"),
            planner_row(r"C:\skills\beta\SKILL.md"),
            user_row("ordinary turn"),
            planner_row(r"C:\skills\beta\SKILL.md"),
        ]
        .join("\n");
        let buckets = parse_transcript_skill_buckets(&content, 0.0, Some(480), skills, &names);
        assert_eq!(buckets.len(), 2);
        let alpha = buckets
            .iter()
            .find(|bucket| bucket["s"] == "Canonical Alpha")
            .unwrap();
        assert_eq!(alpha["e"], 1);
        assert_eq!(alpha["i"], 0);
        let beta = buckets.iter().find(|bucket| bucket["s"] == "beta").unwrap();
        assert_eq!(beta["e"], 0);
        assert_eq!(beta["i"], 2);
    }

    #[test]
    fn force_rescan_after_timezone_change_rebuckets_without_counting_again() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        let skills = dir.path().join("skills");
        let alpha = skills.join("alpha/SKILL.md").to_string_lossy().into_owned();
        let body = [
            json!({"model":"gpt-5","input_tokens":7,"cache_read_tokens":2,"output_tokens":3,
                "created_at":"2026-05-09T23:45:00"})
            .to_string(),
            json!({"model":"gpt-5","input_tokens":2,"cache_read_tokens":3,"output_tokens":8,
                "created_at":"2026-05-10T00:05:00"})
            .to_string(),
            user_row(&slash_command("alpha", &alpha)),
            user_row("ordinary"),
            planner_row(&alpha),
        ]
        .join("\n")
            + "\n";
        let path = write_transcript(&brain, "conv", &body);
        let tokens = TokenUsage::new(&data, &brain, None);
        let calls = SkillUsage::new(&data, &brain, &skills, None);
        let before = tokens.collect(false).unwrap();
        let before_skills = calls.collect(false).unwrap();
        assert_eq!(before["summary"]["totalCalls"], 2);
        assert_eq!(before["summary"]["totalTokens"], 25);
        assert_eq!(before_skills["windows"]["all"]["summary"]["totalCalls"], 2);
        let token_file = data.join("token-usage-ledger.json");
        let skill_file = data.join("skill-usage-ledger.json");
        // Simulate the previous local calendar. The first model's two daily
        // buckets used to be a single day. Neither transcript signature changes.
        let mut token_ledger = storage::read_json::<Value>(&token_file).unwrap();
        assert_eq!(
            token_ledger["entries"]["conv"]["buckets"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        token_ledger["entries"]["conv"]["buckets"] = json!([
            {"d":"2026-05-10","m":"gpt-5","n":2,"i":9,"c":5,"o":11},
            {"d":"2020-01-01","m":"retired","n":1,"i":2,"c":0,"o":0}
        ]);
        let mut skill_ledger = storage::read_json::<Value>(&skill_file).unwrap();
        for row in skill_ledger["entries"]["conv"]["buckets"]
            .as_array_mut()
            .unwrap()
        {
            row["d"] = json!(shift_date_key(row["d"].as_str().unwrap(), -1));
        }
        storage::write_json(&token_file, &token_ledger).unwrap();
        storage::write_json(&skill_file, &skill_ledger).unwrap();
        for _ in 0..2 {
            let result = tokens.collect(true).unwrap();
            assert_eq!(result["summary"]["totalCalls"], 3);
            assert_eq!(result["summary"]["totalTokens"], 27);
            assert_eq!(
                calls.collect(true).unwrap()["windows"]["all"]["summary"]["totalCalls"],
                2
            );
        }

        // When AG appends after a timezone change, count only the added events.
        token_ledger["entries"]["conv"]["buckets"]
            .as_array_mut()
            .unwrap()
            .pop();
        storage::write_json(&token_file, &token_ledger).unwrap();
        storage::write_json(&skill_file, &skill_ledger).unwrap();
        fs::write(
            &path,
            format!(
                "{}{}\n{}\n",
                body,
                json!({"model":"gpt-5","input_tokens":4,"created_at":"2026-05-11T12:00:00"}),
                user_row(&slash_command("alpha", &alpha)),
            ),
        )
        .unwrap();
        let result = tokens.collect(false).unwrap();
        assert_eq!(result["summary"]["totalCalls"], 3);
        assert_eq!(result["summary"]["totalTokens"], 29);
        assert_eq!(
            calls.collect(false).unwrap()["windows"]["all"]["summary"]["totalCalls"],
            3
        );
    }

    #[test]
    fn token_rescan_with_larger_new_total_preserves_missing_old_keys() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(
            &data.join("token-usage-ledger.json"),
            &json!({
                "schema": 2, "tzOffsetMinutes": null,
                "entries": {"current": {"sig": "old", "buckets": [
                    {"d":"2020-01-01","m":"retired-model","n":5,"i":3,"c":2,"o":1},
                    {"d":"2020-01-01","m":"gpt-5","n":2,"i":1,"c":0,"o":0}
                ]}}
            }),
        )
        .unwrap();
        let path = write_transcript(
            &brain,
            "current",
            "{\"input_tokens\":10,\"output_tokens\":1,\"model\":\"gpt-5\",\"created_at\":\"2020-01-01T12:00:00\"}\n",
        );
        TokenUsage::new(&data, &brain, None).collect(false).unwrap();
        let stored = storage::read_json::<Value>(&data.join("token-usage-ledger.json")).unwrap();
        let buckets = stored["entries"]["current"]["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 2);
        let old = buckets
            .iter()
            .find(|bucket| bucket["m"] == "retired-model")
            .unwrap();
        assert_eq!(old["n"], 5);
        assert_eq!(old["i"], 3);
        let current = buckets
            .iter()
            .find(|bucket| bucket["m"] == "gpt-5")
            .unwrap();
        assert_eq!(current["n"], 2);
        assert_eq!(current["i"], 10);
        assert_eq!(current["o"], 1);
        let metadata = fs::metadata(path).unwrap();
        assert_eq!(
            stored["entries"]["current"]["sig"],
            format!("{}:{}", metadata.len(), modified_millis(&metadata))
        );
    }

    #[test]
    fn token_ledger_round_trips_schema_and_never_shrinks() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        let old = json!({
            "schema": 2, "tzOffsetMinutes": 480,
            "entries": {
                "removed-conversation": {"sig":"old", "buckets":[{"d":"2020-01-01","m":"gpt-5","n":2,"i":100,"c":10,"o":20}]},
                "current": {"sig":"old", "buckets":[{"d":"2020-01-01","m":"gpt-5","n":5,"i":100,"c":10,"o":20}]}
            }
        });
        storage::write_json(&data.join("token-usage-ledger.json"), &old).unwrap();
        let path = write_transcript(
            &brain,
            "current",
            "{\"input_tokens\":1,\"output_tokens\":1}\n",
        );
        let usage = TokenUsage::new(&data, &brain, Some(480));
        let result = usage.collect(false).unwrap();
        assert_eq!(result["scope"], "device_all_accounts");
        assert_eq!(result["summary"]["totalTokens"], 262);
        let stored = storage::read_json::<Value>(&data.join("token-usage-ledger.json")).unwrap();
        assert_eq!(stored["schema"], 2);
        assert_eq!(stored["tzOffsetMinutes"], 480);
        assert_eq!(stored["entries"]["current"]["buckets"][0]["n"], 5);
        assert!(stored["entries"]["removed-conversation"].is_object());
        fs::write(path, "{\"input_tokens\":200,\"output_tokens\":1}\n").unwrap();
        usage.collect(false).unwrap();
        let stored = storage::read_json::<Value>(&data.join("token-usage-ledger.json")).unwrap();
        let current = stored["entries"]["current"]["buckets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|bucket| bucket["d"] != "2020-01-01")
            .unwrap();
        assert_eq!(current["i"], 200);
        let retained = stored["entries"]["current"]["buckets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|bucket| bucket["d"] == "2020-01-01")
            .unwrap();
        assert_eq!(retained["i"], 100);
    }

    #[test]
    fn legacy_token_cache_migrates_without_losing_entries() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(&data.join("token-usage-cache.json"), &json!({
            "tzOffsetMinutes": null, "entries": {"kept":{"sig":"x","buckets":[{"d":"2020-01-01","m":"o3","n":1,"i":2,"c":0,"o":3}]}}
        })).unwrap();
        TokenUsage::new(&data, &brain, None).collect(false).unwrap();
        let stored = storage::read_json::<Value>(&data.join("token-usage-ledger.json")).unwrap();
        assert_eq!(stored["schema"], 2);
        assert!(stored["entries"]["kept"].is_object());
        assert!(!data.join("token-usage-cache.json").exists());
    }

    #[test]
    fn failed_migration_preserves_original_cache_and_disables_cleanup() {
        let dir = TempDir::new().unwrap();
        let data = dir.path();
        let cache = data.join("token-usage-cache.json");
        let ledger = data.join("token-usage-ledger.json");
        let legacy = json!({
            "tzOffsetMinutes": null, "entries": {"kept":{"sig":"x","buckets":[{"d":"2020-01-01","m":"o3","n":1,"i":2,"c":0,"o":3}]}}
        });
        storage::write_json(&cache, &legacy).unwrap();
        fs::create_dir(&ledger).unwrap();
        let result = TokenUsage::new(data, data.join("brain"), None)
            .collect(false)
            .unwrap();
        assert_eq!(result["summary"]["totalTokens"], 5);
        assert_eq!(result["ledgerPersistent"], false);
        assert_eq!(storage::read_json::<Value>(&cache), Some(legacy));
        assert!(ledger.is_dir());
        fs::remove_dir(&ledger).unwrap();
        fs::write(&cache, "{invalid").unwrap();
        let result = TokenUsage::new(data, data.join("brain"), None)
            .collect(false)
            .unwrap();
        assert_eq!(result["ledgerPersistent"], false);
        assert_eq!(fs::read_to_string(&cache).unwrap(), "{invalid");
        assert!(!ledger.exists());
    }

    #[test]
    fn unreadable_ledgers_are_preserved_even_when_new_transcripts_exist() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        write_transcript(&brain, "new", "{\"input_tokens\":1}\n");
        let token = data.join("token-usage-ledger.json");
        let skill = data.join("skill-usage-ledger.json");
        fs::write(&token, "{broken").unwrap();
        fs::write(&skill, "{broken").unwrap();
        let tokens = TokenUsage::new(&data, &brain, None).collect(false).unwrap();
        let skills = SkillUsage::new(&data, &brain, dir.path().join("skills"), None)
            .collect(false)
            .unwrap();
        assert_eq!(tokens["ledgerPersistent"], false);
        assert_eq!(skills["ledgerPersistent"], false);
        assert_eq!(fs::read_to_string(token).unwrap(), "{broken");
        assert_eq!(fs::read_to_string(skill).unwrap(), "{broken");
    }

    #[test]
    fn signatures_skip_unchanged_files_and_force_rescan_rechecks() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        let path = write_transcript(&brain, "conv", "{\"input_tokens\":1,\"output_tokens\":2}\n");
        let usage = TokenUsage::new(&data, &brain, None);
        usage.collect(false).unwrap();
        let ledger = data.join("token-usage-ledger.json");
        let stored = storage::read_json::<Value>(&ledger).unwrap();
        let sig = stored["entries"]["conv"]["sig"].as_str().unwrap();
        assert_eq!(sig.split(':').count(), 2);
        let before = fs::metadata(&ledger).unwrap().modified().unwrap();
        // Unchanged signatures skip reading and do not rewrite the ledger.
        usage.collect(false).unwrap();
        assert_eq!(fs::metadata(&ledger).unwrap().modified().unwrap(), before);
        // A growing transcript is picked up by size/mtime signature.
        fs::write(&path, "{\"input_tokens\":200,\"output_tokens\":2}\n").unwrap();
        usage.collect(false).unwrap();
        let stored = storage::read_json::<Value>(&ledger).unwrap();
        assert_ne!(stored["entries"]["conv"]["sig"], sig);
        assert_eq!(stored["entries"]["conv"]["buckets"][0]["i"], 200);
        // Force rescan must reparse even if a file's signature did not change.
        let metadata = fs::metadata(&path).unwrap();
        let modified = metadata.modified().unwrap();
        fs::write(&path, "{\"input_tokens\":201,\"output_tokens\":2}\n").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        usage.collect(false).unwrap();
        assert_eq!(
            storage::read_json::<Value>(&ledger).unwrap()["entries"]["conv"]["buckets"][0]["i"],
            200
        );
        usage.collect(true).unwrap();
        let stored = storage::read_json::<Value>(&ledger).unwrap();
        assert_eq!(stored["entries"]["conv"]["buckets"][0]["i"], 201);
    }

    #[test]
    fn skill_ledger_schema_and_all_time_history_survive_deleted_brain() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(&data.join("skill-usage-ledger.json"), &json!({
            "schema":1, "tzOffsetMinutes":null, "entries":{"old": {"sig":"x", "buckets":[{"d":"2020-01-01","s":"gone","e":2,"i":1,"t":1577836800000i64}]}}
        })).unwrap();
        let result = SkillUsage::new(&data, &brain, dir.path().join("skills"), None)
            .collect(false)
            .unwrap();
        assert_eq!(result["windows"]["all"]["summary"]["totalCalls"], 3);
        assert_eq!(result["windows"]["all"]["skills"][0]["sessions"], 1);
        assert!(result["windows"]["7d"]["skills"]
            .as_array()
            .unwrap()
            .is_empty());
        let stored = storage::read_json::<Value>(&data.join("skill-usage-ledger.json")).unwrap();
        assert_eq!(stored["schema"], 1);
        assert!(stored["entries"]["old"].is_object());
    }

    #[test]
    fn wrong_schema_or_timezone_discards_incompatible_ledger() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(
            &data.join("token-usage-ledger.json"),
            &json!({"schema":1,"tzOffsetMinutes":480,"entries":{"x":{"buckets":[]}}}),
        )
        .unwrap();
        let result = TokenUsage::new(&data, &brain, Some(480))
            .collect(false)
            .unwrap();
        assert_eq!(result["summary"]["totalTokens"], 0);
        storage::write_json(
            &data.join("skill-usage-ledger.json"),
            &json!({"schema":1,"tzOffsetMinutes":0,"entries":{"x":{"buckets":[]}}}),
        )
        .unwrap();
        let result = SkillUsage::new(&data, &brain, brain.as_path(), None)
            .collect(false)
            .unwrap();
        assert_eq!(result["windows"]["all"]["summary"]["totalCalls"], 0);
    }

    #[test]
    fn token_windows_exclude_future_and_out_of_range_dates() {
        let entries = Map::from_iter([
            (
                "today".into(),
                json!({"sig":"x","buckets":[{"d":"2026-05-11","m":"gemini-3-1-pro-high","n":1,"i":10,"c":5,"o":5}]}),
            ),
            (
                "week".into(),
                json!({"sig":"x","buckets":[{"d":"2026-05-05","m":"gemini-3-1-pro-high","n":2,"i":1,"c":2,"o":3}]}),
            ),
            (
                "month".into(),
                json!({"sig":"x","buckets":[{"d":"2026-05-01","m":"gemini-3-1-pro-low","n":3,"i":4,"c":5,"o":6}]}),
            ),
            (
                "old".into(),
                json!({"sig":"x","buckets":[{"d":"2026-04-11","m":"gemini-3-1-pro-low","n":4,"i":7,"c":8,"o":9}]}),
            ),
            (
                "future".into(),
                json!({"sig":"x","buckets":[{"d":"2026-05-12","m":"gemini-3-1-pro-low","n":5,"i":10,"c":10,"o":10}]}),
            ),
        ]);
        let now = DateTime::parse_from_rfc3339("2026-05-10T16:00:00Z")
            .unwrap()
            .timestamp_millis();
        let result = build_token_result(&entries, Some(480), now, true);
        assert_eq!(result["todayDate"], "2026-05-11");
        assert_eq!(result["summary"]["todayTokens"], 20);
        assert_eq!(result["summary"]["last7dTokens"], 26);
        assert_eq!(result["summary"]["last7dCalls"], 3);
        assert_eq!(result["summary"]["last30dTokens"], 41);
        assert_eq!(result["summary"]["last30dCalls"], 6);
        assert_eq!(result["summary"]["totalTokens"], 95);
        assert_eq!(result["summary"]["totalCalls"], 15);
        assert_eq!(result["daily"].as_array().unwrap().len(), 3);
        assert_eq!(result["models"].as_array().unwrap().len(), 1);
        assert_eq!(result["models"][0]["efforts"].as_array().unwrap().len(), 2);
        assert_eq!(result["models"][0]["label"], "Gemini 3.1 Pro");
    }

    #[test]
    fn skill_windows_daily_boundaries_installed_and_unused_history() {
        let entries = Map::from_iter([
            (
                "a".into(),
                json!({"sig":"x","buckets":[
                    {"d":"2026-05-11","s":"Used","e":1,"i":1,"t":1778438400000i64},
                    {"d":"2026-05-01","s":"Used","e":2,"i":0,"t":1777632000000i64},
                    {"d":"2026-04-30","s":"Gone","e":1,"i":0,"t":1777500000000i64}
                ]}),
            ),
            (
                "b".into(),
                json!({"sig":"x","buckets":[{"d":"2026-05-11","s":"Used","e":0,"i":1,"t":1778442000000i64}]}),
            ),
        ]);
        let installed = InstalledSkills {
            installed_map: HashMap::from([
                (
                    "Used".into(),
                    json!({"name":"Used","description":"installed"}),
                ),
                (
                    "Unused".into(),
                    json!({"name":"Unused","description":"never called"}),
                ),
            ]),
            installed_list: vec![
                json!({"name":"Unused","description":"never called"}),
                json!({"name":"Used","description":"installed"}),
            ],
            ..Default::default()
        };
        let history = HashMap::from([("Unused".into(), "2020-01-01T00:00:00.000Z".into())]);
        let week = build_skill_window(
            &entries,
            Some("2026-05-05"),
            Some("2026-05-11"),
            &installed,
            &history,
        );
        assert_eq!(week["summary"]["totalCalls"], 3);
        assert_eq!(week["summary"]["explicitCalls"], 1);
        assert_eq!(week["summary"]["conversationCount"], 2);
        assert_eq!(week["summary"]["activeSkills"], 1);
        assert_eq!(week["skills"][0]["sessions"], 2);
        assert_eq!(week["unused"][0]["lastUsedAt"], "2020-01-01T00:00:00.000Z");
        let month = build_skill_window(
            &entries,
            Some("2026-05-01"),
            Some("2026-05-11"),
            &installed,
            &history,
        );
        assert_eq!(month["summary"]["totalCalls"], 5);
        let all = build_skill_window(&entries, None, None, &installed, &history);
        assert_eq!(all["summary"]["totalCalls"], 6);
        assert_eq!(all["summary"]["usedSkillsTotal"], 2);
        assert!(all["skills"][1]["installed"] == false);
        assert_eq!(all["unused"].as_array().unwrap().len(), 1);
        assert_eq!(all["unused"][0]["name"], "Unused");
    }

    #[test]
    fn skill_rescan_with_larger_new_total_preserves_missing_old_keys() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        let skills = dir.path().join("skills");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(
            &data.join("skill-usage-ledger.json"),
            &json!({
                "schema": 1, "tzOffsetMinutes": null,
                "entries": {"current": {"sig": "old", "buckets": [
                    {"d":"2020-01-01","s":"retired-skill","e":1,"i":0,"t":5},
                    {"d":"2020-01-01","s":"alpha","e":0,"i":1,"t":4}
                ]}}
            }),
        )
        .unwrap();
        let alpha_path = skills.join("alpha/SKILL.md").to_string_lossy().into_owned();
        let beta_path = skills.join("beta/SKILL.md").to_string_lossy().into_owned();
        let gamma_path = skills.join("gamma/SKILL.md").to_string_lossy().into_owned();
        let content = [
            user_row(&slash_command("alpha", &alpha_path)),
            planner_row(&alpha_path),
            planner_row(&beta_path),
            planner_row(&gamma_path),
        ]
        .join("\n")
        .replace("2026-05-10T00:30:00Z", "2020-01-01T12:30:00")
        .replace("2026-05-10T00:45:00Z", "2020-01-01T12:45:00");
        let path = write_transcript(&brain, "current", &content);
        SkillUsage::new(&data, &brain, &skills, None)
            .collect(false)
            .unwrap();
        let stored = storage::read_json::<Value>(&data.join("skill-usage-ledger.json")).unwrap();
        let buckets = stored["entries"]["current"]["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 4);
        let old = buckets
            .iter()
            .find(|bucket| bucket["s"] == "retired-skill")
            .unwrap();
        assert_eq!(old["e"], 1);
        assert_eq!(old["t"], 5);
        let alpha = buckets
            .iter()
            .find(|bucket| bucket["s"] == "alpha")
            .unwrap();
        assert_eq!(alpha["e"], 1);
        assert_eq!(alpha["i"], 1);
        assert!(alpha["t"].as_i64().unwrap() > 4);
        assert!(buckets
            .iter()
            .any(|bucket| bucket["s"] == "beta" && bucket["i"] == 1));
        assert!(buckets
            .iter()
            .any(|bucket| bucket["s"] == "gamma" && bucket["i"] == 1));
        let metadata = fs::metadata(path).unwrap();
        assert_eq!(
            stored["entries"]["current"]["sig"],
            format!("{}:{}", metadata.len(), modified_millis(&metadata))
        );
    }

    #[test]
    fn skill_collect_never_shrinks_existing_ledger_and_stores_no_body() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        let skills = dir.path().join("skills");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(skills.join("alpha")).unwrap();
        fs::write(
            skills.join("alpha/SKILL.md"),
            "---\nname: Alpha\ndescription: visible\n---\nPRIVATE BODY",
        )
        .unwrap();
        storage::write_json(&data.join("skill-usage-ledger.json"), &json!({
            "schema":1,"tzOffsetMinutes":null,"entries":{"current":{"sig":"old","buckets":[{"d":"2020-01-01","s":"Alpha","e":2,"i":1,"t":1577836800000i64}]}}
        })).unwrap();
        write_transcript(
            &brain,
            "current",
            &format!(
                "{}\n{}\n",
                user_row("ordinary"),
                planner_row(r"C:\skills\alpha\SKILL.md")
            ),
        );
        SkillUsage::new(&data, &brain, &skills, None)
            .collect(false)
            .unwrap();
        let text = fs::read_to_string(data.join("skill-usage-ledger.json")).unwrap();
        assert!(!text.contains("PRIVATE BODY"));
        let stored = storage::read_json::<Value>(&data.join("skill-usage-ledger.json")).unwrap();
        assert_eq!(stored["entries"]["current"]["buckets"][0]["e"], 2);
        assert_eq!(stored["entries"]["current"]["buckets"][0]["i"], 1);
    }

    #[test]
    fn collection_failure_does_not_block_ui_or_lose_existing_entries() {
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("data");
        let brain = dir.path().join("brain");
        fs::create_dir_all(&data).unwrap();
        storage::write_json(&data.join("token-usage-ledger.json"), &json!({"schema":2,"tzOffsetMinutes":null,"entries":{"kept":{"sig":"x","buckets":[{"d":"2020-01-01","m":"o3","n":1,"i":4,"c":0,"o":0}]}}})).unwrap();
        // A regular file in place of the data directory makes persistence fail, but collection still succeeds.
        let blocked = dir.path().join("blocked");
        fs::write(&blocked, "not a directory").unwrap();
        write_transcript(&brain, "new", "{\"input_tokens\":1}\n");
        let result = TokenUsage::new(&blocked, &brain, None)
            .collect(false)
            .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["summary"]["totalTokens"], 1);
        assert_eq!(result["ledgerPersistent"], false);
        let result = TokenUsage::new(&data, &blocked, None)
            .collect(false)
            .unwrap();
        assert_eq!(result["summary"]["totalTokens"], 4);
    }
}
