//! Tauri 命令层：所有引擎访问都经过 `AppState`，所有 SMB 访问都不在 UI 线程。
//!
//! 约束（`docs/agent-guides/tauri-shell.md`）：
//! - 同步命令在主线程执行，因此任何可能访问共享的调用都必须放进
//!   `spawn_blocking`；
//! - 路径白名单校验（规范化、拒绝 `..`、canonicalize 后仍在根内）与真正的打开
//!   动作放在同一个阻塞任务里，缩小 TOCTOU 窗口；
//! - 错误一律是可读中文，前端不得把原始对象拼进 DOM。

use shared_dir_widget::config::{load_config, save_config, ScanConfig};
use shared_dir_widget::engine::{Engine, EngineHandle, EventSink};
use shared_dir_widget::history::{read_history, HISTORY_RESTORE_LIMIT};
use shared_dir_widget::model::{
    BrowseEntryDto, BrowseListing, ChangeDto, ScanEvent, ScanState, ScanStatus, SearchHitDto,
};
use shared_dir_widget::pathutil::{is_within, normalize_root};
use shared_dir_widget::winfs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, State};

/// 变更历史文件名（与 `config.json` 同目录）。
pub const HISTORY_FILE_NAME: &str = "changes.jsonl";

pub struct AppState {
    pub engine: Mutex<Option<EngineHandle>>,
    pub config: RwLock<ScanConfig>,
    pub config_path: RwLock<Option<PathBuf>>,
    pub history_path: RwLock<Option<PathBuf>>,
    pub app: RwLock<Option<AppHandle>>,
    /// 用户暂停状态；引擎重启后据此恢复暂停（暂停不写配置文件）。
    paused: RwLock<bool>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            engine: Mutex::new(None),
            config: RwLock::new(ScanConfig::default()),
            config_path: RwLock::new(None),
            history_path: RwLock::new(None),
            app: RwLock::new(None),
            paused: RwLock::new(false),
        }
    }

    pub fn initialize(&self, app: AppHandle) -> Result<(), String> {
        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|error| format!("cannot resolve app config dir: {error}"))?;
        std::fs::create_dir_all(&config_dir)
            .map_err(|error| format!("cannot create {}: {error}", config_dir.display()))?;
        let path = config_dir.join(shared_dir_widget::config::CONFIG_FILE_NAME);
        let history_path = config_dir.join(HISTORY_FILE_NAME);

        let config = match load_config(&path) {
            Ok(config) => config,
            Err(error) => {
                // 保留坏文件供诊断，然后用默认值继续启动。
                if path.exists() {
                    let backup =
                        path.with_extension(format!("json.bak.{}", chrono::Utc::now().timestamp()));
                    let _ = std::fs::copy(&path, &backup);
                }
                let default = ScanConfig::default();
                let _ = save_config(&path, &default);
                eprintln!("config load failed ({error}); using defaults");
                default
            }
        };

        *self
            .config
            .write()
            .map_err(|_| "config lock poisoned".to_string())? = config;
        *self
            .config_path
            .write()
            .map_err(|_| "config path lock poisoned".to_string())? = Some(path);
        *self
            .history_path
            .write()
            .map_err(|_| "history path lock poisoned".to_string())? = Some(history_path);
        *self
            .app
            .write()
            .map_err(|_| "app handle lock poisoned".to_string())? = Some(app);
        Ok(())
    }

    fn config_path(&self) -> Result<PathBuf, String> {
        self.config_path
            .read()
            .map_err(|_| "config path lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "state is not initialized".to_string())
    }

    fn history_path(&self) -> Option<PathBuf> {
        self.history_path.read().ok().and_then(|path| path.clone())
    }

    fn app_handle(&self) -> Result<AppHandle, String> {
        self.app
            .read()
            .map_err(|_| "app handle lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "state is not initialized".to_string())
    }

    pub fn is_paused(&self) -> bool {
        self.paused.read().map(|paused| *paused).unwrap_or(false)
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

struct TauriEventSink {
    app: AppHandle,
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: ScanEvent) {
        let _ = self.app.emit("scan://event", &event);
    }
}

#[tauri::command]
pub async fn start_scan(
    state: State<'_, AppState>,
    roots: Vec<String>,
    config: ScanConfig,
) -> Result<(), String> {
    let mut config = config;
    config.roots = roots.into_iter().map(PathBuf::from).collect();
    let config = config.for_start().map_err(|error| error.to_string())?;

    // 先停旧引擎。不要在 await 期间持锁：`EngineHandle::stop` 会 join 运行时任务。
    let previous = {
        let mut guard = state
            .engine
            .lock()
            .map_err(|_| "engine lock poisoned".to_string())?;
        guard.take()
    };
    if let Some(engine) = previous {
        engine.stop().await;
    }

    let sink = Arc::new(TauriEventSink {
        app: state.app_handle()?,
    });
    let engine = Engine::start_with_history(config.clone(), sink, state.history_path()).await?;
    // 重启后恢复暂停状态，避免“暂停中改配置”意外开始上报。
    if state.is_paused() {
        let _ = engine.set_paused(true);
    }

    {
        let mut guard = state
            .engine
            .lock()
            .map_err(|_| "engine lock poisoned".to_string())?;
        *guard = Some(engine);
    }
    if let Ok(mut guard) = state.config.write() {
        *guard = config;
    }
    Ok(())
}

#[tauri::command]
pub async fn stop_scan(state: State<'_, AppState>) -> Result<(), String> {
    let engine = {
        let mut guard = state
            .engine
            .lock()
            .map_err(|_| "engine lock poisoned".to_string())?;
        guard.take()
    };
    if let Some(engine) = engine {
        engine.stop().await;
    }
    Ok(())
}

#[tauri::command]
pub fn get_status(state: State<'_, AppState>) -> ScanStatus {
    state
        .engine
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|engine| engine.status()))
        .map(|mut status| {
            status.paused = state.is_paused();
            status
        })
        .unwrap_or_else(|| ScanStatus {
            state: Some(ScanState::Idle),
            paused: state.is_paused(),
            ..ScanStatus::default()
        })
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> ScanConfig {
    state
        .config
        .read()
        .map(|config| config.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_recent_changes(state: State<'_, AppState>, limit: usize) -> Vec<ChangeDto> {
    state
        .engine
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .map(|engine| engine.recent(limit.clamp(1, 1_000)))
        })
        .unwrap_or_default()
}

/// 读取持久化的历史变更（旧的在先）。引擎未启动时也能用。
#[tauri::command]
pub fn get_history(state: State<'_, AppState>, limit: usize) -> Result<Vec<ChangeDto>, String> {
    let Some(path) = state.history_path() else {
        return Ok(Vec::new());
    };
    let limit = limit.clamp(1, HISTORY_RESTORE_LIMIT);
    read_history(&path, limit).map_err(|error| format!("读取变更历史失败：{error}"))
}

#[tauri::command]
pub fn clear_history(state: State<'_, AppState>) -> Result<(), String> {
    let engine = state
        .engine
        .lock()
        .map_err(|_| "engine lock poisoned".to_string())?;
    match engine.as_ref() {
        Some(engine) => engine.clear_history(),
        None => {
            // 引擎没跑时直接删文件。
            if let Some(path) = state.history_path() {
                match std::fs::remove_file(&path) {
                    Ok(()) => Ok(()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(error) => Err(format!("清除变更历史失败：{error}")),
                }
            } else {
                Ok(())
            }
        }
    }
}

#[tauri::command]
pub fn set_paused(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    if let Ok(mut guard) = state.paused.write() {
        *guard = paused;
    }
    {
        let engine = state
            .engine
            .lock()
            .map_err(|_| "engine lock poisoned".to_string())?;
        if let Some(engine) = engine.as_ref() {
            engine.set_paused(paused)?;
        }
    }
    // 托盘菜单文案与状态保持同步（无论从 UI 还是托盘触发）。
    crate::set_pause_menu_label(paused);
    Ok(())
}

#[tauri::command]
pub async fn rescan_now(state: State<'_, AppState>, root: Option<String>) -> Result<(), String> {
    let guard = state
        .engine
        .lock()
        .map_err(|_| "engine lock poisoned".to_string())?;
    let engine = guard
        .as_ref()
        .ok_or_else(|| "scan is not running".to_string())?;
    engine.rescan(root)
}

#[tauri::command]
pub fn update_config(state: State<'_, AppState>, config: ScanConfig) -> Result<(), String> {
    let config = config.normalized().map_err(|error| error.to_string())?;
    let path = state.config_path()?;
    save_config(&path, &config).map_err(|error| error.to_string())?;
    if let Ok(mut guard) = state.config.write() {
        *guard = config.clone();
    }
    if let Some(engine) = state
        .engine
        .lock()
        .map_err(|_| "engine lock poisoned".to_string())?
        .as_ref()
    {
        // roots 对运行中的引擎不可变；UI 会在根目录变化后重启引擎。其余字段热更新。
        engine.update_config(config)?;
    }
    Ok(())
}

/// 导出的配置包：带格式版本，便于未来演进。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigBundle {
    pub format: String,
    pub version: u32,
    pub config: ScanConfig,
}

pub const CONFIG_BUNDLE_FORMAT: &str = "shareddir-widget-config";
pub const CONFIG_BUNDLE_VERSION: u32 = 1;

#[tauri::command]
pub fn export_config(state: State<'_, AppState>) -> Result<String, String> {
    let config = state
        .config
        .read()
        .map_err(|_| "config lock poisoned".to_string())?
        .clone();
    let bundle = ConfigBundle {
        format: CONFIG_BUNDLE_FORMAT.to_string(),
        version: CONFIG_BUNDLE_VERSION,
        config,
    };
    serde_json::to_string_pretty(&bundle).map_err(|error| format!("序列化配置失败：{error}"))
}

/// 导入配置：只解析并校验配置包，返回规范化后的配置（**不落盘、不改运行状态**）。
/// 前端把返回值放进设置草稿，用户点击“保存”时再统一走 `update_config` /
/// `stop_scan` → `start_scan`，避免导入后取消时磁盘与引擎状态分叉。
#[tauri::command]
pub fn import_config(payload: String) -> Result<ScanConfig, String> {
    let bundle: ConfigBundle =
        serde_json::from_str(&payload).map_err(|error| format!("配置内容无法解析：{error}"))?;
    if bundle.format != CONFIG_BUNDLE_FORMAT {
        return Err("这不是本应用的配置导出文件".to_string());
    }
    if bundle.version > CONFIG_BUNDLE_VERSION {
        return Err(format!(
            "配置版本 {} 高于当前支持的 {}，请升级应用",
            bundle.version, CONFIG_BUNDLE_VERSION
        ));
    }
    bundle
        .config
        .normalized()
        .map_err(|error| error.to_string())
}

/// 根目录可达性预检结果。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootProbe {
    pub root: String,
    pub ok: bool,
    pub is_dir: bool,
    pub detail: String,
}

