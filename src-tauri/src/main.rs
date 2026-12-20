#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{
    fs, io::Write,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// Hidden or minimized this long, the window is destroyed so WebView2 gives its memory back.
const RECLAIM_AFTER: Duration = Duration::from_secs(30);
const MIN_LOGICAL_WIDTH: f64 = 680.0;
const MIN_LOGICAL_HEIGHT: f64 = 540.0;

struct Backend {
    child: Mutex<Option<Child>>,
    /// Kept apart from the child so tray commands can be written while it runs.
    stdin: Mutex<Option<ChildStdin>>,
    closing: AtomicBool,
    port: Mutex<Option<u16>>,
}

/// One entry of the tray "切换账号" submenu, as pushed by the backend.
#[derive(Clone, serde::Deserialize)]
struct TrayAccount {
    id: String,
    label: String,
    active: bool,
}

#[derive(Default)]
struct TrayState {
    accounts: Mutex<Vec<TrayAccount>>,
    /// A confirm box is already open; ignore further clicks until it closes.
    confirming: AtomicBool,
}

/// Write one command line to the backend's stdin.
fn send_to_backend(app: &tauri::AppHandle, line: &str) -> bool {
    let backend = app.state::<Backend>();
    let Ok(mut slot) = backend.stdin.lock() else { return false };
    match slot.as_mut() {
        Some(input) => writeln!(input, "{line}").and_then(|_| input.flush()).is_ok(),
        None => false,
    }
}

const MB_OK: u32 = 0x0;
const MB_YESNO: u32 = 0x4;
const MB_ICONWARNING: u32 = 0x30;
const MB_ICONQUESTION: u32 = 0x20;
const MB_DEFBUTTON2: u32 = 0x100;
const MB_SETFOREGROUND: u32 = 0x10000;
const MB_TOPMOST: u32 = 0x40000;
const IDYES: i32 = 6;

/// Native Windows message box; returns the button id. Call it off the main thread.
#[cfg(windows)]
fn message_box(title: &str, text: &str, flags: u32) -> i32 {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut std::ffi::c_void, text: *const u16, caption: *const u16, kind: u32) -> i32;
    }
    let wide = |value: &str| value.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide(title));
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), flags | MB_SETFOREGROUND | MB_TOPMOST) }
}

#[cfg(not(windows))]
fn message_box(_title: &str, _text: &str, _flags: u32) -> i32 {
    0
}

/// The panel never needs text composition; without this every GUI thread pulls the
/// system IME (tens of MB) into the shell. Must run before the first window exists.
#[cfg(windows)]
fn disable_ime() {
    #[link(name = "imm32")]
    extern "system" {
        fn ImmDisableIME(thread_id: u32) -> i32;
    }
    // u32::MAX (-1) disables the IME for every thread of this process.
    unsafe { ImmDisableIME(u32::MAX) };
}

#[cfg(not(windows))]
fn disable_ime() {}

/// Ask Windows to trim unused pages from the shell's working set after reclaiming WebView2.
#[cfg(windows)]
fn trim_working_set() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut std::ffi::c_void;
        fn SetProcessWorkingSetSize(process: *mut std::ffi::c_void, min_size: usize, max_size: usize) -> i32;
    }
    unsafe {
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(windows))]
fn trim_working_set() {}

fn normalize_path<P: AsRef<std::path::Path>>(path: P) -> std::path::PathBuf {
    #[cfg(windows)]
    {
        let s = path.as_ref().to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return std::path::PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return std::path::PathBuf::from(stripped);
        }
    }
    path.as_ref().to_path_buf()
}

