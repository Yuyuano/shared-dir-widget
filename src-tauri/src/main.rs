#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use commands::AppState;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalSize, WebviewWindow, WindowEvent};

/// 模式持久化文件名，落在 `app_config_dir()` 下。
/// 用途只有一个：在窗口 `show()` 之前就知道该按哪个尺寸创建，避免冷启动先亮
/// 大窗再缩成便签的闪跳。前端仍以 localStorage 为准，两边在每次切换时同步写入。
const MODE_FILE: &str = "window-mode.json";

/// 模式切换动画时长（毫秒）。180–220ms 是"看得出在动、但不拖沓"的区间。
const RESIZE_ANIM_MS: u64 = 200;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum WindowMode {
    Note,
    Large,
}

impl WindowMode {
    fn parse(value: &str) -> Self {
        if value == "note" {
            WindowMode::Note
        } else {
            WindowMode::Large
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            WindowMode::Note => "note",
            WindowMode::Large => "large",
        }
    }

    /// 逻辑像素尺寸，必须与前端 `useWindowMode` / 文档里的规格一致。
    fn size(self) -> (f64, f64) {
        match self {
            WindowMode::Note => (340.0, 430.0),
            WindowMode::Large => (760.0, 560.0),
        }
    }

    fn min_size(self) -> (f64, f64) {
        match self {
            WindowMode::Note => (320.0, 360.0),
            WindowMode::Large => (640.0, 480.0),
        }
    }
}

/// 两种模式里最小的下限：动画/切换中途先放宽到这里，避免被上一模式的
/// `min_size` 夹住导致尺寸跳不到位。
fn global_min_size() -> (f64, f64) {
    (320.0, 360.0)
}

fn mode_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(MODE_FILE))
}

fn load_mode(app: &AppHandle) -> WindowMode {
    let Some(path) = mode_path(app) else {
        return WindowMode::Large;
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return WindowMode::Large;
    };
    let mode = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("mode")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "large".to_owned());
    WindowMode::parse(&mode)
}

