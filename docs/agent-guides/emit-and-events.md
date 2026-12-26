# 事件节流、合批与前端契约（emit / events）

> 适用范围：`src-tauri/src/emit.rs` 与 `src/lib/events.ts`。所有对外变更必须经过这里，前端只信任 `scan://event`。
> 关联：[架构基线](../architecture.md) · [差集与稳定性](reconcile-and-stability.md) · [前端 UI](frontend-ui.md)

## 1. 职责

- 接收 Reconciler 的 `ChangeSet`，在固定窗口内合并、排序、节流，再通过 `AppHandle::emit("scan://event", ...)` 发给前端。
- 维护“最近变更”环形缓冲，供 `get_recent_changes(limit)` 查询。
- 处理离线恢复标记、状态事件去重、超大拷贝聚合。
- **不修改索引、不判定变更**；只做传输层工作。

## 2. 输入模型

```rust
pub struct ChangeSet {
    pub root: PathBuf,
    pub changes: Vec<(PathBuf, ChangeKind)>, // 父目录 + 变更
    pub skipped_deletes: bool,
    pub full_scan: bool,
    pub recovery: Option<RecoveryMarker>,    // 离线恢复补报时携带
}

pub struct RecoveryMarker {
    pub missed_count: usize, // 不同路径数，扫描完成后填写
}
```

- `ChangeSet` 通过有界通道进入 emitter；按到达顺序记录 `seq`，同一窗口内按 `seq` 稳定排序。
- 输入通道容量建议 1024–4096。emitter 本身只做内存操作，正常不会积压；若持续满 1 s，降级为“计数聚合”模式并记录告警，绝不无界缓存。

## 3. 聚合窗口

- 全局 500 ms tick（`emit_window_ms`），不为每个根单独起定时器；每个根一个待发桶。
- 窗口内同一路径的多个动作按状态机合并，避免“新增后立刻修改”刷两条：

| 先发生 \ 后发生 | Added | Modified | Removed | Moved |
|---|---|---|---|---|
| **Added** | Added（取最新属性） | Added（取最新属性） | 抵消，不产出 | 丢弃 Added，保留 Moved |
| **Modified** | Modified（不降级为 Added） | Modified（取最新） | Removed | 保留 Moved，路径以新路径为准 |
| **Removed** | Modified（文件被替换/重建） | Modified | Removed | 保留 Moved |
| **Moved** | 以新路径的 Added/Modified 处理 | 同左 | 新路径 Removed | 合并为一次 Moved |

- 删除一个已知文件后又出现同路径：视为 Modified（内容可能已替换），不要对前端说“删除 + 新增”。
- 目录事件与文件事件分开合并；目录删除不自动吞掉其子项事件，子项由 Reconciler 递归产出后一并交给 emitter。
- `skipped_deletes` 不直接变成事件；附在诊断计数与 `status.detail` 中，避免前端把“跳过判定”误当成变更。

## 4. 批量与超大拷贝

### 4.1 单窗口批量

- 合并后单根变更数 > `batch_threshold`（默认 200）→ 不再逐条发，改为一条：

```ts
{ type: 'batch', root, count, sample: FileDto[] } // sample 最多 20 条，按路径排序
```

- 删除项也进入 batch；`sample` 中使用 `FileDto` 快照（`size`/`mtime` 可为 `null`），不要为了 batch 破坏 `removed` 事件的契约。
- `count` 是本窗口该根的最终变更条目数（合并后），不是原始事件数；不要把“同一文件 5 次修改”算成 5。

### 4.2 大规模写入（累计 > 200 000）

- 单窗口达到 20 万几乎不可能，因此需要跨窗口的**突发计数**：
  - 每个根维护 `burst_count` 与 `burst_active`；
  - 每个窗口把本窗口条目数累加；连续 3 个窗口无变更后重置；
  - 累计超过 `huge_batch_threshold`（默认 200 000）→ 进入聚合模式；
  - 聚合模式每个窗口最多发一条 batch（可带可选字段 `huge: true`），`count` 为累计值，`sample` 只取前 20；
  - 突发结束后发一条收尾 batch（`huge: true`），UI 显示“本次大规模写入共 N 项”。
- 聚合模式期间仍写环形缓冲的摘要，但不逐条存储，避免内存与 CPU 抖动。
- 大拷贝的首次 Added 仍要经过稳定性判定，因此通常不会整批涌入；聚合主要覆盖“大量小文件”场景。

## 5. 消息类型（Rust → 前端）

```ts
interface FileDto {
  path: string;          // 规范化 UNC
  name: string;
  isDir: boolean;
  size: number | null;   // 目录、删除样本为 null
  mtime: string | null;  // RFC3339，未知为 null
}

type ScanEvent =
  | { type: 'added';     root: string; files: FileDto[] }
  | { type: 'modified';  root: string; files: FileDto[] }
  | { type: 'removed';   root: string; paths: string[] }
  | { type: 'moved';     root: string; from: string; to: string; isDir: boolean }
  | { type: 'batch';     root: string; count: number; sample: FileDto[]; huge?: boolean }
  | { type: 'status';    state: 'online' | 'offline' | 'indexing' | 'idle'; detail?: string }
  | { type: 'recovered'; root: string; missedCount: number };
```

- 字段统一 `serde(rename_all = "camelCase")`；时间用 UTC RFC3339，前端本地化显示。
- 只做加法演进：新增可选字段；重命名/删除字段视为契约破坏，必须同步升级文档与前端类型。
- 同一 `added`/`modified` 事件内的 `files` 按路径排序；同一窗口内事件顺序稳定，跨窗口不保证严格因果顺序，前端按接收时间展示。

