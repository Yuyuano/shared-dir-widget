# 共享目录文件变化监控挂件 — 架构基线

> 技术栈：Rust + Tauri v2 + React（TypeScript）· 目标平台：Windows · 形态：桌面常驻挂件
> 状态：架构定稿；MVP 核心链路已实现，NSIS 安装包已构建，真实 SMB 与端到端 UI 验收进行中。本文是仓库内的唯一实现基准。
> 仓库根目录的 [Samba/.NET v0.2 历史方案](../架构设计-共享目录文件变化监控组件.md) 仅作备选对照，不构成本项目实现依据。

## 1. 目标与非目标

**目标**

- 持续监控一个或多个 Windows 共享目录（SMB/UNC），在文件新增、修改、删除、移动时近乎实时地通知用户。
- 共享掉线、网络抖动、大文件拷贝、事件缓冲区溢出等异常下不误报、不丢关键变更、不耗尽内存。
- 常驻轻量，可长时间无人值守运行；故障自愈，不需要人工重启。

**非目标**

- 不做文件内容索引、全文搜索。
- 不做文件同步、备份、版本管理。
- 不做跨平台（首版仅 Windows；macOS/Linux 不在承诺范围内）。
- 不提供共享服务器侧 agent；只在 Windows 客户端一侧工作。

## 2. 核心不变量

这七条是评审与实现时的硬约束，违反即视为设计缺陷：

1. **事件只是线索，状态以主动枚举为准。** `ReadDirectoryChangesW` 只负责把父目录标脏，任何“新增/删除/修改/移动”的最终结论必须来自 `readdir` + 与内存索引的差集。
2. **`Reconciler` 是 `IndexStore` 的唯一写者。** 启动建树、增量补扫、全量校验都必须走同一条写路径；`Watcher`、`Scheduler`、`EventEmitter` 不得直接修改索引。
3. **不确定就不删。** `readdir` 失败、条目数较索引骤降超过 50%、根处于离线、全量校验进行中——以上任一情况下跳过删除判定，保留索引并升级为全量校验。
4. **稳定后才上报。** 新增/修改先进入 `Pending`，连续 `stability_checks` 轮 `size` 与 `mtime` 不变才确认；尚未对外宣告的新增在 `Pending` 期间消失时静默丢弃（已存在文件的修改项消失则按删除规则处理）。
5. **资源有界。** 64 KB 通知缓冲区、每根条目上限、批次上限、聚合窗口均需有明确阈值；超限时降级/聚合，不允许无界增长。
6. **离线必须显式。** 任何根进入离线都要有状态事件和 UI 提示；恢复后先全量校验再一次性补报，禁止静默吞错。
7. **路径始终用 UNC。** 内部不存盘符映射；进入系统前统一规范化（绝对路径、去尾部分隔符、长路径前缀按 API 需要处理）。

## 3. 组件与数据流

```
┌──────────────────────────────────────────────────────────────┐
│ 前端 (WebView)  状态条 / 事件时间线 / 批量卡片 / 设置 / 离线提示 │
└───────────▲──────────────────────────────────┬───────────────┘
            │ Tauri events (scan://event)       │ Tauri commands
┌───────────┴──────────────────────────────────▼───────────────┐
│ Rust 后端                                                     │
│                                                              │
│  Watcher ──dirty dirs/rename hints──► Reconciler ──ChangeSet──► EventEmitter
│  (RDCW)                                (diff + stability)      (throttle/merge)
│     │ untrusted/overflow                    ▲                    │
│     ▼                                       │ full scan          ▼
│  Scheduler ──5 min full validation──────────┘             前端事件
│     │ offline retry 5→60 s                                   │
│     ▼                                                        │
│  OfflineMonitor ──status──────────────────────────────────────┘
│                                                              │
│  IndexStore ◄──────── only Reconciler writes ────────────────┘
└──────────────────────────────────────────────────────────────┘
```

**启动顺序（必须按此顺序，避免枚举与监听之间的空窗丢失事件）**

1. 载入并校验配置，规范化根路径。
2. 先为每个根建立 `Watcher`，把期间的变更累积到脏目录集合（允许溢出，稍后全量兜底）。
3. `builder` 并行全量枚举，构建 `IndexStore`。
4. `Reconciler` 消费建树期间累积的脏目录，补齐时间差。
5. 启动 `Scheduler`、`OfflineMonitor`、`EventEmitter`，向前端发 `status: online`。

