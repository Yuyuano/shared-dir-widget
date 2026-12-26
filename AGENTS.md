# 共享目录文件变化监控挂件 · AGENTS

Windows 桌面常驻挂件：监控一个或多个 UNC 共享目录，把新增 / 修改 / 删除 / 移动近乎实时地告诉用户。本文件只做**上下文路由与红线**，实现细节一律不在这里展开。

## Overview

- 技术栈：Rust（核心引擎）+ Tauri v2（桌面壳）+ React / TypeScript / Vite（前端）；目标平台仅 Windows，单机客户端，不做跨平台承诺。
- 插件：`tauri-plugin-notification`（桌面通知）、`tauri-plugin-single-instance`（单实例）、`tauri-plugin-autostart`（开机自启）。
- 形态：双模式无边框便签（Windows Acrylic + DWM 系统圆角）：`note` 340×430 只读提醒窗，`large` 760×560 主界面（检索、浏览、最近变更摘要）；常驻系统托盘、不占任务栏按钮；标题栏图钉切换置顶，最小化与关闭都收进托盘。
- 仓库布局：`src-tauri/`（Rust 引擎，cargo 命令的工作目录）、`src/`（React 前端）、`docs/`（架构基准 + 8 篇指南）、`tests/`（文档校验与后续测试）。
- 当前阶段：**MVP 核心链路已实现**：索引/并行建树、RDCW watcher、差集与稳定性、事件合批、离线恢复、Tauri 命令和 React 面板均已落地；Rust 单元测试、本地 NTFS 端到端测试与 NSIS 安装包构建已通过，release exe 可启动。真实 SMB、安装包完整安装流程与 UI 端到端验收尚未完成，不要把这些能力描述成已验收。
- 架构唯一基准：[docs/architecture.md](docs/architecture.md)。本文与它冲突时，以架构文档的七条核心不变量为准。
- 三条不可让渡的原则：**准确性优先**（宁可延迟、少报，不可误报）；**事件只是线索**（`ReadDirectoryChangesW` 通知只把父目录标脏，任何变更结论都来自 `readdir` 枚举与内存索引的差集）；**Reconciler 是 `IndexStore` 的唯一写者**（其余模块只读或只发信号，禁止旁路写索引）。

## Essential Commands

工作目录：仓库根为 `D:\文件新增变化`。**Rust 命令必须先 `cd src-tauri`**；前端与文档命令在仓库根执行。工具链：Rust 1.77+（edition 2021）、Node + pnpm 12.x、Python 3.12（文档校验只用标准库）。

**文档校验（改完任何文档或链接后必跑，仓库根执行）**

```powershell
python tests/test_agents_docs.py -v
```

若 `python` 不在 PATH，用 `D:\python\python.exe tests/test_agents_docs.py -v`。

**Rust（在 `src-tauri` 下）**

```powershell
cd src-tauri
cargo test --lib                             # 模块单元测试，最快的反馈环
cargo test --lib reconcile                   # 只跑某模块的单元测试
cargo test                                   # 全部 Rust 测试目标
cargo check --lib                            # 快速编译检查，不跑测试
cargo fmt --all -- --check                   # 格式门禁
cargo clippy --all-targets -- -D warnings    # 静态检查门禁：警告即失败
```

