use crate::backend::app::AppState;
use std::{
    fs,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{
    Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

const RECLAIM_AFTER: Duration = Duration::from_secs(30);
const MIN_LOGICAL_WIDTH: f64 = 680.0;
const MIN_LOGICAL_HEIGHT: f64 = 540.0;
const ACCOUNT_PREFIX: &str = "acct:";

#[derive(Clone, serde::Deserialize)]
struct TrayAccount {
    id: String,
    label: String,
    active: bool,
}

#[derive(Default)]
struct TrayState {
    accounts: Mutex<Vec<TrayAccount>>,
    confirming: AtomicBool,
}

#[derive(Default)]
struct MainWindowState {
    generation: AtomicU64,
    closing: AtomicBool,
    reopen: AtomicBool,
    building: AtomicBool,
    geometry: Mutex<Option<Geometry>>,
    theme: Mutex<Option<tauri::Theme>>,
}

#[derive(Default)]
struct ShellState {
    closing: AtomicBool,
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

const MB_OK: u32 = 0x0;
const MB_YESNO: u32 = 0x4;
const MB_ICONWARNING: u32 = 0x30;
const MB_ICONQUESTION: u32 = 0x20;
const MB_DEFBUTTON2: u32 = 0x100;
const MB_SETFOREGROUND: u32 = 0x10000;
const MB_TOPMOST: u32 = 0x40000;
const IDYES: i32 = 6;

#[cfg(windows)]
fn message_box(title: &str, text: &str, flags: u32) -> i32 {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            kind: u32,
        ) -> i32;
    }
    let wide = |value: &str| {
        value
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let (text, title) = (wide(text), wide(title));
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            flags | MB_SETFOREGROUND | MB_TOPMOST,
        )
    }
}

#[cfg(not(windows))]
fn message_box(_title: &str, _text: &str, _flags: u32) -> i32 {
    0
}

#[cfg(windows)]
fn disable_ime() {
    #[link(name = "imm32")]
    extern "system" {
        fn ImmDisableIME(thread_id: u32) -> i32;
    }
    unsafe { ImmDisableIME(u32::MAX) };
}

#[cfg(not(windows))]
fn disable_ime() {}

#[cfg(windows)]
fn trim_working_set() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut std::ffi::c_void;
        fn SetProcessWorkingSetSize(
            process: *mut std::ffi::c_void,
            min_size: usize,
            max_size: usize,
        ) -> i32;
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
        let value = path.as_ref().to_string_lossy();
        if let Some(stripped) = value.strip_prefix(r"\\?\UNC\") {
            return std::path::PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = value.strip_prefix(r"\\?\") {
            return std::path::PathBuf::from(stripped);
        }
    }
    path.as_ref().to_path_buf()
}

fn window_state_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let mut dir = normalize_path(
        std::env::var_os("EASYAG_DATA_DIR")
            .map(std::path::PathBuf::from)
            .or_else(|| app.path().app_local_data_dir().ok())?,
    );
    if cfg!(debug_assertions) && std::env::var_os("EASYAG_DATA_DIR").is_none() {
        dir = dir.join("rust-preview");
    }
    Some(dir.join("window-state.json"))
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
    let Some(path) = window_state_path(app) else {
        return;
    };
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
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return;
    };
    if size.width < 400 || size.height < 300 {
        return;
    }
    if let Ok(mut slot) = app.state::<MainWindowState>().geometry.lock() {
        let previous = *slot;
        *slot = Some(match (maximized, previous) {
            (true, Some(old)) => Geometry { maximized, ..old },
            _ => Geometry {
                position,
                size,
                maximized,
            },
        });
    }
}

fn persist_current_geometry(app: &tauri::AppHandle) {
    if let Some(geometry) = app
        .state::<MainWindowState>()
        .geometry
        .lock()
        .ok()
        .and_then(|value| *value)
    {
        save_geometry(app, geometry);
    }
}

