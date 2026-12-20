use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

const REGISTRY_MISS_TTL: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, PartialEq, Eq)]
enum TargetKind {
    Hub,
    Ide,
}

impl TargetKind {
    fn id(self) -> &'static str {
        match self {
            Self::Hub => "hub",
            Self::Ide => "ide",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Hub => "Antigravity",
            Self::Ide => "Antigravity IDE",
        }
    }

    fn executable(self) -> &'static str {
        match self {
            Self::Hub => "Antigravity.exe",
            Self::Ide => "Antigravity IDE.exe",
        }
    }

    fn profile(self) -> &'static str {
        match self {
            Self::Hub => "Antigravity",
            Self::Ide => "Antigravity IDE",
        }
    }
}

/// Strip the Win32 extended-length prefix without changing the rest of a path.
/// The UNC form maps to a normal `\\server\share` path, not to `server\share`.
pub fn normalize_path(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    value.strip_prefix(r"\\?\").unwrap_or(value).to_owned()
}

/// Parse one `DisplayIcon` or `InstallLocation` line from `reg.exe query`.
pub fn parse_registry_line(line: &str) -> Option<&str> {
    let (key, value) = line.trim().split_once(char::is_whitespace)?;
    if !key.eq_ignore_ascii_case("DisplayIcon") && !key.eq_ignore_ascii_case("InstallLocation") {
        return None;
    }
    let value = value.trim_start().strip_prefix("REG_SZ")?.trim();
    let value = value.trim_matches(['"', '\'']);
    // DisplayIcon indices are stripped when constructing the path.
    Some(value)
}

#[cfg(test)]
fn clean_registry_candidate(line: &str) -> Option<PathBuf> {
    registry_value_path(parse_registry_line(line)?)
}

fn registry_value_path(value: &str) -> Option<PathBuf> {
    let value = value.split(',').next()?.trim().trim_matches(['"', '\'']);
    if value.is_empty() {
        return None;
    }
    Some(PathBuf::from(normalize_path(value)))
}

/// Registry values may point either at the executable or at its install root.
fn executable_candidates(candidate: &Path, executable_name: &str) -> Vec<PathBuf> {
    let is_exe = candidate
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if is_exe {
        vec![candidate.to_path_buf()]
    } else {
        vec![candidate.join(executable_name)]
    }
}

fn select_executable(
    candidates: impl IntoIterator<Item = PathBuf>,
    executable_name: &str,
    fallback: PathBuf,
    exists: impl Fn(&Path) -> bool,
) -> PathBuf {
    candidates
        .into_iter()
        .find(|candidate| {
            exists(candidate)
                && candidate.file_name().is_some_and(|name| {
                    name.to_string_lossy().eq_ignore_ascii_case(executable_name)
                })
        })
        .unwrap_or(fallback)
}

fn is_antigravity_ide_candidate(candidate: &Path, search_name: &str) -> bool {
    search_name == "Antigravity"
        && candidate
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("antigravity ide")
}

fn target_value(kind: TargetKind, app_exe: PathBuf, is_custom: bool) -> Value {
    let app_dir = app_exe.parent().unwrap_or(Path::new("")).to_path_buf();
    let profile_dir = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|home| PathBuf::from(home).join(".config"))
                .unwrap_or_default()
        })
        .join(kind.profile());
    let mut capabilities = json!({ "cdp": true, "metrics": true });
    if kind == TargetKind::Ide {
        capabilities["i18n"] = Value::Bool(false);
    }
    json!({
        "id": kind.id(),
        "name": kind.name(),
        "label": if kind == TargetKind::Hub { "桌面版" } else { "IDE 版" },
        "fullName": if kind == TargetKind::Hub { "Antigravity (桌面版)" } else { "Antigravity IDE (编辑器版)" },
        "appDir": app_dir,
        "appExe": app_exe,
        "appName": kind.name(),
        "exists": app_exe.is_file(),
        "isCustom": is_custom,
        "profile": profile_dir,
        "capabilities": capabilities
    })
}

type RegistryCache = HashMap<String, (Option<PathBuf>, Instant)>;
static REGISTRY_CACHE: OnceLock<Mutex<RegistryCache>> = OnceLock::new();