fn stop_backend(backend: &Backend) {
    backend.closing.store(true, Ordering::SeqCst);
    if let Ok(mut input) = backend.stdin.lock() {
        // Dropping the handle after "quit" also closes the pipe.
        if let Some(mut input) = input.take() {
            let _ = writeln!(input, "quit");
        }
    }
    if let Ok(mut slot) = backend.child.lock() {
        if let Some(mut child) = slot.take() {
            if let Some(mut input) = child.stdin.take() {
                let _ = writeln!(input, "quit");
            }
            let deadline = Instant::now() + Duration::from_secs(12);
            loop {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

#[derive(Clone, Copy)]
struct Geometry {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct SavedGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

fn window_state_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| normalize_path(dir).join("window-state.json"))
}

fn load_saved_geometry(app: &tauri::AppHandle) -> Option<Geometry> {
    let path = window_state_path(app)?;
    let raw = fs::read_to_string(path).ok()?;
    let saved: SavedGeometry = serde_json::from_str(&raw).ok()?;
    if saved.width < 400 || saved.height < 300 {
        return None;
    }
    Some(Geometry {
        position: PhysicalPosition::new(saved.x, saved.y),
        size: PhysicalSize::new(saved.width, saved.height),
        maximized: saved.maximized,
    })
}

fn save_geometry(app: &tauri::AppHandle, geometry: Geometry) {
    if geometry.size.width < 400 || geometry.size.height < 300 {
        return;
    }
    let Some(path) = window_state_path(app) else { return };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = SavedGeometry {
        x: geometry.position.x,
        y: geometry.position.y,
        width: geometry.size.width,
        height: geometry.size.height,
        maximized: geometry.maximized,
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let _ = fs::write(path, json);
    }
}

fn record_window_geometry(app: &tauri::AppHandle, window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else { return };
    if size.width < 400 || size.height < 300 {
        return;
    }
    let state = app.state::<MainWindow>();
    if let Ok(mut slot) = state.geometry.lock() {
        let previous = *slot;
        *slot = Some(match (maximized, previous) {
            (true, Some(old)) => Geometry { maximized, ..old },
            _ => Geometry { position, size, maximized },
        });
    };
}

fn persist_current_geometry(app: &tauri::AppHandle) {
    if let Some(geometry) = app.state::<MainWindow>().geometry.lock().ok().and_then(|g| *g) {
        save_geometry(app, geometry);
    }
}

fn apply_geometry_to_window(window: &tauri::WebviewWindow, geometry: Geometry) {
    let monitors = window.available_monitors().unwrap_or_default();
    let matched = monitors.iter().find(|monitor| {
        let (origin, size) = (monitor.position(), monitor.size());
        let (x, y) = (geometry.position.x + 40, geometry.position.y + 10);
        x >= origin.x && y >= origin.y && x < origin.x + size.width as i32 && y < origin.y + size.height as i32
    });
    let target_monitor = matched
        .cloned()
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let mut size = geometry.size;
    if let Some(monitor) = target_monitor.as_ref() {
        let scale = monitor.scale_factor().max(1.0);
        let work = monitor.work_area().size;
        let min_w = (MIN_LOGICAL_WIDTH * scale).round() as u32;
        let min_h = (MIN_LOGICAL_HEIGHT * scale).round() as u32;
        let max_w = work.width.saturating_sub((24.0 * scale).round() as u32).max(min_w);
        let max_h = work.height.saturating_sub((36.0 * scale).round() as u32).max(min_h);
        size = PhysicalSize::new(size.width.clamp(min_w, max_w), size.height.clamp(min_h, max_h));
    }
    let _ = window.set_size(size);
    if matched.is_some() {
        let _ = window.set_position(geometry.position);
    } else {
        let _ = window.center();
    }
    if geometry.maximized {
        let _ = window.maximize();
    }
}

fn fit_default_window_to_screen(window: &tauri::WebviewWindow) {
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return;
    };
    let Ok(size) = window.inner_size() else { return };
    let scale = monitor.scale_factor().max(1.0);
    let work = monitor.work_area().size;
    let max_w = work.width.saturating_sub((24.0 * scale).round() as u32);
    let max_h = work.height.saturating_sub((44.0 * scale).round() as u32);
    if size.width > max_w || size.height > max_h {
        let clamped = PhysicalSize::new(size.width.min(max_w).max(600), size.height.min(max_h).max(480));
        let _ = window.set_size(clamped);
        let _ = window.center();
    }
}

/// Lifecycle of the main window, which may be destroyed while the app stays in the tray.
#[derive(Default)]
struct MainWindow {
    /// Bumped on every show/hide so a stale reclaim timer does nothing.
    generation: AtomicU64,
    /// Destroy was requested and the Destroyed event has not arrived yet.
    closing: AtomicBool,
    /// A show request arrived while closing; rebuild once the old window is gone.
    reopen: AtomicBool,
    building: AtomicBool,
    geometry: Mutex<Option<Geometry>>,
    theme: Mutex<Option<tauri::Theme>>,
}

fn show_main_window(app: &tauri::AppHandle) {
    let state = app.state::<MainWindow>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if state.closing.load(Ordering::SeqCst) {
        state.reopen.store(true, Ordering::SeqCst);
        // The Destroyed event may have fired between the two lines above.
        if state.closing.load(Ordering::SeqCst) || !state.reopen.swap(false, Ordering::SeqCst) {
            return;
        }
    }
    match app.get_webview_window("main") {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            notify_page(&window, false);
        }
        None => rebuild_main_window(app),
    }
}

/// Recreate a reclaimed window on the running backend. WebView2 deadlocks when a
/// window is built inside an event handler, so this always uses its own thread.
fn rebuild_main_window(app: &tauri::AppHandle) {
    let state = app.state::<MainWindow>();
    if state.building.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // The old label can stay registered for a moment after Destroyed.
        for attempt in 0..20 {
            match build_main_window(&app) {
                Ok(()) => break,
                Err(error) if attempt == 19 => eprintln!("Failed to rebuild main window: {error}"),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        app.state::<MainWindow>().building.store(false, Ordering::SeqCst);
    });
}

fn build_main_window(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .ok_or("Missing main window config")?;
    if let Some(port) = app.state::<Backend>().port.lock().ok().and_then(|port| *port) {
        config.url = WebviewUrl::External(format!("http://127.0.0.1:{port}").parse()?);
    }
    config.visible = false;
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    let state = app.state::<MainWindow>();
    let geometry = state
        .geometry
        .lock()
        .ok()
        .and_then(|geometry| *geometry)
        .or_else(|| load_saved_geometry(app));
    if let Some(geometry) = geometry {
        apply_geometry_to_window(&window, geometry);
    } else {
        fit_default_window_to_screen(&window);
    }
    if let Some(theme) = state.theme.lock().ok().and_then(|theme| *theme) {
        let _ = window.set_theme(Some(theme));
    }
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

fn schedule_reclaim(app: &tauri::AppHandle) {
    let generation = app.state::<MainWindow>().generation.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(RECLAIM_AFTER);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || reclaim_main_window(&handle, generation));
    });
}