fn fit_origin(saved: i32, start: i32, available: u32, extent: u32) -> i32 {
    let room = available.saturating_sub(extent).min(i32::MAX as u32) as i32;
    saved.clamp(start, start.saturating_add(room))
}

#[test]
fn restore_keeps_windows_inside_the_work_area() {
    assert_eq!(fit_origin(468, 0, 2880, 2104), 468);
    assert_eq!(fit_origin(110, 0, 1704, 1704), 0);
    assert_eq!(fit_origin(-95, -1920, 1920, 1040), -1040);
    assert_eq!(fit_origin(-32000, 40, 800, 900), 40);
}

fn apply_geometry_to_window(window: &tauri::WebviewWindow, geometry: Geometry) {
    let monitors = window.available_monitors().unwrap_or_default();
    let matched = monitors.iter().find(|monitor| {
        let (origin, size) = (monitor.position(), monitor.size());
        let x = geometry.position.x.saturating_add(40);
        let y = geometry.position.y.saturating_add(10);
        x >= origin.x
            && y >= origin.y
            && x < origin.x + size.width as i32
            && y < origin.y + size.height as i32
    });
    let target = matched
        .cloned()
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let mut size = geometry.size;
    let mut position = geometry.position;
    if let Some(monitor) = target.as_ref() {
        let scale = monitor.scale_factor().max(1.0);
        let origin = monitor.work_area().position;
        let work = monitor.work_area().size;
        let min_w = (MIN_LOGICAL_WIDTH * scale).round() as u32;
        let min_h = (MIN_LOGICAL_HEIGHT * scale).round() as u32;
        let frame_w = (24.0 * scale).round() as u32;
        let frame_h = (36.0 * scale).round() as u32;
        let max_w = work.width.saturating_sub(frame_w).max(min_w);
        let max_h = work.height.saturating_sub(frame_h).max(min_h);
        size = PhysicalSize::new(
            size.width.clamp(min_w, max_w),
            size.height.clamp(min_h, max_h),
        );
        // A visible title bar does not guarantee the bottom controls fit.
        position.x = fit_origin(position.x, origin.x, work.width, size.width + frame_w);
        position.y = fit_origin(position.y, origin.y, work.height, size.height + frame_h);
    }
    let _ = window.set_size(size);
    if matched.is_some() {
        let _ = window.set_position(position);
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
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = monitor.scale_factor().max(1.0);
    let work = monitor.work_area().size;
    let max_w = work.width.saturating_sub((24.0 * scale).round() as u32);
    let max_h = work.height.saturating_sub((44.0 * scale).round() as u32);
    if size.width > max_w || size.height > max_h {
        let clamped = PhysicalSize::new(
            size.width.min(max_w).max(600),
            size.height.min(max_h).max(480),
        );
        let _ = window.set_size(clamped);
        let _ = window.center();
    }
}

// The launcher subscribes to a DOM CustomEvent, not a Tauri event. WebView2
// can still report document.hidden == false after a native tray hide.
fn notify_page(window: &tauri::WebviewWindow, hidden: bool) {
    let _ = window.eval(format!(
        "window.dispatchEvent(new CustomEvent('easyag-window', {{ detail: {{ hidden: {hidden} }} }}))"
    ));
}

pub fn show_main_window(app: &tauri::AppHandle) {
    let state = app.state::<MainWindowState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if state.closing.load(Ordering::SeqCst) {
        state.reopen.store(true, Ordering::SeqCst);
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

fn rebuild_main_window(app: &tauri::AppHandle) {
    let state = app.state::<MainWindowState>();
    if state.building.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        for attempt in 0..20 {
            match build_main_window(&app) {
                Ok(()) => break,
                Err(error) if attempt == 19 => eprintln!("Failed to rebuild main window: {error}"),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        app.state::<MainWindowState>()
            .building
            .store(false, Ordering::SeqCst);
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
    config.url = WebviewUrl::App(Default::default());
    config.visible = false;
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    let geometry = app
        .state::<MainWindowState>()
        .geometry
        .lock()
        .ok()
        .and_then(|value| *value)
        .or_else(|| load_saved_geometry(app));
    if let Some(geometry) = geometry {
        apply_geometry_to_window(&window, geometry);
    } else {
        fit_default_window_to_screen(&window);
    }
    if let Some(theme) = app
        .state::<MainWindowState>()
        .theme
        .lock()
        .ok()
        .and_then(|theme| *theme)
    {
        let _ = window.set_theme(Some(theme));
    }
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

fn schedule_reclaim(app: &tauri::AppHandle) {
    let generation = app
        .state::<MainWindowState>()
        .generation
        .fetch_add(1, Ordering::SeqCst)
        + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(RECLAIM_AFTER);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || reclaim_main_window(&handle, generation));
    });
}

fn reclaim_main_window(app: &tauri::AppHandle, generation: u64) {
    let state = app.state::<MainWindowState>();
    if state.generation.load(Ordering::SeqCst) != generation
        || app.state::<ShellState>().closing.load(Ordering::SeqCst)
    {
        return;
    }
    if app.tray_by_id("easyag-tray").is_none() {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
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

pub fn hide_main_window(app: &tauri::AppHandle) {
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

pub fn set_window_theme(app: &tauri::AppHandle, theme: &str) {
    let theme = match theme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_theme(theme);
    }
    if let Ok(mut slot) = app.state::<MainWindowState>().theme.lock() {
        *slot = theme;
    }
}

fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let web = MenuItem::with_id(app, "web", "打开控制台", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出应用", true, Some("Ctrl+Q"))?;
    let state = app.state::<AppState>();
    let summary = state.account_summary();
    let accounts: Vec<TrayAccount> = summary
        .get("accounts")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(TrayAccount {
                        id: row.get("id")?.as_str()?.to_string(),
                        label: row
                            .get("alias")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .or_else(|| row.get("email").and_then(Value::as_str))?
                            .to_string(),
                        active: row.get("active").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if let Ok(mut slot) = app.state::<TrayState>().accounts.lock() {
        *slot = accounts.clone();
    }
    let checks = accounts
        .iter()
        .map(|account| {
            let label = account.label.replace('&', "&&");
            CheckMenuItem::with_id(
                app,
                format!("{ACCOUNT_PREFIX}{}", account.id),
                label,
                !account.active,
                account.active,
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let empty = MenuItem::with_id(app, "acct-none", "还没有保存的账号", false, None::<&str>)?;
    let entries: Vec<&dyn IsMenuItem<tauri::Wry>> = if checks.is_empty() {
        vec![&empty]
    } else {
        checks
            .iter()
            .map(|item| item as &dyn IsMenuItem<tauri::Wry>)
            .collect()
    };
    let switcher = Submenu::with_id_and_items(app, "accounts", "切换账号", true, &entries)?;
    Menu::with_items(
        app,
        &[
            &show,
            &switcher,
            &web,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )
}

pub fn refresh_tray_menu(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let (Ok(menu), Some(tray)) = (build_tray_menu(&handle), handle.tray_by_id("easyag-tray"))
        {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

fn confirm_account_switch(app: &tauri::AppHandle, id: &str) {
    let state = app.state::<TrayState>();
    let account = state
        .accounts
        .lock()
        .ok()
        .and_then(|list| list.iter().find(|item| item.id == id).cloned());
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
    let id = id.to_string();
    std::thread::spawn(move || {
        let text = format!(
            "切换到 {}？\n\nAntigravity 会先关闭，再用这个账号重新启动，对话记录会保留。",
            account.label
        );
        let answer = message_box(
            "切换账号",
            &text,
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2,
        );
        app.state::<TrayState>()
            .confirming
            .store(false, Ordering::SeqCst);
        if answer == IDYES {
            let result =
                tauri::async_runtime::block_on(app.state::<AppState>().switch_account(&id));
            if let Err(error) = result {
                std::thread::spawn(move || {
                    message_box("切换账号失败", &error, MB_OK | MB_ICONWARNING);
                });
            }
        }
        refresh_tray_menu(&app);
    });
}

fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let mut builder = TrayIconBuilder::with_id("easyag-tray")
        .tooltip("EasyAG v5 (Rust)")
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            id if id.starts_with(ACCOUNT_PREFIX) => {
                confirm_account_switch(app, &id[ACCOUNT_PREFIX.len()..])
            }
            "web" => show_main_window(app),
            "quit" => {
                hide_main_window(app);
                app.state::<ShellState>()
                    .closing
                    .store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick { .. } = event {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(menu) = build_tray_menu(app).ok() {
        builder = builder.menu(&menu);
    }
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

pub fn run() {
    disable_ime();
    let builder = tauri::Builder::default();
    let builder = if std::env::var("EASYAG_TEST_MODE").as_deref() == Ok("1") {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app)
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(ShellState::default())
        .manage(MainWindowState::default())
        .manage(TrayState::default())
        .invoke_handler(tauri::generate_handler![
            crate::backend::commands::status,
            crate::backend::commands::logs,
            crate::backend::commands::configure,
            crate::backend::commands::browse_exe,
            crate::backend::commands::browse_account_file,
            crate::backend::commands::set_target_path,
            crate::backend::commands::launch,
            crate::backend::commands::clean_and_launch,
            crate::backend::commands::set_theme,
            crate::backend::commands::hide,
            crate::backend::commands::accounts,
            crate::backend::commands::capture_account,
            crate::backend::commands::set_account_meta,
            crate::backend::commands::switch_account,
            crate::backend::commands::remove_account,
            crate::backend::commands::import_account,
            crate::backend::commands::export_account,
            crate::backend::commands::refresh_quota,
            crate::backend::commands::configure_predictive,
            crate::backend::commands::test_predictive,
            crate::backend::commands::token_usage,
            crate::backend::commands::refresh_token_usage,
            crate::backend::commands::skill_usage,
            crate::backend::commands::refresh_skill_usage,
            crate::backend::commands::run_auto_archive,
            crate::backend::commands::list_archived_cleanup,
            crate::backend::commands::delete_archived_cleanup
        ])
        .setup(|app| {
            let mut data = normalize_path(
                std::env::var_os("EASYAG_DATA_DIR")
                    .map(std::path::PathBuf::from)
                    .unwrap_or(app.path().app_local_data_dir()?),
            );
            if cfg!(debug_assertions) && std::env::var_os("EASYAG_DATA_DIR").is_none() {
                // Debug/preview builds must never mutate the user's v4 profiles.
                data = data.join("rust-preview");
            }
            fs::create_dir_all(&data)?;
            app.manage(AppState::new(data, app.handle().clone())?);
            let _ = setup_tray(app.handle());
            if let Some(window) = app.get_webview_window("main") {
                if let Some(saved) = load_saved_geometry(app.handle()) {
                    if let Ok(mut slot) = app.state::<MainWindowState>().geometry.lock() {
                        *slot = Some(saved);
                    }
                    apply_geometry_to_window(&window, saved);
                } else {
                    fit_default_window_to_screen(&window);
                }
            }
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("EasyAG v5 (Rust)");
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = handle.state::<AppState>().attach_existing().await {
                    handle.state::<AppState>().log("SYSTEM", &error, "tag-warn");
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
                        if window.is_visible().unwrap_or(false)
                            && !app
                                .state::<MainWindowState>()
                                .closing
                                .load(Ordering::SeqCst)
                        {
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
                    let state = app.state::<MainWindowState>();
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
            RunEvent::ExitRequested {
                api, code: None, ..
            } => {
                if !app.state::<ShellState>().closing.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                persist_current_geometry(app);
                let _ = tauri::async_runtime::block_on(app.state::<AppState>().shutdown());
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main_window(app),
            _ => {}
        });
}

use serde_json::Value;
