# 索引与启动建树（index / builder）

> 适用范围：`src-tauri/src/index/{mod.rs,builder.rs}`。索引是整个系统的“事实基线”，差集补扫与全量校验都以它为准。
> 关联：[架构基线](../architecture.md) · [差集与稳定性](reconcile-and-stability.md) · [测试验收](testing-and-verification.md)

## 1. 所有权与不变量

- `IndexStore` 只允许 **Reconciler** 写入；`builder` 仅在启动/全量校验阶段构造初始分片，并通过 Reconciler 的写路径落地。`Watcher`、`Scheduler`、`EventEmitter` 一律只读或不接触。
- 索引是**观测状态的快照**，不是“已通知状态”。哪些变更已经推给前端由 `Pending` 与事件层决定，不要混入索引语义。
- 索引不持久化，每次启动重建；崩溃恢复不依赖磁盘缓存。
- 路径在索引中统一为规范化 UNC：绝对路径、无尾部分隔符（共享根本身除外）、不含 `\\?\` 前缀。`\\?\` 只在调用 Win32 API 时临时拼接。
- **分片存在 = 该目录已被成功枚举**；分片缺失 = 该目录状态未知，绝不据此推断删除。空目录保存为空 `HashMap`，不能省略。

## 2. 数据结构

```rust
pub struct IndexStore {
    pub dirs: DashMap<PathBuf, DirShard>, // 目录绝对路径 -> 直接子项
    pub total_entries: AtomicUsize,       // 文件 + 目录条目总数
    pub roots: DashMap<PathBuf, RootIndexState>,
}

pub struct DirShard {
    pub children: HashMap<String, FileEntry>, // key: 名称大小写折叠值
    pub scanned_at: Instant,
}

pub struct FileEntry {
    pub name: String,      // 展示名，保留原始大小写
    pub is_dir: bool,
    pub size: u64,
    pub mtime: SystemTime,
}

pub enum RootIndexState {
    Building { scanned: usize },
    Ready,
    Partial { failed_dirs: usize }, // 有子目录枚举失败，仍可工作但需重试
    Oversize { entries: usize },    // 触发条目上限，停止建树
    Failed { reason: String },
}
```

- 子项 map 的 key 使用 `name.to_lowercase()`：Windows/SMB 大小写不敏感，`A.txt` 与 `a.txt` 必须落到同一条；展示名保存在 `FileEntry.name`，大小写变更视为重命名。
- 目录条目同样进入父分片，`size = 0`，`mtime` 记录目录时间用于诊断，不作为“目录被修改”的判定依据。
- `total_entries` 只允许在 Reconciler 的写事务中增减；调试断言 `sum(children.len()) == total_entries` 可用于发现泄漏。

## 3. 启动建树流程

```
校验配置 → 规范化根 → 为每个根启动 Watcher（先监听） → 并行枚举 → 提交索引
        → 消费建树期间脏目录 → 发布 Ready / Partial / Offline