fn reclaim_main_window(app: &tauri::AppHandle, generation: u64) {
    let state = app.state::<MainWindow>();
    let backend = app.state::<Backend>();
    let ready = backend.port.lock().map(|port| port.is_some()).unwrap_or(false);
    if state.generation.load(Ordering::SeqCst) != generation || !ready || backend.closing.load(Ordering::SeqCst) {
        return;
    }
    // Without a tray icon there would be no way to bring the window back.
    if app.tray_by_id("easyag-tray").is_none() {
        return;
    }
    let Some(window) = app.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(true) {
        return;
    }
    persist_current_geometry(app);
    state.closing.store(true, Ordering::SeqCst);
    if window.destroy().is_err() {
        state.closing.store(false, Ordering::SeqCst);
    } else {
        trim_working_set();
    }
}

/// WebView2 keeps reporting the page as visible after the window is hidden,
/// so the page is told directly and can pause its status polling.
fn notify_page(window: &tauri::WebviewWindow, hidden: bool) {
    let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('easyag-window', {{ detail: {{ hidden: {hidden} }} }}))"));
}

fn hide_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        record_window_geometry(app, &window.as_ref().window());
        persist_current_geometry(app);
        let _ = window.hide();
        notify_page(&window, true);
        schedule_reclaim(app);
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

