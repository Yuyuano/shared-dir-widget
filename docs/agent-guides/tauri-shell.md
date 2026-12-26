# Tauri 壳、命令与配置（tauri-shell）

> 适用范围：`src-tauri/src/{main.rs,commands.rs,config.rs}`、`src-tauri/tauri.conf.json`、`src-tauri/capabilities/`。
> 关联：[架构基线](../architecture.md) · [前端 UI](frontend-ui.md) · [事件契约](emit-and-events.md)

## 1. 应用入口

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            start_scan, stop_scan, get_status, get_config,
            get_recent_changes, rescan_now, update_config,
        ])
        .setup(|app| {
            // 1. 解析 app_config_dir，加载/修复配置
            // 2. 注册诊断日志
            // 3. 不在此处自动开始扫描；由前端注册监听后调用 start_scan
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run tauri application");
}
```

- `main.rs` 只做装配：插件、状态、命令注册、窗口/托盘；业务逻辑放 `engine` 与各模块。
- 启动错误（配置损坏、目录不可写）要转成用户可读提示，不能只 `unwrap`。

## 2. 状态与引擎生命周期

```rust
pub struct AppState {
    pub engine: tokio::sync::Mutex<Option<EngineHandle>>, // 运行中的引擎
    pub config: std::sync::RwLock<ScanConfig>,            // 当前生效配置
    pub recent: std::sync::Mutex<VecDeque<ChangeDto>>,    // 最近变更，上限 1 000
    pub config_path: PathBuf,
    pub started_at: Instant,
}

pub struct EngineHandle {
    pub cancel: CancellationToken,
    pub tasks: Vec<JoinHandle<()>>,
    pub status_rx: watch::Receiver<ScanStatus>,
}
```

- `start_scan`：先停旧引擎（幂等）→ 校验参数 → 构建通道/状态 → 启动 builder、watcher、reconciler、scheduler、emitter → 立即返回 `Ok`，后续进度用事件表达。
- `stop_scan`：置取消令牌 → 等待 watcher 线程与扫描任务退出（超时 10 s 记日志）→ 清空队列 → 状态 `idle`。重复调用返回 `Ok`。
- 命令中不要长时间持锁；`engine` 锁只在取出/替换句柄时持有，等待任务退出放到锁外。
- 所有后台任务都挂到 `EngineHandle`，禁止“发射后不管”的 `tokio::spawn` 导致 stop 后仍发事件。

## 3. 命令契约

### start_scan

```rust
async fn start_scan(roots: Vec<String>, config: ScanConfig) -> Result<(), String>;
```

- 校验：`roots` 非空、去重、拒绝相互嵌套（`\\s\a` 与 `\\s\a\b` 只能保留一个）、拒绝盘符映射并提示改用 UNC。
- 路径规范化：去尾部分隔符、统一大小写比较用的 key、保留展示形式；无法访问不立即失败（交给离线流程），格式非法直接返回 `Err`。
- `config.roots` 与 `roots` 参数冲突时以 `roots` 为准，并在返回前写回内部配置（是否持久化由 `update_config` 决定，避免隐式落盘）。
- 成功只表示“已启动”，不表示“根都可达”；可达性通过 `status` 事件表达。

### stop_scan

- 幂等；停止后 `get_status().state == Idle`；不再产生变更事件。

### get_status

```rust
struct ScanStatus {
    state: ScanState,              // indexing | online | offline | idle
    roots: Vec<RootStatus>,
    total_entries: usize,
    pending_count: usize,
    last_full_scan_at: Option<String>,
    detail: Option<String>,
}
```

- 返回快照；聚合规则见 [调度与离线](scheduler-and-offline.md) §4。
- 错误信息脱敏到“根 + 错误码 + 简述”，不要把完整网络路径或凭据回传前端日志之外的地方。

### get_config

- 返回当前生效配置（含默认值补齐后的结果）；文件损坏时返回修复后的默认配置并在 `detail` 标记，不阻塞启动。
- 前端首次启动依赖它渲染设置面板。

### get_recent_changes

- `limit` 钳制到 `1..=1000`；按时间倒序；仅返回已确认变更（Pending 不返回）。
- 空引擎返回空数组，不报错。

### rescan_now

```rust
async fn rescan_now(root: Option<String>) -> Result<(), String>;
```

- `Some(root)` 必须匹配已配置根（规范化后比较），否则 `Err`；`None` 触发所有根。
- 只负责入队并返回；进度与结果通过 `status`/变更事件体现，不等待扫描完成。
- 引擎未运行时返回 `Err("scan is not running")`。

### update_config

- 先校验、再原子落盘、最后热更新；失败时内存配置与磁盘保持一致（要么都新，要么都旧）。
- 无需重启的字段：`poll_full_interval_secs`、`stability_checks`、`offline_backoff`、`batch_threshold`、`huge_batch_threshold`、`emit_window_ms`（阈值可即时生效）。
- 需要重启 watcher 的字段：`roots`、`max_entries_per_root`（影响建树）；命令返回成功后由前端执行 `stop_scan → start_scan`。
- 不允许通过该命令隐式替换运行中引擎；避免“设置保存了但行为没变”的错觉。

### search_files

```rust
async fn search_files(query: String, limit: usize) -> Result<Vec<SearchHitDto>, String>;
```

- 只查内存索引的路径/名称，不读文件内容；空白 query 返回空数组。
- `limit` 钳制到 `1..=100`；结果按“名称完全匹配 → 前缀 → 名称包含 → 路径包含”排序，再按路径长度与字典序。
- 通过 `EngineSearchClient` 发送一次性命令，**不跨 await 持引擎锁**；引擎未运行返回 `Err("scan is not running")`。

### browse_dir

```rust
async fn browse_dir(path: String) -> Result<BrowseListing, String>;
```

- 读取真实目录（非索引快照）；只允许 `path` 规范化后位于已配置根内、不含 `..`，解析 junction/symlink 后真实路径仍须在根内。
- 目录不存在、非目录或越界返回 `Err`；结果按目录优先、名称不区分大小写排序，超过 500 项截断并置 `truncated`。
- 阻塞 IO 走 `spawn_blocking`，不阻塞 Tauri 主线程。

### open_path

```rust
fn open_path(path: String, action: String) -> Result<(), String>;
```

- `action` 只接受 `open` / `run` / `reveal`；`open` 与 `run` 都通过 `ShellExecuteW("open")` 交给系统关联程序（`.exe` 即直接运行），`reveal` 调 `explorer.exe`（文件用 `/select,`，目录直接打开）。
- 校验与 `browse_dir` 相同；目标不存在返回 `Err`；前端不得自行拼 `cmd`/`explorer` 命令行或调用 shell 插件。

### 扩展命令（暂停 / 诊断 / 历史 / 配置）

| 命令 | 用途 | 备注 |
|---|---|---|
| `set_paused(paused)` | 暂停 / 恢复 | 暂停时不做增量补扫与定时校验；重启引擎后由 `AppState` 恢复 |
| `get_history(limit)` | 读取持久化历史 | 引擎未启动也可用，直接读 JSONL |
| `clear_history()` | 清空历史文件 | 引擎在跑时走引擎句柄，避免文件被写回 |
| `probe_roots(roots)` | 可达性预检 | `spawn_blocking`，绝不阻塞 UI；阻塞任务异常时逐根返回可读失败项 |
| `export_config()` / `import_config(payload)` | 配置分享 | 带 `format` + `version`，拒绝未知格式与更高版本；`import_config` 只解析校验，不落盘，由前端放入草稿并在保存时统一写入 |
| `get_autostart()` / `set_autostart(enabled)` | 开机自启 | HKCU Run，无需管理员 |

`open_path` / `browse_dir` 已改为 `async`：校验（含 `canonicalize`）与 IO 在同一个
`spawn_blocking` 任务里完成；`open_path` 在真正打开前会再解析一次真实路径并在
根内复核，缩小“校验后被替换成越界链接”的窗口。`explorer /select` 用独立参数传入，
不做字符串拼接，避免参数注入。

## 4. 配置

```rust
#[derive(Serialize, Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct ScanConfig {
    pub schema_version: u32,          // 1
    pub roots: Vec<PathBuf>,
    pub poll_full_interval_secs: u64, // 300
    pub stability_checks: u32,        // 2
    pub offline_backoff: Vec<u64>,    // [5,10,20,40,60]
    pub batch_threshold: usize,       // 200
    pub huge_batch_threshold: usize,  // 200_000
    pub emit_window_ms: u64,          // 500
    pub max_entries_per_root: usize,  // 500_000
    pub exclude_patterns: Vec<String>, // []
}
```

校验规则（前后端一致）：

| 字段 | 规则 |
|---|---|
| `roots` | 非空（允许空配置但启动时报错）、绝对路径、无嵌套、可规范化 |
| `poll_full_interval_secs` | `30..=86_400` |
| `stability_checks` | `1..=10` |
| `offline_backoff` | 非空、每项 `1..=3_600`、非递减；空/非法回退默认 |
| `batch_threshold` | `20..=100_000` |
| `huge_batch_threshold` | `>= batch_threshold` 且 `<= 5_000_000` |
| `emit_window_ms` | `100..=5_000` |
| `max_entries_per_root` | `1_000..=5_000_000` |
| `exclude_patterns` | 每条 ≤200 字符、最多 64 条、可编译的 glob；非法规则拒绝保存（`excludePatterns:` 前缀报错） |

持久化：

- 位置：`app_config_dir()/config.json`；首次运行写入默认值。
- 原子写：同目录写 `config.json.tmp` → `fsync` → `rename` 覆盖（Windows 上 Rust `fs::rename` 使用替换语义）；失败保留旧文件。
- 损坏恢复：解析失败时备份为 `config.json.bak.<timestamp>`，加载默认配置并写回；诊断页提示。
- 兼容性：`#[serde(default)]` 容忍缺字段；未知字段忽略；`schema_version` 升级时提供迁移函数，不静默丢配置。