启动期发送 `status: indexing`；单根建树失败直接进入离线流程，不发布半成品索引。

## 4. 模块地图

| 模块 | 职责 | 深入阅读 |
|---|---|---|
| `index` | 内存索引、目录分片、并行建树、条目上限 | [index-and-builder](agent-guides/index-and-builder.md) |
| `watcher` | `ReadDirectoryChangesW` 封装、脏目录、溢出与句柄失效 | [watcher-rdcw](agent-guides/watcher-rdcw.md) |
| `reconcile` | 差集补扫、防误删、重命名、稳定性判定 | [reconcile-and-stability](agent-guides/reconcile-and-stability.md) |
| `scheduler` / `offline` | 5 分钟全量校验、退避重试、恢复补报 | [scheduler-and-offline](agent-guides/scheduler-and-offline.md) |
| `emit` | 节流、合批、超大拷贝聚合、事件契约 | [emit-and-events](agent-guides/emit-and-events.md) |
| `exclude` | 全局 glob 排除规则：编译、匹配、上限与错误 | [reconcile-and-stability](agent-guides/reconcile-and-stability.md) |
| `history` | 变更历史 JSONL 追加、滚动压缩、启动恢复 | [emit-and-events](agent-guides/emit-and-events.md) |
| Tauri 壳 | 命令、状态注入、配置持久化、权限与打包 | [tauri-shell](agent-guides/tauri-shell.md) |
| 前端 | 状态条、时间线、批量卡片、设置面板 | [frontend-ui](agent-guides/frontend-ui.md) |
| 测试 | 单测、故障注入、SMB 手工验收 | [testing-and-verification](agent-guides/testing-and-verification.md) |

## 5. 领域模型

```rust
pub struct FileEntry {
    pub name: String,        // 展示名，保留原始大小写
    pub is_dir: bool,
    pub size: u64,
    pub mtime: SystemTime,
}

pub struct IndexStore {
    // 目录绝对路径 -> (子项名 -> 条目)；按目录分片，差集天然以目录为单位
    pub dirs: DashMap<PathBuf, HashMap<String, FileEntry>>,
    pub total_entries: AtomicUsize,
}

pub enum ChangeKind {
    Added(FileEntry),
    Modified(FileEntry),
    Removed { name: String, is_dir: bool },
    Moved { from: PathBuf, to: PathBuf, is_dir: bool },
}

pub struct ChangeSet {
    pub root: PathBuf,
    pub changes: Vec<(PathBuf, ChangeKind)>, // 父目录路径 + 变更
    pub skipped_deletes: bool,
    pub full_scan: bool,
}
```

约束：

- `FileEntry`/`IndexStore` 是内部模型，不直接序列化；前端契约使用独立 DTO（`serde(rename_all = "camelCase")`）。
- 目录键保留真实大小写；做差集与查找时按 Windows 语义进行大小写不敏感匹配，避免 `A.txt`/`a.txt` 被当成两条。
- 条目数按 `total_entries` 全局计量，且每个根独立限额。

## 6. Tauri 契约

命令（前端 → Rust）：

```rust
#[tauri::command] async fn start_scan(roots: Vec<String>, config: ScanConfig) -> Result<(), String>;
#[tauri::command] async fn stop_scan() -> Result<(), String>;
#[tauri::command] fn get_status() -> ScanStatus;
#[tauri::command] fn get_config() -> ScanConfig; // 前端启动时读取持久化配置（补充命令）
#[tauri::command] fn get_recent_changes(limit: usize) -> Vec<ChangeDto>;
#[tauri::command] async fn rescan_now(root: Option<String>) -> Result<(), String>;
#[tauri::command] fn update_config(config: ScanConfig) -> Result<(), String>;
#[tauri::command] async fn search_files(query: String, limit: usize) -> Result<Vec<SearchHitDto>, String>;
#[tauri::command] async fn browse_dir(path: String) -> Result<BrowseListing, String>;
#[tauri::command] fn open_path(path: String, action: String) -> Result<(), String>;
#[tauri::command] fn set_window_mode(mode: String, animate: bool, seamless: bool) -> u64; // note / large，返回过渡令牌（0=直接落位）
#[tauri::command] fn step_window_mode(token: u64, progress: f64); // 前端 rAF 推进一帧尺寸/位置过渡
#[tauri::command] fn set_paused(paused: bool) -> Result<(), String>; // 暂停 / 恢复增量补扫与定时校验
#[tauri::command] fn get_history(limit: usize) -> Result<Vec<ChangeDto>, String>; // 读取持久化历史
#[tauri::command] fn clear_history() -> Result<(), String>; // 清空历史文件
#[tauri::command] async fn probe_roots(roots: Vec<String>) -> Vec<RootProbe>; // 可达性预检
#[tauri::command] fn export_config() -> Result<String, String>; // 导出配置包
#[tauri::command] fn import_config(payload: String) -> Result<ScanConfig, String>; // 导入配置包
#[tauri::command] fn get_autostart() -> Result<bool, String>; // 开机自启状态
#[tauri::command] fn set_autostart(enabled: bool) -> Result<(), String>; // 开机自启开关
```