/// 探测一批根目录是否可达。全部在阻塞线程池执行，绝不阻塞 UI 线程。
#[tauri::command]
pub async fn probe_roots(roots: Vec<String>) -> Vec<RootProbe> {
    let fallback_roots = roots.clone();
    tokio::task::spawn_blocking(move || {
        roots
            .into_iter()
            .map(|raw| {
                let normalized = match normalize_root(&raw) {
                    Ok(path) => path,
                    Err(error) => {
                        return RootProbe {
                            root: raw,
                            ok: false,
                            is_dir: false,
                            detail: error.to_string(),
                        }
                    }
                };
                match winfs::attributes(&normalized) {
                    Ok(attr) => RootProbe {
                        root: normalized.display().to_string(),
                        ok: true,
                        is_dir: attr.is_dir,
                        detail: if attr.is_dir {
                            "可访问".to_string()
                        } else {
                            "这不是目录".to_string()
                        },
                    },
                    Err(error) => RootProbe {
                        root: normalized.display().to_string(),
                        ok: false,
                        is_dir: false,
                        detail: format!("无法访问：{error}"),
                    },
                }
            })
            .collect()
    })
    .await
    .unwrap_or_else(|error| {
        // 阻塞任务异常退出时也要给出可读结果，不能静默返回空列表。
        fallback_roots
            .into_iter()
            .map(|root| RootProbe {
                root,
                ok: false,
                is_dir: false,
                detail: format!("探测任务失败：{error}"),
            })
            .collect()
    })
}