## 4.1 插件、单实例与窗口位置

- `tauri-plugin-single-instance`：第二个进程直接退出并把已有窗口带到前台，
  避免同一共享被两个进程重复监控、出现两套托盘与双倍通知；
- `tauri-plugin-autostart`：自启参数带 `--hidden`，启动时静默驻留托盘；
- `tauri-plugin-notification`：窗口不在前台且未暂停时才发通知，按类型可关；
- 窗口位置写入 `app_config_dir()/window-position.json`，退出与关闭到托盘时保存，
  启动时恢复；启动时用 `MonitorFromPoint` 校验坐标仍落在某个显示器上（且拒绝明显越界值），
  否则丢弃并回落到居中。

## 5. Tauri v2 配置、窗口效果与托盘

`tauri.conf.json` 关键项：

```json
{
  "build": {
    "beforeDevCommand": "pnpm dev",
    "devUrl": "http://localhost:1420",
    "beforeBuildCommand": "pnpm build",
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [{
      "label": "main",
      "title": "文件动态",
      "width": 760,
      "height": 560,
      "minWidth": 320,
      "minHeight": 360,
      "center": true,
      "decorations": false,
      "transparent": true,
      "alwaysOnTop": true,
      "skipTaskbar": true,
      "visible": false,
      "shadow": false,
      "maximizable": false,
      "resizable": true,
      "windowEffects": { "effects": ["acrylic"] }
    }],
    "security": {
      "csp": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"
    }
  },
  "bundle": { "active": true, "targets": ["nsis"] }
}
```