> `open_path` 与 `browse_dir` 都是 `async` 命令：路径校验（含 `canonicalize`）与真正的
> IO 在同一个阻塞任务里完成，调用 `open` 前会再解析一次真实路径，缩小 TOCTOU 窗口。
> 同步命令一律不得访问共享目录，否则会阻塞 UI 线程。

事件（Rust → 前端，统一事件名 `scan://event`）：

```ts
type ScanEvent =
  | { type: 'added';    root: string; files: FileDto[] }
  | { type: 'modified'; root: string; files: FileDto[] }
  | { type: 'removed';  root: string; paths: string[]; isDir?: boolean[] }
  | { type: 'moved';    root: string; from: string; to: string; isDir: boolean }
  | { type: 'batch';    root: string; count: number; sample: FileDto[] }
  | { type: 'status';   state: 'online' | 'offline' | 'indexing' | 'idle'; detail?: string }
  | { type: 'recovered'; root: string; missedCount: number };
```

契约规则：事件名与字段只做加法变更；新增字段必须可选；破坏性变更需同步修改本文与前端类型并升级契约版本。事件顺序只在同一聚合窗口内保证，前端不得依赖跨窗口严格顺序。

`status` 事件只承载聚合状态与一句话 detail；**每根诊断**（信号模式、跳过删除次数、
读取失败次数、通知异常次数、最近扫描耗时、下次重试）通过 `get_status` 的
`RootStatus` 返回，前端在诊断面板里按需轮询，避免把高频诊断塞进事件流。

`removed` 事件的 `isDir` 与 `paths` 一一对应；缺失时前端按“文件”展示，不得臆造目录。

### 6.1 窗口、托盘与置顶

- 形态是**双模式便签**：
  - `note`：340×430，只读，只展示状态条与变更流；不承载设置、搜索与右键操作。
  - `large`：760×560，主界面；“变更 / 浏览”双页签 + 检索框，右侧“最近变更 / 共享目录”摘要栏，设置也在这一模式。
  - 模式由标题栏按钮切换：前端先让新形态完成首帧绘制（double rAF），再调 `set_window_mode(mode, animate, seamless)` 拿过渡令牌；Rust 先放宽 `min_size` 并计算夹回工作区后的目标位置，前端再以 requestAnimationFrame 逐帧调 `step_window_mode(token, progress)` 推进 200ms ease-out-cubic 尺寸/位置过渡，末帧精确落位并收紧目标模式的 `min_size`。前端驱动保证原生窗口尺寸不抢在 WebView 绘制前面；`seamless=true`（渲染了自定义 / 预设背景时）会让 Rust 在过渡期间临时清除系统亚克力背板、前端临时给 `.app` 不透明底色与 8px 圆角，使 WebView 尚未画到的区域透明露出桌面而不是灰色空白带，过渡结束恢复背板。模式同时写入 `app_config_dir()/window-mode.json` 与 `localStorage`；冷启动时 Rust 先按 `window-mode.json` 定尺寸、装好材质再 `show()`，避免先亮大窗再缩成便签的闪跳。
