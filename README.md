# 共享目录文件变化监控挂件

[![CI](https://github.com/Yuyuano/shared-dir-widget/actions/workflows/ci.yml/badge.svg)](https://github.com/Yuyuano/shared-dir-widget/actions/workflows/ci.yml)
[![Release](https://github.com/Yuyuano/shared-dir-widget/actions/workflows/release.yml/badge.svg)](https://github.com/Yuyuano/shared-dir-widget/actions/workflows/release.yml)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D4)](#平台与下载)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Windows 桌面常驻挂件：监控一个或多个 UNC 共享目录，在文件新增、修改、删除、移动时近乎实时地通知用户。

> 技术栈：Rust（核心引擎）+ Tauri v2（桌面壳）+ React 19 / TypeScript / Vite（前端）  
> 平台：Windows 10/11 x64  
> 形态：双模式无边框便签（Windows Acrylic + DWM 系统圆角）；`large` 主界面 760×560，`note` 只读提醒窗 340×430。不占任务栏按钮，托盘常驻，关闭/最小化都收进托盘。  
> 当前状态：**MVP 核心链路已实现**，Rust 单元测试、本地 NTFS 端到端测试、前端测试与 NSIS 安装包构建均已通过；真实 SMB 与完整 UI 验收仍待完成。

![文件动态大窗口](docs/assets/ui-large.png)

![自定义窗口背景设置](docs/assets/ui-background.png)

![文件动态便签模式](docs/assets/ui-preview.png)

## 平台与下载

- 平台：Windows 10 / 11 x64（需要 WebView2 运行时，Win11 与较新的 Win10 已内置）。
- 下载：到 [Releases](https://github.com/Yuyuano/shared-dir-widget/releases) 取最新 `SharedDirWidget_*_x64-setup.exe`（NSIS 安装包，按用户安装、无需管理员），或免安装的便携版 exe。
- 产物未签名，首次运行可能触发 SmartScreen 提示，选择“更多信息 → 仍要运行”即可。

## 主要能力

- **实时变更流**：新增 / 修改 / 删除 / 移动 / 离线恢复补报，稳定性确认后才上报，支持合批与超大拷贝聚合。
- **双窗口模式**：大窗口是主界面（变更 / 浏览页签、搜索、最近变更摘要栏）；点击标题栏展开/收起按钮以 200ms 尺寸补间切换为只读便签小窗，冷启动直接按上次模式定尺寸。
- **新变更入场动画**：新到的变更淡入 + 上移 6px + 语义色高亮衰减，一眼看到变化；同一批新增超过 8 条时整批不播，避免大拷贝抖动。
- **自定义背景与裁剪**：默认保留 Windows Acrylic，也可在设置里切换晨雾 / 极光 / 暮色 / 湖光四套内置氛围，或选择一张本机图片（JPG / PNG / WebP / GIF / BMP，≤ 8 MB）；支持模糊、透明度、遮罩、亮度、饱和度 5 项自定义调节。自定义图片可分别框选大窗与便签的显示区域（保持宽高比、不拉伸），便签还保留原来的“自动缩放”可选；切换到便签时的取景淡入与 200ms 窗口补间同步，设置即时生效、自动保存，图片仅留在本机。
- **文件检索**：大窗口按文件名 / 路径搜索内存索引（不读文件内容），`Ctrl+K` 聚焦，180ms 防抖，结果可双击打开。
- **文件浏览与右键操作**：浏览共享根内真实目录；右键“打开 / 运行”“在资源管理器中显示”“复制完整路径”“复制名称”。所有打开操作经后端路径校验，前端不拼 shell 命令。
- **托盘常驻**：左键显示，菜单隐藏 / 立即校验 / 暂停提醒 / 退出；任务栏不出现按钮。
- **桌面通知**：窗口不在前台时按类型提醒（新增 / 修改、批量、离线与真实恢复），可逐类关闭；窗口在前台或已暂停时不打扰。
- **排除规则**：设置里可写全局 glob（如 `~$*`、`*.tmp`、`node_modules\**`），命中条目在启动建树、全量校验与增量补扫中都不进索引也不发提醒（被排除目录不再枚举）；右键菜单可一键“忽略此类文件”。
- **暂停与恢复**：状态条或托盘暂停提醒，暂停期间不做增量补扫与定时校验，进行中的全量校验会中止且不 flush 事件；恢复时强制补一次全量，不漏报。
- **诊断面板**：每个共享根的信号模式（实时 / 仅轮询）、条目与待确认数、最近校验与耗时、下次重试、跳过的删除判定、读取失败与通知异常计数；变更历史写入错误与 Pending 淘汰总数在面板顶部汇总展示。
- **变更历史**：已确认变更持久化到本机 JSONL（上限 5 000 行），重启后自动恢复时间线；时间线支持按类型 / 根筛选并导出 CSV。
- **配置导入导出与可达性预检**：设置里可导出 / 导入配置（带格式版本）；导入只填充设置草稿，点击保存后才落盘并重启监控；设置里可手动检测共享目录是否可达。
- **单实例与开机自启**：重复启动会激活已有窗口；自启静默驻留托盘。窗口位置会记住，启动时校验坐标仍落在某个显示器上，否则回落到居中。

## 设计原则

- **准确性优先于实时性**：宁可晚几秒确认，不把半截文件当成新增。
- **事件只是线索**：`ReadDirectoryChangesW` 只把父目录标脏；最终结论来自 `readdir` 与内存索引的差集。
- **Reconciler 单写者**：只有 Reconciler 可以修改 `IndexStore`。
- **不确定就不删**：读失败、条目骤降、离线或全量校验期间跳过删除判定。
- **资源有界**：64 KB 通知缓冲区、每根 500 000 条目上限、超大拷贝聚合。
- **克制而紧凑**：Fluent 2 的中性层与材质，叠加 Linear/Raycast 式信息密度；提醒不打断，状态始终可见。

完整设计见 [docs/architecture.md](docs/architecture.md)；模块细节见 [AGENTS.md](AGENTS.md) 的 Context Routing。

## 仓库布局

```
AGENTS.md                 # Agent 上下文路由与红线（≤200 行）
docs/architecture.md      # 架构基准
docs/agent-guides/        # 8 篇模块指南
src-tauri/                # Rust 引擎 + Tauri v2 壳
├── src/{index,watcher,reconcile,engine,commands,...}
└── tests/                # 本地 NTFS 端到端测试
src/                      # React + TypeScript 前端
tests/test_agents_docs.py # 文档结构/链接校验
```

## 快速开始

前置：Rust stable（1.77+）、Node.js、pnpm、Windows 10/11。

```powershell
# cargo 不在 PATH 时（本机常见）
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

pnpm install
pnpm build
pnpm tauri dev --features desktop      # 开发运行
pnpm tauri build --features desktop    # 生成 NSIS 安装包
```

> `--features desktop` 才会编译 Tauri 壳；核心库的 `cargo test` 不需要它。

## 验证

```powershell
# Rust 单元 + 集成测试
cd src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --all -- --check

# 前端
pnpm typecheck
pnpm test
pnpm build

# 文档规范
python tests/test_agents_docs.py -v
```

上面这组门禁已配置在 GitHub Actions：`.github/workflows/ci.yml` 在每次 push / PR 上跑前端、Rust 与文档三个 job；推送 `v*` 标签时 `.github/workflows/release.yml` 会构建 NSIS 安装包并发布到 Releases。

## 配置

配置持久化在 Tauri `app_config_dir()/config.json`，默认值：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `roots` | 空 | UNC 路径，如 `\\server\share\docs` |
| `pollFullIntervalSecs` | 300 | 全量校验周期 |
| `stabilityChecks` | 2 | 连续稳定次数 |
| `offlineBackoff` | `[5,10,20,40,60]` | 离线退避秒数 |
| `batchThreshold` | 200 | 单批超过转 batch 事件 |
| `hugeBatchThreshold` | 200000 | 超大拷贝聚合阈值 |
| `emitWindowMs` | 500 | 事件聚合窗口 |
| `maxEntriesPerRoot` | 500000 | 单根条目上限 |
| `excludePatterns` | `[]` | 全局 glob 排除规则，命中条目不进索引不发事件 |

窗口背景属于前端外观偏好，不写入 `config.json`：背景选择与模糊 / 透明度 / 遮罩 / 亮度 / 饱和度，以及大窗裁剪 / 便签显示方式 / 便签选区保存在 `localStorage`，自定义图片保存在 IndexedDB，均只在本机；详见 [frontend-ui.md](docs/agent-guides/frontend-ui.md) §1.3。

## 产物

- Windows 可执行文件：`src-tauri/target/release/shared-dir-widget.exe`
- NSIS 安装包：`src-tauri/target/release/bundle/nsis/SharedDirWidget_0.1.4_x64-setup.exe`

## 使用

- 拖动标题栏移动便签；图钉按钮切换置顶（默认置顶，状态会记住）。
- 在“设置 → 窗口背景”选择内置氛围或自定义图片，并调节模糊、透明度、遮罩、亮度与饱和度；“恢复默认”回到系统材质（同时清空裁剪），“移除图片”清除本机图片。已有自定义图片时点“裁剪”可分别框选大窗 / 便签区域：拖动选区或手柄，也可在图片空白处拖出新选区；键盘方向键移动、Shift + 方向键缩放；便签可选“自动缩放（原行为）”或“自定义选区”。应用后可用设置里的“大窗 / 便签”切换预览，关闭设置后用标题栏按钮切换形态查看效果。
- 点击“—”（最小化到托盘）或“×”（关闭到托盘）都只是隐藏窗口，扫描继续运行。
- 托盘图标左键单击重新显示；右键菜单可显示、隐藏、立即校验或退出。
- 列表行右侧的复制按钮复制完整 UNC 路径。

## 已知边界

- 仅 Windows；本地 NTFS 与 SMB 共享均可用，SMB 通知不可用时降级为定时全量校验。
- 自定义背景仅保存在当前 Windows 用户的应用数据中；清理 WebView 数据或重置应用配置后需要重新选择图片。
- 大文件拷贝在稳定判定通过前不会上报；这是准确性成本。
- 断网恢复会触发全量校验并补报，`recovered.missedCount` 为本次补报路径数（含进入稳定性队列的条目）。
- 通知不可用的共享会明确标为“仅轮询”，此时只有定时全量校验能发现变更，不承诺实时；在线后每 60 s 尝试重建通知。
- 排除规则对已进索引的条目不会立刻生效，需等下一次全量校验；这是为了避免大规模误删判定。
- 当前尚未在真实 SMB 与完整安装/UI 流程上完成验收，详见 [testing-and-verification.md](docs/agent-guides/testing-and-verification.md)。

## 许可

[MIT](LICENSE) © 2026 Yuyuano