fn configured_roots(state: &AppState) -> Result<Vec<PathBuf>, String> {
    let roots = state
        .config
        .read()
        .map_err(|_| "config lock poisoned".to_string())?
        .roots
        .clone();
    if roots.is_empty() {
        return Err("尚未配置共享目录".to_string());
    }
    Ok(roots)
}

/// 校验并解析用户路径：必须绝对、无 `..`、位于已配置根内，且真实路径（解析
/// junction / symlink 后）仍在根内。
///
/// 该函数会访问文件系统（`canonicalize`），**只能在阻塞线程上调用**。
fn validate_allowed_path(raw: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let path = normalize_root(raw).map_err(|error| error.to_string())?;
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("路径不能包含 ..".to_string());
    }
    if !roots.iter().any(|root| is_within(&path, root)) {
        return Err("路径不在已配置的共享目录内".to_string());
    }
    if let Ok(canonical) = std::fs::canonicalize(&path) {
        let canonical =
            normalize_root(&canonical.to_string_lossy()).unwrap_or_else(|_| canonical.clone());
        if !roots.iter().any(|root| is_within(&canonical, root)) {
            return Err("路径的真实位置不在已配置的共享目录内".to_string());
        }
        return Ok(canonical);
    }
    Ok(path)
}

#[tauri::command]
pub async fn search_files(
    state: State<'_, AppState>,
    query: String,
    limit: usize,
) -> Result<Vec<SearchHitDto>, String> {
    let client = {
        let guard = state
            .engine
            .lock()
            .map_err(|_| "engine lock poisoned".to_string())?;
        guard
            .as_ref()
            .map(|engine| engine.search_client())
            .ok_or_else(|| "scan is not running".to_string())?
    };
    client.search(query, limit.clamp(1, 100)).await
}