- **窗口效果**：使用 Windows Acrylic。`transparent: true` 是前提；`main.rs` 在窗口创建后显式 `set_effects(Effect::Acrylic)`，避免只依赖配置初始化时序。WebView 必须保持透明背景，CSS 只叠很薄的中性层（激活态约 0.22 不透明度）。注意两条系统行为：① Win11 22H2+ 走 `DWMWA_SYSTEMBACKDROP_TYPE`，`window-vibrancy` 会**忽略 tint**，配色只能由 CSS 负责，tint 仅在 Win10 的 SWCA 路径生效；② 窗口非激活时系统背板会退化成纯色，所以 CSS 必须做失焦双态（`data-active`），不能把"失焦发灰"当 bug 追。主题变化时在 `WindowEvent::ThemeChanged` 重设背板。
- **圆角**：外形交给系统，**不要用窗口区域**——微软文档明确"使用 window region 的应用永远无法被系统圆角"，而且 GDI 区域是 1-bit 硬裁（锯齿 + 丢系统阴影）。正确做法：`DwmSetWindowAttribute(DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND)` 显式 opt-in，再设 `DWMWA_BORDER_COLOR = COLOR_NONE` 去掉系统细边；配置保持 `shadow: false`：tao 的 undecorated shadow 会为阴影留出客户区之外的 8px 非客户区（实测是一圈玻璃边框），而 DWM 会给保留框架样式的无边框窗口自动画系统阴影，关掉 insets 才能同时得到"系统阴影 + 内容贴边 + 系统圆角"。Win10 没有该属性，保持直角即可。CSS 不再给窗口外层画圆角（会与系统弧重影），圆角只用于内部卡片。
- **双模式尺寸**：`note` 340×430、`large` 760×560。切换分两步：`set_window_mode(mode, animate, seamless)` 保存模式、放宽 `min_size` 到全局下限、计算夹回工作区后的目标位置；`animate=true` 时返回过渡令牌，由前端 requestAnimationFrame 逐帧调用 `step_window_mode(token, progress)` 推进 200ms ease-out-cubic 尺寸 / 位置过渡，末帧精确落位、收紧目标模式的 `min_size` 并恢复背板。`animate=false` 直接落位并返回 0（冷启动对齐 / `prefers-reduced-motion`）。`seamless=true`（渲染了自定义 / 预设背景时）会在过渡期间临时 `set_effects(None)` 清除系统亚克力背板，让 WebView 尚未画到的区域透明露出桌面，避免灰色空白带；前端对应给 `.app` 加 `data-seamless-resize` 的实心主题底色与 8px 圆角。窗口隐藏 / 重新显示、关闭到托盘时会先把未完成的过渡直接落位并恢复背板。模式写入 `app_config_dir()/window-mode.json`（Rust，冷启动 `show()` 前定尺寸）与 `localStorage`（前端渲染）。前端不再直接调 `setMinSize` / `setSize`，capability 也就不需要 `allow-set-size` / `allow-set-min-size`。
- **无任务栏按钮**：`skipTaskbar: true`；窗口不提供原生标题栏，所有窗口动作由 React `TitleBar` 发出。最小化与关闭都隐藏到托盘，托盘图标常驻。
- **托盘**：`tauri` 打开 `tray-icon` feature；`main.rs` 用 `TrayIconBuilder` 建托盘，菜单含“显示便签 / 隐藏到托盘 / 立即校验 / 退出”，左键单击显示并聚焦窗口；只有“退出”调用 `app.exit(0)`。
- **关闭拦截**：`on_window_event` 捕获 `CloseRequested`，`api.prevent_close()` 后 `window.hide()`；不要在这里 `stop_scan`，隐藏窗口期间监控应继续运行。
- **置顶**：`TitleBar` 通过 `setAlwaysOnTop` 切换，状态存 localStorage；capability 必须包含 `core:window:allow-set-always-on-top`。
- **capability**（`capabilities/default.json`）：`core:default`、`core:event:default`、`core:window:allow-close|hide|show|set-focus|unminimize|minimize|set-always-on-top|start-dragging`、`notification:default`；不要为方便开 `fs:*` 或 `shell:*`。窗口尺寸由 Rust 命令负责，不授予前端 `set-size` / `set-min-size`。文件打开/运行只走后端 `open_path`。
- 通知权限变化需同步 `tauri-plugin-notification` 版本与 capability 标识符；以安装的 Tauri 版本 schema 为准。
- CSP 禁止远程脚本；WebView 只加载本地资源。

