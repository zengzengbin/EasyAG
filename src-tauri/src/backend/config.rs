use crate::backend::common::AppResult;
use crate::backend::storage;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

pub const PREDICTIVE_REASONING_EFFORTS: &[&str] = &["", "none", "minimal", "low", "medium", "high"];
pub const AUTO_ARCHIVE_DAYS: &[i64] = &[0, 7, 14, 30];

pub fn defaults() -> Value {
    json!({
        "port": 7890,
        "enableI18n": true,
        "enableContextMonitor": true,
        "enableProxy": true,
        "enableLogCleanup": true,
        "autoArchiveDays": 0,
        "enablePredictiveInput": false,
        "predictiveBaseUrl": "https://apihub.agnes-ai.com/v1",
        "predictiveModel": "agnes-3.0-flash",
        "predictiveReasoningEffort": "low",
        "targetApp": "auto",
        "customHubPath": "",
        "customIdePath": ""
    })
}

pub struct SettingsStore {
    path: PathBuf,
    value: Mutex<Value>,
}

impl SettingsStore {
    pub fn new(path: PathBuf) -> Self {
        let value = storage::read_json::<Value>(&path)
            .and_then(|loaded| normalize_settings(&loaded, &defaults()).ok())
            .unwrap_or_else(defaults);
        Self {
            path,
            value: Mutex::new(value),
        }
    }

