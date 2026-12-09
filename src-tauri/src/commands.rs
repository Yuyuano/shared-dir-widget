//! Tauri command surface. All engine access goes through `AppState`.

use shared_dir_widget::config::{load_config, save_config, ScanConfig};
use shared_dir_widget::engine::{Engine, EngineHandle, EventSink};
use shared_dir_widget::model::{
    BrowseEntryDto, BrowseListing, ChangeDto, ScanEvent, ScanState, ScanStatus, SearchHitDto,
};
use shared_dir_widget::pathutil::{is_within, normalize_root};
use shared_dir_widget::winfs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, State};

pub struct AppState {
    pub engine: Mutex<Option<EngineHandle>>,
    pub config: RwLock<ScanConfig>,
    pub config_path: RwLock<Option<PathBuf>>,
    pub app: RwLock<Option<AppHandle>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            engine: Mutex::new(None),
            config: RwLock::new(ScanConfig::default()),
            config_path: RwLock::new(None),
            app: RwLock::new(None),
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

        let config = match load_config(&path) {
            Ok(config) => config,
            Err(error) => {
                // Preserve the broken file for diagnosis and continue with defaults.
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

    fn app_handle(&self) -> Result<AppHandle, String> {
        self.app
            .read()
            .map_err(|_| "app handle lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "state is not initialized".to_string())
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

    // Stop any previous engine before replacing it. Do not hold the mutex across
    // the await: `EngineHandle::stop` joins the runtime task.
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
    let engine = Engine::start(config.clone(), sink).await?;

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
        .unwrap_or_else(|| ScanStatus {
            state: Some(ScanState::Idle),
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
        // Roots are immutable for a running engine; the UI restarts it after
        // changing them. Other fields are applied where possible.
        engine.update_config(config)?;
    }
    Ok(())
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
    // Resolve symlinks/junctions when the target exists and re-check the real
    // location, so a link inside a share cannot escape the monitored roots.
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
    let target = validate_allowed_path(&path, &roots)?;
    let target_for_task = target.clone();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        if !winfs::attributes(&target_for_task)
            .map(|attributes| attributes.is_dir)
            .unwrap_or(false)
        {
            return Err(format!("{} 不是可浏览的目录", target_for_task.display()));
        }
        winfs::read_dir_entries(&target_for_task)
            .map(|entries| {
                entries
                    .into_iter()
                    .map(|(entry, _)| entry)
                    .collect::<Vec<_>>()
            })
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;

    let mut entries = entries;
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

    Ok(BrowseListing {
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
}

#[tauri::command]
pub fn open_path(state: State<'_, AppState>, path: String, action: String) -> Result<(), String> {
    let roots = configured_roots(&state)?;
    let target = validate_allowed_path(&path, &roots)?;
    if !target.exists() {
        return Err("文件或目录已不存在".to_string());
    }

    match action.as_str() {
        "reveal" => {
            let mut command = std::process::Command::new("explorer.exe");
            if target.is_dir() {
                command.arg(&target);
            } else {
                command.arg(format!("/select,{}", target.display()));
            }
            command
                .spawn()
                .map(|_| ())
                .map_err(|error| format!("无法打开资源管理器：{error}"))
        }
        "open" | "run" => shell_open(&target),
        _ => Err(format!("未知的打开方式：{action}")),
    }
}

#[cfg(windows)]
fn shell_open(path: &Path) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HINSTANCE;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    // ShellExecuteW resolves file associations and also starts executables,
    // which is the requested "run directly" behavior.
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
