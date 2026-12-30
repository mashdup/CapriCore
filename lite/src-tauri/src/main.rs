#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

struct CoreProcess(Mutex<Option<Child>>);
struct PinState(AtomicBool);

fn port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn wait_for_port(port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if port_open(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(150));
    }
    false
}

fn lite_root() -> PathBuf {
    if let Ok(root) = std::env::var("CAPRI_LITE_ROOT") {
        return PathBuf::from(root);
    }
    // Development layout: <lite>/src-tauri -> <lite>.
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(parent) = manifest.parent() {
        if parent.join("src/index.mjs").exists() {
            return parent.to_path_buf();
        }
    }
    // Production fallback: alongside the executable.
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn start_core(port: u16, capture: Option<(String, String)>) -> Option<Child> {
    if port_open(port) {
        // A core is already running on this port; do not own it.
        return None;
    }
    let root = lite_root();
    let entry = root.join("src/index.mjs");
    if !entry.exists() {
        eprintln!("Capri Lite core not found at {}", entry.display());
        return None;
    }
    let node = std::env::var("CAPRI_LITE_NODE").unwrap_or_else(|_| "node".to_string());
    let mut command = Command::new(node);
    command
        .arg(&entry)
        .current_dir(&root)
        .env("CAPRI_LITE_PORT", port.to_string())
        .env("CAPRI_LITE_LIFELINE", "stdin")
        .env(
            "CAPRI_LITE_SHELL_BIN",
            std::env::current_exe().unwrap_or_default(),
        )
        .stdin(Stdio::piped());
    if let Some((url, token)) = capture {
        command
            .env("CAPRI_LITE_CAPTURE_URL", url)
            .env("CAPRI_LITE_CAPTURE_TOKEN", token);
    }
    let child = command
        .spawn()
        .map_err(|error| eprintln!("Failed to launch Node core: {error}"))
        .ok();
    if child.is_some() {
        wait_for_port(port, Duration::from_secs(20));
    }
    child
}

fn capture_screen_jpeg(max_width: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let screens = screenshots::Screen::all().map_err(|error| error.to_string())?;
    let screen = screens
        .iter()
        .find(|screen| screen.display_info.is_primary)
        .or_else(|| screens.first())
        .ok_or_else(|| "No screen found".to_string())?;
    let image = screen.capture().map_err(|error| error.to_string())?;
    let (width, height) = image.dimensions();
    let scale = (max_width as f32 / width.max(height) as f32).min(1.0);
    let (target_w, target_h) = (
        ((width as f32 * scale).round() as u32).max(1),
        ((height as f32 * scale).round() as u32).max(1),
    );
    let resized = if scale < 1.0 {
        image::imageops::resize(&image, target_w, target_h, image::imageops::FilterType::Triangle)
    } else {
        image
    };
    let mut buffer = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, 80);
    encoder
        .encode_image(&image::DynamicImage::ImageRgba8(resized))
        .map_err(|error| error.to_string())?;
    Ok((buffer, target_w, target_h))
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn collect_capri_window(
    hwnd: windows::Win32::Foundation::HWND,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::core::BOOL {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowTextLengthW, GetWindowTextW, IsWindowVisible,
    };
    let list = &mut *(lparam.0 as *mut Vec<windows::Win32::Foundation::HWND>);
    if !IsWindowVisible(hwnd).as_bool() {
        return windows::core::BOOL(1);
    }
    let length = GetWindowTextLengthW(hwnd);
    if !(1..=256).contains(&length) {
        return windows::core::BOOL(1);
    }
    let mut buffer = vec![0u16; (length + 1) as usize];
    let copied = GetWindowTextW(hwnd, &mut buffer);
    if copied <= 0 {
        return windows::core::BOOL(1);
    }
    let title = String::from_utf16_lossy(&buffer[..copied as usize]);
    if title == "Capri Lite" || title == "Capri" {
        list.push(hwnd);
    }
    windows::core::BOOL(1)
}

/// Hides Capri's own windows so screenshots show the owner's desktop, not her UI.
#[cfg(target_os = "windows")]
fn hide_capri_windows() -> Vec<windows::Win32::Foundation::HWND> {
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, ShowWindow, SW_HIDE};
    let mut handles: Vec<windows::Win32::Foundation::HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect_capri_window), LPARAM(&mut handles as *mut _ as isize));
        for hwnd in &handles {
            let _ = ShowWindow(*hwnd, SW_HIDE);
        }
    }
    handles
}

#[cfg(target_os = "windows")]
fn restore_capri_windows(handles: &[windows::Win32::Foundation::HWND]) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOW};
    unsafe {
        for hwnd in handles {
            let _ = ShowWindow(*hwnd, SW_SHOW);
        }
    }
}