若 `cargo` 不在 PATH（本机默认如此），先在当前会话补齐：

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
```

**前端（仓库根）**

```powershell
pnpm install                    # 首次或依赖变更后
pnpm install --frozen-lockfile  # 锁文件已存在、需要可复现安装时
pnpm dev                        # 只起 Vite 开发服务器（http://localhost:1420）
pnpm typecheck                  # TypeScript 类型检查
pnpm test                       # 前端单元测试
pnpm build                      # 构建前端产物到 ../dist，供 Tauri 打包
```

**完整应用（前端 + Rust 壳）**

```powershell
pnpm tauri dev --features desktop      # 同时启动 Vite 与桌面壳
pnpm tauri build --features desktop    # 产出 NSIS 安装包
```

> 当前状态注记：核心模块、Tauri 壳与 React 双模式面板均已落地，并完成可靠性加固（异步 IO、流式全量校验、路径越界防护、有界队列、降级粘滞、排除规则、变更历史、暂停、诊断面板、桌面通知、单实例、开机自启、窗口位置记忆），以及审查后修复（排除规则覆盖建树/全量/重命名/Pending 确认的索引写入、stat 错误保留 Pending、暂停中止进行中扫描、watcher 通道满 `OverflowSignal` 接线与扫描期消费 watcher 消息、状态发布去深拷贝、历史批量落盘、通知仅真实恢复）。本次修复后已实际通过：`cargo test --features desktop`（146 个库单测 + 4 个 binary 单测 + 13 个可靠性集成测试 + 2 个原有端到端测试）、`cargo clippy --all-targets --features desktop -- -D warnings`、`cargo fmt --all -- --check`、文档校验、`pnpm typecheck` / `test`（431 个前端用例）/ `build`。`pnpm tauri build --features desktop`（NSIS，产物 `src-tauri/target/release/bundle/nsis/SharedDirWidget_0.1.4_x64-setup.exe`）与 release exe 的隐藏启动 / 单实例验证沿用上一轮结果，**本次修复后未重跑**，发布前需重跑。真实 SMB 共享、完整安装/UI 端到端验收、托盘菜单实机点击与开机自启注册仍需人工完成，不要把这些能力描述成已验收。

**不要**：编造不存在的测试命令，或把未真正执行的命令写成“已通过”。先跑，再写结论。

**完成定义**：改 Rust 至少跑 `cargo test --lib` + `cargo clippy --all-targets -- -D warnings`；改前端至少跑 `pnpm typecheck` + `pnpm test`；改文档或链接必跑文档校验。失败时先读完整报错与构建日志，不要用 `--offline`、删 `Cargo.lock` 或跳过测试来“修好”构建。

## Global Guardrails

1. **事件只是线索。** RDCW 通知只标脏父目录；`added / modified / removed / moved` 的最终结论必须来自 `readdir` + 索引差集。禁止把通知直接当变更上报。
2. **Reconciler 唯一写者。** 启动建树、增量补扫、全量校验都走同一条写路径；`Watcher`、`Scheduler`、`EventEmitter`、前端命令都不得直接改索引。
3. **不确定就不删。** `readdir` 失败、条目数较索引骤降 > 50%、根离线或全量校验进行中：跳过删除判定、保留索引、`skipped_deletes = true`，并升级为全量校验。
4. **稳定后才报。** 新增 / 修改先入 `Pending`，连续 `stability_checks` 轮 `size` 与 `mtime` 不变才对外宣告；尚未宣告的 `Pending-Added` 消失时静默丢弃，不得报删除。
5. **资源有界。** RDCW 缓冲区固定 64 KB（UNC 硬限制）；单根条目上限 500 000，超限软停止并提示；超大拷贝累计 > 200 000 聚合上报；任何队列、缓冲、时间线都不允许无界增长。
6. **离线显式、恢复全量补报。** 离线必须有状态事件与 UI 提示，退避 `5→10→20→40→60` 秒；恢复先重建 watcher 再全量校验，一次性补报并发 `recovered.missedCount`，禁止静默吞错。
7. **路径一律 UNC。** 内部不保存盘符映射；统一规范化（绝对路径、去尾部分隔符、大小写折叠键），`\\?\` 前缀只在 Win32 API 边界临时拼接。
8. **契约只做加法。** `scan://event` 的事件名与字段只允许新增可选字段；破坏性变更必须同步更新 `docs/architecture.md`、前端类型与契约版本。
9. **根文档只做路由。** 模块知识写进 `docs/agent-guides/`，新增指南必须同时在 Context Routing 加一行并跑文档校验；不得把实现细节堆回根文档。
10. **async 中不跨 await 持锁。** 不得持有 `DashMap` guard、`std::sync::Mutex` / `RwLock` 跨 `.await`；先在局部结构里构建，再短临界区提交，IO 不持锁。
11. **测试不依赖真实网络。** 用假时钟、临时目录、注入式故障代替真实 SMB 与 `sleep`；SMB 场景保留为里程碑手工验收项。
12. **中文交付。** 文档、UI 文案、代码注释与任务说明统一用中文；模块名、字段名等术语保留英文原名（Reconciler、Pending、batch），不要另造译名。
13. **外部打开先验路径。** `browse_dir` / `open_path` 只接受规范化后位于已配置根内、且不包含 `..` 的路径；真实路径（解析 junction/symlink 后）仍须在根内。前端不得直接调 shell、explorer 或拼命令行；运行只允许通过 `open_path` 的 `open` / `run` 动作。

## Context Routing

按改动点加载对应文档，不要只读根文档就动手。跨模块改动至少同时加载 `docs/architecture.md` 与相关指南——只读一篇指南就动手，通常意味着漏读架构约束。

| 主题 | 文档 | 何时加载 |
|---|---|---|
| 架构基准：不变量、数据流、领域模型、Tauri 契约、配置默认值 | [docs/architecture.md](docs/architecture.md) | 任何跨模块改动、契约调整、评审与验收前必读 |
| 索引与启动建树（`index` / `builder`） | [docs/agent-guides/index-and-builder.md](docs/agent-guides/index-and-builder.md) | 改索引结构、分片、并行枚举、条目上限时 |
| 变更信号源（`watcher` / RDCW） | [docs/agent-guides/watcher-rdcw.md](docs/agent-guides/watcher-rdcw.md) | 改通知解析、脏目录、溢出或句柄失效处理时 |
| 差集补扫与稳定性（`reconcile` / `stability`） | [docs/agent-guides/reconcile-and-stability.md](docs/agent-guides/reconcile-and-stability.md) | 改差集规则、防误删、重命名、Pending 判定时 |
| 调度、全量校验与离线恢复（`scheduler` / `offline`） | [docs/agent-guides/scheduler-and-offline.md](docs/agent-guides/scheduler-and-offline.md) | 改定时校验、退避重试、根状态机、恢复补报时 |
| 事件节流、合批与前端契约（`emit` / events / history） | [docs/agent-guides/emit-and-events.md](docs/agent-guides/emit-and-events.md) | 改事件字段、合并表、batch / huge 聚合、`get_recent_changes`、变更历史持久化时 |
| Tauri 壳、命令与配置（tauri-shell） | [docs/agent-guides/tauri-shell.md](docs/agent-guides/tauri-shell.md) | 改命令契约、`AppState`、配置持久化、capability 或打包时 |
| 前端 UI 与交互（React） | [docs/agent-guides/frontend-ui.md](docs/agent-guides/frontend-ui.md) | 改组件、reducer、事件接入、设置面板、可访问性时 |
| 测试、故障注入与验收（testing-and-verification） | [docs/agent-guides/testing-and-verification.md](docs/agent-guides/testing-and-verification.md) | 写测试、做故障注入、跑里程碑验收或 CI 时 |
| 历史方案：Samba / .NET v0.2（**仅历史对照，非实现依据**） | [架构设计-共享目录文件变化监控组件.md](架构设计-共享目录文件变化监控组件.md) | 需要理解上一版设计取舍或与旧方案对照时；不得据此改变 Rust + Tauri 主线 |

新增模块知识时：先写 `docs/agent-guides/<topic>.md`，再在 Context Routing 加一行，最后跑 `python tests/test_agents_docs.py -v`。
