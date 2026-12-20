use crate::backend::common::AppResult;
use crate::backend::credential::{
    protect_data, unprotect_data, CredentialProvider, CredentialRecord,
};
use crate::backend::events::EventSink;
use crate::backend::storage;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub const PROFILE_VERSION: u8 = 1;
pub const PROFILE_EXT: &str = ".agprofile";

/// Structured account error. In particular, email-less modern credentials need
/// the same machine-readable code and suggestion as the JavaScript API.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountError {
    pub message: String,
    pub code: Option<&'static str>,
    pub suggestion: Option<String>,
}

impl AccountError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
            suggestion: None,
        }
    }

    fn email_required(suggestion: Option<String>) -> Self {
        Self {
            message: "当前登录凭证未包含邮箱（Antigravity 2.33 起不再保存该字段），请输入该账号的邮箱后重试".to_string(),
            code: Some("ACCOUNT_EMAIL_REQUIRED"),
            suggestion,
        }
    }
}

impl std::fmt::Display for AccountError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AccountError {}

impl From<String> for AccountError {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

impl From<AccountError> for String {
    fn from(error: AccountError) -> Self {
        error.message
    }
}

pub type AccountResult<T> = Result<T, AccountError>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileCredential {
    pub user_name: Option<String>,
    // v4 writes "type"; accept files written by the first v5 preview too.
    #[serde(rename = "type", alias = "credentialType")]
    pub credential_type: u32,
    pub persist: u32,
    pub blob_b64: String,
}

impl From<&CredentialRecord> for ProfileCredential {
    fn from(credential: &CredentialRecord) -> Self {
        Self {
            user_name: Some(credential.user_name.clone()),
            credential_type: credential.credential_type,
            persist: credential.persist,
            blob_b64: credential.blob_b64.clone(),
        }
    }
}

impl From<&ProfileCredential> for CredentialRecord {
    fn from(credential: &ProfileCredential) -> Self {
        Self {
            user_name: credential
                .user_name
                .clone()
                .unwrap_or_else(|| "antigravity".into()),
            credential_type: credential.credential_type,
            persist: credential.persist,
            blob_b64: credential.blob_b64.clone(),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfilePayload {
    credential: ProfileCredential,
    #[serde(default)]
    user_scope: Option<String>,
}

pub(super) struct LoadedProfile {
    header: Value,
    credential: ProfileCredential,
    user_scope: Option<String>,
}

/// Account profile store. Headers stay plaintext so listing never invokes
/// DPAPI; refresh tokens only exist inside the protected payload.
pub struct Accounts {
    dir: PathBuf,
    credential: Arc<dyn CredentialProvider>,
    events: Arc<dyn EventSink>,
    // Indirected so tests can use a deterministic DPAPI double while the
    // production constructor uses credential.rs's CurrentUser DPAPI adapter.
    protect: Box<dyn Fn(&[u8]) -> AppResult<Vec<u8>> + Send + Sync>,
    unprotect: Box<dyn Fn(&[u8]) -> AppResult<Vec<u8>> + Send + Sync>,
}

impl Accounts {
    pub fn new(
        data_dir: &Path,
        credential: Arc<dyn CredentialProvider>,
        events: Arc<dyn EventSink>,
    ) -> Self {
        Self {
            dir: data_dir.join("accounts"),
            credential,
            events,
            protect: Box::new(protect_data),
            unprotect: Box::new(unprotect_data),
        }
    }

    #[cfg(test)]
    fn with_transform(
        data_dir: &Path,
        credential: Arc<dyn CredentialProvider>,
        events: Arc<dyn EventSink>,
        protect: Box<dyn Fn(&[u8]) -> AppResult<Vec<u8>> + Send + Sync>,
        unprotect: Box<dyn Fn(&[u8]) -> AppResult<Vec<u8>> + Send + Sync>,
    ) -> Self {
        Self {
            dir: data_dir.join("accounts"),
            credential,
            events,
            protect,
            unprotect,
        }
    }

    fn log(&self, message: &str) {
        self.events.log("ACCOUNT", message, "tag-proxy");
    }

    fn now() -> String {
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    /// Live login metadata. The credential blob and token are never returned.
    pub fn current(&self) -> AccountResult<Option<Value>> {
        let Some(live) = self.credential.read_antigravity()? else {
            return Ok(None);
        };
        let credential = parse_credential_blob(&live.blob_b64)?;
        let email = self.resolve_live_email(&credential)?;
        Ok(Some(json!({
            "email": email,
            "authMethod": string_or_null(credential.get("auth_method")),
            "scope": self.credential.read_user_scope(),
        })))
    }

    /// UI-facing list API. Profile corruption is reported per file; a failure to
    /// read live credentials is reported in the same non-throwing envelope.
    pub fn list(&self) -> Value {
        self.try_list().unwrap_or_else(|error| {
            json!({
                "supported": true,
                "current": null,
                "accounts": [],
                "errors": [{ "file": "", "error": error.message }],
            })
        })
    }

    fn try_list(&self) -> AccountResult<Value> {
        #[cfg(not(windows))]
        {
            let _ = self;
            return Ok(json!({ "supported": false, "current": null, "accounts": [] }));
        }

        #[cfg(windows)]
        {
            let current = self.current()?;
            let mut accounts = Vec::new();
            let mut errors = Vec::new();
            if self.dir.exists() {
                for entry in profile_entries(&self.dir)? {
                    let file_name = entry.file_name().unwrap().to_string_lossy().into_owned();
                    match read_header_file(&entry) {
                        Ok(header) => {
                            let email = header["email"].as_str().unwrap_or_default();
                            accounts.push(json!({
                                "id": profile_id_from_file_name(&file_name),
                                "email": email,
                                "authMethod": string_or_null(header.get("authMethod")),
                                "alias": string_or_null(header.get("alias")),
                                "note": string_or_null(header.get("note")),
                                "capturedAt": string_or_null(header.get("capturedAt")),
                                "updatedAt": string_or_null(header.get("updatedAt")),
                                "lastUsedAt": string_or_null(header.get("lastUsedAt")),
                                "active": current.as_ref()
                                    .and_then(|value| value.get("email"))
                                    .and_then(Value::as_str)
                                    .map(|live| !live.is_empty() && normalize_email(live) == normalize_email(email))
                                    .unwrap_or(false),
                            }));
                        }
                        Err(error) => {
                            errors.push(json!({ "file": file_name, "error": error.message }))
                        }
                    }
                }
            }
            Ok(json!({
                "supported": true,
                "current": current,
                "accounts": accounts,
                "errors": errors,
            }))
        }
    }

    /// Persist the currently logged-in account, updating an existing profile.
    pub fn capture(&self, email_override: Option<&str>) -> AppResult<Value> {
        self.capture_detailed(email_override).map_err(Into::into)
    }

    /// Detailed variant retains ACCOUNT_EMAIL_REQUIRED and its suggestion.
    pub fn capture_detailed(&self, email_override: Option<&str>) -> AccountResult<Value> {
        let live = self.credential.read_antigravity()?.ok_or_else(|| {
            "未检测到 Antigravity 登录凭证，请先在 Antigravity 中登录账号".to_string()
        })?;
        let credential_json = parse_credential_blob(&live.blob_b64)?;
        let requested = email_override.map(normalize_email).unwrap_or_default();
        if !requested.is_empty() && !is_valid_email(&requested) {
            return Err(AccountError::new("邮箱格式不正确，请重新输入"));
        }
        let blob_email = credential_json
            .get("id_token_email")
            .and_then(Value::as_str)
            .map(normalize_email)
            .filter(|value| !value.is_empty());
        if !requested.is_empty() {
            if let Some(blob_email) = &blob_email {
                if requested != *blob_email {
                    return Err(AccountError::new(format!(
                        "登录凭证属于 {blob_email}，与你输入的邮箱不一致"
                    )));
                }
            }
        }

        let token_hash = refresh_token_hash(&credential_json);
        let owner = self.find_by_refresh_hash(token_hash.as_deref())?;
        let mut email = blob_email
            .clone()
            .or_else(|| (!requested.is_empty()).then(|| requested.clone()))
            .or_else(|| owner.as_ref().and_then(|(_, header)| header_email(header)));
        let mut inferred = false;
        let mut candidate_rejected = false;

        if email.is_none() {
            let candidate = self
                .credential
                .read_last_login_email()
                .map(|value| normalize_email(&value))
                .filter(|value| is_valid_email(value));
            if let Some(candidate) = candidate {
                let known = self.read_header(&slugify(&candidate));
                let matches = match known {
                    None => true,
                    Some(header) => match (
                        token_hash.as_deref(),
                        header
                            .get("refreshHash")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty()),
                    ) {
                        (None, _) | (_, None) => true,
                        (Some(hash), Some(known_hash)) if hash == known_hash => true,
                        _ => {
                            self.profile_token_matches(&slugify(&candidate), token_hash.as_deref())?
                        }
                    },
                };
                if matches {
                    email = Some(candidate);
                } else {
                    candidate_rejected = true;
                }
            }
            inferred = email.is_some();
        }

        let email = email.ok_or_else(|| {
            let suggestion = self
                .credential
                .read_last_login_email()
                .filter(|value| !candidate_rejected && is_valid_email(&normalize_email(value)));
            AccountError::email_required(suggestion)
        })?;
        let id = slugify(&email);
        let existing = self.read_header(&id);
        let created = existing.is_none();
        let now = Self::now();
        let mut header = existing.unwrap_or_else(|| {
            json!({
                "version": PROFILE_VERSION,
                "email": email,
                "authMethod": null,
                "refreshHash": null,
                "alias": null,
                "note": null,
                "capturedAt": now,
                "updatedAt": now,
                "lastUsedAt": now,
            })
        });
        set_header_string(&mut header, "email", Some(&email));
        set_header_string(
            &mut header,
            "authMethod",
            credential_json.get("auth_method").and_then(Value::as_str),
        );
        set_header_string(&mut header, "refreshHash", token_hash.as_deref());
        set_header_string(&mut header, "updatedAt", Some(&now));
        set_header_string(&mut header, "lastUsedAt", Some(&now));
        let credential = ProfileCredential::from(&live);
        self.save_profile(
            &self.profile_path(&id)?,
            &header,
            &credential,
            self.credential.read_user_scope().as_deref(),
        )?;

        if !created {
            self.log(&format!("账号 {email} 的凭证已更新"));
        } else {
            self.log(&format!(
                "已保存当前账号: {email}{}",
                if inferred && blob_email.is_none() {
                    "（凭证未含邮箱，已按 AG 最近登录记录识别）"
                } else {
                    ""
                }
            ));
        }
        Ok(json!({ "ok": true, "id": id, "email": email, "created": created }))
    }

    /// Check the encrypted target before disrupting a running AG instance.
    pub(super) fn prepare_switch(&self, id: &str) -> AppResult<LoadedProfile> {
        let profile = self.load_profile(&self.profile_path(id)?)?;
        let credential = parse_credential_blob(&profile.credential.blob_b64)?;
        let email = header_email(&profile.header).unwrap_or_default();
        if profile.credential.credential_type != 1
            || !(1..=3).contains(&profile.credential.persist)
            || credential
                .get("id_token_email")
                .and_then(Value::as_str)
                .is_some_and(|owner| {
                    !owner.is_empty() && normalize_email(owner) != normalize_email(&email)
                })
        {
            return Err("账号档案的凭据类型或邮箱不匹配".into());
        }
        Ok(profile)
    }

    /// Apply only the previously checked profile, after AG has stopped.
    pub(super) fn switch_to(&self, id: &str, profile: LoadedProfile) -> AppResult<Value> {
        let file = self.profile_path(id)?;
        let latest = read_header_file(&file)?;
        if latest["email"] != profile.header["email"]
            || latest["payloadB64"] != profile.header["payloadB64"]
        {
            return Err("账号档案已变化，请重新切换".into());
        }
        if !profile
            .header
            .get("refreshHash")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        {
            let hash = refresh_token_hash(&parse_credential_blob(&profile.credential.blob_b64)?);
            if let Some(hash) = hash {
                // Keep concurrent metadata edits and preserve payloadB64 byte-for-byte.
                self.update_header(&file, &json!({ "refreshHash": hash }))?;
            }
        }

        let current = self.current()?;
        if current
            .as_ref()
            .and_then(|value| value.get("email"))
            .and_then(Value::as_str)
            .is_some_and(|email| {
                normalize_email(email)
                    == normalize_email(&header_email(&profile.header).unwrap_or_default())
            })
        {
            return Ok(
                json!({ "ok": true, "already": true, "email": header_email(&profile.header) }),
            );
        }

        self.credential
            .write_antigravity(&CredentialRecord::from(&profile.credential))?;
        if let Some(scope) = &profile.user_scope {
            self.credential.write_user_scope(scope)?;
        }
        self.update_header(&file, &json!({ "lastUsedAt": Self::now() }))?;
        let email = header_email(&profile.header).unwrap_or_default();
        self.log(&format!("已切换账号: {email}，重新启动 Antigravity 后生效"));
        Ok(json!({ "ok": true, "email": email }))
    }

    pub fn remove(&self, id: &str) -> AppResult<Value> {
        self.remove_detailed(id).map_err(Into::into)
    }

    fn remove_detailed(&self, id: &str) -> AccountResult<Value> {
        let file = self.profile_path(id)?;
        let header = read_header_file(&file)?;
        fs::remove_file(&file).map_err(|error| format!("删除账号档案失败: {error}"))?;
        self.log(&format!(
            "已删除账号档案: {}",
            header_email(&header).unwrap_or_default()
        ));
        Ok(json!({ "ok": true, "email": header_email(&header) }))
    }

    /// Update display metadata without reading or rewriting the protected payload.
    pub fn set_meta(&self, id: &str, alias: Option<&str>, note: Option<&str>) -> AppResult<Value> {
        self.set_meta_detailed(id, alias, note).map_err(Into::into)
    }

    fn set_meta_detailed(
        &self,
        id: &str,
        alias: Option<&str>,
        note: Option<&str>,
    ) -> AccountResult<Value> {
        let file = self.profile_path(id)?;
        let header = read_header_file(&file)?;
        let mut next = header.clone();
        let next_object = next
            .as_object_mut()
            .ok_or_else(|| "账号档案无效或已损坏".to_string())?;
        for (key, value, limit, label) in
            [("alias", alias, 32, "别名"), ("note", note, 200, "备注")]
        {
            if let Some(value) = value {
                let text = value.trim();
                if text.chars().count() > limit {
                    return Err(AccountError::new(format!("{label}最多 {limit} 个字符")));
                }
                next_object.insert(
                    key.to_string(),
                    if text.is_empty() {
                        Value::Null
                    } else {
                        Value::String(text.to_string())
                    },
                );
            }
        }
        if next != header {
            self.update_header(&file, &next)?;
            self.log(&format!(
                "账号 {} 的显示信息已更新",
                header_email(&header).unwrap_or_default()
            ));
        }
        Ok(json!({
            "ok": true,
            "id": id,
            "email": header_email(&header),
            "alias": string_or_null(next.get("alias")),
            "note": string_or_null(next.get("note")),
        }))
    }

    /// Backend-only token access. Unlike every public list/current response,
    /// this method deliberately returns the refresh token to its trusted caller.
    /// Never log the returned value or send it to the UI.
    pub fn token_for(&self, id: &str) -> AppResult<Value> {
        self.token_for_detailed(id).map_err(Into::into)
    }

    fn token_for_detailed(&self, id: &str) -> AccountResult<Value> {
        let file = self.profile_path(id)?;
        let header = read_header_file(&file)?;
        if let Ok(Some(live)) = self.credential.read_antigravity() {
            if let Ok(credential) = parse_credential_blob(&live.blob_b64) {
                if let Ok(Some(email)) = self.resolve_live_email(&credential) {
                    if normalize_email(&email)
                        == normalize_email(&header_email(&header).unwrap_or_default())
                    {
                        if let Some(token) = refresh_token(&credential) {
                            return Ok(json!({ "refreshToken": token, "source": "live" }));
                        }
                    }
                }
            }
        }
        let profile = self.load_profile(&file)?;
        let token = parse_credential_blob(&profile.credential.blob_b64)
            .ok()
            .and_then(|credential| refresh_token(&credential).map(str::to_string));
        Ok(json!({ "refreshToken": token, "source": "profile" }))
    }

    pub fn touch(&self, email: &str) -> AccountResult<Option<String>> {
        let id = slugify(email);
        if self.read_header(&id).is_none() {
            return Ok(None);
        }
        let last_used_at = Self::now();
        self.update_header(
            &self.profile_path(&id)?,
            &json!({ "lastUsedAt": last_used_at }),
        )?;
        Ok(Some(last_used_at))
    }

    /// Import the plaintext JSON produced by export_to.
    pub fn import_from(&self, file_path: &Path) -> AppResult<Value> {
        self.import_from_detailed(file_path).map_err(Into::into)
    }

    fn import_from_detailed(&self, file_path: &Path) -> AccountResult<Value> {
        let raw =
            fs::read_to_string(file_path).map_err(|error| format!("读取导入文件失败: {error}"))?;
        let imported: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|_| AccountError::new("导入文件不是有效的 JSON"))?;
        let object = imported
            .as_object()
            .ok_or_else(|| AccountError::new("导入文件缺少账号凭证或邮箱字段"))?;
        let email = object
            .get("email")
            .and_then(Value::as_str)
            .filter(|email| !email.is_empty())
            .ok_or_else(|| AccountError::new("导入文件缺少账号凭证或邮箱字段"))?;
        if !is_valid_email(email) {
            return Err(AccountError::new("邮箱格式不正确，请重新输入"));
        }
        let credential_value = object
            .get("credential")
            .and_then(Value::as_object)
            .ok_or_else(|| AccountError::new("导入文件缺少账号凭证或邮箱字段"))?;
        let blob_b64 = credential_value
            .get("blobB64")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| AccountError::new("导入文件缺少账号凭证或邮箱字段"))?;
        let credential_json = parse_credential_blob(blob_b64)?;
        if let Some(blob_email) = credential_json
            .get("id_token_email")
            .and_then(Value::as_str)
        {
            if !blob_email.is_empty() && blob_email != email {
                return Err(AccountError::new("导入文件邮箱与凭证不匹配"));
            }
        }

        let credential = ProfileCredential {
            user_name: Some(
                credential_value
                    .get("userName")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("antigravity")
                    .to_string(),
            ),
            credential_type: finite_u32(
                credential_value
                    .get("type")
                    .or_else(|| credential_value.get("credentialType")),
            )
            .unwrap_or(1),
            persist: finite_u32(credential_value.get("persist")).unwrap_or(2),
            blob_b64: blob_b64.to_string(),
        };
        let id = slugify(email);
        let existing = self.read_header(&id);
        let now = Self::now();
        let header = json!({
            "version": PROFILE_VERSION,
            "email": email,
            "authMethod": object.get("authMethod").and_then(Value::as_str)
                .or_else(|| credential_json.get("auth_method").and_then(Value::as_str)),
            "refreshHash": refresh_token_hash(&credential_json),
            "alias": normalize_meta(object.get("alias"), 32),
            "note": normalize_meta(object.get("note"), 200),
            "capturedAt": object.get("capturedAt").and_then(Value::as_str).unwrap_or(&now),
            "updatedAt": now,
            "lastUsedAt": object.get("lastUsedAt").and_then(Value::as_str),
        });
        let user_scope = object.get("userScope").and_then(Value::as_str);
        self.save_profile(&self.profile_path(&id)?, &header, &credential, user_scope)?;
        let created = existing.is_none();
        self.log(&if created {
            format!("已导入账号: {email}")
        } else {
            format!("导入并更新账号: {email}")
        });
        Ok(json!({ "ok": true, "id": id, "email": email, "created": created }))
    }

    /// Export plaintext credential material. The caller must protect this file.
    pub fn export_to(&self, id: &str, file_path: &Path) -> AppResult<Value> {
        self.export_to_detailed(id, file_path).map_err(Into::into)
    }

    fn export_to_detailed(&self, id: &str, file_path: &Path) -> AccountResult<Value> {
        let profile = self.load_profile(&self.profile_path(id)?)?;
        let mut exported = profile.header.as_object().cloned().unwrap_or_default();
        exported.remove("payloadB64");
        exported.insert(
            "credential".to_string(),
            serde_json::to_value(&profile.credential)
                .map_err(|error| format!("序列化账号凭证失败: {error}"))?,
        );
        exported.insert("userScope".to_string(), json!(profile.user_scope));
        storage::write_json(file_path, &Value::Object(exported))?;
        let email = header_email(&profile.header).unwrap_or_default();
        self.log(&format!("已导出账号 {email}（明文凭证，注意保管）"));
        Ok(json!({ "ok": true, "email": email, "path": file_path.to_string_lossy() }))
    }

    fn resolve_live_email(&self, credential: &Value) -> AccountResult<Option<String>> {
        if let Some(email) = credential
            .get("id_token_email")
            .and_then(Value::as_str)
            .map(normalize_email)
            .filter(|email| !email.is_empty())
        {
            return Ok(Some(email));
        }
        let hash = refresh_token_hash(credential);
        if let Some(owner) = self.find_by_refresh_hash(hash.as_deref())? {
            return Ok(header_email(&owner.1));
        }
        Ok(self
            .credential
            .read_last_login_email()
            .map(|email| normalize_email(&email))
            .filter(|email| is_valid_email(email)))
    }

    fn find_by_refresh_hash(&self, hash: Option<&str>) -> AccountResult<Option<(String, Value)>> {
        let Some(hash) = hash.filter(|hash| !hash.is_empty()) else {
            return Ok(None);
        };
        if !self.dir.exists() {
            return Ok(None);
        }
        for entry in profile_entries(&self.dir)? {
            match read_header_file(&entry) {
                Ok(header) if header.get("refreshHash").and_then(Value::as_str) == Some(hash) => {
                    let file_name = entry.file_name().unwrap().to_string_lossy().into_owned();
                    return Ok(Some((
                        profile_id_from_file_name(&file_name).to_string(),
                        header,
                    )));
                }
                _ => {}
            }
        }
        Ok(None)
    }

    fn profile_token_matches(&self, id: &str, token_hash: Option<&str>) -> AccountResult<bool> {
        let Some(token_hash) = token_hash.filter(|hash| !hash.is_empty()) else {
            return Ok(false);
        };
        let result = (|| -> AccountResult<bool> {
            let profile = self.load_profile(&self.profile_path(id)?)?;
            Ok(
                refresh_token_hash(&parse_credential_blob(&profile.credential.blob_b64)?)
                    .as_deref()
                    == Some(token_hash),
            )
        })();
        Ok(result.unwrap_or(false))
    }

    fn profile_path(&self, id: &str) -> AccountResult<PathBuf> {
        if id.is_empty()
            || id.contains("..")
            || id.contains(['/', '\\'])
            || id.contains('\0')
            || Path::new(id).is_absolute()
        {
            return Err(AccountError::new("无效的账号 ID"));
        }
        Ok(self.dir.join(format!("{id}{PROFILE_EXT}")))
    }

    fn read_header(&self, id: &str) -> Option<Value> {
        read_header_file(&self.dir.join(format!("{id}{PROFILE_EXT}"))).ok()
    }

    fn load_profile(&self, file: &Path) -> AccountResult<LoadedProfile> {
        let header = read_header_file(file)?;
        let cipher = BASE64
            .decode(header["payloadB64"].as_str().unwrap_or_default())
            .map_err(|_| AccountError::new("账号档案的加密数据无效"))?;
        let plain = (self.unprotect)(&cipher)
            .map_err(|error| AccountError::new(format!("解密账号档案失败: {error}")))?;
        let payload: ProfilePayload = serde_json::from_slice(&plain)
            .map_err(|_| AccountError::new("账号档案的加密数据无效"))?;
        if payload.credential.blob_b64.is_empty() {
            return Err(AccountError::new("账号档案的加密数据无效"));
        }
        Ok(LoadedProfile {
            header,
            credential: payload.credential,
            user_scope: payload.user_scope,
        })
    }

    fn save_profile(
        &self,
        file: &Path,
        header: &Value,
        credential: &ProfileCredential,
        user_scope: Option<&str>,
    ) -> AccountResult<()> {
        let payload = serde_json::to_vec(&ProfilePayload {
            credential: credential.clone(),
            user_scope: user_scope.map(str::to_string),
        })
        .map_err(|error| format!("序列化账号档案失败: {error}"))?;
        let cipher =
            (self.protect)(&payload).map_err(|error| format!("加密账号档案失败: {error}"))?;
        let mut next = header.as_object().cloned().unwrap_or_default();
        next.insert(
            "payloadB64".to_string(),
            Value::String(BASE64.encode(cipher)),
        );
        storage::write_json(file, &Value::Object(next))?;
        Ok(())
    }

    /// Merge only safe plaintext header fields. The encrypted payload and all
    /// identity fields are never accepted from a patch.
    fn update_header(&self, file: &Path, patch: &Value) -> AccountResult<()> {
        let mut next = read_header_file(file)?;
        let patch = patch
            .as_object()
            .ok_or_else(|| "档案头更新必须是 JSON 对象".to_string())?;
        let next_object = next
            .as_object_mut()
            .ok_or_else(|| "账号档案无效或已损坏".to_string())?;
        for (key, value) in patch {
            if matches!(
                key.as_str(),
                "payloadB64" | "credential" | "userScope" | "email" | "version"
            ) {
                continue;
            }
            next_object.insert(key.clone(), value.clone());
        }
        storage::write_json(file, &next)?;
        Ok(())
    }
}

fn normalize_email(value: &str) -> String {
    value.trim().to_lowercase()
}

fn is_valid_email(value: &str) -> bool {
    static EMAIL: OnceLock<Regex> = OnceLock::new();
    EMAIL
        .get_or_init(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap())
        .is_match(value)
}

/// Same stable ID algorithm as the JavaScript implementation.
pub fn slugify(email: &str) -> String {
    static INVALID: OnceLock<Regex> = OnceLock::new();
    let slug = INVALID
        .get_or_init(|| Regex::new(r"[^a-z0-9@._-]+").unwrap())
        .replace_all(&email.to_lowercase(), "_")
        .into_owned();
    if slug.is_empty() {
        format!("account-{}", &hex_sha256(email)[..12])
    } else {
        slug
    }
}

pub fn refresh_token_hash(credential: &Value) -> Option<String> {
    refresh_token(credential).map(|token| hex_sha256(token))
}

fn refresh_token(credential: &Value) -> Option<&str> {
    credential
        .get("token")?
        .get("refresh_token")?
        .as_str()
        .filter(|token| !token.is_empty())
}

fn hex_sha256(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn parse_credential_blob(blob_b64: &str) -> AccountResult<Value> {
    let bytes = BASE64.decode(blob_b64).map_err(|_| {
        AccountError::new("Antigravity 凭证格式无法识别（可能为新版本格式），请反馈给开发者")
    })?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        AccountError::new("Antigravity 凭证格式无法识别（可能为新版本格式），请反馈给开发者")
    })?;
    if !value.is_object() {
        return Err(AccountError::new(
            "Antigravity 凭证格式无法识别（可能为新版本格式），请反馈给开发者",
        ));
    }
    Ok(value)
}

fn read_header_file(file: &Path) -> AccountResult<Value> {
    let raw = fs::read_to_string(file).map_err(|error| format!("读取账号档案失败: {error}"))?;
    let header: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|_| AccountError::new("账号档案无效或已损坏"))?;
    if !header.is_object()
        || !header
            .get("email")
            .and_then(Value::as_str)
            .is_some_and(|email| !email.is_empty())
        || !header.get("payloadB64").and_then(Value::as_str).is_some()
    {
        return Err(AccountError::new("账号档案无效或已损坏"));
    }
    Ok(header)
}