fn open_url(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

const ACCOUNT_PREFIX: &str = "acct:";

fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let web = MenuItem::with_id(app, "web", "浏览器控制台", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出应用", true, Some("Ctrl+Q"))?;
    let accounts = app.state::<TrayState>().accounts.lock().map(|list| list.clone()).unwrap_or_default();
    // "&" would turn into a keyboard shortcut marker in Windows menus.
    let checks = accounts
        .iter()
        .map(|account| {
            let label = account.label.replace('&', "&&");
            CheckMenuItem::with_id(app, format!("{ACCOUNT_PREFIX}{}", account.id), label, !account.active, account.active, None::<&str>)
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let empty = MenuItem::with_id(app, "acct-none", "还没有保存的账号", false, None::<&str>)?;
    let entries: Vec<&dyn IsMenuItem<tauri::Wry>> = if checks.is_empty() {
        vec![&empty]
    } else {
        checks.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect()
    };
    let switcher = Submenu::with_id_and_items(app, "accounts", "切换账号", true, &entries)?;
    Menu::with_items(
        app,
        &[&show, &switcher, &web, &PredefinedMenuItem::separator(app)?, &quit],
    )
}

fn refresh_tray_menu(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let (Ok(menu), Some(tray)) = (build_tray_menu(&handle), handle.tray_by_id("easyag-tray")) {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

/// Ask before switching: it closes Antigravity and restarts it with the other account.
fn confirm_account_switch(app: &tauri::AppHandle, id: &str) {
    let state = app.state::<TrayState>();
    let account = state.accounts.lock().ok().and_then(|list| list.iter().find(|item| item.id == id).cloned());
    let Some(account) = account else { return };
    if account.active || state.confirming.swap(true, Ordering::SeqCst) {
        refresh_tray_menu(app);
        return;
    }
    if cfg!(not(windows)) {
        state.confirming.store(false, Ordering::SeqCst);
        show_main_window(app);
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let text = format!("切换到 {}？\n\nAntigravity 会先关闭，再用这个账号重新启动，对话记录会保留。", account.label);
        let answer = message_box("切换账号", &text, MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2);
        app.state::<TrayState>().confirming.store(false, Ordering::SeqCst);
        if answer == IDYES {
            let command = serde_json::json!({ "cmd": "switch_account", "id": account.id }).to_string();
            if !send_to_backend(&app, &command) {
                message_box("切换账号失败", "EasyAG 后台没有响应，请重新打开 EasyAG 后再试。", MB_OK | MB_ICONWARNING);
            }
        }
        // Windows ticks a check item as soon as it is clicked; redraw from the real state.
        refresh_tray_menu(&app);
    });
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let menu = build_tray_menu(app.handle())?;

    let mut builder = TrayIconBuilder::with_id("easyag-tray")
        .tooltip("EasyAntigravity Lite")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            id if id.starts_with(ACCOUNT_PREFIX) => confirm_account_switch(app, &id[ACCOUNT_PREFIX.len()..]),
            "web" => {
                let port = app.state::<Backend>().port.lock().ok().and_then(|p| *p);
                if let Some(port) = port {
                    open_url(&format!("http://127.0.0.1:{port}"));
                }
            }
            "quit" => {
                hide_main_window(app);
                stop_backend(&app.state::<Backend>());
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick { .. } = event {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn start_backend(app: &tauri::AppHandle) -> Result<u16, Box<dyn std::error::Error>> {
    let exe_dir = normalize_path(std::env::current_exe()?.parent().ok_or("Missing executable directory")?);
    let resources = {
        let candidate = match app.path().resource_dir() {
            Ok(p) => normalize_path(p.join("backend")),
            Err(_) => exe_dir.join("backend"),
        };
        if candidate.join("server.js").exists() {
            candidate
        } else {
            exe_dir.join("backend")
        }
    };
    if !resources.join("server.js").exists() {
        return Err(format!("Missing backend server.js at {}", resources.display()).into());
    }
    let data = normalize_path(app.path().app_local_data_dir()?);
    fs::create_dir_all(&data)?;
    let ready = normalize_path(data.join(format!("ready-{}.json", std::process::id())));
    if ready.exists() {
        fs::remove_file(&ready)?;
    }
    let runtime = exe_dir.join(if cfg!(windows) { "easyag-node.exe" } else { "easyag-node" });
    if !runtime.exists() {
        return Err(format!("Missing Node runtime at {}", runtime.display()).into());
    }
    let log = fs::OpenOptions::new().create(true).append(true).open(data.join("backend-stderr.log"))?;
    let mut command = Command::new(&runtime);
    command
        .arg(resources.join("server.js"))
        .current_dir(&resources)
        .env("EASYAG_TAURI", "1")
        .env("EASYAG_NOCONSOLE", "1")
        .env("EASYAG_DATA_DIR", &data)
        .env("EASYAG_READY_FILE", &ready)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let backend = app.state::<Backend>();
    {
        let mut slot = backend.child.lock().map_err(|_| "Backend lock poisoned")?;
        if backend.closing.load(Ordering::SeqCst) {
            return Err("Window closed".into());
        }
        let mut child = command.spawn()?;
        if let Ok(mut input) = backend.stdin.lock() {
            *input = child.stdin.take();
        }
        if let Some(stdout) = child.stdout.take() {
            let handle = app.clone();
            std::thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    let Ok(line) = line else { continue };
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if trimmed.starts_with('{') {
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
                            match v["cmd"].as_str().unwrap_or("") {
                                "popup" | "focus" => show_main_window(&handle),
                                "hide_easyag" | "hide" => hide_main_window(&handle),
                                "tray_accounts" => {
                                    if let Ok(items) = serde_json::from_value::<Vec<TrayAccount>>(v["items"].clone()) {
                                        if let Ok(mut list) = handle.state::<TrayState>().accounts.lock() {
                                            *list = items;
                                        }
                                        refresh_tray_menu(&handle);
                                    }
                                }
                                "notice" => {
                                    let title = v["title"].as_str().unwrap_or("EasyAG").to_string();
                                    let text = v["text"].as_str().unwrap_or("").to_string();
                                    std::thread::spawn(move || {
                                        message_box(&title, &text, MB_OK | MB_ICONWARNING);
                                    });
                                }
                                "theme" => {
                                    if let Some(window) = handle.get_webview_window("main") {
                                        let theme = match v["value"].as_str() {
                                            Some("light") => Some(tauri::Theme::Light),
                                            Some("dark") => Some(tauri::Theme::Dark),
                                            _ => None,
                                        };
                                        let _ = window.set_theme(theme);
                                        if let Ok(mut slot) = handle.state::<MainWindow>().theme.lock() {
                                            *slot = theme;
                                        }
                                    }
                                }
                                "exit" | "quit" => {
                                    hide_main_window(&handle);
                                    stop_backend(&handle.state::<Backend>());
                                    handle.exit(0);
                                }
                                _ => {}
                            }
                        }
                        continue;
                    }
                    match trimmed {
                        "popup" | "focus" => show_main_window(&handle),
                        "hide" | "hide_easyag" => hide_main_window(&handle),
                        "quit" | "exit" => {
                            hide_main_window(&handle);
                            stop_backend(&handle.state::<Backend>());
                            handle.exit(0);
                        }
                        _ => {}
                    }
                }
            });
        }
        *slot = Some(child);
    }
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if backend.closing.load(Ordering::SeqCst) {
            return Err("Window closed".into());
        }
        if let Ok(contents) = fs::read_to_string(&ready) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&contents) {
                let port = value["port"]
                    .as_u64()
                    .filter(|p| *p > 0 && *p <= 65535)
                    .ok_or("Invalid backend port")? as u16;
                fs::remove_file(&ready)?;
                return Ok(port);
            }
        }
        {
            let mut slot = backend.child.lock().map_err(|_| "Backend lock poisoned")?;
            if let Some(child) = slot.as_mut() {
                if let Some(status) = child.try_wait()? {
                    return Err(format!(
                        "Backend exited ({status}); see {}",
                        data.join("backend-stderr.log").display()
                    )
                    .into());
                }
            }
        }
        if Instant::now() >= deadline {
            return Err("Backend readiness timed out; see backend-stderr.log".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn main() {
    disable_ime();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }))
        .manage(Backend {
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            closing: AtomicBool::new(false),
            port: Mutex::new(None),
        })
        .manage(MainWindow::default())
        .manage(TrayState::default())
        .setup(|app| {
            let _ = setup_tray(app);
            if let Some(window) = app.get_webview_window("main") {
                if let Some(saved) = load_saved_geometry(app.handle()) {
                    if let Ok(mut slot) = app.state::<MainWindow>().geometry.lock() {
                        *slot = Some(saved);
                    }
                    apply_geometry_to_window(&window, saved);
                } else {
                    fit_default_window_to_screen(&window);
                }
            }
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("EasyAntigravity (macOS)");
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || match start_backend(&handle) {
                Ok(port) => {
                    if let Ok(mut slot) = handle.state::<Backend>().port.lock() {
                        *slot = Some(port);
                    }
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.navigate(format!("http://127.0.0.1:{port}").parse().unwrap());
                    }
                }
                Err(error) => {
                    stop_backend(&handle.state::<Backend>());
                    if let Some(window) = handle.get_webview_window("main") {
                        let message = format!("EasyAG 启动失败：{error}");
                        let _ = window.eval(&format!(
                            "document.body.textContent = {}",
                            serde_json::to_string(&message).unwrap()
                        ));
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    let app = window.app_handle();
                    if window.is_minimized().unwrap_or(false) {
                        if window.is_visible().unwrap_or(false) && !app.state::<MainWindow>().closing.load(Ordering::SeqCst) {
                            hide_main_window(app);
                        }
                    } else {
                        record_window_geometry(app, window);
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    hide_main_window(window.app_handle());
                }
                WindowEvent::Destroyed => {
                    let app = window.app_handle();
                    let state = app.state::<MainWindow>();
                    state.closing.store(false, Ordering::SeqCst);
                    trim_working_set();
                    if state.reopen.swap(false, Ordering::SeqCst) {
                        rebuild_main_window(app);
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("Failed to build EasyAG")
        .run(|app, event| match event {
            // Losing the last window only means it was reclaimed; explicit exits carry a code.
            RunEvent::ExitRequested { api, code: None, .. } => {
                if !app.state::<Backend>().closing.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                persist_current_geometry(app);
                stop_backend(&app.state::<Backend>());
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                show_main_window(app);
            }
            _ => {}
        });
}