fn save_mode(app: &AppHandle, mode: WindowMode) {
    let Some(path) = mode_path(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let payload = serde_json::json!({ "mode": mode.as_str() });
    let _ = std::fs::write(path, payload.to_string());
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

/// 让 DWM 负责外形：Win11 上无边框窗口只有在**没有窗口区域**时才会被系统圆角
/// 并裁剪（微软文档：使用 window region 的窗口永远无法被系统圆角）。因此这里
/// 不再用 `SetWindowRgn`，改为显式 opt-in 圆角偏好 + 去掉系统默认细边。
/// Win10 没有该属性，调用失败即静默保持直角，不影响启动。
#[cfg(windows)]
fn apply_round_corners(window: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(hwnd.0);
    unsafe {
        let preference = DWMWCP_ROUND;
        let preference_ptr = &preference as *const DWM_WINDOW_CORNER_PREFERENCE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            preference_ptr.cast(),
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );

        // 系统会给窗口描一条 1px 边框，它和圆角叠在一起就是"角落发亮"的来源。
        let border = DWMWA_COLOR_NONE;
        let border_ptr = &border as *const u32;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            border_ptr.cast(),
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// 系统亚克力背板。Win11 22H2+（build ≥ 22523）下 `window-vibrancy` 实际走
/// `DWMWA_SYSTEMBACKDROP_TYPE = DWMSBT_TRANSIENTWINDOW` 并**忽略 tint**；tint 只在
/// Win10 的 `SetWindowCompositionAttribute` 路径生效。所以窗口配色必须由 CSS
/// 负责，这里只负责把背板打开。
fn apply_acrylic(window: &WebviewWindow) {
    use tauri::window::{Color, Effect, EffectsBuilder};
    use tauri::Theme;

    let dark = window
        .theme()
        .map(|theme| theme == Theme::Dark)
        .unwrap_or(false);
    let tint = if dark {
        Color(20, 20, 22, 150)
    } else {
        Color(245, 246, 248, 120)
    };
    let _ = window.set_effects(
        EffectsBuilder::new()
            .effect(Effect::Acrylic)
            .color(tint)
            .build(),
    );
}

fn logical_to_physical(window: &WebviewWindow, size: (f64, f64)) -> PhysicalSize<u32> {
    let scale = window.scale_factor().unwrap_or(1.0);
    PhysicalSize::new(
        (size.0 * scale).round().max(1.0) as u32,
        (size.1 * scale).round().max(1.0) as u32,
    )
}

/// 把目标尺寸的窗口夹回当前显示器工作区，避免便签在屏幕右下角展开时长出屏幕
/// 或压到任务栏下面。位置以窗口外框为准（`shadow: true` 时外框比客户区大一圈）。
#[cfg(windows)]
fn clamp_to_work_area(window: &WebviewWindow, target: PhysicalSize<u32>) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    let hwnd = HWND(hwnd.0);
    unsafe {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if monitor.is_invalid() {
            return;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            return;
        }
        // 外框比客户区多出的部分（阴影边距）。
        let (extra_x, extra_y) = window
            .outer_size()
            .ok()
            .zip(window.inner_size().ok())
            .map(|(outer, inner)| {
                (
                    outer.width.saturating_sub(inner.width) as i32,
                    outer.height.saturating_sub(inner.height) as i32,
                )
            })
            .unwrap_or((0, 0));

        let width = target.width as i32 + extra_x;
        let height = target.height as i32 + extra_y;
        let work = info.rcWork;

        let mut x = position.x;
        let mut y = position.y;
        if x + width > work.right {
            x = work.right - width;
        }
        if y + height > work.bottom {
            y = work.bottom - height;
        }
        if x < work.left {
            x = work.left;
        }
        if y < work.top {
            y = work.top;
        }
        if x != position.x || y != position.y {
            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
}

/// 动画令牌：每次切换自增，旧动画线程发现令牌变了就立刻退出，避免两次快速
/// 点击互相拉扯。
static RESIZE_TOKEN: AtomicU64 = AtomicU64::new(0);

fn apply_mode_size(window: &WebviewWindow, mode: WindowMode) {
    let (width, height) = mode.size();
    let (min_width, min_height) = mode.min_size();
    let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
    let _ = window.set_size(LogicalSize::new(width, height));
}

/// 切换 note / large 模式：先放宽 min_size 到全局下限，再按 200ms ease-out-cubic
/// 逐帧改窗口尺寸，结束后收紧到目标模式的 min_size。`animate = false` 时直接落位
/// （冷启动对齐、`prefers-reduced-motion`）。
#[tauri::command]
fn set_window_mode(app: AppHandle, window: WebviewWindow, mode: String, animate: bool) {
    let mode = WindowMode::parse(&mode);
    save_mode(&app, mode);

    let token = RESIZE_TOKEN.fetch_add(1, Ordering::SeqCst) + 1;
    let target = logical_to_physical(&window, mode.size());
    let (min_width, min_height) = mode.min_size();
    let (global_width, global_height) = global_min_size();
    let _ = window.set_min_size(Some(LogicalSize::new(global_width, global_height)));

    #[cfg(windows)]
    clamp_to_work_area(&window, target);

    if !animate {
        let _ = window.set_size(target);
        let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
        return;
    }

    let Ok(start) = window.inner_size() else {
        let _ = window.set_size(target);
        let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
        return;
    };

    let from = (start.width as f32, start.height as f32);
    let to = (target.width as f32, target.height as f32);
    if (from.0 - to.0).abs() < 1.0 && (from.1 - to.1).abs() < 1.0 {
        let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
        return;
    }

    let window = window.clone();
    std::thread::spawn(move || {
        let begin = std::time::Instant::now();
        let duration = std::time::Duration::from_millis(RESIZE_ANIM_MS);
        loop {
            if RESIZE_TOKEN.load(Ordering::SeqCst) != token {
                return;
            }
            let elapsed = begin.elapsed().as_secs_f32();
            let progress = (elapsed / duration.as_secs_f32()).min(1.0);
            let eased = 1.0 - (1.0 - progress).powi(3);
            let width = (from.0 + (to.0 - from.0) * eased).round().max(1.0) as u32;
            let height = (from.1 + (to.1 - from.1) * eased).round().max(1.0) as u32;
            let _ = window.set_size(PhysicalSize::new(width, height));
            if progress >= 1.0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        // 落位后按目标模式收紧 min_size；期间若又有新切换，交给新动画收尾。
        if RESIZE_TOKEN.load(Ordering::SeqCst) == token {
            let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
        }
    });
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示便签", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let rescan = MenuItem::with_id(app, "rescan", "立即校验", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &rescan, &quit])?;

    let builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("文件动态 · 共享目录变化")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "hide" => hide_main_window(app),
            "rescan" => {
                let state = app.state::<AppState>();
                let guard = state.engine.lock();
                if let Ok(guard) = guard {
                    if let Some(engine) = guard.as_ref() {
                        let _ = engine.rescan(None);
                    }
                }
            }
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
                show_main_window(tray.app_handle());
            }
        });

    // The tray icon is reference-counted and registered as an app resource by
    // `build`, so the local value does not need to outlive setup.
    let _tray = match app.default_window_icon() {
        Some(icon) => builder.icon(icon.clone()).build(app)?,
        None => builder.build(app)?,
    };
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::new())
        .on_window_event(|window, event| {
            match event {
                // The widget lives in the tray. Closing (Alt+F4, custom close
                // button) hides it instead of destroying the process; only the
                // tray menu's "quit" exits.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // 系统主题变化时重设背板：Win10 的 tint 需要跟着明暗切换，
                // Win11 的系统背板也要求重新下发一次才能立刻生效。
                WindowEvent::ThemeChanged(_) => {
                    if let Some(main) = window.app_handle().get_webview_window("main") {
                        apply_acrylic(&main);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::start_scan,
            commands::stop_scan,
            commands::get_status,
            commands::get_config,
            commands::get_recent_changes,
            commands::rescan_now,
            commands::update_config,
            commands::search_files,
            commands::browse_dir,
            commands::open_path,
            set_window_mode,
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            state
                .initialize(app.handle().clone())
                .map_err(std::io::Error::other)?;
            setup_tray(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                // 冷启动：先按持久化的模式定尺寸、装好材质和圆角，最后才 show，
                // 避免"先亮大窗再缩成便签"的闪跳。
                let mode = load_mode(app.handle());
                apply_mode_size(&window, mode);
                let _ = window.center();
                apply_acrylic(&window);
                #[cfg(windows)]
                apply_round_corners(&window);
                let _ = window.show();
                let _ = window.set_focus();
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
