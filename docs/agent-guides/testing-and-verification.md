# 测试、故障注入与验收（testing-and-verification）

> 适用范围：`tests/`、各模块单元测试、`src/` 前端测试。准确性优先意味着测试必须覆盖“不误报”的路径，而不只是“能收到事件”。
> 关联：[架构基线](../architecture.md) · [索引](index-and-builder.md) · [差集](reconcile-and-stability.md) · [调度离线](scheduler-and-offline.md)

## 1. 测试分层

| 层 | 范围 | 依赖 | 运行频率 |
|---|---|---|---|
| 单元 | 纯逻辑：差集、Pending、退避、合并、配置校验、路径规范化 | 无 IO / 假时钟 | 每次提交 |
| 组件 | 索引 + Reconciler + Emitter（假信号源、临时目录） | 本地 NTFS | 每次提交 |
| 前端 | reducer、组件、StrictMode 双挂载 | mock Tauri API | 每次提交 |
| 集成 | 真实 RDCW + 完整引擎（缩短周期） | 本地 NTFS | 每次提交（Windows） |
| 手工验收 | SMB 共享、断网、睡眠、大拷贝 | 真实共享 | 每个里程碑 |

## 2. 可测试性设计

- `Clock` trait：`now()`、`sleep()`；调度、退避、稳定性计数全部通过它取时间，测试用假时钟推进，禁止真实 sleep。
- `ChangeSignal` trait：watcher 的消息生产者抽象；测试用脚本化消息序列（脏目录、重命名、溢出、句柄失效）。
- 文件系统优先使用真实临时目录（`tempfile`），因为差集语义与 Windows 行为强相关；需要模拟错误时再用薄封装 trait 注入失败。
- `EventSink` trait：emitter 输出抽象；测试收集事件，生产调用 `AppHandle::emit`。
- 引擎构造接收配置与依赖，不依赖全局单例，便于同一进程跑多个用例。

## 3. 单元测试清单

- **路径**：UNC 规范化、尾部分隔符、长路径前缀、大小写折叠、非法 UTF-16、根下父目录计算。
- **索引**：空目录分片、分片缺失不推断删除、条目上限软停止、大小写重名、reparse point 不下钻、`total_entries` 守恒。
- **差集**：新增/删除/修改/类型变化/大小写变化/目录 mtime 忽略；50% 规则边界（10→4、10→5、1→0）；读失败跳过删除。
- **稳定性**：增长中不上报；稳定两次后只报一次；Added 消失无事件；Modified 消失报 Removed；stat 错误不误判；Pending 上限。
- **重命名**：文件、目录、大小写、孤立线索、跨根、目标不存在、大子树降级全量。
- **调度/离线**：退避序列 `5,10,20,40,60,60...`、恢复顺序、`missedCount`、扫描失败回退、时间跳变。
- **合并**：emit 合并表逐格、200/201 边界、20 万累计、环形缓冲上限。
- **配置**：默认值、缺字段、未知字段、越界、损坏文件恢复、roots 嵌套拒绝。
- **前端 reducer**：事件归组、上限裁剪、recovered 分组、未知事件、StrictMode 双挂载只启动一次。
- **前端组件/hook**：RecentPanel 今日计数、空状态、最近 5 条与点击/右键回调；ChangeTimeline 入场动画（首次不播、新增播一次、单批 > 8 条不播）；TitleBar 模式切换、置顶、最小化/关闭回调；StatusBar compact 隐藏操作；useFileSearch 防抖与过期响应丢弃（手动/后续补测）；背景模型 / 存储 / hook 与背景设置 UI 覆盖归一化（含透明度 / 亮度 / 饱和度）、5 个滑杆、上传失败、移除回退、非法 data URL 拒绝；自定义裁剪纯函数（覆盖 / 选区比例、移动 / 八向缩放 / 拖拽框选、便签 auto 换算）、`useBackground.applyCrop` 与尺寸持久化、`BackgroundBackdrop` 双图层 / 便签取景、`BackgroundCropEditor` 目标切换 / 键盘 / 指针 / 应用 / 重置、设置预览形态切换；文件浏览与右键菜单需真实 Tauri 壳手工验收。

## 3.1 当前实际覆盖（务必对照代码）

