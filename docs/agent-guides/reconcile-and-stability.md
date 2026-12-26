# 差集补扫与稳定性（reconcile / stability）

> 适用范围：`src-tauri/src/reconcile/{mod.rs,stability.rs}`。本模块是 `IndexStore` 的唯一写者，也是“变更结论”的唯一生产者。
> 关联：[索引与建树](index-and-builder.md) · [变更信号](watcher-rdcw.md) · [调度与离线](scheduler-and-offline.md) · [事件契约](emit-and-events.md)

## 1. 单写者模型

- Reconciler 是一个串行 worker：所有增量补扫、全量校验应用、Pending 推进都在同一个任务里执行；并行只用于“枚举/stat”这类只读准备阶段，结果回到 worker 串行落地。
- 输入：`dirty_dirs`、rename 线索、全量校验任务、Pending tick、停止信号。
- 输出：有界 `ChangeSet` 通道给 EventEmitter；索引更新；诊断计数。
- 任何输入都不能直接改索引；全量校验也必须走本模块的写入口，保证“先看快照、再算差集、最后提交”的顺序。

## 2. 一次增量补扫

```
取一批脏目录（去重、按深度排序）
  → 处理 rename 线索（先于目录差集）
  → 逐个目录 readdir + 取属性
  → 与索引分片做差集
  → 防误删判定
  → 原子替换分片 + 生成 ChangeSet
  → 新增/修改进入 Pending，删除直接产出
```

### 2.1 差集规则

对目录 `D`，旧分片 `old`，新枚举结果 `new`（key 均为大小写折叠名）：

| 情况 | 判定 |
|---|---|
| `new` 有、`old` 无 | 新增（文件进 Pending，目录直接产出） |
| `old` 有、`new` 无 | 删除（受 §3 约束） |
| 都存在，`is_dir` 不同 | 视为删除 + 新增（不要试图“修改类型”） |
| 都是文件，`size` 或 `mtime` 变化 | 修改（进 Pending，重置稳定计数） |
| 都是目录，`mtime` 变化 | **忽略**；目录内容变化由其子分片负责 |
| 大小写不同、折叠名相同 | 大小写重命名 → Moved（展示名更新） |

- 分片缺失（目录从未成功枚举）时，只处理“新增/修改”，**不做删除**；否则会把未知子树误判为已删除。
- 比较时间用 `SystemTime` 精确比较；SMB 时间精度可能只有 2 s，接受由此带来的漏判，不用“猜测”补偿。
- 索引更新与 ChangeSet 生成必须基于同一份 `new` 快照，避免读两次文件系统。

### 2.2 顺序与去重

- 同一批脏目录可能包含父子关系：先处理浅层，再处理深层；父目录差集已经处理掉的子树，深层任务若目录已不存在则直接跳过。
- 目录被删除后，递归删除其所有后代分片；不要留下孤儿分片（用 `Path::strip_prefix` 做路径边界判断，防止 `a` 误匹配 `ab`）。
- 同一路径在同一批内多次出现时，以最后一次磁盘状态为准。

## 2.3 排除规则（exclude）

命中排除规则的条目既不进 `IndexStore`，也不产生任何事件——过滤发生在 `builder::stream`
枚举阶段（被排除目录不再下探、不计入条目上限）、Reconciler 写索引之前（启动建树 /
全量 / 重命名 / Pending 确认）与 `push_changes` 出口，因此增量、全量、重命名三条路径
都会被覆盖。

规则语义（`src-tauri/src/exclude.rs`）：

