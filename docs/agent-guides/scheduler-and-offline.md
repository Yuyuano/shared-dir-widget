# 调度、全量校验与离线恢复（scheduler / offline）

> 适用范围：`src-tauri/src/scheduler.rs`、`src-tauri/src/offline.rs`。目标是让“事件丢失、共享掉线、睡眠唤醒”都变成可自愈的常规路径。
> 关联：[架构基线](../architecture.md) · [索引与建树](index-and-builder.md) · [差集与稳定性](reconcile-and-stability.md) · [事件契约](emit-and-events.md)

## 1. 调度器

- 使用 1 s 的轻量 ticker 维护每个根的下次任务时间，而不是 `sleep(300s)`；这样配置热更新、手动 `rescan_now`、离线重试都能立即生效。
- 每个根独立计算 `next_full_scan_at`；MVP 使用精确周期，多根部署时建议增加 ±10% 抖动，避免同一秒同时压服务器。
- 全量校验请求进入队列并按根去重；扫描进行中再次触发时只置 `rerun = true`，不并发启动第二次。
- 全量校验与增量补扫共用 Reconciler worker（串行写），但全量扫描分块让出，见 [差集与稳定性](reconcile-and-stability.md) §6。

### 触发来源

| 来源 | 说明 |
|---|---|
| 定时器 | 默认每 300 s 一次 |
| `Untrusted` 信号 | RDCW 溢出、解析损坏、通知不可用 |
| 增量补扫异常 | 目录读取失败或条目骤降 > 50% |
| 离线恢复 | 探测成功后立即执行 |
| 手动 `rescan_now` | 前端“立即校验” |
| 时钟跳变/睡眠恢复 | 单调时钟与墙钟偏差超阈值 |

### 看门狗

- 监听 watcher 的 `Stopped`/`Failed` 消息：非停止请求导致的退出，立即标记该根信号不可信并安排全量校验；需要时重建 watcher。
- 全量校验本身失败（根不可达、超时）→ 交给 OfflineMonitor，不在调度器里原地重试。
- 每个根记录 `last_success_scan_at`；超过 `2 × poll_full_interval_secs` 未成功，主动标记异常并提示。

## 2. 根状态机

每个根独立维护状态，整体状态由根状态聚合：

```
                 ┌──────────────┐
   start ───────►│  Building    │
                 └──────┬───────┘
            成功        │        失败（根不可达）
          ┌─────────────┴─────────────┐
          ▼                           ▼
     ┌─────────┐   读/写失败      ┌─────────┐
     │ Online  │◄───────────────►│ Offline │
     └────┬────┘                  └────┬────┘
          │ 溢出/异常                   │ 退避探测成功
          ▼                            ▼
     ┌───────────┐               ┌────────────┐
     │ Untrusted │──全量成功────►│ Recovering │
     └───────────┘               └─────┬──────┘
                                       │ 全量成功
                                       ▼
                                    Online
```

- `Untrusted` 仍可读文件系统，只是通知不可信：继续增量补扫，但每个溢出/异常都合并进一次全量校验；全量成功后恢复可信。
- `Online` 与 `Untrusted` 的区别只体现在诊断和校验频率，不改变对用户的“在线”语义。
- 根进入 `Offline` 时：停止该根 watcher、清空脏目录、冻结增量处理；索引保留最后已知状态，**绝不执行删除**。

## 2.1 降级为仅轮询（PollOnly）

通知不可用（`ERROR_NOT_SUPPORTED`、启动失败、通道长期溢出）时：

- 该根标记 `signal_mode = PollOnly`，`detail` 写明“通知不可用，仅轮询”；
- 该标记**粘滞**：全量校验成功不会清除它，只有重建 watcher 成功才恢复 `Notify`；
- 在线状态下每 60 s 尝试重建一次 watcher；重建成功即恢复实时并清空说明；
- 聚合状态里它仍算 `online`，但顶层 `detail` 会写成“N 个根通知不可用，仅轮询”，
  绝不伪装成实时。

历史缺陷提醒：早期实现会在全量校验成功后无条件清掉 `untrusted` 与 `detail`，
导致降级根被当成实时可信、UI 也不再有提示。改状态机时不要退回这种写法。

## 3. 离线状态机

### 3.1 进入离线

满足任一条件：

- 打开根目录、枚举根目录、stat 根目录连续失败（`ERROR_BAD_NETPATH`、`ERROR_NETNAME_DELETED`、超时、网络不可达等）；
- watcher 句柄失效且重建失败；
- 全量校验连续失败达到阈值（默认 2 次）。

进入时：

1. 该根状态置 `Offline`，记录原因与时间；
2. 停止该根 watcher，取消进行中的该根扫描；
3. 丢弃脏目录与“本次扫描中间态”，保留索引；
4. 发 `status: offline`，`detail` 带根路径和原因；
5. 启动退避探测。

### 3.2 退避探测

- 序列：`5 → 10 → 20 → 40 → 60` 秒，之后保持 60 秒重复；取配置 `offline_backoff`，为空或非法时回退默认值。
- 每次间隔按配置序列推进；多根场景建议叠加 ±20% 抖动，MVP 实现为精确序列（便于测试与状态可读）。
- 探测动作要轻：`GetFileAttributesExW(root)` + 尝试 `read_dir(root)` 取一项即可，不做全量枚举。
- SMB 调用可能阻塞很久：探测放在独立阻塞线程，主循环最多等待 10 s；超时视为失败，允许上一次探测线程自然结束（限制并发数，最多 1 个未完成探测）。
- 探测成功不立即宣告在线，先进入 `Recovering`。