- 材质使用 Windows Acrylic：Win11 22H2+ 走系统背板（`DWMWA_SYSTEMBACKDROP_TYPE`，`window-vibrancy` 在该路径**忽略 tint**），Win10 走 `SetWindowCompositionAttribute`（tint 生效）。窗口 `transparent: true`，WebView 背景透明，CSS 只叠很薄的中性层；系统背板在窗口非激活时会退化成纯色，这是 Windows 的固定行为，因此 CSS 做**失焦双态**（激活态薄、失焦态实），不把"失焦发灰"当成 bug 追。
- 外形交给系统：**不使用窗口区域**（微软明确使用 window region 的窗口永远无法被系统圆角），改为 `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND` + `DWMWA_BORDER_COLOR = COLOR_NONE` 显式 opt-in，配置保持 `shadow: false`：tao 的 undecorated shadow 会为客户区之外的阴影留 8px 非客户区，实测表现为内容四周一圈玻璃边框；而 DWM 本身会给保留框架样式的无边框窗口画系统阴影，所以关掉 tao 的 insets 反而同时拿到系统阴影、贴边内容和圆角。Win10 无该属性则保持直角。CSS 不再给外层画圆角（会与系统弧重影），圆角只用于内部卡片。
- 托盘图标常驻：左键单击显示并聚焦窗口；菜单提供“显示便签 / 隐藏到托盘 / 立即校验 / 退出”。最小化与关闭都隐藏到托盘，只有“退出”销毁进程。
- 关闭拦截由 Rust `on_window_event(CloseRequested)` 完成：`prevent_close` + `hide`，隐藏期间扫描继续运行；前端关闭按钮只调 `window.close()`。
- 置顶按钮调用 `setAlwaysOnTop`，默认开启并持久化到 `localStorage`；capability 需授予 `core:window:allow-set-always-on-top`。
- **自定义背景**：默认材质继续透出 Windows Acrylic；设置面板可在 4 套内置氛围（晨雾 / 极光 / 暮色 / 湖光）或一张本机图片之间选择，并调节 0–24px 模糊、0–100% 透明度、35–85% 遮罩、50–150% 亮度与 0–200% 饱和度（默认 0px / 0% / 55% / 100% / 100%）。自定义图片另有**裁剪**：大窗（760×560）与便签（340×430）各有一个保持窗口宽高比的归一化选区；便签可选「自动缩放（原行为）」或「自定义选区」——未裁剪时自动模式仍走整图 CSS `cover`，有大窗裁剪时取大窗画面在便签比例内的居中 `cover`。有裁剪时大窗 / 便签图层按 180ms 淡入切换并配合 200ms 窗口尺寸补间。它只是前端外观层，不改变 Rust 窗口材质、扫描配置或事件契约；背景偏好与图片分别存 `localStorage` 与 `IndexedDB`，仅保存在本机，读取或写入失败时显式提示并回退默认材质。详见 [frontend-ui](agent-guides/frontend-ui.md) §1.3。
- 视觉规范：Fluent 2 中性层与 4px 间距基线，叠加 Linear/Raycast 式高密度列表（31–40px 行、12–13px 正文、单一强调色）；具体 token 见 [frontend-ui](agent-guides/frontend-ui.md) §1.1。


## 7. 配置默认值

| 字段 | 默认值 | 说明 |
|---|---|---|
| `roots` | 空 | UNC 路径，启动时校验可访问性 |
| `poll_full_interval_secs` | `300` | 全量校验周期 |
| `stability_checks` | `2` | 连续稳定次数 |
| `offline_backoff` | `[5,10,20,40,60]` | 秒，封顶后按 60 重复 |
| `batch_threshold` | `200` | 单批超过转 `batch` 事件 |
| `huge_batch_threshold` | `200_000` | 超大拷贝聚合阈值 |
| `emit_window_ms` | `500` | 事件聚合窗口 |
| `max_entries_per_root` | `500_000` | 单根条目上限，超限停止建树并提示 |
| `exclude_patterns` | `[]` | 全局 glob 排除规则（≤64 条、每条 ≤200 字符），命中条目不进索引不发事件 |

配置持久化到 Tauri `app_config_dir()/config.json`，采用“临时文件 + 原子替换”；
`update_config` 先校验再落盘。`exclude_patterns`、`stability_checks`、退避序列与各阈值
均可热更新（批处理器保留未发出的窗口内容，不丢事件）。

