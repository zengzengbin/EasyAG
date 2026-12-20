use crate::backend::app::AppState;
use crate::backend::common::ok;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, State};

#[derive(Debug, Serialize)]
pub struct CommandError {
    message: String,
    code: &'static str,
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::from(message.to_string())
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        let code = if message.contains("代理")
            && (message.contains("无法连接") || message.contains("不通"))
        {
            "PROXY_UNREACHABLE"
        } else if message.contains("已有 Antigravity 进程") || message.contains("同名进程")
        {
            "PROCESS_CONFLICT"
        } else if message.contains("未找到 Antigravity") || message.contains("可执行文件不存在")
        {
            "TARGET_NOT_FOUND"
        } else if message.contains("正在") || message.contains("稍后") {
            "BUSY"
        } else {
            "REQUEST_FAILED"
        };
        Self { message, code }
    }
}

// Tauri has already unpacked the top-level "args" parameter for each command.
fn text<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn flag(args: &Value, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn log_limit(args: &Value) -> usize {
    args.get("limit")
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        })
        .unwrap_or(100)
        .min(1000) as usize
}

#[tauri::command]
pub async fn status(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.status())
}

#[tauri::command]
pub async fn logs(state: State<'_, AppState>, args: Value) -> Result<Value, CommandError> {
    let limit = log_limit(&args);
    Ok(Value::Array(
        state
            .log_entries(limit)
            .into_iter()
            .map(|entry| {
                json!({
                    "category": entry.scope,
                    "message": entry.message,
                    "cls": entry.tag,
                    "at": entry.ts
                })
            })
            .collect(),
    ))
}

#[tauri::command]
pub async fn configure(state: State<'_, AppState>, args: Value) -> Result<Value, CommandError> {
    let settings = state.configure(args)?;
    Ok(ok(json!({"settings": settings, "status": state.status()})))
}

#[tauri::command]
pub async fn browse_exe(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    use tauri_plugin_dialog::DialogExt;
    let target = text(&args, "target").unwrap_or("hub");
    let title = if target == "ide" {
        "选择 Antigravity IDE 可执行文件"
    } else {
        "选择 Antigravity 桌面版可执行文件"
    };
    let selected = app
        .dialog()
        .file()
        .set_title(title)
        .add_filter("可执行文件", &["exe"])
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(json!({"ok": false, "canceled": true}));
    };
    let path = selected.to_string();
    let field = if target == "ide" {
        "customIdePath"
    } else {
        "customHubPath"
    };
    let settings = state.configure(json!({field: path}))?;
    Ok(ok(
        json!({"path": path, "settings": settings, "status": state.status()}),
    ))
}

#[tauri::command]
pub async fn browse_account_file(app: AppHandle, args: Value) -> Result<Value, CommandError> {
    use tauri_plugin_dialog::DialogExt;
    let save = text(&args, "mode") == Some("save");
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("EasyAG 账号档案", &["json", "agprofile"]);
    if save {
        dialog = dialog.set_file_name(
            text(&args, "email")
                .unwrap_or("account")
                .replace('@', "_")
                .replace('.', "_")
                + ".json",
        );
    }
    let selected = if save {
        dialog.blocking_save_file()
    } else {
        dialog.blocking_pick_file()
    };
    Ok(ok(json!({"path": selected.map(|path| path.to_string())})))
}

#[tauri::command]
pub async fn set_target_path(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let target = text(&args, "target").unwrap_or("hub");
    let path = text(&args, "path").unwrap_or("").trim();
    if !path.is_empty() && !PathBuf::from(path).is_file() {
        return Err("指定的文件路径不存在，请检查后重试".into());
    }
    let field = if target == "ide" {
        "customIdePath"
    } else {
        "customHubPath"
    };
    let settings = state.configure(json!({field: path}))?;
    Ok(ok(
        json!({"path": path, "settings": settings, "status": state.status()}),
    ))
}