- 大小写不敏感，`\` 与 `/` 等价；
- 不含分隔符的模式匹配**条目名**（`*.tmp` 命中任意层级）；
- 含分隔符的模式匹配**相对根的路径**，且允许从任意层级开始（`docs\*.tmp` 也命中 `a\docs\x.tmp`）；
- `**` 跨分隔符，`*` / `?` 不跨；`[abc]` / `[a-z]` / `[!abc]` 为字符类；
- 上限：64 条规则、每条 200 字符；非法规则在保存时被拒绝，不会“存了但不生效”。

热更新细节：新规则立即影响增量补扫与事件出口，但**已进索引的条目不会立刻消失**，
要等下一次全量校验。这是有意的——否则改一行规则就可能触发大规模删除判定。

## 3. 防误删（硬规则）

删除是唯一不可逆、最容易造成用户恐慌的操作，必须满足全部条件才允许：

1. 本次 `readdir` 成功，且不是超时/网络错误；
2. 该根处于在线、`Ready/Partial` 状态，且没有正在进行的全量校验；
3. 该目录分片此前存在（已成功枚举过）；
4. 旧条目数 `old_n >= 1` 时，新条目数 `new_n >= ceil(old_n * 0.5)`（骤降 > 50% 视为可疑）；
5. 待删路径不在“尚未对外宣告的 Pending-Added”集合中。

任一条件不满足：

- 保留索引条目，本次不产生 Removed；
- `ChangeSet.skipped_deletes = true`；
- 记录异常并在诊断页计数；
- 目录级骤降/读取失败：安排该根一次全量校验（合并排队，不重复）；
- 全量校验同样命中骤降时**不直接判删**：缺失条目记入 `pending_delete_candidates`，
  扫描结束后逐条 re-stat，只有明确返回“不存在”才上报 `Removed`；任何 IO 错误都保留索引
  并重新排队全量校验。没有这一步，`1 -> 0` 的小目录删除会陷入“跳过 → 全量 → 仍跳过”的死循环；
- 对 Pending-Added 的“消失”按 §4.2 静默处理，不算跳过删除。

> 小目录（例如只有 1 个文件）删除时也会触发 50% 规则，这是有意的：删除会延迟到全量校验确认，用几秒延迟换取不误报。不要为“小目录”开特例。

## 4. 稳定性判定（Pending）

### 4.1 进入 Pending

- 新增文件、修改文件在**索引更新后**进入 Pending；索引立即反映磁盘观测，Pending 只决定“何时对外说”。
- Pending 记录：`(root, path, kind, fingerprint, stable_count, first_seen)`；`fingerprint = (size, mtime, is_dir)`。
- 目录新增/删除不走 Pending（目录没有“写入一半”的概念），但仍经过 EventEmitter 的聚合窗口。
- 稳定检查由一个轻量 ticker 驱动，默认 **2 s**（代码常量；`stability_checks = 2` 意味着最少约 4 s 静默）。不要把这个 ticker 绑在 5 分钟全量校验上。

### 4.2 每轮检查

对每个 Pending 条目重新 `GetFileAttributesExW`：

| 观测 | 处理 |
|---|---|
| 路径不存在 | `Added`：从索引移除、丢弃 Pending、**不发任何事件**（从未宣告过）<br>`Modified`：按删除规则产出 Removed（此前已宣告存在） |
| stat 失败但非 NotFound | 保留 Pending，记录异常，下轮重试；不要据此判定删除 |
| 存在，fingerprint 变化 | 更新索引与 fingerprint，`stable_count = 0` |
| 存在，fingerprint 不变 | `stable_count += 1`；达到 `stability_checks` → 产出 Added/Modified，移出 Pending |

- 同一路径重复新增/修改会合并为一条 Pending，按最终状态上报；不要产生“Added 后紧跟 Modified”的碎片事件。
- 大文件拷贝期间 size 持续变化，`stable_count` 反复归零，只有写完并静默达标后才上报。这是准确性的核心成本。
- Pending 数量也要有上限（如 10 万）；超限时优先丢弃最旧的 `Added` 条目（它们尚未宣告），并记录告警，防止大拷贝撑爆内存。

### 4.3 与目录重命名/删除的交互

- 目录重命名：Pending 中以旧目录为前缀的路径要同步改写，否则稳定检查会 stat 旧路径失败并误判。
- 目录删除：递归清理 Pending；`Added` 静默丢弃，`Modified` 按删除规则上报。
- 文件在 Pending 期间被移动：按 rename 线索把 Pending 迁移到新路径；没有线索时，旧路径的 `Added` 静默丢弃、新路径重新进入 Pending；`Modified` 在旧路径按删除处理并上报新路径的新增/修改。

## 5. 重命名处理

1. 收到 `Renamed { from, to }` 后先确认：`from` 在索引中存在（或作为新文件未入索引）、`to` 在磁盘上存在、两者父目录可枚举。
2. 文件移动：从旧父分片移除 → 插入新父分片（属性以当前磁盘为准）→ 产出 `Moved`。文件移动不经过稳定性队列（rename 本身就是完成信号）。
3. 目录移动：重写所有以 `from` 为前缀的分片键以及 Pending 路径；分片数超过阈值（如 5 000）时放弃原子重写，标记该根不可信并走全量校验。
4. 大小写重命名：折叠 key 不变，更新 `FileEntry.name`，产出 `Moved`（`from`/`to` 保留用户可见大小写）。
5. 线索不可验证（旧路径不存在、新路径不存在、跨根移动）：降级为差集结果——旧路径删除 + 新路径新增（文件仍走 Pending）；跨根本质是两个独立根，不要伪造根间 Moved。
6. 重命名与目录差集可能同时覆盖同一路径：rename 先应用，随后的目录差集不应再产出重复事件；用“本批已处理路径”集合去重。

## 6. 全量校验的应用

- 全量校验复用 `builder` 的只读枚举能力，但**不另建一棵完整树**：按目录流式枚举、逐目录 diff，降低峰值内存。
- 扫描期间 `full_scan_active = true`：增量补扫可继续处理新增/修改，但**不执行删除**；脏目录继续累积。
- 删除延迟到遍历成功结束后统一确认：对每个待删路径再 stat 一次，确认仍不存在才产出 Removed；目录删除递归产出其已索引后代（交给 emitter 聚合）。
- 任何子树枚举失败：该子树及其后代不做删除，根状态记 `Partial`，安排重试；不影响其他子树的正确性。
- 全量扫描按块（如每 200 个目录）让出 worker，先处理高优先级脏目录，避免大扫描把实时性完全饿死。
- 扫描结束后：重置 `full_scan_active`，处理扫描期间累积的脏目录，再发 `status: online` 与完成诊断信息。
- 扫描结果与 Pending 交叠：
  - Pending-Added 仍存在：索引已有该条目，全量 diff 不会产出新增；交给 Pending tick 继续判定稳定性；
  - Pending-Added 已消失：全量 diff 的删除不产出 Removed，静默清理索引与 Pending；
  - Pending-Modified 已消失：按删除规则产出 Removed；
  - 全量扫描发现的新增/修改照常进入 Pending。

## 7. 错误与重试

- 单目录失败：指数退避重试（如 2 s、10 s、60 s 封顶），并保证同一目录不重复排队；全量校验也会再次覆盖。
- 根不可达/超时：立即停止该根的增量处理，交给 OfflineMonitor；不要在 Reconciler 里 spin 重试。
- 所有异常写入有界诊断环形缓冲（时间、根、目录、错误码、动作），供 `get_status` 暴露；禁止只 `eprintln` 不留痕。
- `ChangeSet` 发送到有界通道；通道满时不允许阻塞文件系统处理：合并为一条“积压”标记，由 emitter 以 batch 形式补齐（见 [emit-and-events](emit-and-events.md)）。

## 7.1 Pending 队列的容量与淘汰

- 队列有界（默认 100 000），淘汰顺序由插入序号维护在两条 `BTreeSet` 里：
  优先淘汰最旧的 `Added`，其次最旧条目；插入摊还 O(log n)，**不会**因为满载退化为 O(N²)；
- 被淘汰的条目是“永远不会补报”的路径（`Added` 从未宣告、`Modified` 的变更丢失），
  因此把计数暴露为 `RootStatus.pendingDropped`，在诊断面板里可见；
- 每轮稳定检查只 stat 一批（`PENDING_STAT_BUDGET = 4 000`），剩下下一轮继续，
  避免十万条 Pending 一次性把 tick 拖死；stat 全部在阻塞线程池执行。

## 8. 诊断指标

每个根至少暴露：`last_incremental_at`、`last_full_scan_at`、`full_scan_in_progress`、`dirty_dirs`、`pending_count`、`skipped_deletes`、`readdir_failures`、`rename_fallbacks`、`last_error`。这些是排障和验收的主要证据。

## 9. 测试清单

- 差集表驱动：新增/删除/修改/类型变化/大小写变化/空目录。
- 50% 规则：10 → 4 触发跳过删除；10 → 5 允许删除；1 → 0 触发全量校验确认。
- `readdir` 失败：索引保留、无 Removed、`skipped_deletes` 为真、安排全量。
- 全量命中骤降：候选删除逐条 re-stat，只有明确不存在才上报（`1 -> 0` 最终会被确认，不会死循环）。
- 排除规则：命中的新增 / 修改 / 删除 / 移动都不产生索引条目与事件。
- Pending 满载：淘汰最旧 `Added`、`pendingDropped` 递增、容量严格不超、mass insert 不退化为 O(N²)。
- Pending：文件持续增长不报；稳定后只报一次；`Added` 消失无事件；`Modified` 消失报 Removed；stat 错误不误删。
- 重命名：文件、目录、大小写、孤立线索、跨根、目标已存在、旧路径不存在。
- 目录重命名大子树：超过阈值走全量，不长时间阻塞。
- 全量扫描：删除延迟确认、部分目录失败不误删、扫描期间新增不丢、扫描后脏目录补处理。
- 并发：watcher 高频标脏时 worker 不阻塞、不重复产出事件、内存有界。