    pub fn get(&self) -> Value {
        self.value
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub fn update(&self, input: Value) -> AppResult<Value> {
        let mut value = self
            .value
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let next = normalize_settings(&input, &value)?;
        storage::write_json(&self.path, &next)?;
        *value = next.clone();
        Ok(next)
    }
}

/// Mirror the v4 settings validator, including its numeric string coercion.
fn normalize_settings(input: &Value, previous: &Value) -> AppResult<Value> {
    let input = input
        .as_object()
        .ok_or_else(|| "设置必须是对象".to_string())?;
    let mut result = previous.as_object().cloned().unwrap_or_default();
    for (key, value) in defaults().as_object().expect("defaults are an object") {
        result.entry(key.clone()).or_insert_with(|| value.clone());
    }
    // Keep unknown keys from older settings files; known keys are validated below.
    result.extend(input.clone());
    let mut result = Value::Object(result);

    if let Some(port) = input.get("port") {
        let port = js_number(port)
            .filter(|port| port.fract() == 0.0 && (1.0..=65535.0).contains(port))
            .ok_or_else(|| "代理端口必须是 1–65535 的整数".to_string())?;
        result["port"] = json!(port as i64);
    }

    for key in [
        "enableI18n",
        "enableContextMonitor",
        "enableProxy",
        "enableLogCleanup",
        "enablePredictiveInput",
    ] {
        if let Some(value) = input.get(key) {
            let value = value
                .as_bool()
                .ok_or_else(|| format!("{key} 必须是布尔值"))?;
            result[key] = Value::Bool(value);
        }
    }

    if let Some(days) = input.get("autoArchiveDays") {
        let days = js_number(days)
            .filter(|days| days.fract() == 0.0 && AUTO_ARCHIVE_DAYS.contains(&(*days as i64)))
            .ok_or_else(|| "自动归档周期仅支持 关闭 / 7 / 14 / 30 天".to_string())?;
        result["autoArchiveDays"] = json!(days as i64);
    }

    if let Some(value) = input.get("predictiveBaseUrl") {
        let value = value
            .as_str()
            .ok_or_else(|| "predictiveBaseUrl 必须是字符串".to_string())?
            .trim();
        if value.is_empty() {
            result["predictiveBaseUrl"] = defaults()["predictiveBaseUrl"].clone();
        } else {
            let parsed =
                url::Url::parse(value).map_err(|_| "预测模型接口地址格式无效".to_string())?;
            if !matches!(parsed.scheme(), "http" | "https") || value.encode_utf16().count() > 300 {
                return Err("预测模型接口地址仅支持 http/https".to_string());
            }
            result["predictiveBaseUrl"] = Value::String(value.trim_end_matches('/').to_string());
        }
    }

    if let Some(value) = input.get("predictiveModel") {
        let value = value
            .as_str()
            .ok_or_else(|| "predictiveModel 必须是字符串".to_string())?
            .trim();
        if value.encode_utf16().count() > 120 {
            return Err("预测模型名称过长".to_string());
        }
        result["predictiveModel"] = if value.is_empty() {
            defaults()["predictiveModel"].clone()
        } else {
            Value::String(value.to_string())
        };
    }

    if let Some(value) = input.get("predictiveReasoningEffort") {
        let effort = value
            .as_str()
            .ok_or_else(|| "predictiveReasoningEffort 必须是字符串".to_string())?
            .trim()
            .to_lowercase();
        if !PREDICTIVE_REASONING_EFFORTS.contains(&effort.as_str()) {
            return Err("预测模型思考强度无效".to_string());
        }
        result["predictiveReasoningEffort"] = Value::String(effort);
    }

    if let Some(value) = input.get("targetApp") {
        if !matches!(value.as_str(), Some("auto" | "hub" | "ide")) {
            return Err("启动目标必须是 auto、hub 或 ide".to_string());
        }
        result["targetApp"] = value.clone();
    }

    for key in ["customHubPath", "customIdePath"] {
        if let Some(value) = input.get(key) {
            let value = value
                .as_str()
                .ok_or_else(|| format!("{key} 必须是字符串"))?
                .trim();
            result[key] = Value::String(value.to_string());
        }
    }

    Ok(result)
}

/// JSON has fewer coercible types than JavaScript; retain all scalar conversions
/// that `Number(value)` permits (notably numeric strings and booleans).
fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(value) => value.trim().parse::<f64>().ok(),
        Value::Bool(value) => Some(if *value { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::Array(_) | Value::Object(_) => None,
    }
}

pub fn assert_launch_mutable(input: &Value, previous: &Value, phase: &str) -> AppResult<()> {
    if !matches!(phase, "running" | "preparing" | "launching" | "cleaning") {
        return Ok(());
    }
    let Some(input) = input.as_object() else {
        return Ok(());
    };
    let Some(previous) = previous.as_object() else {
        return Ok(());
    };
    if let Some(port) = input.get("port") {
        if js_number(port) != previous.get("port").and_then(js_number) {
            return Err("代理端口将在 AG 退出后才能修改".to_string());
        }
    }
    for (key, message) in [
        ("enableProxy", "代理模式将在 AG 退出后才能修改"),
        ("targetApp", "启动目标将在 AG 退出后才能修改"),
        ("customHubPath", "桌面版路径将在 AG 退出后才能修改"),
        ("customIdePath", "IDE 路径将在 AG 退出后才能修改"),
    ] {
        if let Some(value) = input.get(key) {
            if value != previous.get(key).unwrap_or(&Value::Null) {
                return Err(message.to_string());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn defaults_match_v4() {
        let value = defaults();
        assert_eq!(value["port"], 7890);
        assert_eq!(value["enableI18n"], true);
        assert_eq!(value["enableContextMonitor"], true);
        assert_eq!(value["enableProxy"], true);
        assert_eq!(value["enableLogCleanup"], true);
        assert_eq!(value["autoArchiveDays"], 0);
        assert_eq!(value["enablePredictiveInput"], false);
        assert_eq!(value["predictiveBaseUrl"], "https://apihub.agnes-ai.com/v1");
        assert_eq!(value["predictiveModel"], "agnes-3.0-flash");
        assert_eq!(value["predictiveReasoningEffort"], "low");
        assert_eq!(value["targetApp"], "auto");
        assert_eq!(value["customHubPath"], "");
        assert_eq!(value["customIdePath"], "");
    }

    #[test]
    fn partial_update_preserves_old_and_unknown_fields() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        storage::write_json(
            &path,
            &json!({"port": 8080, "legacyFlag": {"keep": true}, "enableI18n": false}),
        )
        .unwrap();
        let loaded = storage::read_json::<Value>(&path).unwrap();
        assert_eq!(loaded["legacyFlag"], json!({"keep": true}));
        let normalized = normalize_settings(&loaded, &defaults()).unwrap();
        assert_eq!(
            normalized["legacyFlag"],
            json!({"keep": true}),
            "{normalized}"
        );
        let store = SettingsStore::new(path.clone());
        assert_eq!(store.get()["legacyFlag"], json!({"keep": true}));
        let next = store
            .update(json!({"predictiveModel": "  custom  "}))
            .unwrap();
        assert_eq!(next["port"], 8080);
        assert_eq!(next["enableI18n"], false);
        assert_eq!(next["legacyFlag"], json!({"keep": true}));
        assert_eq!(next["predictiveModel"], "custom");
        assert_eq!(store.get(), next);
        assert_eq!(storage::read_json::<Value>(&path).unwrap(), next);
    }

    #[test]
    fn corrupt_or_invalid_settings_fall_back_to_defaults() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{broken").unwrap();
        assert_eq!(SettingsStore::new(path.clone()).get(), defaults());
        storage::write_json(&path, &json!({"port": 70000})).unwrap();
        assert_eq!(SettingsStore::new(path).get(), defaults());
    }

    #[test]
    fn update_rejects_invalid_values_without_saving() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let store = SettingsStore::new(path.clone());
        for input in [
            json!(null),
            json!([]),
            json!({"port": 0}),
            json!({"port": 65536}),
            json!({"port": 1.5}),
            json!({"enableProxy": "true"}),
            json!({"enableI18n": 1}),
            json!({"autoArchiveDays": 1}),
            json!({"predictiveBaseUrl": "ftp://example.com"}),
            json!({"predictiveBaseUrl": "not a url"}),
            json!({"predictiveBaseUrl": format!("https://example.com/{}", "a".repeat(300))}),
            json!({"predictiveModel": "a".repeat(121)}),
            json!({"predictiveReasoningEffort": "extreme"}),
            json!({"targetApp": "desktop"}),
            json!({"customHubPath": false}),
        ] {
            assert!(
                store.update(input.clone()).is_err(),
                "should reject {input}"
            );
            assert_eq!(store.get(), defaults());
        }
        assert!(!path.exists());
    }

    #[test]
    fn valid_values_are_normalized_like_v4() {
        let store = SettingsStore::new(tempfile::tempdir().unwrap().path().join("settings.json"));
        let next = store
            .update(json!({
                "port": " 65535 ",
                "autoArchiveDays": "14",
                "predictiveBaseUrl": "  https://example.com/v1///  ",
                "predictiveModel": "  ",
                "predictiveReasoningEffort": " HIGH ",
                "targetApp": "ide",
                "customHubPath": "  C:/hub  ",
                "customIdePath": "  D:/ide  "
            }))
            .unwrap();
        assert_eq!(next["port"], 65535);
        assert_eq!(next["autoArchiveDays"], 14);
        assert_eq!(next["predictiveBaseUrl"], "https://example.com/v1");
        assert_eq!(next["predictiveModel"], "agnes-3.0-flash");
        assert_eq!(next["predictiveReasoningEffort"], "high");
        assert_eq!(next["targetApp"], "ide");
        assert_eq!(next["customHubPath"], "C:/hub");
        assert_eq!(next["customIdePath"], "D:/ide");
    }

    #[test]
    fn launch_locks_only_specified_fields_during_active_phases() {
        let previous = defaults();
        for phase in ["running", "preparing", "launching", "cleaning"] {
            assert!(assert_launch_mutable(&json!({"port": 7891}), &previous, phase).is_err());
            assert!(
                assert_launch_mutable(&json!({"enableProxy": false}), &previous, phase).is_err()
            );
            assert!(assert_launch_mutable(&json!({"targetApp": "hub"}), &previous, phase).is_err());
            assert!(
                assert_launch_mutable(&json!({"customHubPath": "C:/hub"}), &previous, phase)
                    .is_err()
            );
            assert!(
                assert_launch_mutable(&json!({"customIdePath": "D:/ide"}), &previous, phase)
                    .is_err()
            );
            assert!(assert_launch_mutable(&json!({"port": "7890"}), &previous, phase).is_ok());
            assert!(assert_launch_mutable(&json!({"enableProxy": true}), &previous, phase).is_ok());
            assert!(assert_launch_mutable(&json!({"enableI18n": false}), &previous, phase).is_ok());
        }
        for phase in ["idle", "stopped", ""] {
            assert!(assert_launch_mutable(
                &json!({"port": 1, "targetApp": "ide"}),
                &previous,
                phase
            )
            .is_ok());
        }
    }

    #[test]
    fn locked_paths_compare_raw_input_before_trimming() {
        let previous = json!({"customHubPath": "C:/hub"});
        assert!(
            assert_launch_mutable(&json!({"customHubPath": " C:/hub "}), &previous, "running")
                .is_err()
        );
    }
}