/// Captures the screen while excluding Capri's own windows from the capture.
/// Prefers Windows capture affinity (no visible flash); falls back to hide/show.
fn capture_with_exclusion(app: &AppHandle) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
        };
        let mut handles = Vec::new();
        for label in ["main", "pet"] {
            if let Some(window) = app.get_webview_window(label) {
                if let Ok(hwnd) = window.hwnd() {
                    handles.push(hwnd);
                }
            }
        }
        let mut excluded = Vec::new();
        for hwnd in &handles {
            unsafe {
                if SetWindowDisplayAffinity(*hwnd, WDA_EXCLUDEFROMCAPTURE).is_ok() {
                    excluded.push(*hwnd);
                }
            }
        }
        let hidden = if excluded.is_empty() {
            hide_capri_windows()
        } else {
            Vec::new()
        };
        if !excluded.is_empty() || !hidden.is_empty() {
            thread::sleep(Duration::from_millis(120));
        }
        let result = capture_screen_jpeg(1280).map(|(bytes, _, _)| bytes);
        for hwnd in &excluded {
            unsafe {
                let _ = SetWindowDisplayAffinity(*hwnd, WDA_NONE);
            }
        }
        restore_capri_windows(&hidden);
        return result;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        capture_screen_jpeg(1280).map(|(bytes, _, _)| bytes)
    }
}

fn capture_token() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{:x}{:x}", std::process::id(), nanos)
}

fn handle_capture_connection(mut stream: TcpStream, app: &AppHandle, token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut buffer = [0u8; 4096];
    let read = stream.read(&mut buffer).unwrap_or(0);
    let request = String::from_utf8_lossy(&buffer[..read]);
    let authorized = request.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("x-capri-capture-token:")
            && line.split(':').nth(1).map(str::trim) == Some(token)
    });
    if !authorized {
        let _ = stream.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let _ = stream.flush();
        return;
    }
    match capture_with_exclusion(app) {
        Ok(bytes) => {
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&bytes);
        }
        Err(error) => {
            let body = error.as_bytes();
            let header = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(body);
        }
    }
    let _ = stream.flush();
}

fn start_capture_server(app: AppHandle) -> Option<(String, String)> {
    let listener = TcpListener::bind("127.0.0.1:0").ok()?;
    let port = listener.local_addr().ok()?.port();
    let token = capture_token();
    let server_token = token.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let app = app.clone();
            let token = server_token.clone();
            thread::spawn(move || handle_capture_connection(stream, &app, &token));
        }
    });
    Some((format!("http://127.0.0.1:{port}/capture"), token))
}

fn state_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("window-state.json"))
}

fn read_state(app: &AppHandle) -> serde_json::Value {
    state_file(app)
        .and_then(|file| fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn show_chat(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn toggle_pet(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("pet") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.show();
        }
    }
}

#[tauri::command]
fn open_chat(app: AppHandle) {
    show_chat(&app);
}

#[tauri::command]
fn start_drag(window: WebviewWindow) {
    let _ = window.start_dragging();
}

#[tauri::command]
fn set_pin(app: AppHandle, state: State<PinState>, enabled: bool) -> bool {
    state.0.store(enabled, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.set_always_on_top(enabled);
    }
    enabled
}

#[tauri::command]
fn toggle_pin(app: AppHandle, state: State<PinState>) -> bool {
    let next = !state.0.load(Ordering::Relaxed);
    set_pin(app, state, next)
}

#[tauri::command]
fn pin_state(state: State<PinState>) -> bool {
    state.0.load(Ordering::Relaxed)
}

#[tauri::command]
fn hide_pet(app: AppHandle) {
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.hide();
    }
}

