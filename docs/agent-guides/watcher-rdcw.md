# 变更信号源（watcher / rdcw）

> 适用范围：`src-tauri/src/watcher/{mod.rs,rdcw.rs}`。本模块**只负责发现“哪里可能变了”**，不产生任何最终变更结论。
> 关联：[架构基线](../architecture.md) · [差集与稳定性](reconcile-and-stability.md) · [调度与离线](scheduler-and-offline.md)

## 1. 职责边界

- 每个根目录一个阻塞线程，调用 `ReadDirectoryChangesW`（RDCW）。
- 输出只有三类消息：脏目录、重命名线索、信号异常。
- 严禁在 watcher 线程里 `readdir`、比较索引或发事件；这些都归 Reconciler。
- 收到通知后只做一件事：把受影响的**父目录**加入 `dirty_dirs: DashSet<PathBuf>`，并唤醒 Reconciler。重复的脏目录会自然去重。

## 2. 打开监听

```rust
// 伪代码：每个根一次
let handle = CreateFileW(
    root_as_wide_string_with_prefix(),     // \\?\UNC\server\share\... 或 \\?\C:\...
    FILE_LIST_DIRECTORY,                    // 0x0001
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    None,
    OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
    None,
)?;
```

- 路径在 API 边界加长路径前缀；日志与事件中仍使用展示用 UNC。
- 使用 `FILE_FLAG_OVERLAPPED` + 手动事件，便于同时等待“IO 完成”和“停止信号”；不要用无限期阻塞调用，否则 `stop_scan` 只能靠 `CancelSynchronousIo` 兜底。
- 订阅过滤位：`FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE`；`bWatchSubtree = TRUE`。
- 一个根一个监听；配置校验阶段拒绝相互嵌套/重复的根，避免同一变更被两个 watcher 重复上报。

## 3. 缓冲区：网络路径 64 KB 是硬限制

- SMB/UNC 路径上缓冲区 **不得超过 64 KB**，否则 `ReadDirectoryChangesW` 直接 `ERROR_INVALID_PARAMETER`；统一使用 `64 * 1024`。
- 本地 NTFS 可以更大，但没有必要：本应用最终以目录为单位补扫，缓冲越大只意味着单次解析更久、溢出前能多扛一些事件。
- 溢出是**常态而非异常**：大拷贝、批量删除、服务器通知队列满都会触发，处理策略见 §6。

## 4. 解析 `FILE_NOTIFY_INFORMATION`

RDCW 返回一个变长链表：`NextEntryOffset`、`Action`、`FileNameLength`（字节数，不是字符数、无 NUL 结尾）、`FileName`。

```rust
struct NotifyRecord {
    action: u32,         // ADDED / REMOVED / MODIFIED / RENAMED_OLD_NAME / RENAMED_NEW_NAME
    relative_name: Vec<u16>,
}
```

解析规则：

1. 从偏移 0 开始，读取固定头（12 字节）与文件名；校验 `FileNameLength % 2 == 0`、`offset + 12 + len <= bytes_returned`。
2. 按 `NextEntryOffset` 前进；偏移为 0 表示最后一条；偏移必须 4 字节对齐且严格递增，否则判定缓冲区损坏 → 该根标记不可信。
3. 名称用 `OsString::from_wide` 转成 `PathBuf`；遇到孤立代理项（非法 UTF-16）时**不要静默替换**，记录异常并把该根标记为不可信，交给全量校验。
4. 动作映射：
   - `ADDED` / `MODIFIED` / `REMOVED` → 把父目录标脏。
   - `RENAMED_OLD_NAME` 紧随 `RENAMED_NEW_NAME` → 生成一条 `Renamed { from, to }` 线索；父目录也一并标脏（用于校验）。
   - 孤立的 OLD/NEW（未配对）→ 不生成移动线索，只把两个父目录标脏，交给差集判定为删除 + 新增。
5. 父目录计算：去掉路径最后一段；根目录下的条目父目录即根，注意不要产生空路径。
6. 所有路径拼接后交给 `PathNormalizer` 统一规范化，禁止 watcher 自己拼 UNC 字符串。

## 4.1 名称校验（不可信输入）

`FILE_NOTIFY_INFORMATION` 的文件名来自服务端，必须当作不可信输入处理：

