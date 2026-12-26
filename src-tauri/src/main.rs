#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use commands::AppState;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent,
};

/// 模式持久化文件名，落在 `app_config_dir()` 下。
/// 用途只有一个：在窗口 `show()` 之前就知道该按哪个尺寸创建，避免冷启动先亮
/// 大窗再缩成便签的闪跳。前端仍以 localStorage 为准，两边在每次切换时同步写入。
const MODE_FILE: &str = "window-mode.json";
/// 窗口位置持久化文件名（外层窗口坐标，物理像素）。
const POSITION_FILE: &str = "window-position.json";

/// 托盘“暂停提醒 / 恢复提醒”菜单项句柄，供 UI 与托盘共用同一份文案。
static PAUSE_MENU_ITEM: Mutex<Option<MenuItem<tauri::Wry>>> = Mutex::new(None);

/// 同步托盘暂停菜单项文案（暂停中显示“恢复提醒”）。
pub(crate) fn set_pause_menu_label(paused: bool) {
    if let Ok(guard) = PAUSE_MENU_ITEM.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(if paused {
                "恢复提醒"
            } else {
                "暂停提醒"
            });
        }
    }
}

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

/// 记住的窗口位置（外层坐标，物理像素）。
#[derive(Clone, Copy, Debug)]
struct SavedPosition {
    x: i32,
    y: i32,
}

fn position_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(POSITION_FILE))
}

#[cfg(windows)]
fn point_on_monitor(x: i32, y: i32) -> bool {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL};
    // SAFETY: MonitorFromPoint 只查询显示器布局，不涉及任何所有权。
    let monitor = unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL) };
    !monitor.is_invalid()
}

#[cfg(not(windows))]
fn point_on_monitor(_x: i32, _y: i32) -> bool {
    true
}

fn load_position(app: &AppHandle) -> Option<SavedPosition> {
    let path = position_path(app)?;
    let text = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let x = value.get("x")?.as_i64()? as i32;
    let y = value.get("y")?.as_i64()? as i32;
    // 明显异常的位置直接丢弃，回落到居中。
    if x.abs() > 32_000 || y.abs() > 32_000 {
        return None;
    }
    // 显示器拔掉 / 布局变化后留下的坐标必须丢弃，否则窗口会开在屏幕外不可见。
    if !point_on_monitor(x.saturating_add(40), y.saturating_add(40)) {
        return None;
    }
    Some(SavedPosition { x, y })
}

