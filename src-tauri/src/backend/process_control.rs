use crate::backend::common::AppResult;
#[cfg(test)]
use crate::backend::discovery;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MIB_TCP_STATE_LISTEN: u32 = 2;

#[derive(Clone, Debug, Eq, PartialEq)]
struct ProcessIdentity {
    pid: u32,
    executable: String,
    created: i64,
}

#[derive(Clone, Debug)]
struct SnapshotProcess {
    pid: u32,
    name: String,
}

/// Canonical comparison for Win32 paths. Both extended prefixes are accepted,
/// and comparisons are case-insensitive. This function performs no filesystem IO.
pub fn normalize_win_path(value: &str) -> String {
    let value = value
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    if let Some(rest) = value.strip_prefix(r"\\?\unc\") {
        return format!(r"\\{rest}");
    }
    value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
}

fn is_language_server(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let Some(stem) = name.strip_suffix(".exe") else {
        return false;
    };
    let Some(suffix) = stem.strip_prefix("language_server") else {
        return false;
    };
    suffix.is_empty()
        || suffix.strip_prefix("_windows_").is_some_and(|arch| {
            !arch.is_empty() && arch.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
}

/// AG 2.42 ships the service under resources\bin; older releases used resources.
/// Match exactly the two install-relative directories, never descendants.
fn language_service_directory(parent: &str, app_dir: &Path) -> bool {
    let resources = normalize_win_path(&app_dir.join("resources").to_string_lossy());
    parent == resources || parent == format!(r"{resources}\bin")
}

pub fn matches_executable(executable: &str, app_dir: &Path, app_exe: &Path) -> bool {
    let executable = normalize_win_path(executable);
    let expected = normalize_win_path(&app_exe.to_string_lossy());
    if executable == expected {
        return true;
    }
    let Some((parent, name)) = executable.rsplit_once('\\') else {
        return false;
    };
    if !is_language_server(name) {
        return false;
    }
    language_service_directory(parent, app_dir)
}

#[cfg(windows)]
mod ffi {
    use std::ffi::c_void;

    pub type Handle = *mut c_void;
    pub const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const PROCESS_TERMINATE: u32 = 0x0001;
    pub const TOKEN_QUERY: u32 = 0x0008;
    pub const TOKEN_USER: u32 = 1;
    pub const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    pub const CURRENT_PROCESS_TOKEN: Handle = -4isize as Handle;
    pub const TCP_TABLE_OWNER_PID_LISTENER: i32 = 3;
    pub const AF_INET: u32 = 2;
    pub const AF_INET6: u32 = 23;
    pub const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    pub const ERROR_NO_MORE_FILES: i32 = 18;

    #[repr(C)]
    pub struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; 260],
    }

    #[repr(C)]
    pub struct FileTime {
        pub low: u32,
        pub high: u32,
    }

    impl FileTime {
        pub fn bits(self) -> i64 {
            ((self.high as u64) << 32 | self.low as u64) as i64
        }
    }

    #[repr(C)]
    pub struct SidAndAttributes {
        pub sid: *mut c_void,
        pub attributes: u32,
    }

    #[repr(C)]
    pub struct TokenUser {
        pub user: SidAndAttributes,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> Handle;
        pub fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        pub fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        pub fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> Handle;
        pub fn QueryFullProcessImageNameW(
            process: Handle,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        pub fn GetProcessTimes(
            process: Handle,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        pub fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
        pub fn CloseHandle(handle: Handle) -> i32;
        pub fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
        pub fn GetTokenInformation(
            token: Handle,
            information_class: u32,
            information: *mut c_void,
            information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        pub fn IsValidSid(sid: *mut c_void) -> i32;
        pub fn EqualSid(first: *mut c_void, second: *mut c_void) -> i32;
    }

    #[link(name = "iphlpapi")]
    extern "system" {
        pub fn GetExtendedTcpTable(
            table: *mut c_void,
            size: *mut u32,
            order: i32,
            family: u32,
            table_class: i32,
            reserved: u32,
        ) -> u32;
    }
}

#[cfg(windows)]
struct Handle(ffi::Handle);

#[cfg(windows)]
impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != ffi::INVALID_HANDLE_VALUE {
            // SAFETY: this handle was returned by a Windows API and is owned here.
            unsafe { ffi::CloseHandle(self.0) };
        }
    }
}

#[cfg(windows)]
fn snapshot_processes() -> AppResult<Vec<SnapshotProcess>> {
    // SAFETY: CreateToolhelp32Snapshot does not dereference caller memory.
    let snapshot = unsafe { ffi::CreateToolhelp32Snapshot(ffi::TH32CS_SNAPPROCESS, 0) };
    if snapshot == ffi::INVALID_HANDLE_VALUE || snapshot.is_null() {
        return Err(format!(
            "无法创建进程快照，Win32 错误 {}",
            std::io::Error::last_os_error()
        ));
    }
    let snapshot = Handle(snapshot);
    let mut entry = ffi::ProcessEntry32W {
        dw_size: std::mem::size_of::<ffi::ProcessEntry32W>() as u32,
        cnt_usage: 0,
        th32_process_id: 0,
        th32_default_heap_id: 0,
        th32_module_id: 0,
        cnt_threads: 0,
        th32_parent_process_id: 0,
        pc_pri_class_base: 0,
        dw_flags: 0,
        sz_exe_file: [0; 260],
    };
    let mut result = Vec::new();
    // SAFETY: the snapshot is live and `entry` has dwSize initialized above.
    let mut has_next = unsafe { ffi::Process32FirstW(snapshot.0, &mut entry) };
    if has_next == 0 {
        return Err(format!(
            "无法枚举进程快照，Win32 错误 {}",
            std::io::Error::last_os_error()
        ));
    }
    while has_next != 0 {
        let len = entry
            .sz_exe_file
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(entry.sz_exe_file.len());
        result.push(SnapshotProcess {
            pid: entry.th32_process_id,
            name: String::from_utf16_lossy(&entry.sz_exe_file[..len]),
        });
        // SAFETY: reuse the same initialized PROCESSENTRY32W buffer.
        has_next = unsafe { ffi::Process32NextW(snapshot.0, &mut entry) };
        if has_next == 0
            && std::io::Error::last_os_error().raw_os_error() != Some(ffi::ERROR_NO_MORE_FILES)
        {
            return Err(format!(
                "进程枚举中途失败，Win32 错误 {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(result)
}

#[cfg(not(windows))]
fn snapshot_processes() -> AppResult<Vec<SnapshotProcess>> {
    Err("当前平台不支持 Windows 进程枚举".to_owned())
}

pub fn any_process_named(names: &[String]) -> AppResult<bool> {
    any_process_named_from(snapshot_processes(), names)
}

fn any_process_named_from(
    snapshot: AppResult<Vec<SnapshotProcess>>,
    names: &[String],
) -> AppResult<bool> {
    let processes = snapshot?;
    let names: HashSet<String> = names.iter().map(|name| normalize_win_path(name)).collect();
    let current_pid = std::process::id();
    Ok(processes.into_iter().any(|process| {
        process.pid != current_pid && names.contains(&normalize_win_path(&process.name))
    }))
}

#[cfg(windows)]
fn same_current_user(process: ffi::Handle) -> bool {
    let mut token = std::ptr::null_mut();
    // SAFETY: process is our owned handle; token is closed by TokenHandle below.
    if unsafe { ffi::OpenProcessToken(process, ffi::TOKEN_QUERY, &mut token) } == 0
        || token.is_null()
    {
        return false;
    }
    let token = Handle(token);
    let mut needed = 0u32;
    // SAFETY: query-only call; no output buffer is dereferenced by Windows.
    if unsafe {
        ffi::GetTokenInformation(
            token.0,
            ffi::TOKEN_USER,
            std::ptr::null_mut(),
            0,
            &mut needed,
        )
    } == 0
        && std::io::Error::last_os_error().raw_os_error() != Some(122)
    {
        return false;
    }
    if needed == 0 || needed > 64 * 1024 {
        return false;
    }
    let mut buffer = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    // SAFETY: buffer has at least `needed` bytes and remains live for the call.
    if unsafe {
        ffi::GetTokenInformation(
            token.0,
            ffi::TOKEN_USER,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return false;
    }
    // SAFETY: GetTokenInformation filled a TOKEN_USER with a valid SID pointer.
    let user = unsafe { &*buffer.as_ptr().cast::<ffi::TokenUser>() };
    if user.user.sid.is_null() || unsafe { ffi::IsValidSid(user.user.sid) } == 0 {
        return false;
    }
    // SAFETY: both SIDs are valid and live; the current-process token is borrowed
    // only for the duration of EqualSid and never closed here.
    let current_token = ffi::CURRENT_PROCESS_TOKEN;
    let mut current_needed = 0u32;
    let current_ok = unsafe {
        ffi::GetTokenInformation(
            current_token,
            ffi::TOKEN_USER,
            std::ptr::null_mut(),
            0,
            &mut current_needed,
        )
    } != 0
        || std::io::Error::last_os_error().raw_os_error() == Some(122);
    if !current_ok || current_needed == 0 || current_needed > 64 * 1024 {
        return false;
    }
    let mut current =
        vec![0usize; (current_needed as usize).div_ceil(std::mem::size_of::<usize>())];
    // SAFETY: output buffer has the requested length and remains live.
    if unsafe {
        ffi::GetTokenInformation(
            current_token,
            ffi::TOKEN_USER,
            current.as_mut_ptr().cast(),
            current_needed,
            &mut current_needed,
        )
    } == 0
    {
        return false;
    }
    // SAFETY: the current TOKEN_USER was successfully written to `current`.
    let current_user = unsafe { &*current.as_ptr().cast::<ffi::TokenUser>() };
    !current_user.user.sid.is_null()
        && unsafe { ffi::IsValidSid(current_user.user.sid) } != 0
        && unsafe { ffi::EqualSid(user.user.sid, current_user.user.sid) } != 0
}

fn canonical_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Open exactly QUERY_LIMITED_INFORMATION. The restricted query path mirrors
/// windows-process.ps1: WMI often has no ExecutablePath for AG background
/// processes, but these processes still permit limited image/time queries.
fn verified_identity(snapshot: SnapshotProcess) -> Option<ProcessIdentity> {
    if snapshot.pid == std::process::id() {
        return None;
    }
    // SAFETY: only the documented PID from our Toolhelp snapshot is used.
    let handle =
        unsafe { ffi::OpenProcess(ffi::PROCESS_QUERY_LIMITED_INFORMATION, 0, snapshot.pid) };
    if handle.is_null() {
        return None;
    }
    let handle = Handle(handle);
    let mut name = vec![0u16; 32768];
    let mut size = name.len() as u32;
    let mut created = ffi::FileTime { low: 0, high: 0 };
    let mut exited = ffi::FileTime { low: 0, high: 0 };
    let mut kernel = ffi::FileTime { low: 0, high: 0 };
    let mut user = ffi::FileTime { low: 0, high: 0 };
    // SAFETY: all output pointers reference live stack/vector storage.
    let queried = unsafe {
        ffi::QueryFullProcessImageNameW(handle.0, 0, name.as_mut_ptr(), &mut size) != 0
            && ffi::GetProcessTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user)
                != 0
    };
    if !queried || size > name.len() as u32 || !same_current_user(handle.0) {
        return None;
    }
    Some(ProcessIdentity {
        pid: snapshot.pid,
        executable: String::from_utf16_lossy(&name[..size as usize]).to_owned(),
        created: created.bits(),
    })
}

#[cfg(not(windows))]
fn verified_identity(_snapshot: SnapshotProcess) -> Option<ProcessIdentity> {
    None
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ListenerFamily {
    Ipv4,
    Ipv6,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ListenerRow {
    family: ListenerFamily,
    local_addr: [u8; 16],
    local_port: u32,
    state: u32,
    pid: u32,
}

impl ListenerRow {
    fn matches_port(&self, port: u16) -> bool {
        self.state == MIB_TCP_STATE_LISTEN
            && port != 0
            && u16::from_be((self.local_port & 0xffff) as u16) == port
            && self.local_addr_is_loopback()
    }

    fn local_addr_is_loopback(&self) -> bool {
        match self.family {
            ListenerFamily::Ipv4 => self.local_addr[0] == 127,
            ListenerFamily::Ipv6 => {
                // ::1 and IPv4-mapped loopback (::ffff:127.x.y.z) only.
                (self.local_addr[..15].iter().all(|byte| *byte == 0) && self.local_addr[15] == 1)
                    || (self.local_addr[..10].iter().all(|byte| *byte == 0)
                        && self.local_addr[10] == 0xff
                        && self.local_addr[11] == 0xff
                        && self.local_addr[12] == 127)
            }
        }
    }
}

fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    Some(u32::from_le_bytes(bytes.get(offset..end)?.try_into().ok()?))
}

/// Bounds-checked parser for TCP_TABLE_OWNER_PID_LISTENER buffers. Ports are
/// stored in network byte order by GetExtendedTcpTable.
fn listening_rows_from_table(family: ListenerFamily, table: &[u8]) -> Vec<ListenerRow> {
    let Some(count) = read_u32(table, 0) else {
        return Vec::new();
    };
    let row_size = match family {
        ListenerFamily::Ipv4 => 24,
        ListenerFamily::Ipv6 => 56,
    };
    let mut rows = Vec::new();
    for index in 0..count as usize {
        let Some(offset) = index.checked_mul(row_size) else {
            break;
        };
        let Some(start) = 4usize.checked_add(offset) else {
            break;
        };
        let Some(end) = start.checked_add(row_size) else {
            break;
        };
        let Some(row) = table.get(start..end) else {
            break;
        };
        let mut local_addr = [0u8; 16];
        let (state, pid, local_port) = match family {
            ListenerFamily::Ipv4 => {
                // MIB_TCPROW_OWNER_PID: dwState, dwLocalAddr, dwLocalPort, ...
                local_addr[..4].copy_from_slice(&row[4..8]);
                (read_u32(row, 0), read_u32(row, 20), read_u32(row, 8))
            }
            ListenerFamily::Ipv6 => {
                // MIB_TCP6ROW_OWNER_PID: local address/scope/port first.
                local_addr.copy_from_slice(&row[..16]);
                (read_u32(row, 48), read_u32(row, 52), read_u32(row, 20))
            }
        };
        let (Some(state), Some(pid), Some(local_port)) = (state, pid, local_port) else {
            break;
        };
        rows.push(ListenerRow {
            family,
            local_addr,
            local_port,
            state,
            pid,
        });
    }
    rows
}

#[cfg(windows)]
fn query_listener_table(family: u32) -> Vec<u8> {
    let mut size = 0u32;
    // SAFETY: null is allowed for the sizing call; no caller buffer is touched.
    let status = unsafe {
        ffi::GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            family,
            ffi::TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if status != ffi::ERROR_INSUFFICIENT_BUFFER || size < 4 || size > 64 * 1024 * 1024 {
        return Vec::new();
    }
    for _ in 0..4 {
        let mut table = vec![0u8; size as usize];
        let mut required = size;
        // SAFETY: table has `size` bytes and remains live for the API call.
        let status = unsafe {
            ffi::GetExtendedTcpTable(
                table.as_mut_ptr().cast(),
                &mut required,
                0,
                family,
                ffi::TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if status == 0 {
            table.truncate(required as usize);
            return table;
        }
        if status != ffi::ERROR_INSUFFICIENT_BUFFER
            || required <= size
            || required > 64 * 1024 * 1024
        {
            return Vec::new();
        }
        size = required;
    }
    Vec::new()
}

#[cfg(windows)]
fn query_loopback_listeners(port: u16) -> Vec<ListenerRow> {
    let mut rows = Vec::new();
    for (family, kind) in [
        (ffi::AF_INET, ListenerFamily::Ipv4),
        (ffi::AF_INET6, ListenerFamily::Ipv6),
    ] {
        rows.extend(listening_rows_from_table(
            kind,
            &query_listener_table(family),
        ));
    }
    rows.retain(|row| row.matches_port(port));
    rows
}

#[cfg(not(windows))]
fn query_loopback_listeners(_port: u16) -> Vec<ListenerRow> {
    Vec::new()
}

fn allowed_process_path(
    executable: &str,
    allowed_names: &[String],
    allowed_dirs: &[PathBuf],
) -> bool {
    let executable = normalize_win_path(executable);
    let name = executable.rsplit('\\').next().unwrap_or(&executable);
    let allowed_names = allowed_names
        .iter()
        .filter(|name| !name.trim().is_empty())
        .map(|name| normalize_win_path(name))
        .collect::<HashSet<_>>();
    if !allowed_names.contains(name) && !allowed_names.contains(&executable) {
        return false;
    }
    let parent = executable.rsplit_once('\\').map(|(parent, _)| parent);
    allowed_dirs.iter().any(|dir| {
        if is_language_server(name) {
            parent.is_some_and(|parent| language_service_directory(parent, dir))
        } else {
            parent == Some(normalize_win_path(&dir.to_string_lossy()).as_str())
        }
    })
}

/// Testable ownership flow. Query twice so a listener that moved or closed after
/// process verification cannot authorize a connection to a recycled PID.
fn verify_listening_owner_with(
    port: u16,
    allowed_names: &[String],
    allowed_dirs: &[PathBuf],
    mut query: impl FnMut(u16) -> Vec<ListenerRow>,
    mut verify: impl FnMut(u32) -> Option<ProcessIdentity>,
) -> bool {
    let mut candidates = query(port);
    candidates.retain(|row| row.matches_port(port));
    if candidates.is_empty() {
        return false;
    }
    for row in candidates {
        let Some(identity) = verify(row.pid) else {
            continue;
        };
        if identity.pid != row.pid || identity.created == 0 {
            continue;
        }
        let executable = canonical_path(Path::new(&identity.executable));
        if !allowed_process_path(&executable.to_string_lossy(), allowed_names, allowed_dirs) {
            continue;
        }
        if query(port)
            .into_iter()
            .any(|now| now.pid == row.pid && now.matches_port(port))
        {
            return true;
        }
    }
    false
}

/// Verify that a loopback TCP listening port belongs to an allowed Antigravity
/// executable or language service. Both IPv4 and IPv6 listener tables are read
/// with GetExtendedTcpTable; the owner is then checked on one
/// QUERY_LIMITED_INFORMATION handle for image path, nonzero creation time, and
/// the current user's SID. No application-layer connection or request is made.
pub fn verify_listening_port_owner(
    port: u16,
    allowed_names: &[String],
    allowed_dirs: &[PathBuf],
) -> bool {
    if port == 0 || allowed_names.is_empty() || allowed_dirs.is_empty() {
        return false;
    }
    let canonical_dirs = allowed_dirs
        .iter()
        .map(|dir| canonical_path(dir))
        .collect::<Vec<_>>();
    let verify = |pid: u32| {
        let process = snapshot_processes()
            .ok()?
            .into_iter()
            .find(|process| process.pid == pid)?;
        verified_identity(process)
    };
    verify_listening_owner_with(
        port,
        allowed_names,
        &canonical_dirs,
        query_loopback_listeners,
        verify,
    )
}

/// Return only IPv4 loopback ports owned by one verified language service.
/// RPC connects to 127.0.0.1; an IPv6 listener alone cannot authorize it.
pub fn language_service_ports(app_dir: &Path, ide: bool) -> Option<(u32, Vec<u16>)> {
    #[cfg(not(windows))]
    {
        let _ = (app_dir, ide);
        None
    }
    #[cfg(windows)]
    {
        let names = if ide {
            vec![
                "language_server_windows_x64.exe".to_owned(),
                "language_server_windows_arm.exe".to_owned(),
                "language_server_windows_arm64.exe".to_owned(),
            ]
        } else {
            vec!["language_server.exe".to_owned()]
        };
        let dirs = [canonical_path(app_dir)];
        let mut candidates = snapshot_processes()
            .ok()?
            .into_iter()
            .filter(|row| {
                names
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(&row.name))
            })
            .filter_map(verified_identity)
            .filter(|identity| {
                identity.created != 0
                    && allowed_process_path(
                        &canonical_path(Path::new(&identity.executable)).to_string_lossy(),
                        &names,
                        &dirs,
                    )
            });
        let identity = candidates.next()?;
        if candidates.next().is_some() {
            return None;
        }
        let rows =
            listening_rows_from_table(ListenerFamily::Ipv4, &query_listener_table(ffi::AF_INET));
        let ports = service_ports_for_pid(&rows, identity.pid);
        (!ports.is_empty() && ports.len() <= 16).then_some((identity.pid, ports))
    }
}

fn service_ports_for_pid(rows: &[ListenerRow], pid: u32) -> Vec<u16> {
    let mut ports = Vec::new();
    for row in rows {
        let port = u16::from_be((row.local_port & 0xffff) as u16);
        if row.pid == pid
            && row.family == ListenerFamily::Ipv4
            && row.local_addr[..4] == [127, 0, 0, 1]
            && row.matches_port(port)
            && !ports.contains(&port)
        {
            ports.push(port);
        }
    }
    ports
}

struct StopTarget {
    app_exe: PathBuf,
    app_dir: PathBuf,
}

impl StopTarget {
    fn matches(&self, identity: &ProcessIdentity) -> bool {
        let actual = canonical_path(Path::new(&identity.executable));
        matches_executable(&actual.to_string_lossy(), &self.app_dir, &self.app_exe)
    }
}

// Only the selected installation is eligible for cleanup. In particular,
// a custom path must not silently fall back to the registered installation.
fn selected_target(executable: &Path) -> AppResult<StopTarget> {
    let app_exe = canonical_path(executable);
    let name = app_exe.file_name().unwrap_or_default().to_string_lossy();
    if !executable.is_absolute()
        || !app_exe.is_file()
        || !matches!(
            name.to_ascii_lowercase().as_str(),
            "antigravity.exe" | "antigravity ide.exe"
        )
    {
        return Err("未找到可验证的 Antigravity 安装路径，已安全跳过进程清理".to_owned());
    }
    let app_dir = app_exe.parent().unwrap().to_path_buf();
    Ok(StopTarget { app_exe, app_dir })
}

/// A language server by itself is not a running desktop/IDE session.
pub fn target_running(executable: &Path) -> AppResult<bool> {
    let target = selected_target(executable)?;
    let name = target.app_exe.file_name().unwrap().to_string_lossy();
    for process in snapshot_processes()? {
        if process.name.eq_ignore_ascii_case(&name) {
            let identity =
                verified_identity(process).ok_or("无法验证 Antigravity 进程路径或所属用户")?;
            if target.matches(&identity) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn is_candidate_name(name: &str, targets: &[StopTarget]) -> bool {
    targets.iter().any(|target| {
        normalize_win_path(
            &target
                .app_exe
                .file_name()
                .unwrap_or_default()
                .to_string_lossy(),
        ) == normalize_win_path(name)
    }) || is_language_server(name)
}

fn verified_processes_from(
    snapshot: AppResult<Vec<SnapshotProcess>>,
    targets: &[StopTarget],
) -> AppResult<Vec<ProcessIdentity>> {
    let snapshot = snapshot?;
    let mut result = Vec::new();
    for process in snapshot
        .into_iter()
        .filter(|process| is_candidate_name(&process.name, targets))
    {
        // A named candidate that cannot be verified is unknown, not stopped.
        // Fail closed instead of reporting a successful empty cleanup.
        let identity = verified_identity(process).ok_or_else(|| {
            "无法验证目标进程的路径、创建时间或当前用户 SID，停止状态未确认".to_owned()
        })?;
        if targets.iter().any(|target| target.matches(&identity)) {
            result.push(identity);
        }
    }
    result.sort_by(|left, right| {
        let is_main = |identity: &ProcessIdentity| {
            targets.iter().any(|target| {
                normalize_win_path(&target.app_exe.to_string_lossy())
                    == normalize_win_path(&identity.executable)
            })
        };
        is_main(right)
            .cmp(&is_main(left))
            .then(left.created.cmp(&right.created))
    });
    Ok(result)
}

fn verified_processes(targets: &[StopTarget]) -> AppResult<Vec<ProcessIdentity>> {
    verify_stable_snapshot(snapshot_processes, |rows| {
        verified_processes_from(Ok(rows), targets)
    })
}

// Electron children can exit between Toolhelp enumeration and OpenProcess.
// Discard the entire unverified snapshot and require a fresh, fully verified
// one. Snapshot errors and persistent access failures must still stop cleanup.
fn verify_stable_snapshot(
    mut snapshot: impl FnMut() -> AppResult<Vec<SnapshotProcess>>,
    mut verify: impl FnMut(Vec<SnapshotProcess>) -> AppResult<Vec<ProcessIdentity>>,
) -> AppResult<Vec<ProcessIdentity>> {
    for _ in 0..12 {
        let rows = snapshot()?;
        if let Ok(verified) = verify(rows) {
            return Ok(verified);
        }
        std::thread::sleep(Duration::from_millis(125));
    }
    verify(snapshot()?)
}

fn same_identity(left: &ProcessIdentity, right: &ProcessIdentity) -> bool {
    left.pid == right.pid
        && left.created == right.created
        && normalize_win_path(&left.executable) == normalize_win_path(&right.executable)
}

/// Recheck a PID's identity and owner immediately before signaling it. The
/// handle with PROCESS_TERMINATE is the SAME handle used for image, creation
/// time, and SID checks, closing the PID-reuse gap between verification and
/// termination. Never substitute taskkill or a name-based signal.
fn terminate_verified(targets: &[StopTarget], expected: &ProcessIdentity) -> bool {
    // SAFETY: terminate is added only for this fully verified operation.
    let handle = unsafe {
        ffi::OpenProcess(
            ffi::PROCESS_QUERY_LIMITED_INFORMATION | ffi::PROCESS_TERMINATE,
            0,
            expected.pid,
        )
    };
    if handle.is_null() {
        return false;
    }
    let handle = Handle(handle);
    let mut name = vec![0u16; 32768];
    let mut size = name.len() as u32;
    let mut created = ffi::FileTime { low: 0, high: 0 };
    let mut exited = ffi::FileTime { low: 0, high: 0 };
    let mut kernel = ffi::FileTime { low: 0, high: 0 };
    let mut user = ffi::FileTime { low: 0, high: 0 };
    // SAFETY: all output pointers reference live storage on this same handle.
    let queried = unsafe {
        ffi::QueryFullProcessImageNameW(handle.0, 0, name.as_mut_ptr(), &mut size) != 0
            && ffi::GetProcessTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user)
                != 0
    };
    if !queried || size > name.len() as u32 || created.bits() != expected.created {
        return false;
    }
    let executable = String::from_utf16_lossy(&name[..size as usize]);
    if normalize_win_path(&executable) != normalize_win_path(&expected.executable) {
        return false;
    }
    let actual = canonical_path(Path::new(&executable));
    if !targets.iter().any(|target| {
        matches_executable(&actual.to_string_lossy(), &target.app_dir, &target.app_exe)
    }) {
        return false;
    }
    // Owner is checked again on the termination handle, not inferred from a
    // cached earlier observation. Any failed check means do not terminate.
    if !same_current_user(handle.0) {
        return false;
    }
    // SAFETY: identity, installation path, creation time, and current-user SID
    // have all been revalidated above using this exact open process handle.
    unsafe { ffi::TerminateProcess(handle.0, 1) != 0 }
}

#[cfg(not(windows))]
fn terminate_verified(_targets: &[StopTarget], _expected: &ProcessIdentity) -> bool {
    false
}

/// Stop only the selected Antigravity executable and its language services.
/// Recheck path, SID, and creation time on the termination handle. Never
/// report an empty success when enumeration or verification failed.
pub fn stop_target(executable: &Path) -> AppResult<Value> {
    #[cfg(not(windows))]
    {
        let _ = executable;
        return Err("当前平台暂不支持 Windows 进程清理".to_owned());
    }
    #[cfg(windows)]
    {
        let targets = [selected_target(executable)?];
        let initial = verified_processes(&targets)?;
        if initial.is_empty() {
            return Ok(json!({ "ok": true, "initialPids": [], "remainingPids": [] }));
        }
        let initial_pids = initial.iter().map(|row| row.pid).collect::<HashSet<_>>();
        // The fresh list is checked before each signal. If anything changed
        // between enumeration and OpenProcess, same_identity/handle checks skip it.
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut remaining = verified_processes(&targets)?;
        for row in initial
            .iter()
            .filter(|row| remaining.iter().any(|now| same_identity(now, row)))
        {
            terminate_verified(&targets, row);
        }
        while !remaining.is_empty() && Instant::now() < deadline {
            // New processes spawned during cleanup are allowed only through
            // exactly the same path/SID/creation-time contract.
            for row in &remaining {
                terminate_verified(&targets, row);
            }
            std::thread::sleep(Duration::from_millis(150));
            remaining = verified_processes(&targets)?;
        }
        Ok(json!({
            "ok": remaining.is_empty(),
            "initialPids": initial_pids.into_iter().collect::<Vec<_>>(),
            "remainingPids": remaining.iter().map(|row| row.pid).collect::<Vec<_>>()
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_comparison_is_windows_case_insensitive() {
        assert_eq!(
            normalize_win_path(r"\\?\C:\AG\Antigravity.exe"),
            r"c:\ag\antigravity.exe"
        );
        assert_eq!(
            normalize_win_path(r"\\?\UNC\Server\Share\a.exe"),
            r"\\server\share\a.exe"
        );
        assert_eq!(
            normalize_win_path("C:/AG/Antigravity.exe/"),
            r"c:\ag\antigravity.exe"
        );
    }

    #[test]
    fn executable_filter_requires_exact_target_or_resources_language_server() {
        let exe = Path::new(r"C:\AG\Antigravity.exe");
        let dir = Path::new(r"C:\AG");
        assert!(matches_executable(r"c:\ag\antigravity.exe", dir, exe));
        assert!(matches_executable(
            r"C:\AG\resources\bin\language_server.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(
            r"C:\AG\resources\bin-other\language_server.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(
            r"C:\AG\resources\bin\nested\language_server.exe",
            dir,
            exe
        ));
        assert!(matches_executable(
            r"C:\AG\resources\language_server.exe",
            dir,
            exe
        ));
        assert!(matches_executable(
            r"C:\AG\resources\language_server_windows_x64.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(
            r"C:\AG\Antigravity-other.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(r"C:\AG\language_server.exe", dir, exe));
        assert!(!matches_executable(
            r"C:\AG\resources-other\language_server.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(
            r"C:\AG\resources\nested\language_server.exe",
            dir,
            exe
        ));
        assert!(!matches_executable(r"C:\AG\resources\other.exe", dir, exe));
        assert!(!matches_executable(
            r"C:\Other\language_server_windows_x64.exe",
            dir,
            exe
        ));
    }

    #[test]
    fn language_ports_require_exact_address_pid_and_listening_state() {
        let mut row = ListenerRow {
            family: ListenerFamily::Ipv4,
            local_addr: [0; 16],
            local_port: 4789u16.to_be() as u32,
            state: MIB_TCP_STATE_LISTEN,
            pid: 4,
        };
        row.local_addr[..4].copy_from_slice(&[127, 0, 0, 1]);
        let mut other = row.clone();
        other.local_addr[3] = 2;
        let mut stopped = row.clone();
        stopped.state = 1;
        assert_eq!(
            service_ports_for_pid(&[row.clone(), row.clone()], 4),
            vec![4789]
        );
        assert!(service_ports_for_pid(&[other, stopped], 4).is_empty());
        assert!(service_ports_for_pid(&[row], 5).is_empty());
    }

    #[test]
    fn language_server_names_are_strict() {
        assert!(is_language_server("language_server.exe"));
        assert!(is_language_server("language_server_windows_arm64.exe"));
        assert!(!is_language_server("language_server_windows_.exe"));
        assert!(!is_language_server("language_server_windows_x64.exe.bak"));
        assert!(!is_language_server("other.exe"));
    }

    #[test]
    fn process_name_query_propagates_enumeration_failure() {
        let error = any_process_named_from(
            Err("模拟进程快照失败".to_owned()),
            &["Antigravity.exe".to_owned()],
        )
        .unwrap_err();
        assert!(error.contains("模拟进程快照失败"));
    }

    #[test]
    fn process_name_query_matches_case_insensitively_and_excludes_self() {
        let names = vec!["antigravity.exe".to_owned()];
        let processes = vec![
            SnapshotProcess {
                pid: std::process::id(),
                name: "Antigravity.exe".to_owned(),
            },
            SnapshotProcess {
                pid: std::process::id().wrapping_add(1),
                name: "Antigravity.exe".to_owned(),
            },
        ];
        assert!(any_process_named_from(Ok(processes), &names).unwrap());
        assert!(!any_process_named_from(
            Ok(vec![SnapshotProcess {
                pid: std::process::id(),
                name: "Antigravity.exe".to_owned(),
            }]),
            &names,
        )
        .unwrap());
        assert!(!any_process_named_from(
            Ok(vec![SnapshotProcess {
                pid: 42,
                name: "Other.exe".to_owned(),
            }]),
            &names,
        )
        .unwrap());
    }

    #[test]
    fn process_enumeration_failure_is_not_an_empty_success() {
        let error = verified_processes_from(Err("模拟快照失败".to_owned()), &[]);
        assert!(error.is_err());
        assert!(error.unwrap_err().contains("模拟快照失败"));
        assert!(verified_processes_from(Ok(Vec::new()), &[])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn exiting_process_requires_a_fresh_snapshot_and_persistent_denial_fails() {
        let mut scans = 0;
        let rows = verify_stable_snapshot(
            || {
                scans += 1;
                Ok(if scans == 1 {
                    vec![SnapshotProcess {
                        name: "Antigravity.exe".into(),
                        pid: 42,
                    }]
                } else {
                    vec![]
                })
            },
            |rows| {
                if rows.is_empty() {
                    Ok(vec![])
                } else {
                    Err("exited during query".into())
                }
            },
        )
        .unwrap();
        assert!(rows.is_empty());
        assert_eq!(scans, 2);
        assert!(verify_stable_snapshot(|| Ok(vec![]), |_| Err("denied".into())).is_err());
        assert!(verify_stable_snapshot(|| Err("snapshot failed".into()), |_| Ok(vec![])).is_err());
    }

    #[test]
    fn identity_requires_pid_creation_time_and_path() {
        let left = ProcessIdentity {
            pid: 42,
            executable: r"C:\AG\Antigravity.exe".to_owned(),
            created: 123,
        };
        assert!(same_identity(&left, &left));
        assert!(!same_identity(
            &left,
            &ProcessIdentity {
                pid: 43,
                ..left.clone()
            }
        ));
        assert!(!same_identity(
            &left,
            &ProcessIdentity {
                created: 124,
                ..left.clone()
            }
        ));
        assert!(!same_identity(
            &left,
            &ProcessIdentity {
                executable: r"C:\Other\Antigravity.exe".to_owned(),
                ..left.clone()
            }
        ));
    }

    fn test_row(family: ListenerFamily, port: u16, state: u32, pid: u32) -> ListenerRow {
        let mut local_addr = [0u8; 16];
        match family {
            ListenerFamily::Ipv4 => {
                local_addr[..4].copy_from_slice(&[127, 0, 0, 1]);
            }
            ListenerFamily::Ipv6 => local_addr[15] = 1,
        }
        ListenerRow {
            family,
            local_addr,
            local_port: port.to_be() as u32,
            state,
            pid,
        }
    }

    fn write_u32(table: &mut [u8], offset: usize, value: u32) {
        table[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    #[test]
    fn tcp_table_parser_reads_ipv4_and_ipv6_listener_pids() {
        let mut ipv4 = vec![0u8; 4 + 24];
        write_u32(&mut ipv4, 0, 1);
        write_u32(&mut ipv4, 4, MIB_TCP_STATE_LISTEN);
        ipv4[8..12].copy_from_slice(&[127, 0, 0, 1]);
        write_u32(&mut ipv4, 12, 9001u16.to_be() as u32);
        write_u32(&mut ipv4, 24, 1234);
        let rows = listening_rows_from_table(ListenerFamily::Ipv4, &ipv4);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].pid, 1234);
        assert!(rows[0].matches_port(9001));
        assert!(!rows[0].matches_port(9002));

        let mut ipv6 = vec![0u8; 4 + 56];
        write_u32(&mut ipv6, 0, 1);
        ipv6[4 + 15] = 1;
        write_u32(&mut ipv6, 4 + 20, 9002u16.to_be() as u32);
        write_u32(&mut ipv6, 4 + 48, MIB_TCP_STATE_LISTEN);
        write_u32(&mut ipv6, 4 + 52, 5678);
        let rows = listening_rows_from_table(ListenerFamily::Ipv6, &ipv6);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].pid, 5678);
        assert!(rows[0].matches_port(9002));
    }

    #[test]
    fn tcp_table_parser_rejects_truncated_or_malformed_tables() {
        assert!(listening_rows_from_table(ListenerFamily::Ipv4, &[]).is_empty());
        assert!(listening_rows_from_table(ListenerFamily::Ipv4, &[1, 0, 0]).is_empty());
        let mut count_only = vec![0u8; 4];
        write_u32(&mut count_only, 0, u32::MAX);
        assert!(listening_rows_from_table(ListenerFamily::Ipv4, &count_only).is_empty());
    }

    #[test]
    fn listener_filter_requires_listen_state_and_loopback_address() {
        assert!(test_row(ListenerFamily::Ipv4, 9001, MIB_TCP_STATE_LISTEN, 1).matches_port(9001));
        assert!(!test_row(ListenerFamily::Ipv4, 9001, 1, 1).matches_port(9001));
        let wildcard = ListenerRow {
            local_addr: [0u8; 16],
            ..test_row(ListenerFamily::Ipv4, 9001, MIB_TCP_STATE_LISTEN, 1)
        };
        assert!(!wildcard.matches_port(9001));
        let non_loopback = ListenerRow {
            local_addr: [192, 168, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            ..test_row(ListenerFamily::Ipv4, 9001, MIB_TCP_STATE_LISTEN, 1)
        };
        assert!(!non_loopback.matches_port(9001));
        let mapped_loopback = ListenerRow {
            local_addr: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1],
            ..test_row(ListenerFamily::Ipv6, 9001, MIB_TCP_STATE_LISTEN, 1)
        };
        assert!(mapped_loopback.matches_port(9001));
    }

    #[test]
    fn language_service_allows_exact_ag_242_resources_bin_directory() {
        let names = vec!["language_server.exe".to_owned()];
        let dirs = vec![PathBuf::from(r"C:\AG")];
        assert!(allowed_process_path(
            r"C:\AG\resources\bin\language_server.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\resources\bin-other\language_server.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\resources\bin\child\language_server.exe",
            &names,
            &dirs
        ));
    }

    #[test]
    fn allowed_path_requires_name_and_install_or_resources_directory() {
        let names = vec!["language_server_windows_x64.exe".to_owned()];
        let dirs = vec![PathBuf::from(r"C:\AG")];
        assert!(allowed_process_path(
            r"c:\ag\resources\language_server_windows_x64.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\language_server_windows_x64.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\resources-other\language_server_windows_x64.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\resources\other.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\Other\resources\language_server_windows_x64.exe",
            &names,
            &dirs
        ));
        assert!(!allowed_process_path(
            r"C:\AG\resources\language_server_windows_x64.exe",
            &vec!["Antigravity.exe".to_owned()],
            &dirs
        ));
    }

    fn mock_owner(
        port: u16,
        names: &[String],
        dirs: &[PathBuf],
        rows: Vec<ListenerRow>,
        identity: Option<ProcessIdentity>,
    ) -> bool {
        verify_listening_owner_with(port, names, dirs, |_| rows.clone(), |_| identity.clone())
    }

    #[test]
    fn mocked_owner_verification_accepts_only_allowed_process() {
        let names = vec!["language_server.exe".to_owned()];
        let dirs = vec![PathBuf::from(r"C:\AG")];
        let identity = ProcessIdentity {
            pid: 44,
            executable: r"C:\AG\resources\language_server.exe".to_owned(),
            created: 12345,
        };
        assert!(mock_owner(
            9001,
            &names,
            &dirs,
            vec![test_row(
                ListenerFamily::Ipv4,
                9001,
                MIB_TCP_STATE_LISTEN,
                44
            )],
            Some(identity.clone())
        ));
        assert!(!mock_owner(
            9001,
            &names,
            &dirs,
            vec![],
            Some(identity.clone())
        ));
        assert!(!mock_owner(
            9001,
            &names,
            &dirs,
            vec![test_row(
                ListenerFamily::Ipv4,
                9002,
                MIB_TCP_STATE_LISTEN,
                44
            )],
            Some(identity.clone())
        ));
        assert!(!mock_owner(
            9001,
            &names,
            &dirs,
            vec![test_row(
                ListenerFamily::Ipv4,
                9001,
                MIB_TCP_STATE_LISTEN,
                44
            )],
            None
        ));
        assert!(!mock_owner(
            9001,
            &names,
            &dirs,
            vec![test_row(
                ListenerFamily::Ipv4,
                9001,
                MIB_TCP_STATE_LISTEN,
                44
            )],
            Some(ProcessIdentity {
                created: 0,
                ..identity.clone()
            })
        ));
        assert!(!mock_owner(
            9001,
            &names,
            &dirs,
            vec![test_row(
                ListenerFamily::Ipv4,
                9001,
                MIB_TCP_STATE_LISTEN,
                44
            )],
            Some(ProcessIdentity {
                pid: 45,
                ..identity.clone()
            })
        ));
    }

    #[test]
    fn mocked_owner_rechecks_listener_after_process_verification() {
        let names = vec!["Antigravity.exe".to_owned()];
        let dirs = vec![PathBuf::from(r"C:\AG")];
        let mut calls = 0;
        assert!(!verify_listening_owner_with(
            9001,
            &names,
            &dirs,
            |_| {
                calls += 1;
                if calls == 1 {
                    vec![test_row(
                        ListenerFamily::Ipv6,
                        9001,
                        MIB_TCP_STATE_LISTEN,
                        44,
                    )]
                } else {
                    vec![test_row(
                        ListenerFamily::Ipv6,
                        9001,
                        MIB_TCP_STATE_LISTEN,
                        55,
                    )]
                }
            },
            |_| Some(ProcessIdentity {
                pid: 44,
                executable: r"C:\AG\Antigravity.exe".to_owned(),
                created: 12345,
            }),
        ));
    }

    #[test]
    #[cfg(windows)]
    #[ignore = "real Windows TCP table query; opt-in integration check only"]
    fn real_windows_listener_table_reports_current_listener_pid() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = query_loopback_listeners(port);
        assert!(rows.iter().any(|row| row.pid == std::process::id()));
        // The current EasyAG process is intentionally not accepted as an AG
        // owner. This check must not connect to the listener.
        assert!(!verify_listening_port_owner(
            port,
            &["easyantigravity.exe".to_owned()],
            &[std::env::current_exe()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf()],
        ));
    }

    #[test]
    fn stop_refuses_unverified_install() {
        assert!(stop_target(Path::new("missing-ag-process.exe")).is_err());
        let temp = tempfile::tempdir().unwrap();
        assert!(stop_target(&temp.path().join("Antigravity.exe")).is_err());
        let unrelated = temp.path().join("other.exe");
        std::fs::write(&unrelated, []).unwrap();
        assert!(stop_target(&unrelated).is_err());
    }

    #[test]
    fn selected_custom_install_never_includes_another_install() {
        let temp = tempfile::tempdir().unwrap();
        let selected = temp.path().join("Antigravity.exe");
        std::fs::write(&selected, []).unwrap();
        let other_dir = temp.path().join("other");
        std::fs::create_dir(&other_dir).unwrap();
        let other = other_dir.join("Antigravity.exe");
        std::fs::write(&other, []).unwrap();
        let target = selected_target(&selected).unwrap();
        let identity = |exe: &Path| ProcessIdentity {
            pid: 42,
            executable: exe.to_string_lossy().into_owned(),
            created: 123,
        };
        assert!(target.matches(&identity(&selected)));
        assert!(!target.matches(&identity(&other)));
        assert!(!target.matches(&identity(&other_dir.join("resources/language_server.exe"))));
    }

    #[test]
    fn proxy_probe_rejects_closed_loopback_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        assert!(discovery::probe_proxy_port(
            addr,
            Duration::from_millis(200)
        ));
        drop(listener);
        // Do not use a fixed port: the important property is that connect-only
        // probing reports failure for a port with no listener.
        assert!(!discovery::probe_proxy_port(
            addr,
            Duration::from_millis(200)
        ));
    }
}
