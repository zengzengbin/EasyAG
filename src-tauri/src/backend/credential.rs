use crate::backend::common::AppResult;
use base64::{engine::general_purpose::STANDARD as BASE64_ENGINE, Engine as _};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::ptr;

const CREDENTIAL_TARGET: &str = "gemini:antigravity";
const USER_SCOPE_FILE: &str = "credential-user-scope";
const APP_STORAGE_FILE: &str = "app_storage.json";
const LAST_LOGIN_KEY: &str = "agy.onboarding.lastLoginUsername";
const CREDENTIAL_TYPE_GENERIC: u32 = 1;
const ERROR_NOT_FOUND: u32 = 1168;

/// A credential as stored by Antigravity. The blob remains Base64-encoded so it
/// can be passed between the frontend and backend without interpreting tokens.
/// Intentionally does not implement `Debug`: neither the blob nor usernames
/// should accidentally be included in diagnostic logs.
pub struct CredentialRecord {
    pub user_name: String,
    pub credential_type: u32,
    pub persist: u32,
    pub blob_b64: String,
}

pub trait CredentialProvider: Send + Sync {
    fn read_antigravity(&self) -> AppResult<Option<CredentialRecord>>;
    fn write_antigravity(&self, record: &CredentialRecord) -> AppResult<()>;
    fn read_user_scope(&self) -> Option<String>;
    fn write_user_scope(&self, value: &str) -> AppResult<()>;
    fn read_last_login_email(&self) -> Option<String>;
}

pub struct WindowsCredentialProvider;

impl WindowsCredentialProvider {
    pub const fn new() -> Self {
        Self
    }
}

impl Default for WindowsCredentialProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl CredentialProvider for WindowsCredentialProvider {
    fn read_antigravity(&self) -> AppResult<Option<CredentialRecord>> {
        #[cfg(windows)]
        {
            win32::read_antigravity_credential()
        }
        #[cfg(not(windows))]
        {
            Err("账号功能当前仅支持 Windows（凭据存储走 Windows 凭据管理器）".to_string())
        }
    }

    fn write_antigravity(&self, record: &CredentialRecord) -> AppResult<()> {
        #[cfg(windows)]
        {
            win32::write_antigravity_credential(record)
        }
        #[cfg(not(windows))]
        {
            let _ = record;
            Err("账号功能当前仅支持 Windows（凭据存储走 Windows 凭据管理器）".to_string())
        }
    }

    fn read_user_scope(&self) -> Option<String> {
        read_user_scope()
    }

    fn write_user_scope(&self, value: &str) -> AppResult<()> {
        write_user_scope(value)
    }

    fn read_last_login_email(&self) -> Option<String> {
        read_last_login_email()
    }
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;

    type BOOL = i32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    struct CredentialAttribute {
        keyword: *mut u16,
        flags: u32,
        value_size: u32,
        value: *mut u8,
    }