修改 `roots`、`max_entries_per_root` 或历史文件位置需要重启引擎：由
`stop_scan` → `start_scan` 完成，设置面板会自动执行并提示。
已被排除规则命中的条目不会因热更新而从索引移除——它们要等下一次全量校验才消失，
避免热更新瞬间触发大规模删除判定。

窗口背景属于纯前端外观偏好，**不进入 `ScanConfig`**：选择 / 模糊 / 透明度 / 遮罩 / 亮度 / 饱和度存 `localStorage`（`shareddir.widget.background`）；大窗裁剪、便签显示方式（`auto` / `custom`）与便签选区存 `shareddir.widget.background.crop`（归一化 0–1 坐标，缺省 / 损坏回退自动）；自定义图片存 `IndexedDB`（`shareddir-widget-background` / `images` / `custom`，记录可带 `width` / `height` 像素尺寸供比例换算）。裁剪不参与扫描、不经过 `update_config`，也不会随配置导出或上传；新换图 / 移除图片 / 恢复默认会回到全部自动取景。

## 8. 可靠性规则

| 场景 | 规则 |
|---|---|
| `readdir` 失败 | 跳过该目录删除判定，保留索引，记录异常并排重试 |
| 条目数骤降 > 50% | 跳过删除判定，触发全量校验 |
| RDCW 溢出 / 返回 `ERROR_NOTIFY_ENUM_DIR` | 标记该根信号不可信，强制全量校验，必要时重建句柄 |
| 句柄失效（`ERROR_INVALID_HANDLE`、网络错误） | 进入离线状态机，退避后重建 watcher |
| 共享离线 | `5→10→20→40→60` 秒退避，UI 显示离线原因 |
| 离线恢复 | 立即全量校验，一次性补报，发 `recovered` 事件 |
| 大文件写入中 | 稳定性判定通过前不发事件 |
| 大拷贝（> 200 000 条目） | 合并为一条“大规模写入”聚合事件 |
| 全量校验与增量冲突 | 全量期间暂停增量删除判定，以全量结果为准 |
| 单根条目超限 | 停止建树，UI 提示缩小范围或配置目录白名单 |
| 全量校验也命中骤降 | 不直接判删：缺失条目记入候选，扫描结束后逐条 re-stat，只有明确“不存在”才上报删除 |
| 通知不支持 / 启动失败 | 该根标为 `PollOnly`（粘滞），UI 明示“仅轮询”；全量校验成功**不清除**该标记，只有重建 watcher 成功才恢复 |
| watcher 通道满 | watcher 侧置位 `OverflowSignal` 并尝试补发 `Untrusted`；引擎在 tick 与扫描结束时读取信号并强制全量校验；通知线程绝不阻塞在发送上；扫描期间引擎也持续消费 watcher 消息 |
| 暂停 | 不做增量补扫与定时全量；进行中的全量 / 恢复扫描会中止且不 flush 事件（初始建树不中断）；watcher 仍可累积脏目录，恢复时强制补一次全量，避免漏报 |
| 变更历史写入失败 | 只记录错误（经 `ScanStatus.historyError` 供诊断），不阻塞事件流；按事件窗口批量落盘并按行数滚动压缩（上限 5 000 行） |

## 9. 里程碑

| 阶段 | 交付 | 验收 |
|---|---|---|
| M1 | `builder` + `IndexStore` | 10 万条目启动索引 < 10 s，内存可观测 |
| M2 | `rdcw` + 脏目录 | 本地目录增删改名能触发脏目录标记 |
| M3 | `reconciler` + 防误删 | 手工增删改准确；模拟断网不误报删除 |
| M4 | `stability` + `emit` | 复制大文件只在完成后上报一次 |
| M5 | `scheduler` + `offline` | 断网恢复补报完整且不重复 |
| M6 | 前端 + 打包 | 安装包可运行，通知权限正常 |

## 10. 边界与风险

- SMB 通知缓冲区 64 KB 是网络路径硬限制，溢出属于常态而非异常；全量校验是最终正确性来源。
- 事件在进程未运行时永久丢失，只能靠启动快照与索引对账；不做历史补课之外的承诺。
- 通知延迟受服务端缓存刷盘影响，`size`/`mtime` 可能滞后；稳定性判定是必要成本，不追求“零延迟”。
- 大目录内存占用与枚举耗时会随条目数线性增长，必须保留条目上限与降级提示。