## 6. 前端构建集成

- Vite：`server.port = 1420`、`strictPort = true`、`clearScreen = false`；`envPrefix` 包含 `TAURI_`。
- `pnpm dev` 只起 Vite；`pnpm tauri dev` 启动整个壳；CI 使用 `pnpm build` + `pnpm tauri build`。
- 前端产物进 `../dist`，Rust 侧不做资源内嵌以外的路径假设。

## 7. 打包与发布

- 目标：Windows 10/11 x64；NSIS 安装包（按用户安装，无需管理员），WebView2 使用 evergreen 运行时或 bootstrapper。
- 图标、产品名、identifier 在 `tauri.conf.json` 统一；identifier 一旦发布不要更改（影响配置目录）。
- 可选代码签名；未签名时 SmartScreen 会提示，发布说明中写清。
- 首次启动若 WebView2 缺失，给出明确安装指引。

## 8. 日志与诊断

- 运行日志写 `app_log_dir()`，按大小/日期轮转；至少记录：启动/停止、根状态变化、扫描开始/结束、溢出、离线重试、命令错误。
- 诊断数据同时保留有界内存环形缓冲，`get_status` 暴露最近错误，不要求用户翻日志。
- 禁止在日志中打印凭据；UNC 路径可按需脱敏（保留服务器/共享名）。

## 9. 单实例与托盘

- 建议使用 `tauri-plugin-single-instance` 防止双开导致重复监控与重复通知；第二个实例聚焦已有窗口。
- 托盘可选（M6+）：三态图标（正常/有变更/异常），菜单含显示面板、暂停/继续、立即校验、退出。
- 无论托盘是否存在，退出前都要停止引擎，确保 watcher 线程不泄漏。

## 10. 测试

- 命令层：参数校验、路径规范化、roots 去重/嵌套拒绝、config 边界值；把引擎抽象为 trait 后可脱离 Tauri 测试。
- 配置：默认值、缺字段、未知字段、损坏文件备份、原子写失败回滚、热更新字段生效。
- 生命周期：start→stop→start 幂等；stop 后无事件；重复 stop 返回 Ok；启动失败不残留任务。
- 前端集成（手动或 Playwright）：首次启动读取配置、监听先于启动、离线/恢复 UI、设置保存后的重启提示。