fn save_position(app: &AppHandle, window: &WebviewWindow) {
    let Some(path) = position_path(app) else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let payload = serde_json::json!({ "x": position.x, "y": position.y });
    let _ = std::fs::write(path, payload.to_string());
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 隐藏期间前端 rAF 会暂停，可能留下未落位的过渡与临时清除的背板；
        // 重新显示前先落位并恢复系统背板，避免窗口停在中间尺寸或失去材质。
        finish_pending_transition(&window);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        save_position(app, &window);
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

/// 无缝缩放期间是否临时清除了系统亚克力背板。
static ACRYLIC_CLEARED: AtomicBool = AtomicBool::new(false);

/// 开关系统亚克力背板。自定义 / 预设背景在缩放过渡期间会临时关闭背板，
/// 让原生窗口比 WebView 先扩出的区域保持透明（露出桌面），而不是一条灰色亚克力带；
/// 过渡结束或直接落位时再恢复。
fn set_acrylic_enabled(window: &WebviewWindow, enabled: bool) {
    if enabled {
        if ACRYLIC_CLEARED.swap(false, Ordering::SeqCst) {
            apply_acrylic(window);
        }
    } else if !ACRYLIC_CLEARED.swap(true, Ordering::SeqCst) {
        let _ = window.set_effects(None::<tauri::utils::config::WindowEffectsConfig>);
    }
}

/// 若还有未完成的尺寸过渡，立即按目标状态落位并恢复背板（窗口隐藏 / 重新显示时兜底）。
fn finish_pending_transition(window: &WebviewWindow) {
    let pending = MODE_TRANSITION
        .lock()
        .ok()
        .and_then(|mut state| state.take());
    if let Some(transition) = pending {
        let _ = window.set_position(PhysicalPosition::new(
            transition.to_pos.0,
            transition.to_pos.1,
        ));
        let _ = window.set_size(PhysicalSize::new(
            transition.to_size.0,
            transition.to_size.1,
        ));
        let _ = window.set_min_size(Some(LogicalSize::new(
            transition.min_size.0,
            transition.min_size.1,
        )));
    }
    set_acrylic_enabled(window, true);
}

fn logical_to_physical(window: &WebviewWindow, size: (f64, f64)) -> PhysicalSize<u32> {
    let scale = window.scale_factor().unwrap_or(1.0);
    PhysicalSize::new(
        (size.0 * scale).round().max(1.0) as u32,
        (size.1 * scale).round().max(1.0) as u32,
    )
}

/// 计算窗口放大 / 缩小时应该落到的外层位置：把目标尺寸的窗口夹回当前显示器工作区，
/// 避免便签在屏幕右下角展开时长出屏幕或压到任务栏下面。返回 None 表示无法取得信息。
/// 位置以窗口外框为准（`shadow: true` 时外框比客户区大一圈）。
#[cfg(windows)]
fn clamped_outer_position(window: &WebviewWindow, target: PhysicalSize<u32>) -> Option<(i32, i32)> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };

    let hwnd = window.hwnd().ok()?;
    let position = window.outer_position().ok()?;
    let hwnd = HWND(hwnd.0);
    unsafe {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if monitor.is_invalid() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            return None;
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
        Some((x, y))
    }
}

#[cfg(not(windows))]
fn clamped_outer_position(
    _window: &WebviewWindow,
    _target: PhysicalSize<u32>,
) -> Option<(i32, i32)> {
    None
}

fn apply_mode_size(window: &WebviewWindow, mode: WindowMode) {
    let (width, height) = mode.size();
    let (min_width, min_height) = mode.min_size();
    let _ = window.set_min_size(Some(LogicalSize::new(min_width, min_height)));
    let _ = window.set_size(LogicalSize::new(width, height));
}

/// 过渡令牌：每次切换自增，旧的前端帧循环收到 token 不匹配就停止推进。
static RESIZE_TOKEN: AtomicU64 = AtomicU64::new(0);

/// 当前进行中的窗口尺寸 / 位置过渡。前端每次 requestAnimationFrame 调
/// `step_window_mode(token, progress)` 推进一帧，让原生窗口尺寸与 WebView 绘制
/// 保持同步，避免窗口先变大而画面仍停在旧尺寸、露出空白或灰底。
#[derive(Clone, Copy)]
struct ModeTransition {
    token: u64,
    from_size: (u32, u32),
    to_size: (u32, u32),
    from_pos: (i32, i32),
    to_pos: (i32, i32),
    animate_pos: bool,
    min_size: (f64, f64),
}

static MODE_TRANSITION: Mutex<Option<ModeTransition>> = Mutex::new(None);

fn lerp_u32(from: u32, to: u32, t: f64) -> u32 {
    if from == to {
        return from;
    }
    let value = from as f64 + (to as i64 - from as i64) as f64 * t;
    value.round().max(1.0) as u32
}

fn lerp_i32(from: i32, to: i32, t: f64) -> i32 {
    if from == to {
        return from;
    }
    (from as f64 + (to as i64 - from as i64) as f64 * t).round() as i32
}