/// Moves the character window around the current monitor for avatar movement requests
/// and optional initiative roaming.
#[tauri::command]
fn pet_move(app: AppHandle, direction: String, step: Option<i32>) -> Result<(), String> {
    let Some(window) = app.get_webview_window("pet") else {
        return Ok(());
    };
    let Ok(position) = window.outer_position() else {
        return Ok(());
    };
    let Ok(size) = window.outer_size() else {
        return Ok(());
    };
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let area = monitor.position();
    let screen = monitor.size();
    let min_x = area.x;
    let min_y = area.y;
    let max_x = (area.x + screen.width as i32 - size.width as i32).max(min_x);
    let margin_bottom = 56;
    let max_y = (area.y + screen.height as i32 - size.height as i32 - margin_bottom).max(min_y);
    let distance = step.unwrap_or(180).clamp(40, 900);
    let mut x = position.x;
    let mut y = position.y;
    match direction.as_str() {
        "left" => x -= distance,
        "right" => x += distance,
        "up" => y -= distance,
        "down" => y += distance,
        "center" => {
            x = area.x + (screen.width as i32 - size.width as i32) / 2;
            y = max_y;
        }
        _ => {}
    }
    x = x.clamp(min_x, max_x);
    y = y.clamp(min_y, max_y);
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn minimize_window(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn toggle_maximize(window: WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
fn hide_window(window: WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:"))
    {
        return Err("Unsupported URL scheme".into());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .arg("/C")
            .arg(format!("start \"\" \"{}\"", url.replace('"', "%22")))
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(index) = args.iter().position(|arg| arg == "--capture-screen") {
        let output = args
            .get(index + 1)
            .cloned()
            .unwrap_or_else(|| "screen.jpg".to_string());
        #[cfg(target_os = "windows")]
        let hidden = hide_capri_windows();
        #[cfg(target_os = "windows")]
        if !hidden.is_empty() {
            thread::sleep(Duration::from_millis(180));
        }
        let result = capture_screen_jpeg(1280);
        #[cfg(target_os = "windows")]
        restore_capri_windows(&hidden);
        match result {
            Ok((buffer, _, _)) => {
                if let Err(error) = fs::write(&output, &buffer) {
                    eprintln!("{error}");
                    std::process::exit(1);
                }
                std::process::exit(0);
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }

    let port: u16 = std::env::var("CAPRI_LITE_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(8765);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_chat(app);
        }))
        .invoke_handler(tauri::generate_handler![
            open_chat,
            start_drag,
            set_pin,
            toggle_pin,
            pin_state,
            hide_pet,
            pet_move,
            quit_app,
            minimize_window,
            toggle_maximize,
            hide_window,
            open_external
        ])
        .setup(move |app| {
            let capture = start_capture_server(app.handle().clone());
            let child = start_core(port, capture);
            app.manage(CoreProcess(Mutex::new(child)));

            let saved = read_state(app.handle());
            let pinned = saved
                .get("petAlwaysOnTop")
                .and_then(|value| value.as_bool())
                .unwrap_or(true);
            app.manage(PinState(AtomicBool::new(pinned)));

            let api_script = format!("window.__CAPRI_API = 'http://127.0.0.1:{port}';");

            // Main chat window.
            let main_window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Capri Lite")
                    .inner_size(920.0, 780.0)
                    .min_inner_size(560.0, 480.0)
                    .decorations(false)
                    .shadow(false)
                    .initialization_script(&api_script)
                    .build()?;

            // Closing the chat hides it to the tray instead of quitting.
            let main_for_close = main_window.clone();
            main_window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = main_for_close.hide();
                }
            });

            // Frameless, transparent, always-on-top desktop character.
            let pet_window = WebviewWindowBuilder::new(app, "pet", WebviewUrl::App("pet.html".into()))
                .title("Capri")
                .inner_size(230.0, 310.0)
                .min_inner_size(140.0, 190.0)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .no_redirection_bitmap(true)
                .always_on_top(pinned)
                .skip_taskbar(true)
                .resizable(false)
                .focused(false)
                .initialization_script(&api_script)
                .build()?;

            // Restore the saved pet geometry when it still lands on a monitor.
            if let Some(geometry) = saved.get("pet") {
                if let (Some(width), Some(height)) = (
                    geometry.get("width").and_then(|v| v.as_u64()),
                    geometry.get("height").and_then(|v| v.as_u64()),
                ) {
                    let _ = pet_window.set_size(PhysicalSize::new(width as u32, height as u32));
                }
                if let (Some(x), Some(y)) = (
                    geometry.get("x").and_then(|v| v.as_i64()),
                    geometry.get("y").and_then(|v| v.as_i64()),
                ) {
                    let x = x as i32;
                    let y = y as i32;
                    let on_screen = pet_window
                        .available_monitors()
                        .map(|monitors| {
                            monitors.iter().any(|monitor| {
                                let position = monitor.position();
                                let size = monitor.size();
                                x >= position.x - 60
                                    && y >= position.y - 60
                                    && x < position.x + size.width as i32
                                    && y < position.y + size.height as i32
                            })
                        })
                        .unwrap_or(false);
                    if on_screen {
                        let _ = pet_window.set_position(PhysicalPosition::new(x, y));
                    }
                }
            }

            // Persist the pet window position/size (debounced by change detection).
            let save_handle = app.handle().clone();
            thread::spawn(move || {
                let mut last = String::new();
                loop {
                    thread::sleep(Duration::from_millis(900));
                    let Some(window) = save_handle.get_webview_window("pet") else {
                        break;
                    };
                    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size())
                    else {
                        continue;
                    };
                    let pinned = save_handle
                        .try_state::<PinState>()
                        .map(|state| state.0.load(Ordering::Relaxed))
                        .unwrap_or(true);
                    let payload = serde_json::json!({
                        "pet": {
                            "x": position.x,
                            "y": position.y,
                            "width": size.width,
                            "height": size.height
                        },
                        "petAlwaysOnTop": pinned
                    });
                    let text = payload.to_string();
                    if text == last {
                        continue;
                    }
                    if let Some(file) = state_file(&save_handle) {
                        if let Some(parent) = file.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        if fs::write(&file, &text).is_ok() {
                            last = text;
                        }
                    }
                }
            });

            // Tray icon + menu.
            let open_item = MenuItem::with_id(app, "open", "Open chat", true, None::<&str>)?;
            let pet_item =
                MenuItem::with_id(app, "toggle_pet", "Show / hide character", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &pet_item, &quit_item])?;
            if let Some(icon) = app.default_window_icon().cloned() {
                TrayIconBuilder::new()
                    .icon(icon)
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id().as_ref() {
                        "open" => show_chat(app),
                        "toggle_pet" => toggle_pet(app),
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_chat(tray.app_handle());
                        }
                    })
                    .build(app)?;
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Capri Lite")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<CoreProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}