| 文件 | 覆盖 |
|---|---|
| `src-tauri/src/**` 单测 | 差集、Pending（含满载淘汰与 O(1) 计数）、emit 合并表、路径规范化与越界拒绝、通知解析、配置校验、history 滚动与损坏行 |
| `src-tauri/tests/engine_smoke.rs` | 本地新增 / 修改 / 改名 / 删除 / 检索 |
| `src-tauri/tests/engine_offline.rs` | 离线 → 恢复补报且不重启 |
| `src-tauri/tests/engine_reliability.rs` | 启动不误报、单文件删除最终确认、排除规则、暂停与恢复、拖入目录发现内部文件、每根诊断、`removed.isDir`、stop 及时返回、目录删除不误报幽灵条目 |

## 4. 集成测试（本地 NTFS）

- 临时目录起完整引擎，把 `poll_full_interval_secs` 调到最小值、`emit_window_ms` 调小，缩短等待。
- 用例：
  1. 新增文件 → 稳定后一条 `added`；
  2. 写入大文件过程中 → 无事件，关闭后一条；
  3. 修改 → `modified`；删除 → `removed`；
  4. 文件重命名 → `moved`，旧路径不残留；
  5. 目录重命名（含子文件）→ 一条 `moved` + 索引前缀重写；
  6. 新建后立刻删除 → 无事件；
  7. 批量创建 250 个文件 → `batch`，`sample` 20 条；
  8. 50% 骤降模拟：用注入的 readdir 返回空列表一次 → 无删除、触发全量，恢复后再删除；
  9. 溢出注入 → `untrusted` 状态、全量校验、无重复事件；
  10. stop → start → 无重复监听、索引重建正确。
- RDCW 在本地 NTFS 可用，因此无需 SMB 即可覆盖大部分信号路径；但**不能**用本地语义替代 SMB 超时/溢出/凭据场景。

## 5. 手工 SMB 验收

准备 Windows 共享（`net share`）或 Linux Samba（可选，用于验证通知不可用/NFS 后端时的降级）。验收项：

| 场景 | 操作 | 期望 |
|---|---|---|
| 实时性 | 资源管理器/命令行新建文件 | 稳定后 ≤ 配置周期内出现 |
| 大文件 | 复制 1 GB 文件 | 完成后仅一条 added，无半截上报 |
| 批量 | 复制 1 万个文件 | 不刷屏，batch/聚合可读，UI 不卡 |
| 删除 | 删除目录树 | 归属正确，无幽灵条目 |
| 断网 | 禁用网卡/断开 VPN 30 s 后恢复 | offline → recovering → online，`missedCount` 正确 |
| 离线期变更 | 断网前/恢复前在服务器侧增删 | 补报完整且不重复 |
| 睡眠 | 睡眠 10 min 唤醒 | 自动全量校验，状态恢复 |
| 权限 | 移除读权限 | offline 明确原因，不崩溃 |
| 长路径 | > 260 字符路径 | 能索引/监听，不 panic |
| 大小写 | `A.txt`/`a.txt`（Samba 侧） | 不互相覆盖，展示正确 |

### 5.1 窗口与文件操作手工验收

| 场景 | 操作 | 期望 |
|---|---|---|
| 双模式 | 标题栏展开/收起 | 大窗 760×560、便签 340×430；便签不显示设置/检索/右键 |
| 自定义裁剪 | 设置 → 窗口背景 → 裁剪：拖选区 / 手柄 / 空白处框选，应用后大窗保持裁剪比例 | 大小两态均铺满窗口、不拉伸，图片四边不露底；取消不改原生效值 |
| 便签选区 | 裁剪里选便签 → 自动缩放（原行为）↔ 自定义选区；设不同选区后切便签再切回 | 自动模式沿用大窗裁剪画面居中 cover；自定义模式显示所选区域；切回大窗恢复大窗选区 |
| 裁剪动画 | 大窗 ↔ 便签快速切换多次（含自定义背景） | 窗口 200ms 补间连续、背景跟随窗口无灰色空白带 / 无跳变闪暗白边；新图淡入时旧图仍不透明；`prefers-reduced-motion` 下直接落位 |
| 背景兼容旧数据 | 升级后不清空旧背景设置 | 无裁剪字段的旧偏好仍是原来自动缩放；换图 / 移除 / 恢复默认后裁剪回到自动 |
| 圆角/材质 | 窗口贴近彩色壁纸 | 四角真正裁圆，Acrylic 可透出壁纸模糊，无外层方壳 |
| 检索 | 大窗口 Ctrl+K 输入关键字 | 防抖后只显示索引命中；无伪造结果；双击打开 |
| 浏览 | “浏览”页签进入共享根 | 面包屑/上一级/刷新可用；目录单击进入 |
| 右键打开 | 文件右键“打开 / 运行” | 用系统关联程序打开；`.exe` 可运行；越界路径报错 |
| 右键显示 | 文件/目录右键“在资源管理器中显示” | 文件被选中或目录被打开 |
| 托盘 | 关闭、最小化、托盘左键 | 进程不退出；左键恢复窗口；只有托盘“退出”结束 |