```

**必须先启动 Watcher 再枚举**，否则“枚举完成到开始监听”的窗口内发生的变更会永久丢失。Watcher 建树期间的溢出是允许的，由后续全量校验兜底。

### 3.1 并行枚举

- 使用 `rayon` + 显式工作队列，而不是递归任务风暴：按层推进，每层 `par_iter` 处理目录，子目录加入下一层队列；并发度取 `min(rayon::current_num_threads(), 8)`，避免在 SMB 上打满请求。
- 每个目录的流程：`read_dir` 取名字 → 对每个条目调用 `GetFileAttributesExW`（`WIN32_FILE_ATTRIBUTE_DATA`）取属性 → 组装本地 `HashMap` → **枚举全部成功后**一次性插入 `DashMap`。
- 不在持有 `DashMap` 写锁/引用时发起 IO，也不在 `await` 期间持有 guard；先在局部结构构建，再短暂插入。
- `GetFileAttributesExW` 的路径按需加 `\\?\UNC\` / `\\?\` 前缀以支持长路径；索引键仍保存无前缀形式。
- 目录属性含 `FILE_ATTRIBUTE_REPARSE_POINT` 时：保留该条目，但**不下钻**，避免符号链接/junction 造成环、越出共享根或重复计数。
- `FILE_ATTRIBUTE_DIRECTORY` 决定 `is_dir`；`ftLastWriteTime` 通过 `FILETIME → SystemTime` 转换，异常值钳制而不是 panic。
- 单目录 `read_dir`/属性错误：记录到诊断环形缓冲，计数 `failed_dirs`，**不插入该目录分片**，继续处理其他目录；根目录本身失败则整个根进入离线流程。

### 3.2 条目上限

- 每个根独立计数，达到 `max_entries_per_root`（默认 500 000）时：
  1. 停止向队列加入新目录（软停止，不 panic）；
  2. 根状态置为 `Oversize`，**不启动该根的变更上报**，避免拿半成品索引做差集产生假新增；
  3. 发 `status` 事件，`detail` 说明条目数与建议（缩小根、加白名单、拆分共享）。
- 上限检查必须增量进行，不能等建树完成才统计；否则大共享会先把内存打满。

### 3.3 进度与取消

全量校验使用 `builder::stream`（逐目录回调）而不是 `build`（收集整棵树）：

- 枚举逐层并行，每完成一个目录就把 `DirShard` 通过有界通道交给引擎；
- 引擎每 64 个目录提交一批并让出运行时；扫描期间的 `select!` 同时响应 Stop / 暂停 / 搜索（只读内存索引）并消费 watcher 消息，命令与 watcher 消息不会被饿死；
- 分片提交后立即替换索引，因此峰值内存是“当前层 + 已提交分片”，
  不会出现“旧索引 + 新树 + 新树克隆”三份数据；
- 启动建树（`ScanMode::Initial`）只落库、不产出事件，否则会把整棵树报成“新增”。

排除规则（`ExcludeRules`）在 `builder::stream` 枚举阶段就过滤条目：被排除目录不再下探、
不计入 `max_entries` 上限；引擎写索引前还会再过滤一次，覆盖热更新规则的情况。

失败目录列表不截断：截断会让超额失败目录的旧分片被当成 stale，进而误报删除。

- 每完成 N 个目录（如 256）更新一次原子计数；状态事件最多每 2 s 发一次，禁止逐目录 `emit`。
- `stop_scan` / 配置变更通过 `CancellationToken` 在目录边界检查；取消后丢弃未提交的局部分片，不发布半成品。

## 4. 增量写入口（供 Reconciler 使用）

`builder` 不应暴露“随便改索引”的 API。提供最小写操作，全部由 Reconciler 串行调用：

```rust
pub fn replace_shard(&self, dir: &Path, children: HashMap<String, FileEntry>);
pub fn remove_shard(&self, dir: &Path);              // 递归删除子树分片
pub fn rename_subtree(&self, from: &Path, to: &Path) -> Result<(), RenameTooLarge>;
pub fn upsert_child(&self, parent: &Path, entry: FileEntry);
pub fn remove_child(&self, parent: &Path, name: &str);
```

- `replace_shard` 负责差量更新 `total_entries`（新 shard 条目数 − 旧 shard 条目数）。
- `rename_subtree` 需要原子地重写所有以旧路径为前缀的分片键；子树分片数超过阈值（如 5 000）时返回 `RenameTooLarge`，由 Reconciler 改为“标记该根信号不可信 + 全量校验”，避免长时间阻塞。
- 所有写操作都做路径规范化与大小写折叠，禁止调用方自行拼 key。

## 5. 内存预算

- 单条目粗估 200–400 B（`FileEntry` + 名字 + `HashMap`/`DashMap` 开销，随文件名长度变化）；10 万条目约 20–40 MB，50 万条目约 100–200 MB。
- 建树前按“根数量 × 上限”估算最坏值；超过进程预算时提前提示，而不是等 OOM。
- 不在索引中保存完整路径字符串（父路径已作为 map key），子项只存名字，避免路径重复存储。
- 诊断接口暴露 `total_entries`、分片数、`failed_dirs`，便于在 UI 观测内存趋势。

## 6. 常见错误

| 错误 | 后果 | 正确做法 |
|---|---|---|
| 先建树后挂 Watcher | 启动窗口丢事件 | Watcher 先启动，脏目录后补扫 |
| 空目录不插入分片 | 无法区分“空”与“未知”，删除判定出错 | 空目录也插入空分片 |
| 枚举失败仍插入空分片 | 子树被误判删除 | 失败不插分片，记 Partial |
| 持有 DashMap guard 做 IO | 锁竞争、死锁、长尾 | 局部构建后短临界区插入 |
| 子项 key 保留原始大小写 | 大小写重名冲突/重复条目 | key 大小写折叠，展示名另存 |
| 跟随 reparse point | 环、越界、重复 | 记录但不使用下钻 |
| 超限只告警不停止 | 内存失控 | 软停止 + 根降级 |

## 7. 测试清单

- 构造 10 万条目临时树，记录建树耗时与峰值内存（M1 验收：< 10 s，内存可观测）。
- 空目录、仅一层、深 20 层、长路径（> 260）、中文/emoji 名称。
- 同目录 `A.txt` 与 `a.txt`（本地 NTFS 不允许，用 mock 属性源或 SMB 夹具验证折叠逻辑）。
- 目录包含 junction/符号链接：条目不丢失、不下钻、不重复。
- 单目录无权限：其他目录正常、该目录无分片、根状态 Partial。
- 条目上限：构造小上限（如 100）验证软停止与 `Oversize` 状态。
- 取消：建树中途取消，不出现半成品 `Ready`。
- 大小写重命名：折叠 key 不变、展示名更新、Reconciler 能产出 Moved。