fn apply_mode_immediately(
    window: &WebviewWindow,
    target: PhysicalSize<u32>,
    target_pos: Option<(i32, i32)>,
    min_size: (f64, f64),
) {
    if let Some((x, y)) = target_pos {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    let _ = window.set_size(target);
    let _ = window.set_min_size(Some(LogicalSize::new(min_size.0, min_size.1)));
    if let Ok(mut state) = MODE_TRANSITION.lock() {
        *state = None;
    }
    set_acrylic_enabled(window, true);
}

/// 切换 note / large 模式：立即保存模式并把 min_size 放宽到全局下限，返回过渡令牌
/// （0 表示已直接落位、无需逐帧推进）。`animate = true` 时只计算起止尺寸与夹回工作区
/// 后的目标位置，由前端在 WebView 完成首帧绘制后按帧调用 `step_window_mode` 推进。
/// `seamless = true`（渲染了自定义 / 预设背景时）会在过渡期间临时清除系统亚克力背板，
/// 让 WebView 尚未画到的窗口区域透明露出桌面，避免出现灰色空白带。
#[tauri::command]
fn set_window_mode(
    app: AppHandle,
    window: WebviewWindow,
    mode: String,
    animate: bool,
    seamless: bool,
) -> u64 {
    let mode = WindowMode::parse(&mode);
    save_mode(&app, mode);

    let token = RESIZE_TOKEN.fetch_add(1, Ordering::SeqCst) + 1;
    let target = logical_to_physical(&window, mode.size());
    let min_size = mode.min_size();
    let (global_width, global_height) = global_min_size();
    let _ = window.set_min_size(Some(LogicalSize::new(global_width, global_height)));

    let target_pos = clamped_outer_position(&window, target);

    if !animate {
        apply_mode_immediately(&window, target, target_pos, min_size);
        return 0;
    }

    let Ok(start) = window.inner_size() else {
        apply_mode_immediately(&window, target, target_pos, min_size);
        return 0;
    };
    let start_pos = window.outer_position().ok().map(|p| (p.x, p.y));
    let from_pos = start_pos.unwrap_or((0, 0));
    let to_pos = target_pos.or(start_pos).unwrap_or(from_pos);
    let animate_pos = start_pos.is_some() && target_pos.is_some() && from_pos != to_pos;

    if start.width == target.width && start.height == target.height && (!animate_pos) {
        apply_mode_immediately(&window, target, target_pos, min_size);
        return 0;
    }

    // 过渡开始前先把背板调整到本次需要的状态；若上次过渡残留了清除状态，
    // 非无缝切换也会在这里恢复。
    set_acrylic_enabled(&window, !seamless);

    let transition = ModeTransition {
        token,
        from_size: (start.width, start.height),
        to_size: (target.width, target.height),
        from_pos,
        to_pos,
        animate_pos,
        min_size,
    };
    match MODE_TRANSITION.lock() {
        Ok(mut state) => *state = Some(transition),
        Err(_) => {
            apply_mode_immediately(&window, target, target_pos, min_size);
            return 0;
        }
    }
    token
}

/// 推进一帧模式过渡（`progress` 为 0–1 的线性进度，ease-out-cubic 在 Rust 侧计算）。
/// 帧循环由前端 requestAnimationFrame 驱动：每次等上一帧绘制完成才发下一帧尺寸。
/// `progress >= 1` 时精确落位、收紧 min_size 并恢复系统背板。
#[tauri::command]
fn step_window_mode(window: WebviewWindow, token: u64, progress: f64) {
    let (transition, eased, done) = {
        let Ok(mut state) = MODE_TRANSITION.lock() else {
            return;
        };
        let Some(transition) = *state else {
            return;
        };
        if transition.token != token {
            return;
        }
        let clamped = if progress.is_finite() {
            progress.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let eased = 1.0 - (1.0 - clamped).powi(3);
        let done = clamped >= 1.0;
        if done {
            *state = None;
        }
        (transition, eased, done)
    };

    let width = if done {
        transition.to_size.0
    } else {
        lerp_u32(transition.from_size.0, transition.to_size.0, eased)
    };
    let height = if done {
        transition.to_size.1
    } else {
        lerp_u32(transition.from_size.1, transition.to_size.1, eased)
    };
    let _ = window.set_size(PhysicalSize::new(width, height));
    if transition.animate_pos {
        let x = if done {
            transition.to_pos.0
        } else {
            lerp_i32(transition.from_pos.0, transition.to_pos.0, eased)
        };
        let y = if done {
            transition.to_pos.1
        } else {
            lerp_i32(transition.from_pos.1, transition.to_pos.1, eased)
        };
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    if done {
        let _ = window.set_min_size(Some(LogicalSize::new(
            transition.min_size.0,
            transition.min_size.1,
        )));
        set_acrylic_enabled(&window, true);
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示便签", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let rescan = MenuItem::with_id(app, "rescan", "立即校验", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "暂停提醒", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &rescan, &pause, &quit])?;

    // 保存菜单项句柄：UI 的暂停按钮与托盘菜单共用同一份状态文案。
    if let Ok(mut guard) = PAUSE_MENU_ITEM.lock() {
        *guard = Some(pause.clone());
    }
    let builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("文件动态 · 共享目录变化")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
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
            "pause" => {
                let state = app.state::<AppState>();
                let next = !state.is_paused();
                // `set_paused` 内部会同步托盘菜单项文案。
                let _ = commands::set_paused(state, next);
            }
            "quit" => {
                // 退出前记住窗口位置，下次启动直接落位。
                if let Some(window) = app.get_webview_window("main") {
                    save_position(app, &window);
                }
                app.exit(0);
            }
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
    let builder = tauri::Builder::default();

    // 单实例：第二个进程直接退出，并把已有窗口带到前台（共享目录重复监控没有意义，
    // 还会产生两套托盘图标与两倍通知）。
    #[cfg(feature = "desktop")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        show_main_window(app);
    }));

    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            // 自启时带上 `--hidden`：静默进托盘，不弹窗打扰。
            Some(vec!["--hidden"]),
        ))
        .manage(AppState::new())
        .on_window_event(|window, event| {
            match event {
                // The widget lives in the tray. Closing (Alt+F4, custom close
                // button) hides it instead of destroying the process; only the
                // tray menu's "quit" exits.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if let Some(main) = window.app_handle().get_webview_window("main") {
                        save_position(window.app_handle(), &main);
                        finish_pending_transition(&main);
                        let _ = main.hide();
                    } else {
                        let _ = window.hide();
                    }
                }
                // 系统主题变化时重设背板：Win10 的 tint 需要跟着明暗切换，
                // Win11 的系统背板也要求重新下发一次才能立刻生效。
                // 无缝缩放期间背板被临时清除，此时不改写，待过渡结束统一恢复。
                WindowEvent::ThemeChanged(_) if !ACRYLIC_CLEARED.load(Ordering::SeqCst) => {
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
            commands::get_history,
            commands::clear_history,
            commands::set_paused,
            commands::probe_roots,
            commands::export_config,
            commands::import_config,
            commands::get_autostart,
            commands::set_autostart,
            set_window_mode,
            step_window_mode,
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            state
                .initialize(app.handle().clone())
                .map_err(std::io::Error::other)?;
            setup_tray(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                // 冷启动：先按持久化的模式定尺寸、装好材质和圆角，最后才 show，
                // 避免“先亮大窗再缩成便签”的闪跳。
                let mode = load_mode(app.handle());
                apply_mode_size(&window, mode);
                // 恢复上次位置；没有记录或明显越界时才居中。
                match load_position(app.handle()) {
                    Some(position) => {
                        let _ = window.set_position(PhysicalPosition::new(position.x, position.y));
                    }
                    None => {
                        let _ = window.center();
                    }
                }
                apply_acrylic(&window);
                #[cfg(windows)]
                apply_round_corners(&window);
                // `--hidden`（开机自启）时不显示窗口，直接驻留托盘。
                let hidden = std::env::args().any(|arg| arg == "--hidden");
                if hidden {
                    let _ = window.hide();
                } else {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