- 绝对路径（`\` 开头、`\\server\...`）、盘符（`C:`）、可变数据流（含 `:`）；
- `.` / `..` 段、空段；
- 任一条命中即**整条丢弃**并升级为 `Untrusted`，触发全量校验。

否则 `Path::join` 遇到绝对路径会替换整个根，`..` 也能让脏目录跑到根外，
进而让 `read_dir` 与索引写入发生在已配置范围之外。引擎侧还有第二道防线：
`handle_watcher_msg`（`Dirty` / `Renamed`）、`process_dirty_dir` 与 `process_rename` 入口都做 `is_within` 校验。

## 5. 消息与背压

```rust
pub enum WatcherMsg {
    Dirty { root: PathBuf, dir: PathBuf },     // 父目录
    Renamed { root: PathBuf, from: PathBuf, to: PathBuf },
    Untrusted { root: PathBuf, reason: String },
    Failed { root: PathBuf, error: WatcherError },
    Stopped { root: PathBuf },
}
```

- 脏目录集合本身是天然去重结构；向 Reconciler 发送 `Dirty` 使用 `try_send`，队列满时丢弃消息也没关系——目录仍在 `dirty_dirs` 里，Reconciler 下次会取到。
- 重命名线索使用有界队列；满时丢弃线索并把两个父目录标脏，降级为“删除 + 新增”判定，保证不丢变更。
- `dirty_dirs` 的规模受“监控目录数”约束，不会随文件数增长；仍要在诊断页暴露大小。

## 6. 溢出、不可信与句柄失效

| 现象 | 判定 | 处理 |
|---|---|---|
| `GetLastError() == ERROR_NOTIFY_ENUM_DIR` | 通知队列溢出 | 该根标记 `Untrusted`，请求全量校验；继续使用原句柄读取后续通知 |
| 调用成功但 `bytes_returned == 0` 且不是停止信号 | 网络共享溢出/内容整块丢弃 | 同上 |
| 解析链表损坏 / 非法 UTF-16 | 数据不可信 | 标记 `Untrusted` + 全量校验 |
| `ERROR_INVALID_FUNCTION` / `ERROR_NOT_SUPPORTED` | 该共享不支持通知 | 本会话标记不可信，仅靠定时全量校验，UI 显示“通知不可用，仅轮询” |
| `ERROR_INVALID_HANDLE` / `ERROR_ACCESS_DENIED` / `ERROR_BAD_NETPATH` / `ERROR_NETNAME_DELETED` | 句柄失效或共享掉线 | 关闭句柄，上报 `Failed`，交由离线状态机退避重建 |
| 连续多次溢出 | 通知通道不可靠 | 合并为一次根级全量校验，不重复排队；诊断页计数 |
| 引擎消息通道已满 | 引擎正在长任务（全量 / 恢复） | watcher **不阻塞**：置位共享 `OverflowSignal` 并尝试补发 `Untrusted`；引擎在 tick 与扫描结束时 `take()` 该信号，标记 `untrusted` 并强制全量校验 |

**溢出不需要重建句柄**，除非同时出现句柄错误；重建只发生在句柄失效、配置变更或恢复在线时。重建前必须先停掉旧线程并 join，避免两个 watcher 同时上报。

通道背压：`WatcherMsg` 通道是有界的。普通提示用 `try_send`，满时丢提示 + 置位
`OverflowSignal`（随 `WatcherHandle` 暴露给引擎）+ 尝试补发 `Untrusted`；引擎在全量
扫描的 `select!` 里也持续消费 `watcher_rx`，并在每轮 tick 与扫描结束时检查溢出信号。
**终态消息**（`Failed` / `Stopped`）用 `blocking_send`——它们必须送达，否则引擎会把
“watcher 已死”误判成“仍在监听”。

注意 `Sender::send` 是 async 的，在普通线程里直接 `let _ = tx.send(...)` 会静默丢弃；
这是本模块曾经出现过的真实缺陷，改动发送路径时务必用 `try_send` 或 `blocking_send`。

## 7. 停止与重建

- 每个 watcher 持有 `StopToken`（`Arc<AtomicBool>` + 手动事件）；主循环同时等待 IO 事件与停止事件。
- 停止流程：置位 `StopToken` → 触发事件 → `CancelIoEx` → join（超时 5 s 记日志，不无限等待）。
- 重建设流程：旧线程 `Stopped` 确认 → 新线程打开句柄 → 标记 `Trusted` → 立即安排一次全量校验（因为断档期间的事件不可恢复）。
- 线程 panic 不得拖垮进程：捕获并上报 `Failed`，由 scheduler 判定是否重建。

## 8. 启动探测

- 打开句柄/首次读取失败时区分：
  - 根不存在/无权限/网络不可达 → 离线状态机；
  - `ERROR_INVALID_FUNCTION` → 通知不支持，降级为全量校验模式；
  - 其他 → 记录错误并重试。
- 不支持通知时不承诺“实时”：UI 明确写出当前是 5 分钟级校验，并允许用户通过配置缩短 `poll_full_interval_secs`（代价是服务器压力）。

## 9. 可测试性

- 将信号源抽象为 trait（`ChangeSignal`）或在 watcher 内部把“解析 + 消息产生”拆成纯函数，单元测试直接喂构造的 `FILE_NOTIFY_INFORMATION` 字节缓冲。
- 必测用例：
  - 单条 ADDED / REMOVED / MODIFIED；
  - OLD + NEW 成对重命名；
  - 孤立 OLD / 孤立 NEW；
  - 空缓冲区、截断文件名、非 4 字节对齐、越界偏移；
  - 非法 UTF-16 代理项；
  - 父目录计算（根下条目、深层条目）；
  - 溢出分支在 mock 返回值下置 `Untrusted`；
  - 停止信号能及时退出线程。
- RDCW 在本地 NTFS 上同样可用，集成测试可用临时目录验证“新增/改名/删除触发脏目录”，无需 SMB 环境。

## 10. 常见错误

| 错误 | 后果 |
|---|---|
| 缓冲区用 1 MB 打 UNC | `ERROR_INVALID_PARAMETER`，监听直接起不来 |
| 把 RDCW 事件直接当变更上报 | 半截文件、重复事件、误报删除 |
| 忽略 `bytes_returned == 0` | 溢出后静默丢变更 |
| 重命名只处理 NEW，不标脏父目录 | 旧路径残留，差集才能发现 |
| watcher 线程内做 IO/索引操作 | 阻塞通知队列，放大溢出 |
| 多个根嵌套监控 | 同一文件重复事件，前端重复 |
| 停止时不 join 就重建 | 双 watcher、重复上报 |
