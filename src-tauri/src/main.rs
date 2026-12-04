#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{
    fs, io::Write,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// Hidden this long, the window is destroyed so WebView2 gives its memory back.
const RECLAIM_AFTER: Duration = Duration::from_secs(180);

struct Backend {
    child: Mutex<Option<Child>>,
    closing: AtomicBool,
    port: Mutex<Option<u16>>,
}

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
    let geometry = state.geometry.lock().ok().and_then(|geometry| *geometry);
    if let Some(geometry) = geometry {
        let _ = window.set_size(geometry.size);
        // Ignore a remembered position on a monitor that is no longer connected.
        let on_screen = window.available_monitors().unwrap_or_default().iter().any(|monitor| {
            let (origin, size) = (monitor.position(), monitor.size());
            let (x, y) = (geometry.position.x + 40, geometry.position.y + 10);
            x >= origin.x && y >= origin.y && x < origin.x + size.width as i32 && y < origin.y + size.height as i32
        });
        if on_screen {
            let _ = window.set_position(geometry.position);
        }
        if geometry.maximized {
            let _ = window.maximize();
        }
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
    let maximized = window.is_maximized().unwrap_or(false);
    if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
        if let Ok(mut slot) = state.geometry.lock() {
            let previous = *slot;
            // A maximized size must not replace the normal size it restores to.
            *slot = Some(match (maximized, previous) {
                (true, Some(old)) => Geometry { maximized, ..old },
                _ => Geometry { position, size, maximized },
            });
        }
    }
    state.closing.store(true, Ordering::SeqCst);
    if window.destroy().is_err() {
        state.closing.store(false, Ordering::SeqCst);
    }
}

/// WebView2 keeps reporting the page as visible after the window is hidden,
/// so the page is told directly and can pause its status polling.
fn notify_page(window: &tauri::WebviewWindow, hidden: bool) {
    let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('easyag-window', {{ detail: {{ hidden: {hidden} }} }}))"));
}

fn hide_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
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

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let web = MenuItem::with_id(app, "web", "浏览器控制台", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出应用", true, Some("Ctrl+Q"))?;
    let menu = Menu::with_items(
        app,
        &[&show, &web, &PredefinedMenuItem::separator(app)?, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("easyag-tray")
        .tooltip("EasyAntigravity Lite")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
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
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }))
        .manage(Backend {
            child: Mutex::new(None),
            closing: AtomicBool::new(false),
            port: Mutex::new(None),
        })
        .manage(MainWindow::default())
        .setup(|app| {
            let _ = setup_tray(app);
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("EasyAntigravity Lite (macOS)");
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
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    hide_main_window(window.app_handle());
                }
                WindowEvent::Destroyed => {
                    let app = window.app_handle();
                    let state = app.state::<MainWindow>();
                    state.closing.store(false, Ordering::SeqCst);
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
                stop_backend(&app.state::<Backend>());
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                show_main_window(app);
            }
            _ => {}
        });
}