    // CREDENTIALW from wincred.h. Pointer-sized fields and the x86/x64
    // differences are handled by Rust's native C representation.
    #[repr(C)]
    struct Credential {
        flags: u32,
        credential_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut CredentialAttribute,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredReadW(
            target_name: *const u16,
            credential_type: u32,
            reserved_flags: u32,
            credential: *mut *mut Credential,
        ) -> BOOL;
        fn CredWriteW(credential: *mut Credential, flags: u32) -> BOOL;
        fn CredFree(credential: *mut Credential);
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *mut DataBlob,
            data_description: *const u16,
            optional_entropy: *mut DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> BOOL;
        fn CryptUnprotectData(
            data_in: *mut DataBlob,
            data_description: *mut u16,
            optional_entropy: *mut DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> BOOL;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLastError() -> u32;
        fn LocalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    const LMEM_ZEROINIT: u32 = 0x0040;

    /// Owns the allocation returned by CredReadW and always releases it.
    struct CredentialHandle(*mut Credential);

    impl Drop for CredentialHandle {
        fn drop(&mut self) {
            unsafe {
                CredFree(self.0);
            }
        }
    }

    /// Owns Win32-local allocations used for DPAPI input/output.
    struct LocalBuffer(*mut u8);

    impl Drop for LocalBuffer {
        fn drop(&mut self) {
            unsafe {
                LocalFree(self.0.cast());
            }
        }
    }

    impl LocalBuffer {
        fn allocate(len: usize) -> AppResult<Self> {
            // A zero-length DATA_BLOB may legally have no data pointer, but a
            // one-byte allocation keeps the API call valid for empty input.
            let pointer = unsafe { LocalAlloc(LMEM_ZEROINIT, len.max(1)) as *mut u8 };
            if pointer.is_null() {
                return Err(win32_error("分配 DPAPI 缓冲区"));
            }
            Ok(Self(pointer))
        }
    }

    fn wide_null(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn wide_string(pointer: *const u16) -> Option<String> {
        if pointer.is_null() {
            return None;
        }
        // Credential Manager returns NUL-terminated user names.
        let mut len = 0usize;
        unsafe {
            while *pointer.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(pointer, len);
            Some(String::from_utf16_lossy(slice).to_string())
        }
    }

    fn win32_error(operation: &str) -> String {
        format!("{operation}失败，Windows 错误码 {}", unsafe {
            GetLastError()
        })
    }

    pub(super) fn read_antigravity_credential() -> AppResult<Option<CredentialRecord>> {
        let target = wide_null(CREDENTIAL_TARGET);
        let mut pointer = ptr::null_mut();
        let succeeded =
            unsafe { CredReadW(target.as_ptr(), CREDENTIAL_TYPE_GENERIC, 0, &mut pointer) };
        if succeeded == 0 {
            let error = unsafe { GetLastError() };
            if error == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(format!("读取 Antigravity 凭据失败，Windows 错误码 {error}"));
        }
        if pointer.is_null() {
            return Err("读取 Antigravity 凭据失败：系统返回空凭据".to_string());
        }

        let handle = CredentialHandle(pointer);
        // SAFETY: the handle keeps the system-allocated CREDENTIALW alive until
        // all of its owned fields have been copied below.
        let credential = unsafe { &*handle.0 };
        let blob_size = credential.credential_blob_size as usize;
        if blob_size > 0 && credential.credential_blob.is_null() {
            return Err("读取 Antigravity 凭据失败：凭据内容指针为空".to_string());
        }
        let blob = if blob_size == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(credential.credential_blob, blob_size).to_vec() }
        };

        Ok(Some(CredentialRecord {
            user_name: wide_string(credential.user_name).unwrap_or_default(),
            credential_type: credential.credential_type,
            persist: credential.persist,
            blob_b64: BASE64_ENGINE.encode(blob),
        }))
    }

    pub(super) fn write_antigravity_credential(record: &CredentialRecord) -> AppResult<()> {
        let mut blob = decode_credential_blob(&record.blob_b64)?;
        let target = wide_null(CREDENTIAL_TARGET);
        let user_name = wide_null(&record.user_name);
        let blob_size = u32::try_from(blob.len())
            .map_err(|_| "凭据内容过大，无法写入 Windows 凭据管理器".to_string())?;
        let blob_pointer = if blob.is_empty() {
            ptr::null_mut()
        } else {
            blob.as_mut_ptr()
        };

        // Match the JS adapter: CredWriteW always writes a generic credential,
        // regardless of the type reported when the record was captured.
        let mut credential = Credential {
            flags: 0,
            credential_type: CREDENTIAL_TYPE_GENERIC,
            target_name: target.as_ptr().cast_mut(),
            comment: ptr::null_mut(),
            last_written: FileTime {
                dw_low_date_time: 0,
                dw_high_date_time: 0,
            },
            credential_blob_size: blob_size,
            credential_blob: blob_pointer,
            persist: record.persist,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: user_name.as_ptr().cast_mut(),
        };
        let succeeded = unsafe { CredWriteW(&mut credential, 0) };
        if succeeded == 0 {
            return Err(win32_error("写入 Antigravity 凭据"));
        }
        Ok(())
    }