fn profile_entries(dir: &Path) -> AppResult<Vec<PathBuf>> {
    let mut entries = fs::read_dir(dir)
        .map_err(|error| format!("读取账号目录失败: {error}"))?
        .map(|entry| {
            entry
                .map(|entry| entry.path())
                .map_err(|error| format!("读取账号目录失败: {error}"))
        })
        .collect::<AppResult<Vec<_>>>()?;
    entries.retain(|path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(PROFILE_EXT))
    });
    entries.sort_by(|left, right| left.file_name().cmp(&right.file_name()));
    Ok(entries)
}

fn profile_id_from_file_name(file_name: &str) -> &str {
    file_name.strip_suffix(PROFILE_EXT).unwrap_or(file_name)
}

fn header_email(header: &Value) -> Option<String> {
    header
        .get("email")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn string_or_null(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn set_header_string(header: &mut Value, key: &str, value: Option<&str>) {
    if let Some(object) = header.as_object_mut() {
        object.insert(
            key.to_string(),
            value
                .filter(|value| !value.is_empty())
                .map_or(Value::Null, |value| Value::String(value.to_string())),
        );
    }
}

fn normalize_meta(value: Option<&Value>, limit: usize) -> Option<String> {
    let text = value.and_then(Value::as_str).unwrap_or_default().trim();
    if text.is_empty() {
        None
    } else {
        Some(text.chars().take(limit).collect())
    }
}

fn finite_u32(value: Option<&Value>) -> Option<u32> {
    let number = value?.as_f64()?;
    if !number.is_finite() || number.fract() != 0.0 || number < 0.0 || number > u32::MAX as f64 {
        None
    } else {
        Some(number as u32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryState {
        live: Option<CredentialRecord>,
        scope: Option<String>,
        last_login_email: Option<String>,
        writes: Vec<CredentialRecord>,
        protect_calls: usize,
        unprotect_calls: usize,
    }

    #[derive(Default)]
    struct MockCredential(Mutex<MemoryState>);

    impl MockCredential {
        fn with_blob(blob_b64: String) -> Arc<Self> {
            let state = MemoryState {
                live: Some(CredentialRecord {
                    user_name: "antigravity".to_string(),
                    credential_type: 1,
                    persist: 2,
                    blob_b64,
                }),
                ..MemoryState::default()
            };
            Arc::new(Self(Mutex::new(state)))
        }

        fn state(&self) -> std::sync::MutexGuard<'_, MemoryState> {
            self.0.lock().unwrap()
        }

        fn protect_data(&self, data: &[u8]) -> AppResult<Vec<u8>> {
            let mut state = self.state();
            state.protect_calls += 1;
            Ok([b"ENC:".as_slice(), data].concat())
        }

        fn unprotect_data(&self, data: &[u8]) -> AppResult<Vec<u8>> {
            let mut state = self.state();
            state.unprotect_calls += 1;
            data.strip_prefix(b"ENC:")
                .map(<[u8]>::to_vec)
                .ok_or_else(|| "bad cipher".to_string())
        }
    }

    fn clone_record(record: &CredentialRecord) -> CredentialRecord {
        CredentialRecord {
            user_name: record.user_name.clone(),
            credential_type: record.credential_type,
            persist: record.persist,
            blob_b64: record.blob_b64.clone(),
        }
    }

    impl CredentialProvider for MockCredential {
        fn read_antigravity(&self) -> AppResult<Option<CredentialRecord>> {
            Ok(self.state().live.as_ref().map(clone_record))
        }

        fn write_antigravity(&self, credential: &CredentialRecord) -> AppResult<()> {
            let mut state = self.state();
            state.writes.push(clone_record(credential));
            state.live = Some(clone_record(credential));
            Ok(())
        }

        fn read_user_scope(&self) -> Option<String> {
            self.state().scope.clone()
        }

        fn write_user_scope(&self, scope: &str) -> AppResult<()> {
            self.state().scope = Some(scope.to_string());
            Ok(())
        }

        fn read_last_login_email(&self) -> Option<String> {
            self.state().last_login_email.clone()
        }
    }

    #[derive(Default)]
    struct MockEvents(Mutex<Vec<String>>);

    impl EventSink for MockEvents {
        fn log(&self, _scope: &str, message: &str, _tag: &str) {
            self.0.lock().unwrap().push(message.to_string());
        }
    }

    fn blob(email: Option<&str>, refresh: &str) -> String {
        let mut value = json!({
            "token": { "access_token": "SECRET_ACCESS", "refresh_token": refresh },
            "auth_method": "consumer",
        });
        if let Some(email) = email {
            value["id_token_email"] = json!(email);
        }
        BASE64.encode(serde_json::to_vec(&value).unwrap())
    }

    fn fixture(credential: Arc<MockCredential>) -> (Accounts, tempfile::TempDir, Arc<MockEvents>) {
        let dir = tempfile::tempdir().unwrap();
        let events = Arc::new(MockEvents::default());
        let protecting = credential.clone();
        let unprotecting = credential.clone();
        let accounts = Accounts::with_transform(
            dir.path(),
            credential,
            events.clone(),
            Box::new(move |data| protecting.protect_data(data)),
            Box::new(move |data| unprotecting.unprotect_data(data)),
        );
        (accounts, dir, events)
    }

    #[test]
    fn slugify_matches_legacy_ids() {
        assert_eq!(slugify("User@Gmail.com"), "user@gmail.com");
        assert_eq!(
            slugify("weird str!ng+x@gmail.com"),
            "weird_str_ng_x@gmail.com"
        );
        assert!(Regex::new(r"^account-[0-9a-f]{12}$")
            .unwrap()
            .is_match(&slugify("")));
    }

    #[test]
    fn refresh_hash_is_sha256_and_never_contains_token() {
        let credential = json!({ "token": { "refresh_token": "rfake" } });
        let hash = refresh_token_hash(&credential).unwrap();
        assert_eq!(hash.len(), 64);
        assert_eq!(hash, hex_sha256("rfake"));
        assert!(!hash.contains("rfake"));
        assert!(refresh_token_hash(&json!({ "token": { "refresh_token": "" } })).is_none());
    }

    #[test]
    fn capture_writes_v1_header_and_list_never_decrypts() {
        let credential = MockCredential::with_blob(blob(Some("A@gmail.com"), "rfake"));
        credential.state().scope = Some("scope-a".to_string());
        let (accounts, dir, events) = fixture(credential.clone());
        let captured = accounts.capture(None).unwrap();
        assert_eq!(captured["email"], "a@gmail.com");
        assert_eq!(captured["created"], true);
        let file = dir.path().join("accounts/a@gmail.com.agprofile");
        let header = read_header_file(&file).unwrap();
        assert_eq!(header["version"], 1);
        assert!(header["refreshHash"].as_str().unwrap().len() == 64);
        assert!(!header.to_string().contains("SECRET_ACCESS"));
        assert!(!header.to_string().contains("rfake"));

        let listed = accounts.list();
        assert_eq!(listed["accounts"][0]["active"], true);
        assert_eq!(credential.state().unprotect_calls, 0);
        let logs = events.0.lock().unwrap().join("\n");
        assert!(!logs.contains("SECRET_ACCESS"));
        assert!(!logs.contains("rfake"));
    }

    #[test]
    fn v4_profile_switch_retains_original_payload_and_credential_fields() {
        let credential = MockCredential::with_blob(blob(Some("a@gmail.com"), "ra"));
        let (accounts, dir, _) = fixture(credential.clone());
        let id = "b@gmail.com";
        let file = dir.path().join("accounts/b@gmail.com.agprofile");
        let original = blob(None, "rb");
        // Build the fixture using the v4 JS wire format, independently of Rust serde.
        let payload = json!({
            "credential": { "type": 1, "persist": 3, "userName": "legacy", "blobB64": original },
            "userScope": "legacy-scope"
        });
        let cipher = BASE64.encode(
            credential
                .protect_data(payload.to_string().as_bytes())
                .unwrap(),
        );
        storage::write_json(
            &file,
            &json!({"version": 1, "email": id, "payloadB64": cipher}),
        )
        .unwrap();

        assert_eq!(accounts.token_for(id).unwrap()["source"], "profile");
        let prepared = accounts.prepare_switch(id).unwrap();
        assert!(credential.state().writes.is_empty());
        accounts.switch_to(id, prepared).unwrap();
        let header = read_header_file(&file).unwrap();
        assert_eq!(header["payloadB64"], cipher);
        assert_eq!(header["refreshHash"], hex_sha256("rb"));
        assert_eq!(accounts.current().unwrap().unwrap()["email"], id);
        let state = credential.state();
        assert_eq!(state.scope.as_deref(), Some("legacy-scope"));
        assert_eq!(state.writes.len(), 1);
        assert_eq!(state.writes[0].user_name, "legacy");
        assert_eq!(state.writes[0].persist, 3);
        assert_eq!(state.writes[0].credential_type, 1);
        assert_eq!(state.writes[0].blob_b64, original);
    }

    #[test]
    fn preview_profiles_read_legacy_alias_and_null_names() {
        let profile: ProfileCredential = serde_json::from_value(json!({
            "credentialType": 1, "persist": 2, "userName": null, "blobB64": "AQ=="
        }))
        .unwrap();
        assert_eq!(CredentialRecord::from(&profile).user_name, "antigravity");
        let exported = serde_json::to_value(&profile).unwrap();
        assert_eq!(exported["type"], 1);
        assert!(exported.get("credentialType").is_none());
    }

    #[test]
    fn corrupt_or_replaced_switch_target_never_writes_live_credentials() {
        let credential = MockCredential::with_blob(blob(Some("a@gmail.com"), "ra"));
        let (accounts, dir, _) = fixture(credential.clone());
        let id = "a@gmail.com";
        accounts.capture(None).unwrap();
        let prepared = accounts.prepare_switch(id).unwrap();
        let file = dir.path().join("accounts/a@gmail.com.agprofile");
        let mut header = read_header_file(&file).unwrap();
        header["payloadB64"] = json!("invalid");
        storage::write_json(&file, &header).unwrap();
        assert!(accounts.prepare_switch(id).is_err());
        assert!(accounts
            .switch_to(id, prepared)
            .unwrap_err()
            .contains("已变化"));
        assert!(credential.state().writes.is_empty());
    }

    #[test]
    fn metadata_and_touch_preserve_payload_without_dpapi() {
        let credential = MockCredential::with_blob(blob(Some("a@gmail.com"), "rfake"));
        let (accounts, dir, _) = fixture(credential.clone());
        accounts.capture(None).unwrap();
        let file = dir.path().join("accounts/a@gmail.com.agprofile");
        let before = read_header_file(&file).unwrap();
        let before_protect = credential.state().protect_calls;
        let before_unprotect = credential.state().unprotect_calls;

        accounts
            .set_meta("a@gmail.com", Some("  工作号  "), Some("主力"))
            .unwrap();
        let touched = accounts.touch("a@gmail.com").unwrap().unwrap();
        let after = read_header_file(&file).unwrap();
        assert_eq!(after["payloadB64"], before["payloadB64"]);
        assert_eq!(after["alias"], "工作号");
        assert_eq!(after["lastUsedAt"], touched);
        assert_eq!(credential.state().protect_calls, before_protect);
        assert_eq!(credential.state().unprotect_calls, before_unprotect);
        assert!(accounts
            .set_meta("a@gmail.com", Some(&"x".repeat(33)), None)
            .is_err());
        assert!(accounts
            .set_meta("a@gmail.com", None, Some(&"x".repeat(201)))
            .is_err());
    }

    #[test]
    fn path_ids_cannot_escape_accounts_directory() {
        let credential = MockCredential::with_blob(blob(Some("a@gmail.com"), "rfake"));
        let (accounts, _, _) = fixture(credential);
        for id in ["", "..", "../x", "a/b", "a\\b", "C:\\x", "a\0b"] {
            assert!(accounts.remove(id).is_err(), "accepted {id:?}");
        }
    }

    #[test]
    fn import_export_round_trip_and_import_validation() {
        let source = MockCredential::with_blob(blob(Some("a@gmail.com"), "rfake"));
        let (accounts, dir, _) = fixture(source.clone());
        accounts.capture(None).unwrap();
        accounts
            .set_meta("a@gmail.com", Some("A 号"), Some("导出测试"))
            .unwrap();
        let exported_path = dir.path().join("export.json");
        accounts.export_to("a@gmail.com", &exported_path).unwrap();
        let exported: Value = serde_json::from_slice(&fs::read(&exported_path).unwrap()).unwrap();
        assert_eq!(
            exported["credential"]["blobB64"],
            blob(Some("a@gmail.com"), "rfake")
        );
        assert!(exported.get("payloadB64").is_none());
        assert_eq!(exported["credential"]["type"], 1);
        assert!(exported["credential"].get("credentialType").is_none());

        let target = MockCredential::default();
        let (other, _, _) = fixture(Arc::new(target));
        assert_eq!(other.import_from(&exported_path).unwrap()["created"], true);
        let listed = other.list();
        assert_eq!(listed["accounts"][0]["alias"], "A 号");

        fs::write(&exported_path, "not json").unwrap();
        assert!(other
            .import_from(&exported_path)
            .unwrap_err()
            .contains("不是有效的 JSON"));
        fs::write(&exported_path, r#"{"email":"x@gmail.com"}"#).unwrap();
        assert!(other
            .import_from(&exported_path)
            .unwrap_err()
            .contains("缺少账号凭证"));
        let mut mismatch = exported;
        mismatch["email"] = json!("other@gmail.com");
        fs::write(&exported_path, serde_json::to_vec(&mismatch).unwrap()).unwrap();
        assert!(other
            .import_from(&exported_path)
            .unwrap_err()
            .contains("不匹配"));
    }

    #[test]
    fn capture_and_import_validate_email_and_metadata_limits() {
        let credential = MockCredential::with_blob(blob(Some("a@gmail.com"), "rfake"));
        let (accounts, _, _) = fixture(credential.clone());
        assert!(accounts
            .capture(Some("not-an-email"))
            .unwrap_err()
            .contains("邮箱格式"));
        assert!(accounts
            .capture(Some("b@gmail.com"))
            .unwrap_err()
            .contains("不一致"));
        accounts.capture(Some("A@gmail.com")).unwrap();

        let mut imported = json!({
            "email": "b@gmail.com",
            "credential": { "blobB64": blob(Some("b@gmail.com"), "rb") },
            "alias": "界".repeat(40),
            "note": "备".repeat(250),
        });
        let file = tempfile::tempdir().unwrap();
        let path = file.path().join("import.json");
        fs::write(&path, serde_json::to_vec(&imported).unwrap()).unwrap();
        accounts.import_from(&path).unwrap();
        let header = accounts.read_header("b@gmail.com").unwrap();
        assert_eq!(header["alias"].as_str().unwrap().chars().count(), 32);
        assert_eq!(header["note"].as_str().unwrap().chars().count(), 200);
        imported["email"] = json!("bad");
        fs::write(&path, serde_json::to_vec(&imported).unwrap()).unwrap();
        assert!(accounts.import_from(&path).is_err());
        let _ = credential;
    }

    #[test]
    fn modern_emailless_capture_uses_refresh_hash_and_preserves_error_code() {
        let credential = MockCredential::with_blob(blob(None, "rmodern"));
        credential.state().last_login_email = Some("modern@gmail.com".to_string());
        let (accounts, _, _) = fixture(credential.clone());
        assert_eq!(accounts.capture(None).unwrap()["email"], "modern@gmail.com");
        credential.state().last_login_email = None;
        assert_eq!(
            accounts.current().unwrap().unwrap()["email"],
            "modern@gmail.com"
        );

        let empty = MockCredential::with_blob(blob(None, "r-unknown"));
        let (other, _, _) = fixture(empty);
        let error = other.capture_detailed(None).unwrap_err();
        assert_eq!(error.code, Some("ACCOUNT_EMAIL_REQUIRED"));
        assert!(error.suggestion.is_none());
    }
}