## 6. 状态事件

- `status` 在状态真正变化时发送；相同 `(state, detail)` 去重，避免心跳刷屏。
- `indexing` 的 `detail` 可携带进度（如 `"42% · 12,345 项"`），最多每 2 s 一次。
- 离线恢复的顺序约定（由 emitter 保证）：

```
status { state: 'offline', detail: '...' }         // 离线时
status { state: 'indexing', detail: 'recovering' } // 探测成功、扫描中
recovered { root, missedCount }
added/modified/removed/moved/batch ...             // 补报，可能多条
status { state: 'online' }
```

- 前端收到 `recovered` 后开启归组，直到同根的下一个 `status`（通常是 `online`）关闭；`missedCount = 0` 也要发送，用于收尾。
- `recovered` 必须先于该批补报；实现上恢复标记与 `ChangeSet` 同序进入 emitter，flush 时先发标记再发变更。

## 6.1 通道满与暂停

- `status` 事件只有聚合状态 + 一句话 detail；**每根诊断**走 `get_status`，
  避免把高频诊断塞进事件流。
- `removed` 事件额外携带可选 `isDir: boolean[]`（与 `paths` 一一对应），前端据此
  区分目录删除；旧前端忽略该字段即可，属于纯加法。
- 暂停时引擎不产出新事件：暂停会中止进行中的全量 / 恢复扫描（初始建树不中断）、
  跳过 `flush_events`，恢复后强制一次全量并补 flush；暂停/恢复的 `status` 使用真实聚合状态，
  不硬编码 `online`。
- watcher 通道满时置位 `OverflowSignal`，引擎在 tick 与扫描结束时 `take()` 并标记 `untrusted` + 强制全量校验。

## 7. 最近变更环形缓冲

- 容量上限 1 000 条（可配），按路径存最近确认的 `ChangeDto`：`{ kind, root, path, name, isDir, size, mtime, at }`。
- 只记录**已通过稳定性并已交给 emitter** 的变更；Pending 中的不进入。
- 批量/超大模式下仍尽量记录最近 1 000 条明细；超过后覆盖最旧，保证 `get_recent_changes` 有内容且内存固定。
- `get_recent_changes(limit)` 对 `limit` 做 `1..=1 000` 截断，按时间倒序返回。

## 8. 前端接入约定

```ts
import { listen } from '@tauri-apps/api/event';

// 必须先 listen，再 start_scan，避免漏掉启动事件
const unlisten = await listen<ScanEvent>('scan://event', (e) => dispatch(e.payload));
await invoke('start_scan', { roots, config });
```

- 事件处理必须容错：未知 `type` 忽略并计数，不抛异常导致监听器失效。
- 时间线设硬上限（如 500 条）并使用虚拟滚动；批量卡片默认折叠，展示 `count` 与 `sample`，提供“还有 N 项”提示。
- `recovered` 插入分隔线并归组；离线状态在顶部状态条常驻，不要只靠 toast。
- 所有事件只追加展示，不反向修改后端状态；设置变更通过命令完成。

## 8.1 变更历史（history）

已确认变更除了进内存环形缓冲（1 000 条），还会追加写入
`app_config_dir()/changes.jsonl`：

- 每行一个 `ChangeDto` JSON，追加写；内存缓冲按 64 条或事件窗口 flush 批量落盘，不做 fsync（崩溃最多丢一个窗口）；
- 超过 5 000 行时重写为最近一半，保证文件有界；
- 读取时按字节上限逐行读取（单行上限 64 KB，超长行边读边丢弃），跳过损坏行，最多恢复 500 条；
- 写入失败不阻塞事件流，最近错误通过 `ScanStatus.historyError` 暴露给诊断面板；
- `clear_history` 清空文件；前端“清除变更历史”会同时清空内存时间线。

历史恢复只影响时间线展示，不参与索引与变更判定——它不是一个“事件补课”机制。

## 9. 实现建议

- 用 `mpsc::Receiver` + `tokio::time::interval` 驱动 flush；flush 本身是同步 JSON 序列化，放到 worker 线程，避免阻塞 Tauri 主线程。
- 发送失败（窗口已关闭）只记录一次，不重试；`stop_scan` 后清空缓冲。
- emitter 持有 `EventSink` trait 以便单测：测试实现收集事件，生产实现调用 `AppHandle::emit`。
- 对大批量事件做 `serde_json` 预算：单条事件 payload 超过 1 MB 时强制降级为 batch（只留 sample），防止 WebView 卡顿。

## 10. 测试清单

- 合并表逐格用例：Added+Modified、Added+Removed、Removed+Added、Modified+Removed、Moved 交叠。
- 单窗口 200 / 201 条边界：200 逐条、201 转 batch；`sample` 恰好 20 条且有序。
- 跨窗口突发累计到 200 000：进入 `huge` 聚合、结束后收尾、`count` 正确。
- 状态去重：连续相同 status 只发一次；detail 变化时发。
- 恢复顺序：`recovered` 在补报之前，`missedCount` 等于补报路径数。
- 通道背压：持续灌入不 OOM、不阻塞文件系统线程超过阈值。
- 环形缓冲：超容量覆盖最旧、limit 截断、倒序正确。
- 前端 reducer：事件归组、批量卡片、recovered 分隔线、未知事件忽略。