#[tauri::command]
pub async fn browse_dir(state: State<'_, AppState>, path: String) -> Result<BrowseListing, String> {
    let roots = configured_roots(&state)?;
    // 校验（含 canonicalize）+ 枚举一起放进阻塞任务，避免在主线程访问 SMB。
    let listing = tauri::async_runtime::spawn_blocking(move || {
        let target = validate_allowed_path(&path, &roots)?;
        if !winfs::attributes(&target)
            .map(|attributes| attributes.is_dir)
            .unwrap_or(false)
        {
            return Err(format!("{} 不是可浏览的目录", target.display()));
        }
        let mut entries = winfs::read_dir_entries(&target)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|(entry, _)| entry)
            .collect::<Vec<_>>();
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        let truncated = entries.len() > 500;
        entries.truncate(500);
        let parent = if roots.iter().any(|root| root == &target) {
            None
        } else {
            target
                .parent()
                .filter(|parent| roots.iter().any(|root| is_within(parent, root)))
                .map(Path::to_path_buf)
        };
        Ok::<BrowseListing, String>(BrowseListing {
            path: target.display().to_string(),
            parent: parent.map(|parent| parent.display().to_string()),
            entries: entries
                .into_iter()
                .map(|entry| {
                    let mtime = entry.mtime_rfc3339();
                    BrowseEntryDto {
                        path: target.join(&entry.name).display().to_string(),
                        name: entry.name,
                        is_dir: entry.is_dir,
                        size: if entry.is_dir { None } else { Some(entry.size) },
                        mtime,
                    }
                })
                .collect(),
            truncated,
        })
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(listing)
}

/// 打开 / 运行 / 在资源管理器中显示。
///
/// 校验与打开在同一个阻塞任务里完成，且打开前再确认一次真实路径，缩小 TOCTOU 窗口。
#[tauri::command]
pub async fn open_path(
    state: State<'_, AppState>,
    path: String,
    action: String,
) -> Result<(), String> {
    if !matches!(action.as_str(), "open" | "run" | "reveal") {
        return Err(format!("未知的打开方式：{action}"));
    }
    let roots = configured_roots(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = validate_allowed_path(&path, &roots)?;
        // 打开前再解析一次真实路径，避免“校验后被替换成越界链接”。
        let target = std::fs::canonicalize(&target)
            .ok()
            .and_then(|canonical| normalize_root(&canonical.to_string_lossy()).ok())
            .filter(|canonical| roots.iter().any(|root| is_within(canonical, root)))
            .ok_or_else(|| "文件或目录已不存在，或其真实位置不在共享目录内".to_string())?;

        match action.as_str() {
            "reveal" => reveal_in_explorer(&target),
            "open" | "run" => shell_open(&target),
            _ => Err(format!("未知的打开方式：{action}")),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

fn reveal_in_explorer(target: &Path) -> Result<(), String> {
    let mut command = std::process::Command::new("explorer.exe");
    if target.is_dir() {
        command.arg(target);
    } else {
        // 用独立参数传 `/select,` 与路径，绝不做字符串拼接，避免参数注入。
        command.arg("/select,");
        command.arg(target);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("无法打开资源管理器：{error}"))
}

#[cfg(windows)]
fn shell_open(path: &Path) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HINSTANCE;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    // ShellExecuteW 会按文件关联打开，也会直接运行可执行文件。
    let wide: Vec<u16> = path
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let result: HINSTANCE = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        Err("系统无法用关联程序打开该文件".to_string())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn shell_open(_path: &Path) -> Result<(), String> {
    Err("仅支持 Windows".to_string())
}

/// 读取开机自启状态。
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn get_autostart(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch()
        .is_enabled()
        .map_err(|error| format!("读取开机自启状态失败：{error}"))
}

/// 设置开机自启。走 HKCU Run，无需管理员权限。
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|error| format!("设置开机自启失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots() -> Vec<PathBuf> {
        vec![PathBuf::from(r"\\server\share")]
    }

    #[test]
    fn validate_rejects_relative_and_parent_dir() {
        assert!(validate_allowed_path(r"relative\a.txt", &roots()).is_err());
        assert!(validate_allowed_path(r"\\server\share\..\..\etc\passwd", &roots()).is_err());
    }

    #[test]
    fn validate_rejects_paths_outside_roots() {
        assert!(validate_allowed_path(r"\\other\share\a.txt", &roots()).is_err());
        assert!(validate_allowed_path(r"C:\Windows\notepad.exe", &roots()).is_err());
    }

    #[test]
    fn validate_accepts_paths_inside_root() {
        let ok = validate_allowed_path(r"\\server\share\docs\a.txt", &roots());
        assert!(ok.is_ok(), "{ok:?}");
    }

    #[test]
    fn config_bundle_roundtrips() {
        let bundle = ConfigBundle {
            format: CONFIG_BUNDLE_FORMAT.to_string(),
            version: CONFIG_BUNDLE_VERSION,
            config: ScanConfig::default(),
        };
        let text = serde_json::to_string(&bundle).unwrap();
        let parsed: ConfigBundle = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.format, CONFIG_BUNDLE_FORMAT);
        assert_eq!(parsed.version, CONFIG_BUNDLE_VERSION);
    }
}