    pub(super) fn dpapi_transform(data: &[u8], protect: bool) -> AppResult<Vec<u8>> {
        let input = LocalBuffer::allocate(data.len())?;
        if !data.is_empty() {
            unsafe {
                ptr::copy_nonoverlapping(data.as_ptr(), input.0, data.len());
            }
        }
        let mut data_in = DataBlob {
            cb_data: u32::try_from(data.len())
                .map_err(|_| "数据过大，无法执行 DPAPI 加解密".to_string())?,
            pb_data: input.0,
        };
        let mut entropy = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        // SAFETY: all blob pointers remain alive through the call; flags=0,
        // null description/prompt/reserved and empty entropy preserve CurrentUser
        // DPAPI behavior. data_out is separately allocated by Win32.
        let succeeded = unsafe {
            if protect {
                CryptProtectData(
                    &mut data_in,
                    ptr::null(),
                    &mut entropy,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    0,
                    &mut data_out,
                )
            } else {
                CryptUnprotectData(
                    &mut data_in,
                    ptr::null_mut(),
                    &mut entropy,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    0,
                    &mut data_out,
                )
            }
        };
        let output = LocalBuffer(data_out.pb_data);
        if succeeded == 0 {
            return Err(win32_error(if protect {
                "DPAPI 保护数据"
            } else {
                "DPAPI 解密数据"
            }));
        }

        let output_size = data_out.cb_data as usize;
        if output_size > 0 && output.0.is_null() {
            return Err("DPAPI 操作失败：输出数据指针为空".to_string());
        }
        if output_size == 0 {
            return Ok(Vec::new());
        }
        // Copy before LocalBuffer releases the Win32 allocation.
        Ok(unsafe { std::slice::from_raw_parts(output.0, output_size).to_vec() })
    }

    // Compile-time checks guard the hand-written C layouts against mistakes.
    const _: () = {
        assert!(size_of::<Credential>() == 80 || size_of::<Credential>() == 48);
        assert!(size_of::<DataBlob>() == 16 || size_of::<DataBlob>() == 8);
        assert!(size_of::<FileTime>() == 8);
    };

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        #[ignore = "使用当前 Windows 用户的 DPAPI，仅手动运行；不访问凭据管理器"]
        fn dpapi_round_trip_uses_current_user() {
            let plaintext = b"EasyAG test profile";
            let protected = dpapi_transform(plaintext, true).unwrap();
            assert_ne!(protected, plaintext);
            assert_eq!(dpapi_transform(&protected, false).unwrap(), plaintext);
            assert!(dpapi_transform(b"not dpapi data", false).is_err());
        }
    }
}

/// Encrypt with DPAPI for the current Windows user. No machine scope, custom
/// description or entropy is used.
pub fn protect_data(data: &[u8]) -> AppResult<Vec<u8>> {
    #[cfg(windows)]
    {
        win32::dpapi_transform(data, true)
    }
    #[cfg(not(windows))]
    {
        let _ = data;
        Err("账号功能当前仅支持 Windows（凭据存储走 DPAPI）".to_string())
    }
}

/// Decrypt DPAPI data created for the current Windows user.
pub fn unprotect_data(data: &[u8]) -> AppResult<Vec<u8>> {
    #[cfg(windows)]
    {
        win32::dpapi_transform(data, false)
    }
    #[cfg(not(windows))]
    {
        let _ = data;
        Err("账号功能当前仅支持 Windows（凭据存储走 DPAPI）".to_string())
    }
}

fn decode_credential_blob(blob_b64: &str) -> AppResult<Vec<u8>> {
    if blob_b64.is_empty() {
        return Err("缺少凭据内容".to_string());
    }
    BASE64_ENGINE
        .decode(blob_b64)
        .map_err(|_| "凭据内容不是有效的 Base64".to_string())
}

fn antigravity_user_data_dir() -> Option<PathBuf> {
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    resolve_user_data_dir(app_data.as_deref(), home.as_deref())
}