断网模拟优先用防火墙/禁用适配器；不要依赖拔网线。服务器侧变更可用另一台机器或 SSH 完成。

## 6. 故障注入矩阵

| 故障 | 注入方式 | 期望行为 |
|---|---|---|
| `readdir` 失败 | mock 返回 `ERROR_ACCESS_DENIED` | 保留索引、无 Removed、重试 |
| 条目骤降 | mock 返回一半条目 | 跳过删除、标记 `skipped_deletes`、全量 |
| 通知溢出 | mock `ERROR_NOTIFY_ENUM_DIR` / `bytes=0` | 标记 untrusted、全量、继续监听 |
| 句柄失效 | 关闭句柄 / mock `ERROR_INVALID_HANDLE` | 离线、退避、重建 |
| 共享不可达 | mock `ERROR_BAD_NETPATH` | 离线，UI 原因可读 |
| 扫描部分失败 | 某子树无权限 | 该子树不删，其他正常，Partial |
| Pending 期间消失 | 创建后立刻删除 | 无事件，索引清理 |
| Pending 满载 | 插入超过容量 | 淘汰最旧 `Added`、`pendingDropped` 递增、容量严格不超 |
| 全量命中骤降 | 枚举返回残缺目录 | 记候选、逐条 re-stat、不误报删除 |
| 通知通道满 | 引擎长任务期间灌入大量提示 | watcher 不阻塞、补发 `Untrusted`、全量兜底 |
| 暂停 | 暂停期间增删文件 | 无事件；恢复后补报且不漏 |
| Emitter 背压 | 持续灌入 | 不 OOM、不阻塞超过阈值 |
| 停止时仍有事件 | stop 后继续投递 | 事件被丢弃/不再 emit |

## 7. 性能与资源验收

- M1：10 万条目、目录 ≤10 层，启动索引 < 10 s；记录峰值内存（`total_entries`、进程内存）。
- 大目录：50 万条目触发上限（可调小上限做快速测试），UI 提示、进程不 OOM。
- 稳定性：报告大文件完成延迟在配置阈值附近，不出现“边写边报”。
- 事件合批：1 万文件复制时 emitter 单窗口事件数受阈值约束，WebView 不卡顿。
- 长稳：连续运行 24 h，内存无持续增长（DashMap 不残留已删子树，Pending 不泄漏）。

## 8. 文档校验（必须通过）

仓库文档规范由 `tests/test_agents_docs.py` 强制：

```powershell
python tests/test_agents_docs.py -v
```

校验内容：

- 根 `AGENTS.md` 不超过 200 行；
- 只允许一个 H1，且四个 H2 严格按 `Overview → Essential Commands → Global Guardrails → Context Routing` 顺序出现，不得有额外章节或更深层级标题；
- 根文档与 `docs/**/*.md` 中的相对链接均指向真实文件；
- `docs/agent-guides/*.md` 每个指南都必须从根文档的 `Context Routing` 链接到（禁止孤儿指南）；
- 每个指南至少有一个 H1 标题。

新增模块知识时：先写 `docs/agent-guides/<topic>.md`，再在 `Context Routing` 增加一行链接，最后运行校验。不要把细节堆回根文档。

## 9. CI 建议

Windows runner 上执行：

```powershell
python tests/test_agents_docs.py -v          # 文档
cargo fmt --all -- --check                   # src-tauri 下
cargo clippy --all-targets -- -D warnings
cargo test
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

- 单元/组件测试不得依赖网络或真实 SMB；SMB 验收保留为里程碑手工项，避免 CI flaky。
- 失败时上传测试日志与诊断快照（状态、计数器、最近错误），不要只给“断言失败”。

## 10. 里程碑验收映射

| 里程碑 | 测试证据 |
|---|---|
| M1 索引 | 10 万条目耗时/内存；上限降级用例 |
| M2 信号 | 本地新增/改名/删除触发脏目录；解析用例 |
| M3 差集 | 增删改准确；50% 规则；断网不误报 |
| M4 稳定性/节流 | 大文件完成一次上报；batch 边界 |
| M5 离线/全量 | 断网恢复补报不重不漏；退避序列 |
| M6 前端/打包 | 安装包运行；通知权限；StrictMode 无双启动 |