fn cached_registry_path(search_name: &str) -> Option<PathBuf> {
    let cache = REGISTRY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(cache) = cache.lock() {
        if let Some((path, at)) = cache.get(search_name) {
            if path.as_ref().is_some_and(|path| path.is_file()) || at.elapsed() < REGISTRY_MISS_TTL
            {
                return path.clone();
            }
        }
    }
    let found = query_registry(search_name);
    if let Ok(mut cache) = cache.lock() {
        cache.insert(search_name.to_owned(), (found.clone(), Instant::now()));
    }
    found
}

/// Discover both installations using explicit paths, the Windows uninstall
/// registry, and the conventional per-user / Program Files locations.
/// Explicit paths take precedence, followed by `EASYAG_AG_EXE` / `EASYAG_IDE_EXE`.
pub fn discover_installations(custom_hub: Option<&str>, custom_ide: Option<&str>) -> Value {
    json!({
        "hub": discover_target(TargetKind::Hub, custom_hub),
        "ide": discover_target(TargetKind::Ide, custom_ide)
    })
}

fn discover_target(kind: TargetKind, custom: Option<&str>) -> Value {
    let env_name = match kind {
        TargetKind::Hub => "EASYAG_AG_EXE",
        TargetKind::Ide => "EASYAG_IDE_EXE",
    };
    let explicit = custom
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| std::env::var(env_name).ok())
        .filter(|value| !value.trim().is_empty());
    if let Some(explicit) = explicit {
        return target_value(
            kind,
            PathBuf::from(normalize_path(&explicit)),
            custom.is_some(),
        );
    }

    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|home| PathBuf::from(home).join("AppData").join("Local"))
                .unwrap_or_default()
        })
        .join("Programs")
        .join(if kind == TargetKind::Hub {
            "antigravity"
        } else {
            "Antigravity IDE"
        })
        .join(kind.executable());
    let program_files = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
        .join(if kind == TargetKind::Hub {
            "antigravity"
        } else {
            "Antigravity IDE"
        })
        .join(kind.executable());
    let fallback = local.clone();
    let mut candidates = Vec::new();
    if let Some(path) = cached_registry_path(kind.name()) {
        candidates.extend(executable_candidates(&path, kind.executable()));
    }
    candidates.push(local);
    candidates.push(program_files);
    target_value(
        kind,
        select_executable(candidates, kind.executable(), fallback, |path| {
            path.is_file()
        }),
        false,
    )
}

#[cfg(windows)]
fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
mod registry_ffi {
    use std::ffi::c_void;

    pub type Hkey = *mut c_void;
    pub const HKCU: Hkey = 0x8000_0001usize as *mut c_void;
    pub const HKLM: Hkey = 0x8000_0002usize as *mut c_void;
    pub const KEY_READ: u32 = 0x0002_0019;
    pub const KEY_WOW64_64KEY: u32 = 0x0100;
    pub const ERROR_SUCCESS: i32 = 0;
    pub const ERROR_MORE_DATA: i32 = 234;

    #[link(name = "advapi32")]
    extern "system" {
        pub fn RegOpenKeyExW(
            key: Hkey,
            subkey: *const u16,
            options: u32,
            access: u32,
            result: *mut Hkey,
        ) -> i32;
        pub fn RegCloseKey(key: Hkey) -> i32;
        pub fn RegEnumKeyExW(
            key: Hkey,
            index: u32,
            name: *mut u16,
            name_len: *mut u32,
            reserved: *mut u32,
            class: *mut u16,
            class_len: *mut u32,
            last_write: *mut u64,
        ) -> i32;
        pub fn RegQueryValueExW(
            key: Hkey,
            value: *const u16,
            reserved: *mut u32,
            value_type: *mut u32,
            data: *mut u8,
            data_len: *mut u32,
        ) -> i32;
    }
}

#[cfg(windows)]
fn read_registry_string(key: registry_ffi::Hkey, value_name: &str) -> Option<PathBuf> {
    let name = wide(value_name.as_ref());
    let mut kind = 0u32;
    let mut len = 0u32;
    // SAFETY: all pointers are valid for the duration of the call; the first
    // call only queries the required byte count.
    let status = unsafe {
        registry_ffi::RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            std::ptr::null_mut(),
            &mut len,
        )
    };
    if status != registry_ffi::ERROR_SUCCESS
        || kind != 1
        || len == 0
        || len > 1024 * 1024
        || len % 2 != 0
    {
        return None;
    }
    let mut bytes = vec![0u8; len as usize];
    let status = unsafe {
        registry_ffi::RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            bytes.as_mut_ptr(),
            &mut len,
        )
    };
    if status != registry_ffi::ERROR_SUCCESS
        || kind != 1
        || len % 2 != 0
        || len as usize > bytes.len()
    {
        return None;
    }
    bytes.truncate(len as usize);
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let end = units
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(units.len());
    let value = String::from_utf16_lossy(&units[..end]);
    if value.trim().is_empty() {
        return None;
    }
    registry_value_path(&value)
}