#[tauri::command]
pub async fn launch(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.launch().await?)
}

#[tauri::command]
pub async fn clean_and_launch(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.clean_and_launch().await?)
}

#[tauri::command]
pub async fn set_theme(app: AppHandle, args: Value) -> Result<Value, CommandError> {
    let theme = text(&args, "theme").unwrap_or("auto");
    crate::shell::set_window_theme(&app, theme);
    Ok(ok(json!({})))
}

#[tauri::command]
pub async fn hide(app: AppHandle) -> Result<Value, CommandError> {
    crate::shell::hide_main_window(&app);
    Ok(ok(json!({})))
}

#[tauri::command]
pub async fn accounts(app: AppHandle, state: State<'_, AppState>) -> Result<Value, CommandError> {
    let value = state.accounts().await?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn capture_account(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let value = state
        .capture_account(text(&args, "email").map(str::to_string))
        .await?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn set_account_meta(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let value = state.set_account_meta(&args)?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn switch_account(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let id = text(&args, "id").ok_or("缺少账号 ID")?;
    let value = state.switch_account(id).await?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn remove_account(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let value = state
        .remove_account(text(&args, "id").ok_or("缺少账号 ID")?)
        .await?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn import_account(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    let value = state.import_account(text(&args, "path").ok_or("缺少导入路径")?)?;
    crate::shell::refresh_tray_menu(&app);
    Ok(value)
}

#[tauri::command]
pub async fn export_account(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.export_account(
        text(&args, "id").ok_or("缺少账号 ID")?,
        text(&args, "path").ok_or("缺少导出路径")?,
    )?)
}

#[tauri::command]
pub async fn refresh_quota(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.refresh_quota().await?)
}

#[tauri::command]
pub async fn configure_predictive(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.configure_predictive(args)?)
}

#[tauri::command]
pub async fn test_predictive(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.test_predictive(args).await?)
}

#[tauri::command]
pub async fn token_usage(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.token_usage(false)?)
}

#[tauri::command]
pub async fn refresh_token_usage(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.token_usage(flag(&args, "force"))?)
}

#[tauri::command]
pub async fn skill_usage(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.skill_usage(false)?)
}

#[tauri::command]
pub async fn refresh_skill_usage(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.skill_usage(flag(&args, "force"))?)
}

#[tauri::command]
pub async fn run_auto_archive(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state
        .run_auto_archive(args.get("days").and_then(Value::as_u64))
        .await?)
}

#[tauri::command]
pub async fn list_archived_cleanup(state: State<'_, AppState>) -> Result<Value, CommandError> {
    Ok(state.list_archived_cleanup().await?)
}

#[tauri::command]
pub async fn delete_archived_cleanup(
    state: State<'_, AppState>,
    args: Value,
) -> Result<Value, CommandError> {
    Ok(state.delete_archived_cleanup(args).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_limit_accepts_query_string_and_clamps() {
        assert_eq!(log_limit(&json!({"limit":"200"})), 200);
        assert_eq!(log_limit(&json!({"limit":50})), 50);
        assert_eq!(log_limit(&json!({"limit":99999})), 1000);
        assert_eq!(log_limit(&json!({"limit":"bad"})), 100);
    }

    #[test]
    fn command_errors_map_launch_recovery_codes() {
        assert_eq!(
            CommandError::from("本地代理 127.0.0.1:7890 无法连接".to_string()).code,
            "PROXY_UNREACHABLE"
        );
        assert_eq!(
            CommandError::from("检测到已有 Antigravity 进程".to_string()).code,
            "PROCESS_CONFLICT"
        );
        assert_eq!(
            CommandError::from("未找到 Antigravity 可执行文件".to_string()).code,
            "TARGET_NOT_FOUND"
        );
        assert_eq!(
            CommandError::from("正在启动或切换中，请稍后再试".to_string()).code,
            "BUSY"
        );
    }
}