### 3.3 恢复

```
探测成功 → 重建 watcher（先监听） → 全量校验 → 处理扫描期间脏目录

探测与全量校验都在阻塞线程池里执行（`probe_root` / `builder::stream`），主循环用
`select!` 继续响应命令，因此共享盘卡住时 `stop_scan` 依然能立刻返回——不会因为
`engine.stop().await` 等一个超时中的 SMB 调用而卡死界面。

恢复补报的事件顺序被显式固定为 `recovered` → 变更 → `status: online`：
`build_root` 结束前调用 `force_flush_events()`（不受聚合窗口节流），否则快速扫描时
`online` 可能先到，前端会把分组提前关闭。
        → 发 recovered + 补报变更 → Online → 重置退避
```

- 恢复必须**先 watcher 后全量**，否则扫描期间的变更会丢失。
- 全量校验失败：回到 `Offline`，使用退避序列的下一步（不要重置计数，避免抖动时疯狂重扫）。
- 恢复后一次性补报断网期间的变化；`recovered.missedCount` = 本次补报的**不同路径数**（新增 + 修改 + 删除 + 移动），不是事件条数、不是批次条数。
- 即使没有变化也发 `recovered { missedCount: 0 }`，让前端收尾“断网期间补报”分组。
- 事件顺序：`recovered` 必须先于该批补报的 `added/modified/removed/moved/batch`；实现上把恢复标记随 `ChangeSet` 一起交给 EventEmitter，由 emitter 保证同窗口内先发标记，见 [emit-and-events](emit-and-events.md)。
- 补报不重复：索引在离线期间保持不变，恢复后的差集只包含“相对最后已知状态”的变化；已经宣告过的变更不会因扫描再次出现。Pending 的交叠规则见 [差集与稳定性](reconcile-and-stability.md) §6。

### 3.4 不重不漏检查表

- 离线期间新增、然后又删除的文件：恢复后索引中不存在，diff 不会产出任何事件（正确：用户从未见过它）。
- 离线期间新增且仍存在的文件：恢复后 diff 产出 Added；应直接上报还是走稳定性？恢复时文件已不再变化，可走一次稳定性确认（保守，最多延迟一个 tick），避免把仍在写入的文件报成完成。
- 离线期间删除的文件：恢复后 diff 产出 Removed；不得因“离线”而跳过。
- 离线期间修改的文件：恢复后 diff 产出 Modified（稳定性确认后）。
- 离线期间整体目录被删除：递归产出其已索引后代，交给 emitter 聚合。

## 4. 状态聚合与对外语义

```rust
pub enum ScanState { Indexing, Online, Offline, Idle }

pub struct ScanStatus {
    pub state: ScanState,
    pub roots: Vec<RootStatus>,      // 每根 state、last_scan、next_retry、error、counters
    pub total_entries: usize,
    pub pending_count: usize,
}
```

- 聚合优先级：任一扫描/建树进行中 → `Indexing`；否则任一根离线 → `Offline`；否则 `Online`；全部停止 → `Idle`。
- “通知不可用、仅轮询”仍算 `Online`，用 `detail` 明示；不要伪装成实时。
- `get_status` 返回快照，不阻塞扫描；`next_retry` 用相对秒数或 RFC3339 时间，前端自行格式化。

## 5. 时间与电源事件

- ticker 同时比较单调时钟与系统墙钟：若墙钟向前跳变超过 `2 × poll_full_interval_secs`（典型为睡眠唤醒）或向后跳变，立即对所有根安排一次全量校验。
- 可选增强（不阻塞主线）：监听 `WM_POWERBROADCAST`/网络接口变更，恢复时立即触发全量；没有该监听时，上述时间跳变检测已能覆盖大多数笔记本场景。
- 所有退避、超时、稳定性计数使用可注入的 `Clock`，测试中不要真实 `sleep`。

## 6. 停止与重启

- `stop_scan`：置全局取消令牌 → 停止 scheduler/offline → 停止所有 watcher 并 join → 取消扫描 → 清空队列与 Pending → 索引置空 → `status: idle`。
- 停止过程中不再发变更事件；已经进入 emitter 缓冲的事件允许 flush 或丢弃，但必须保证停止后 UI 不再追加。
- 重启：按启动顺序重新建树，不复用旧索引；旧句柄必须已释放。

## 7. 诊断与验收

诊断页至少展示每个根：状态、当前模式（通知/仅轮询）、最后成功扫描、下次重试、扫描耗时、溢出次数、`skipped_deletes`、最近错误。验收场景：

- 断网 30 s 后恢复：状态依次 `offline → indexing(或 recovering) → online`，`recovered.missedCount` 正确，补报不重复。
- 断网期间新增后删除：恢复后无事件。
- 连续失败：探测时间按 `5,10,20,40,60,60...` 推进，UI 可读。
- 睡眠 10 分钟后唤醒：自动触发全量校验。
- 全量扫描期间有新增：扫描结束后事件仍到达，不丢失。
- 所有根离线：整体状态 `Offline`，任一恢复后整体仍正确聚合。

## 8. 测试清单

- 假时钟驱动状态机：离线进入、退避序列、恢复、再次离线。
- 恢复事件顺序：`recovered` 在补报批次之前，`missedCount` 与路径集合一致。
- 离线期间 Pending 的各分支（新增消失、修改消失、稳定后恢复）。
- 扫描失败不回滚已确认状态、不误删、不重复排队。
- 停止/重启无残留线程、无重复事件。
- 配置热更新对调度周期/退避序列的影响（不需要重启的部分）。