#[cfg(windows)]
fn registry_installation_path(root: registry_ffi::Hkey, search_name: &str) -> Option<PathBuf> {
    let subkey_text = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    let subkey = wide(subkey_text.as_ref());
    let mut uninstall = std::ptr::null_mut();
    // SAFETY: `uninstall` receives a valid handle on success and is closed below.
    let status = unsafe {
        registry_ffi::RegOpenKeyExW(
            root,
            subkey.as_ptr(),
            0,
            registry_ffi::KEY_READ | registry_ffi::KEY_WOW64_64KEY,
            &mut uninstall,
        )
    };
    if status != registry_ffi::ERROR_SUCCESS || uninstall.is_null() {
        return None;
    }
    let mut index = 0u32;
    loop {
        let mut name = vec![0u16; 256];
        let mut name_len = name.len() as u32;
        // SAFETY: the key is live and the output buffer lengths match it.
        let status = unsafe {
            registry_ffi::RegEnumKeyExW(
                uninstall,
                index,
                name.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if status == registry_ffi::ERROR_MORE_DATA {
            name.resize((name_len as usize).max(name.len() * 2), 0);
            name_len = name.len() as u32;
            // SAFETY: retry with the larger buffer requested by Windows.
            let status = unsafe {
                registry_ffi::RegEnumKeyExW(
                    uninstall,
                    index,
                    name.as_mut_ptr(),
                    &mut name_len,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if status != registry_ffi::ERROR_SUCCESS {
                break;
            }
        } else if status != registry_ffi::ERROR_SUCCESS {
            break;
        }
        index += 1;
        let entry_path = format!(
            r"{subkey_text}\{}",
            String::from_utf16_lossy(&name[..name_len as usize])
        );
        let entry_path = wide(entry_path.as_str().as_ref());
        let mut entry = std::ptr::null_mut();
        // SAFETY: all inputs are valid; close the returned key in all paths.
        let opened = unsafe {
            registry_ffi::RegOpenKeyExW(
                root,
                entry_path.as_ptr(),
                0,
                registry_ffi::KEY_READ | registry_ffi::KEY_WOW64_64KEY,
                &mut entry,
            )
        };
        if opened == registry_ffi::ERROR_SUCCESS && !entry.is_null() {
            let mut candidates = Vec::new();
            for value_name in ["DisplayIcon", "InstallLocation"] {
                let value = wide(value_name.as_ref());
                let mut value_type = 0u32;
                let mut value_len = 0u32;
                // SAFETY: query the value length before reading the data.
                let found = unsafe {
                    registry_ffi::RegQueryValueExW(
                        entry,
                        value.as_ptr(),
                        std::ptr::null_mut(),
                        &mut value_type,
                        std::ptr::null_mut(),
                        &mut value_len,
                    )
                };
                if found == registry_ffi::ERROR_SUCCESS && value_type == 1 {
                    if let Some(candidate) = read_registry_string(entry, value_name) {
                        candidates.push(candidate);
                    }
                }
            }
            // SAFETY: `entry` was opened by RegOpenKeyExW and has not been closed.
            unsafe { registry_ffi::RegCloseKey(entry) };
            for candidate in candidates {
                if is_antigravity_ide_candidate(&candidate, search_name) {
                    continue;
                }
                let executable_name = if search_name.ends_with(".exe") {
                    search_name.to_owned()
                } else {
                    format!("{search_name}.exe")
                };
                for executable in executable_candidates(&candidate, &executable_name) {
                    if executable.is_file() {
                        // SAFETY: valid uninstall key handle.
                        unsafe { registry_ffi::RegCloseKey(uninstall) };
                        return Some(executable);
                    }
                }
            }
        }
    }
    // SAFETY: valid uninstall key handle.
    unsafe { registry_ffi::RegCloseKey(uninstall) };
    None
}

#[cfg(windows)]
fn query_registry(search_name: &str) -> Option<PathBuf> {
    [registry_ffi::HKCU, registry_ffi::HKLM]
        .into_iter()
        .find_map(|root| registry_installation_path(root, search_name))
}

#[cfg(not(windows))]
fn query_registry(_search_name: &str) -> Option<PathBuf> {
    None
}

/// Check process image names, case-insensitively. This is a presence query,
/// deliberately not an authorization to terminate a process.
pub fn is_process_running(names: &[String]) -> crate::backend::common::AppResult<bool> {
    if names.is_empty() {
        return Ok(false);
    }
    super::process_control::any_process_named(names)
}

/// TCP connect-only preflight; no proxy traffic or credentials are sent.
pub fn probe_proxy_port(addr: std::net::SocketAddr, timeout: Duration) -> bool {
    std::net::TcpStream::connect_timeout(&addr, timeout).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_extended_paths() {
        assert_eq!(
            normalize_path(r"\\?\C:\Apps\Antigravity.exe"),
            r"C:\Apps\Antigravity.exe"
        );
        assert_eq!(
            normalize_path(r"\\?\UNC\server\share\a.exe"),
            r"\\server\share\a.exe"
        );
        assert_eq!(normalize_path(r"C:\Apps\a.exe"), r"C:\Apps\a.exe");
    }

    #[test]
    fn registry_line_parsing_and_cleaning() {
        assert_eq!(
            parse_registry_line("  DisplayIcon REG_SZ \"C:\\AG\\Antigravity.exe\",0"),
            Some(r#"C:\AG\Antigravity.exe",0"#)
        );
        assert_eq!(
            parse_registry_line("InstallLocation REG_SZ C:\\AG"),
            Some(r"C:\AG")
        );
        assert_eq!(parse_registry_line("DisplayName REG_SZ Antigravity"), None);
        assert_eq!(
            parse_registry_line("InstallLocation REG_EXPAND_SZ C:\\AG"),
            None
        );
        assert_eq!(
            clean_registry_candidate("DisplayIcon REG_SZ \"\\??\\C:\\AG\\Antigravity.exe\",2"),
            Some(PathBuf::from(r"\??\C:\AG\Antigravity.exe"))
        );
        assert_eq!(
            clean_registry_candidate("InstallLocation REG_SZ 'C:\\AG'"),
            Some(PathBuf::from(r"C:\AG"))
        );
    }

    #[test]
    fn candidate_selection_requires_existing_matching_executable() {
        let existing = PathBuf::from(r"C:\AG\Antigravity.exe");
        let fallback = PathBuf::from(r"C:\Local\Antigravity.exe");
        let candidates = vec![PathBuf::from(r"C:\wrong\Other.exe"), existing.clone()];
        assert_eq!(
            select_executable(candidates, "Antigravity.exe", fallback.clone(), |p| p
                == &existing),
            existing
        );
        assert_eq!(
            select_executable(Vec::new(), "Antigravity.exe", fallback.clone(), |_| false),
            fallback
        );
    }

    #[test]
    fn registry_directory_candidates_use_target_executable_name() {
        assert_eq!(
            executable_candidates(Path::new(r"C:\AG"), "Antigravity.exe"),
            vec![PathBuf::from(r"C:\AG\Antigravity.exe")]
        );
        assert_eq!(
            executable_candidates(Path::new(r"C:\AG\Antigravity.exe"), "Other.exe"),
            vec![PathBuf::from(r"C:\AG\Antigravity.exe")]
        );
        assert!(is_antigravity_ide_candidate(
            Path::new(r"C:\Antigravity IDE\Antigravity.exe"),
            "Antigravity"
        ));
        assert!(!is_antigravity_ide_candidate(
            Path::new(r"C:\Antigravity\Antigravity.exe"),
            "Antigravity"
        ));
    }

    #[test]
    fn target_metadata_preserves_v4_shape() {
        let hub = target_value(
            TargetKind::Hub,
            PathBuf::from(r"C:\AG\Antigravity.exe"),
            true,
        );
        assert_eq!(hub["id"], "hub");
        assert_eq!(hub["exists"], false);
        assert_eq!(hub["isCustom"], true);
        assert_eq!(hub["capabilities"]["i18n"], Value::Null);
        let ide = target_value(
            TargetKind::Ide,
            PathBuf::from(r"C:\IDE\Antigravity IDE.exe"),
            false,
        );
        assert_eq!(ide["id"], "ide");
        assert_eq!(ide["exists"], false);
        assert_eq!(ide["capabilities"]["i18n"], false);
    }
}