fn resolve_user_data_dir(app_data: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    let base = match app_data {
        Some(path) if !path.as_os_str().is_empty() => path.to_path_buf(),
        _ => home?.join("AppData").join("Roaming"),
    };
    Some(base.join("Antigravity"))
}

fn parse_user_scope(raw: &str) -> Option<String> {
    let scope = raw.trim();
    (!scope.is_empty()).then(|| scope.to_string())
}

fn read_user_scope() -> Option<String> {
    let path = antigravity_user_data_dir()?.join(USER_SCOPE_FILE);
    parse_user_scope(&fs::read_to_string(path).ok()?)
}

fn write_user_scope(value: &str) -> AppResult<()> {
    let directory = antigravity_user_data_dir()
        .ok_or_else(|| "无法确定 Antigravity 用户数据目录".to_string())?;
    fs::create_dir_all(&directory)
        .map_err(|e| format!("创建 Antigravity 用户数据目录失败: {e}"))?;
    fs::write(directory.join(USER_SCOPE_FILE), value)
        .map_err(|e| format!("写入账号用户范围文件失败: {e}"))
}

fn parse_last_login_email(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let email = value.get(LAST_LOGIN_KEY)?.as_str()?;
    if !email.contains('@') {
        return None;
    }
    let email = email.trim();
    (!email.is_empty()).then(|| email.to_string())
}

fn read_last_login_email() -> Option<String> {
    let path = antigravity_user_data_dir()?.join(APP_STORAGE_FILE);
    parse_last_login_email(&fs::read_to_string(path).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_appdata_and_home_fallback_paths() {
        assert_eq!(
            resolve_user_data_dir(Some(Path::new(r"D:\Profiles\Roaming")), None),
            Some(PathBuf::from(r"D:\Profiles\Roaming\Antigravity"))
        );
        assert_eq!(
            resolve_user_data_dir(None, Some(Path::new(r"D:\Users\alice"))),
            Some(PathBuf::from(r"D:\Users\alice\AppData\Roaming\Antigravity"))
        );
        assert_eq!(
            resolve_user_data_dir(Some(Path::new("")), Some(Path::new("/home/alice"))),
            Some(PathBuf::from("/home/alice/AppData/Roaming/Antigravity"))
        );
        assert_eq!(resolve_user_data_dir(None, None), None);
    }

    #[test]
    fn user_scope_is_trimmed_and_empty_means_absent() {
        assert_eq!(
            parse_user_scope("  user@example.com\r\n").as_deref(),
            Some("user@example.com")
        );
        assert_eq!(parse_user_scope(" \r\n\t"), None);
    }

    #[test]
    fn last_login_email_matches_js_validation_and_accepts_bom() {
        assert_eq!(
            parse_last_login_email(
                "\u{feff}{\"agy.onboarding.lastLoginUsername\":\"  user@example.com \"}"
            ),
            Some("user@example.com".to_string())
        );
        assert_eq!(parse_last_login_email("{}"), None);
        assert_eq!(
            parse_last_login_email(r#"{"agy.onboarding.lastLoginUsername":"invalid"}"#),
            None
        );
        assert_eq!(
            parse_last_login_email(r#"{"agy.onboarding.lastLoginUsername":42}"#),
            None
        );
        assert_eq!(
            parse_last_login_email(r#"{"nested":{"agy.onboarding.lastLoginUsername":"a@b"}}"#),
            None
        );
        assert_eq!(parse_last_login_email("not json"), None);
    }

    #[test]
    fn credential_blob_base64_round_trips_binary() {
        let original = vec![0_u8, 1, 2, 127, 128, 255];
        let encoded = BASE64_ENGINE.encode(&original);
        assert_eq!(decode_credential_blob(&encoded).unwrap(), original);
    }

    #[test]
    fn credential_blob_base64_rejects_missing_or_invalid_content() {
        assert_eq!(decode_credential_blob("").unwrap_err(), "缺少凭据内容");
        let error = decode_credential_blob("secret-not-base64!").unwrap_err();
        assert!(error.contains("Base64"));
        assert!(!error.contains("secret-not-base64"));
    }
}
