//! 单写者引擎：持有索引、消费 watcher 消息、驱动定时全量校验、稳定性检查与事件合批。
//!
//! 关键设计（`docs/architecture.md` §2、`docs/agent-guides/scheduler-and-offline.md`）：
//!
//! - **IO 不阻塞命令循环。** 所有可能访问 SMB 的调用（目录枚举、stat、根探测）都通过
//!   `spawn_blocking` 提交到阻塞线程池，主循环只做 `select!` 与纯内存计算。因此
//!   `stop_scan` / `update_config` / `search_files` 在长扫描期间依然能立刻响应。
//! - **全量校验可取消且流式提交。** 枚举逐目录流式回调，边 diff 边限批提交，避免
//!   “旧索引 + 新树 + 新树克隆”三份数据同时驻留；扫描过程中每批之后 `await`，
//!   既让出运行时也检查取消标志。
//! - **降级显式且粘滞。** watcher 启动失败 / 通知不支持时把根标为 `PollOnly`，全量校验
//!   成功**不会**清掉该标记；只有重建 watcher 成功才恢复 `Notify`。
//! - **事件只是线索。** 所有变更结论来自索引差集；watcher 只提供脏目录与重命名线索。

use crate::config::ScanConfig;
use crate::emit::EventBatcher;
use crate::exclude::ExcludeRules;
use crate::history::ChangeHistory;
use crate::index::{builder, IndexStore};
use crate::model::{
    ChangeDto, ChangeKind, ChangeSet, FileEntry, RootStatus, ScanEvent, ScanState, ScanStatus,
    SearchHitDto, SignalMode,
};
use crate::offline::Backoff;
use crate::pathutil::{fold_path, is_within};
use crate::reconcile::{
    self,
    stability::{PendingKind, PendingOutcome, PendingQueue},
};
use crate::scheduler::{aggregate_state, FullScanSchedule};
use crate::watcher::{self, OverflowSignal, WatcherHandle, WatcherMsg};
use crate::winfs;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{self, Receiver, Sender, UnboundedReceiver, UnboundedSender};

/// 脏目录上限；触顶时整根降级为“根脏 + 全量校验”。
const DIRTY_CAP: usize = 50_000;
/// 重命名线索上限；触顶时整根降级为全量校验。
const RENAME_CAP: usize = 20_000;
/// 最近变更环形缓冲上限。
const RECENT_CAP: usize = 1_000;
/// 每个 tick 处理的脏目录数上限。
const DIRTY_BUDGET_PER_TICK: usize = 64;
/// 每个 tick 处理的重命名线索数上限。
const RENAME_BUDGET_PER_TICK: usize = 32;
/// watcher 消息通道容量：有界。满时 watcher 侧丢弃提示并补发 `Untrusted`，
/// 引擎随后做一次全量校验兜底。
const WATCHER_CHANNEL_CAP: usize = 4_096;
/// 稳定性检查节奏。
const PENDING_TICK: Duration = Duration::from_secs(2);
/// 每轮稳定性检查最多 stat 的路径数，避免一次性阻塞过久。
const PENDING_STAT_BUDGET: usize = 4_000;
/// 状态发布节奏。
const STATUS_PUBLISH_INTERVAL: Duration = Duration::from_secs(1);
/// 主循环 tick。
const TICK_INTERVAL: Duration = Duration::from_millis(100);
/// 单次全量校验每提交多少个目录后让出一次运行时。
const FULL_SCAN_YIELD_EVERY: usize = 64;
/// 降级为仅轮询后，尝试重建 watcher 的最短间隔。
const REWATCH_INTERVAL: Duration = Duration::from_secs(60);

/// 事件出口抽象，便于脱离 Tauri 测试。
pub trait EventSink: Send + Sync {
    fn emit(&self, event: ScanEvent);
}

impl<F> EventSink for F
where
    F: Fn(ScanEvent) + Send + Sync,
{
    fn emit(&self, event: ScanEvent) {
        self(event);
    }
}

pub struct EngineHandle {
    cmd_tx: UnboundedSender<EngineCommand>,
    status: Arc<RwLock<ScanStatus>>,
    recent: Arc<Mutex<VecDeque<ChangeDto>>>,
    history: Arc<Mutex<Option<ChangeHistory>>>,
    join: Option<tokio::task::JoinHandle<()>>,
}

/// 只读命令客户端：不含 `JoinHandle`，可在不持有引擎锁的情况下 `await`。
#[derive(Clone)]
pub struct EngineSearchClient {
    cmd_tx: UnboundedSender<EngineCommand>,
}

impl EngineSearchClient {
    pub async fn search(&self, query: String, limit: usize) -> Result<Vec<SearchHitDto>, String> {
        let (reply, response) = tokio::sync::oneshot::channel();
        self.cmd_tx
            .send(EngineCommand::Search {
                query,
                limit,
                reply,
            })
            .map_err(|_| "engine is not running".to_string())?;
        response
            .await
            .map_err(|_| "engine is not running".to_string())?
    }
}

impl EngineHandle {
    pub fn status(&self) -> ScanStatus {
        self.status
            .read()
            .map(|status| status.clone())
            .unwrap_or_default()
    }

    pub fn recent(&self, limit: usize) -> Vec<ChangeDto> {
        let limit = limit.clamp(1, RECENT_CAP);
        self.recent
            .lock()
            .map(|recent| recent.iter().take(limit).cloned().collect())
            .unwrap_or_default()
    }

    /// 清空磁盘上的变更历史（最近变更环形缓冲保留，供当前会话继续使用）。
    pub fn clear_history(&self) -> Result<(), String> {
        let mut guard = self
            .history
            .lock()
            .map_err(|_| "history lock poisoned".to_string())?;
        match guard.as_mut() {
            Some(history) => {
                history.clear();
                Ok(())
            }
            None => Ok(()),
        }
    }

    /// 历史文件的写入错误（若有），供诊断面板展示。
    pub fn history_error(&self) -> Option<String> {
        self.history.lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .and_then(|h| h.last_error().map(str::to_owned))
        })
    }

    pub fn rescan(&self, root: Option<String>) -> Result<(), String> {
        let root = root.map(PathBuf::from);
        self.cmd_tx
            .send(EngineCommand::Rescan(root))
            .map_err(|_| "engine is not running".to_string())
    }

    pub fn update_config(&self, config: ScanConfig) -> Result<(), String> {
        self.cmd_tx
            .send(EngineCommand::UpdateConfig(Box::new(config)))
            .map_err(|_| "engine is not running".to_string())
    }

    /// 暂停 / 恢复：暂停时不做增量补扫与定时全量校验，索引保持不变。
    pub fn set_paused(&self, paused: bool) -> Result<(), String> {
        self.cmd_tx
            .send(EngineCommand::SetPaused(paused))
            .map_err(|_| "engine is not running".to_string())
    }

    /// 在引擎线程上查询索引，天然与索引写入串行。
    pub async fn search(&self, query: String, limit: usize) -> Result<Vec<SearchHitDto>, String> {
        self.search_client().search(query, limit).await
    }

    pub fn search_client(&self) -> EngineSearchClient {
        EngineSearchClient {
            cmd_tx: self.cmd_tx.clone(),
        }
    }

    pub async fn stop(mut self) {
        let _ = self.cmd_tx.send(EngineCommand::Stop);
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

impl Drop for EngineHandle {
    fn drop(&mut self) {
        if self.join.is_some() {
            let _ = self.cmd_tx.send(EngineCommand::Stop);
        }
    }
}

pub struct Engine;

impl Engine {
    pub async fn start(
        config: ScanConfig,
        sink: Arc<dyn EventSink>,
    ) -> Result<EngineHandle, String> {
        Self::start_with_history(config, sink, None).await
    }

    /// `history_path` 为 `Some` 时把已确认变更追加到 JSONL，并可从其中恢复最近记录。
    pub async fn start_with_history(
        config: ScanConfig,
        sink: Arc<dyn EventSink>,
        history_path: Option<PathBuf>,
    ) -> Result<EngineHandle, String> {
        let config = config.for_start().map_err(|error| error.to_string())?;
        // 命令通道保持无界：容量只有 256，但命令可能来自多个 IPC 调用，有界会让
        // `try_send` 失败并把错误抛给用户。真正的“有界”约束在 watcher 通道与各队列上。
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (watcher_tx, watcher_rx) = mpsc::channel(WATCHER_CHANNEL_CAP);
        let status = Arc::new(RwLock::new(ScanStatus {
            state: Some(ScanState::Indexing),
            detail: Some("正在建立索引".to_string()),
            ..ScanStatus::default()
        }));
        let cancel = Arc::new(AtomicBool::new(false));
        // 恢复最近的持久化变更（新的在前），供前端启动时立即展示历史。
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let history = match history_path {
            Some(path) => {
                if let Ok(records) =
                    crate::history::read_history(&path, crate::history::HISTORY_RESTORE_LIMIT)
                {
                    let mut restored = recent.lock().expect("fresh mutex");
                    // `read_history` 最旧在前；`recent` 是新的在前。
                    for record in records.into_iter().rev() {
                        restored.push_back(record);
                    }
                }
                Arc::new(Mutex::new(Some(ChangeHistory::open(path))))
            }
            None => Arc::new(Mutex::new(None)),
        };

        sink.emit(ScanEvent::status(
            ScanState::Indexing,
            Some("正在建立索引".to_string()),
        ));

        let mut runtime = Runtime::new(
            config,
            sink,
            status.clone(),
            recent.clone(),
            history.clone(),
            watcher_tx,
            watcher_rx,
            cmd_rx,
            cancel,
        );
        let join = tokio::spawn(async move {
            runtime.run().await;
        });

        Ok(EngineHandle {
            cmd_tx,
            status,
            recent,
            history,
            join: Some(join),
        })
    }
}

#[derive(Debug)]
enum EngineCommand {
    Stop,
    Rescan(Option<PathBuf>),
    UpdateConfig(Box<ScanConfig>),
    SetPaused(bool),
    Search {
        query: String,
        limit: usize,
        reply: tokio::sync::oneshot::Sender<Result<Vec<SearchHitDto>, String>>,
    },
}

struct RootRuntime {
    root: PathBuf,
    state: ScanState,
    /// 通知不可信（溢出 / 解析损坏）：继续增量补扫，但每个脏目录都跳过删除判定。
    untrusted: bool,
    /// 索引超限后停止监控（软停止）。
    disabled: bool,
    /// 信号来源模式：与 `untrusted` 不同，它跨全量校验保持，只有重建 watcher 才清除。
    signal_mode: SignalMode,
    watcher: Option<WatcherHandle>,
    /// 与当前 watcher 共享的通道满信号；由引擎周期性 `take()` 并升级为全量校验。
    overflow: Option<Arc<OverflowSignal>>,
    dirty: VecDeque<PathBuf>,
    dirty_keys: HashSet<PathBuf>,
    rename_hints: VecDeque<(PathBuf, PathBuf)>,
    pending_tick: Instant,
    schedule: FullScanSchedule,
    backoff: Backoff,
    next_retry: Option<Instant>,
    /// 降级为仅轮询后下一次尝试重建 watcher 的时间。
    next_rewatch: Option<Instant>,
    last_full_scan_at: Option<String>,
    last_scan_ms: Option<u64>,
    detail: Option<String>,
    skipped_deletes: u64,
    readdir_failures: u64,
    untrusted_count: u64,
    degraded_count: u64,
}

impl RootRuntime {
    fn new(root: PathBuf, config: &ScanConfig) -> Self {
        Self {
            root,
            state: ScanState::Indexing,
            untrusted: false,
            disabled: false,
            signal_mode: SignalMode::Notify,
            watcher: None,
            overflow: None,
            dirty: VecDeque::new(),
            dirty_keys: HashSet::new(),
            rename_hints: VecDeque::new(),
            pending_tick: Instant::now() + PENDING_TICK,
            schedule: FullScanSchedule::new(Duration::from_secs(config.poll_full_interval_secs)),
            backoff: Backoff::new(config.backoff_sequence()),
            next_retry: None,
            next_rewatch: None,
            last_full_scan_at: None,
            last_scan_ms: None,
            detail: None,
            skipped_deletes: 0,
            readdir_failures: 0,
            untrusted_count: 0,
            degraded_count: 0,
        }
    }

    /// 标记为仅轮询（粘滞，直到重建 watcher 成功）。
    fn degrade(&mut self, reason: String) {
        if self.signal_mode != SignalMode::PollOnly {
            self.signal_mode = SignalMode::PollOnly;
            self.degraded_count = self.degraded_count.saturating_add(1);
        }
        // 降级后仍然依赖定时全量校验，避免 detail 被后续扫描成功清空。
        self.detail = Some(reason);
        self.next_rewatch = Some(Instant::now() + REWATCH_INTERVAL);
    }

    fn push_dirty(&mut self, dir: PathBuf) {
        let key = fold_path(&dir);
        if self.dirty_keys.insert(key) {
            if self.dirty.len() >= DIRTY_CAP {
                // 触顶：丢弃细粒度脏目录并降级为“根脏 + 强制全量校验”，
                // 同时标记通知不可信，避免这个窗口内继续做删除判定。
                self.dirty.clear();
                self.dirty_keys.clear();
                self.dirty.push_back(self.root.clone());
                self.dirty_keys.insert(fold_path(&self.root));
                self.untrusted = true;
                self.untrusted_count = self.untrusted_count.saturating_add(1);
                self.detail = Some("脏目录积压过多，已降级为全量校验".to_string());
                self.schedule.force(Instant::now());
            } else {
                self.dirty.push_back(dir);
            }
        }
    }

    fn clear_dirty(&mut self) {
        self.dirty.clear();
        self.dirty_keys.clear();
        self.rename_hints.clear();
    }
}

/// 根扫描的三种语义。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanMode {
    /// 启动建树：索引为空，直接落库，不产出变更事件。
    Initial,
    /// 定时全量校验：逐目录 diff，产出变更。
    Full,
    /// 离线恢复：diff + `recovered` 补报标记。
    Recovering,
}

struct Runtime {
    config: ScanConfig,
    exclude: ExcludeRules,
    sink: Arc<dyn EventSink>,
    status: Arc<RwLock<ScanStatus>>,
    recent: Arc<Mutex<VecDeque<ChangeDto>>>,
    history: Arc<Mutex<Option<ChangeHistory>>>,
    roots: Vec<RootRuntime>,
    index: IndexStore,
    pending: PendingQueue,
    batcher: EventBatcher,
    watcher_tx: Sender<WatcherMsg>,
    watcher_rx: Receiver<WatcherMsg>,
    cmd_rx: UnboundedReceiver<EngineCommand>,
    cancel: Arc<AtomicBool>,
    shutting_down: bool,
    paused: bool,
    /// 全量扫描中被 50% 保护挂起、等待逐条 re-stat 确认的删除候选。
    pending_delete_candidates: Vec<(PathBuf, FileEntry)>,
    /// 本轮扫描新进入 Pending（新增 / 修改文件）的数量：用于 `missedCount`，
    /// 这些条目会在随后几个 tick 内逐个稳定确认。
    scan_pending_tracked: usize,
    last_flush: Instant,
    last_status_publish: Instant,
    last_announced: Option<(ScanState, Option<String>)>,
}

impl Runtime {
    #[allow(clippy::too_many_arguments)]
    fn new(
        config: ScanConfig,
        sink: Arc<dyn EventSink>,
        status: Arc<RwLock<ScanStatus>>,
        recent: Arc<Mutex<VecDeque<ChangeDto>>>,
        history: Arc<Mutex<Option<ChangeHistory>>>,
        watcher_tx: Sender<WatcherMsg>,
        watcher_rx: Receiver<WatcherMsg>,
        cmd_rx: UnboundedReceiver<EngineCommand>,
        cancel: Arc<AtomicBool>,
    ) -> Self {
        let roots = config
            .roots
            .iter()
            .cloned()
            .map(|root| RootRuntime::new(root, &config))
            .collect();
        let batcher = EventBatcher::new(&config);
        let pending = PendingQueue::new(config.stability_checks, 100_000);
        let exclude = config.exclude_rules();
        Self {
            config,
            exclude,
            sink,
            status,
            recent,
            history,
            roots,
            index: IndexStore::new(),
            pending,
            batcher,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            cancel,
            shutting_down: false,
            paused: false,
            pending_delete_candidates: Vec::new(),
            scan_pending_tracked: 0,
            last_flush: Instant::now(),
            last_status_publish: Instant::now(),
            last_announced: None,
        }
    }

    async fn run(&mut self) {
        self.start_watchers();
        for index in 0..self.roots.len() {
            if self.cancel.load(Ordering::Relaxed) {
                return;
            }
            self.build_root(index, ScanMode::Initial).await;
        }
        self.drain_watcher_messages();
        self.process_renames(RENAME_BUDGET_PER_TICK);
        self.process_dirty(DIRTY_BUDGET_PER_TICK);
        self.publish_status();
        self.emit_status_if_changed();

        let mut ticker = tokio::time::interval(TICK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            if self.shutting_down {
                break;
            }
            tokio::select! {
                _ = ticker.tick() => {
                    self.on_tick().await;
                }
                Some(command) = self.cmd_rx.recv() => {
                    // 命令可能触发会 `await` 的长任务（全量扫描），先处理再继续。
                    match command {
                        EngineCommand::Stop => {
                            self.shutdown();
                            break;
                        }
                        EngineCommand::Rescan(root) => {
                            self.request_rescan(root);
                        }
                        EngineCommand::UpdateConfig(config) => {
                            self.apply_config(*config);
                        }
                        EngineCommand::SetPaused(paused) => {
                            self.set_paused(paused);
                        }
                        EngineCommand::Search { query, limit, reply } => {
                            let _ = reply.send(Ok(self.search_index(&query, limit)));
                        }
                    }
                }
                Some(message) = self.watcher_rx.recv() => {
                    self.handle_watcher_msg(message);
                }
            }
        }
    }

    fn start_watchers(&mut self) {
        for index in 0..self.roots.len() {
            self.spawn_watcher(index);
        }
    }

    /// 为根创建 watcher；失败时标记为仅轮询并安排重建。
    fn spawn_watcher(&mut self, index: usize) {
        let root = self.roots[index].root.clone();
        match watcher::start(&root, self.watcher_tx.clone()) {
            Ok(handle) => {
                self.roots[index].overflow = Some(handle.overflow_signal());
                self.roots[index].watcher = Some(handle);
                if self.roots[index].signal_mode.is_poll_only() {
                    // 重建成功：恢复实时模式，清掉降级说明。
                    self.roots[index].signal_mode = SignalMode::Notify;
                    self.roots[index].next_rewatch = None;
                    self.roots[index].detail = None;
                    self.emit_status_if_changed();
                }
            }
            Err(error) => {
                self.roots[index].overflow = None;
                self.roots[index].degrade(format!("通知不可用，仅轮询：{error}"));
                self.emit_status_if_changed();
            }
        }
    }

    async fn on_tick(&mut self) {
        self.drain_watcher_messages();
        self.check_overflow_signals();
        // 重命名线索必须先于父目录差集：否则脏目录扫描会把改名拆成“删 + 增”。
        self.process_renames(RENAME_BUDGET_PER_TICK);
        self.process_dirty(DIRTY_BUDGET_PER_TICK);
        self.process_pending().await;
        self.check_schedules().await;
        self.flush_events();
        if self.last_status_publish.elapsed() >= STATUS_PUBLISH_INTERVAL {
            self.publish_status();
            self.last_status_publish = Instant::now();
        }
    }

    /// 检查 watcher 通道满信号：一旦溢出，升级为不可信并强制一次全量校验。
    fn check_overflow_signals(&mut self) {
        for root in &mut self.roots {
            let Some(signal) = &root.overflow else {
                continue;
            };
            if !signal.take() {
                continue;
            }
            root.untrusted = true;
            root.untrusted_count = root.untrusted_count.saturating_add(1);
            root.detail = Some("通知队列已满，等待全量校验".to_string());
            root.schedule.force(Instant::now());
        }
    }

    fn drain_watcher_messages(&mut self) {
        while let Ok(message) = self.watcher_rx.try_recv() {
            self.handle_watcher_msg(message);
        }
    }

    fn handle_watcher_msg(&mut self, message: WatcherMsg) {
        match message {
            WatcherMsg::Dirty { root, dir } => {
                if let Some(index) = self.root_index(&root) {
                    // 离线根已停 watcher；`Indexing`（建树 / 全量 / 恢复）期间仍要
                    // 接收并累积脏目录，补齐枚举与监听之间的时间差。
                    if self.roots[index].state == ScanState::Offline || self.roots[index].disabled {
                        return;
                    }
                    // 服务端 / 引擎都只允许根内路径进入脏队列。
                    if !is_within(&dir, &self.roots[index].root) {
                        self.roots[index].untrusted = true;
                        self.roots[index].untrusted_count =
                            self.roots[index].untrusted_count.saturating_add(1);
                        self.roots[index].schedule.force(Instant::now());
                        return;
                    }
                    self.roots[index].push_dirty(dir);
                }
            }
            WatcherMsg::Renamed { root, from, to } => {
                if let Some(index) = self.root_index(&root) {
                    if self.roots[index].state == ScanState::Offline || self.roots[index].disabled {
                        return;
                    }
                    let inside = is_within(&from, &self.roots[index].root)
                        && is_within(&to, &self.roots[index].root);
                    if !inside {
                        self.roots[index].untrusted = true;
                        self.roots[index].untrusted_count =
                            self.roots[index].untrusted_count.saturating_add(1);
                        self.roots[index].schedule.force(Instant::now());
                        return;
                    }
                    if self.roots[index].rename_hints.len() >= RENAME_CAP {
                        // 线索太多：放弃线索，整根走一次全量校验。
                        self.roots[index].rename_hints.clear();
                        self.roots[index].push_dirty(root.clone());
                        self.roots[index].untrusted = true;
                        self.roots[index].schedule.force(Instant::now());
                    } else {
                        self.roots[index].rename_hints.push_back((from, to));
                    }
                }
            }
            WatcherMsg::Untrusted { root, reason } => {
                if let Some(index) = self.root_index(&root) {
                    self.roots[index].untrusted = true;
                    self.roots[index].untrusted_count =
                        self.roots[index].untrusted_count.saturating_add(1);
                    self.roots[index].detail = Some(format!("通知不可信，等待全量校验：{reason}"));
                    self.roots[index].schedule.force(Instant::now());
                    self.emit_status_if_changed();
                }
            }
            WatcherMsg::Failed { root, error } => {
                if let Some(index) = self.root_index(&root) {
                    if self.roots[index].state != ScanState::Online {
                        // 离线 / 建树中：交给离线状态机，不要重复进入。
                        return;
                    }
                    self.enter_offline(index, error);
                }
            }
            WatcherMsg::Stopped { root } => {
                if self.shutting_down {
                    return;
                }
                if let Some(index) = self.root_index(&root) {
                    if self.roots[index].state == ScanState::Online {
                        self.enter_offline(index, "通知线程已退出".to_string());
                    }
                }
            }
        }
    }

    fn root_index(&self, path: &Path) -> Option<usize> {
        self.roots
            .iter()
            .position(|root| is_within(path, &root.root))
    }

    fn process_dirty(&mut self, budget: usize) {
        if self.paused {
            return;
        }
        let mut remaining = budget;
        for root_index in 0..self.roots.len() {
            while remaining > 0 {
                let dir = {
                    let root = &mut self.roots[root_index];
                    let dir = root.dirty.pop_front();
                    if let Some(dir) = &dir {
                        root.dirty_keys.remove(&fold_path(dir));
                    }
                    dir
                };
                let Some(dir) = dir else { break };
                if self.roots[root_index].state != ScanState::Online
                    || self.roots[root_index].disabled
                {
                    continue;
                }
                self.process_dirty_dir(root_index, dir);
                remaining -= 1;
            }
        }
    }

    fn process_dirty_dir(&mut self, root_index: usize, dir: PathBuf) {
        let root = self.roots[root_index].root.clone();
        // 纵深防御：脏目录必须仍在根内，否则拒绝读取并升级为全量校验。
        if !is_within(&dir, &root) {
            self.roots[root_index].untrusted = true;
            self.roots[root_index].untrusted_count =
                self.roots[root_index].untrusted_count.saturating_add(1);
            self.roots[root_index].schedule.force(Instant::now());
            return;
        }
        let old = self.index.shard(&dir);
        let entries = match winfs::read_dir_entries(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                self.roots[root_index].readdir_failures =
                    self.roots[root_index].readdir_failures.saturating_add(1);
                if error.kind() != std::io::ErrorKind::NotFound {
                    self.roots[root_index].detail =
                        Some(format!("读取 {} 失败：{error}", dir.display()));
                    self.roots[root_index].schedule.force(Instant::now());
                }
                return;
            }
        };

        let mut new_children = HashMap::with_capacity(entries.len());
        for (entry, _) in entries {
            if self.is_excluded(&root, &dir, &entry.name, entry.is_dir) {
                continue;
            }
            new_children.insert(crate::pathutil::fold_name(&entry.name), entry);
        }

        let old_children = old
            .as_ref()
            .map(|shard| shard.children.clone())
            .unwrap_or_default();
        let old_exists = old.is_some();
        // 通知不可信时不做删除判定：索引保留，等全量校验确认。
        let allow_deletes = old_exists
            && !self.roots[root_index].untrusted
            && !reconcile::skip_deletes(old_children.len(), new_children.len(), true, false);
        if old_exists && !allow_deletes {
            self.roots[root_index].skipped_deletes =
                self.roots[root_index].skipped_deletes.saturating_add(1);
            self.roots[root_index].schedule.force(Instant::now());
        }

        let changes = self.apply_children(
            root_index,
            &dir,
            &old_children,
            &new_children,
            allow_deletes,
        );
        let stored = if allow_deletes {
            new_children
        } else {
            // 跳过删除时保留旧条目，否则“空结果 vs 空结果”会让下次全量校验
            // 彻底丢失这次待确认的删除。
            let mut retained = new_children;
            for (key, entry) in &old_children {
                retained.entry(key.clone()).or_insert_with(|| entry.clone());
            }
            retained
        };
        let newly_added_dirs: Vec<PathBuf> = changes
            .iter()
            .filter_map(|(parent, kind)| match kind {
                ChangeKind::Added(entry) if entry.is_dir => Some(parent.join(&entry.name)),
                _ => None,
            })
            .collect();
        self.index.replace_shard(&dir, stored);
        self.push_changes(root_index, changes);
        // 新出现的目录内部可能已有文件（拖入 / 服务器侧整体复制）；只报一个空目录
        // 会让内部条目等到下次全量校验才出现，因此入队补扫一层子树。
        for added in newly_added_dirs {
            self.roots[root_index].push_dirty(added);
        }
    }

    /// 条目是否被排除规则命中。`parent` 是所在目录，`name` 是条目名。
    fn is_excluded(&self, root: &Path, parent: &Path, name: &str, is_dir: bool) -> bool {
        // 规则对“条目名”和“相对根路径”都生效：这样 `*.tmp` 能命中所有层级，
        // `docs\*.tmp` 也能只命中 docs 下；目录额外用尾部分隔符探测一次，便于
        // 在枚举阶段剪枝。
        self.exclude.matches_entry(root, parent, name, is_dir)
    }

    /// 应用一个目录的差集。调用方负责替换分片；这里只做 Pending 记账、子树清理
    /// 与事件生成。文件受稳定性队列约束，目录直接上报。
    fn apply_children(
        &mut self,
        root_index: usize,
        dir: &Path,
        old: &HashMap<String, FileEntry>,
        new: &HashMap<String, FileEntry>,
        allow_deletes: bool,
    ) -> Vec<(PathBuf, ChangeKind)> {
        let root = self.roots[root_index].root.clone();
        let diff = reconcile::diff_dir(old, new);
        let mut changes = Vec::new();

        for entry in diff.added {
            // 兜底过滤：任何写索引/进 Pending 的路径都不能命中排除规则。
            if self.is_excluded(&root, dir, &entry.name, entry.is_dir) {
                continue;
            }
            let path = dir.join(&entry.name);
            if entry.is_dir {
                changes.push((dir.to_path_buf(), ChangeKind::Added(entry)));
            } else {
                self.pending.track(path, PendingKind::Added, entry);
                self.scan_pending_tracked = self.scan_pending_tracked.saturating_add(1);
            }
        }

        for entry in diff.modified {
            if !entry.is_dir {
                if self.is_excluded(&root, dir, &entry.name, entry.is_dir) {
                    continue;
                }
                let path = dir.join(&entry.name);
                self.pending.track(path, PendingKind::Modified, entry);
                self.scan_pending_tracked = self.scan_pending_tracked.saturating_add(1);
            }
        }

        if allow_deletes {
            for entry in diff.removed {
                let path = dir.join(&entry.name);
                match self.pending.resolve(&path, None) {
                    PendingOutcome::Vanished {
                        kind: PendingKind::Added,
                        ..
                    } => {
                        // 从未宣告：静默丢弃。
                    }
                    PendingOutcome::Vanished {
                        kind: PendingKind::Modified,
                        ..
                    } => {
                        changes.push((
                            dir.to_path_buf(),
                            ChangeKind::Removed {
                                name: entry.name.clone(),
                                is_dir: entry.is_dir,
                            },
                        ));
                    }
                    _ => {
                        if entry.is_dir {
                            self.index.remove_subtree(&path);
                            self.remove_pending_prefix(&path);
                        }
                        changes.push((
                            dir.to_path_buf(),
                            ChangeKind::Removed {
                                name: entry.name.clone(),
                                is_dir: entry.is_dir,
                            },
                        ));
                    }
                }
            }
        }

        changes.sort_by_key(|change| change_name(&change.1));
        changes
    }

    fn process_renames(&mut self, budget: usize) {
        if self.paused {
            return;
        }
        let mut remaining = budget;
        for root_index in 0..self.roots.len() {
            if self.roots[root_index].disabled || self.roots[root_index].state == ScanState::Offline
            {
                self.roots[root_index].rename_hints.clear();
                continue;
            }
            while remaining > 0 {
                let hint = self.roots[root_index].rename_hints.pop_front();
                let Some((from, to)) = hint else { break };
                self.process_rename(root_index, from, to);
                remaining -= 1;
            }
        }
    }

    fn process_rename(&mut self, root_index: usize, from: PathBuf, to: PathBuf) {
        let root = self.roots[root_index].root.clone();
        if !is_within(&from, &root) || !is_within(&to, &root) {
            self.roots[root_index].untrusted = true;
            self.roots[root_index].schedule.force(Instant::now());
            return;
        }
        let Some(to_entry) = winfs::stat_entry(&to).ok().flatten() else {
            self.mark_parents_dirty(root_index, &from, &to);
            return;
        };
        let Some(from_parent) = from.parent().map(Path::to_path_buf) else {
            return;
        };
        let Some(to_parent) = to.parent().map(Path::to_path_buf) else {
            return;
        };
        let Some(from_name) = from
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
        else {
            return;
        };
        let old_entry = self.index.find_child(&from_parent, &from_name);
        if old_entry.is_none() {
            self.mark_parents_dirty(root_index, &from, &to);
            return;
        }

        // 目标命中排除规则：旧路径从索引移除，但不把新路径写进索引、也不发事件。
        if self.is_excluded(&root, &to_parent, &to_entry.name, to_entry.is_dir) {
            self.index.remove_child(&from_parent, &from_name);
            if old_entry.as_ref().is_some_and(|entry| entry.is_dir) {
                self.index.remove_subtree(&from);
            }
            self.remove_pending_prefix(&from);
            self.mark_parents_dirty(root_index, &from, &to);
            return;
        }

        self.index.remove_child(&from_parent, &from_name);
        self.index.upsert_child(&to_parent, to_entry.clone());
        if to_entry.is_dir && from != to && self.index.rename_subtree(&from, &to, 5_000).is_err() {
            // 子树太大：放弃原子重写，交给全量校验。
            self.roots[root_index].untrusted = true;
            self.roots[root_index].schedule.force(Instant::now());
        }
        self.pending.rename_prefix(&from, &to);
        let change = ChangeKind::Moved {
            from: from.clone(),
            to: to.clone(),
            is_dir: to_entry.is_dir,
        };
        self.push_changes(root_index, vec![(to_parent.clone(), change)]);
        // 目标目录内部的条目也要补扫（跨目录移动整个子树时）。
        if to_entry.is_dir {
            self.roots[root_index].push_dirty(to.clone());
        }
        self.mark_parents_dirty(root_index, &from, &to);
    }

    fn mark_parents_dirty(&mut self, root_index: usize, from: &Path, to: &Path) {
        if let Some(parent) = from.parent() {
            self.roots[root_index].push_dirty(parent.to_path_buf());
        }
        if let Some(parent) = to.parent() {
            self.roots[root_index].push_dirty(parent.to_path_buf());
        }
    }

    /// 稳定性检查。stat 全部在阻塞线程池执行，主循环只做内存记账。
    async fn process_pending(&mut self) {
        if self.paused {
            return;
        }
        let now = Instant::now();
        if self.roots.iter().all(|root| now < root.pending_tick) {
            return;
        }
        for root in &mut self.roots {
            if now >= root.pending_tick {
                root.pending_tick = now + PENDING_TICK;
            }
        }

        // 只取有上限的一批，且只挑在线根的路径：离线根保留 Pending 不动，
        // 避免对不可达共享反复发 stat 把阻塞线程池与 tick 拖住。
        let paths: Vec<PathBuf> = self
            .pending
            .display_paths()
            .filter(|path| {
                self.root_index(path)
                    .is_some_and(|index| self.roots[index].state == ScanState::Online)
            })
            .take(PENDING_STAT_BUDGET)
            .map(|path| path.to_path_buf())
            .collect();
        if paths.is_empty() {
            return;
        }

        let stats = tokio::task::spawn_blocking(move || {
            paths
                .into_iter()
                .map(|path| {
                    let current = classify_stat(winfs::stat_entry(&path));
                    (path, current)
                })
                .collect::<Vec<(PathBuf, Option<Option<FileEntry>>)>>()
        })
        .await
        .unwrap_or_default();

        for (path, current) in stats {
            // 若根在等待期间掉线，保留 Pending 等下一轮；绝不能把“离线”当“消失”。
            let Some(root_index) = self.root_index(&path) else {
                self.pending.remove(&path);
                continue;
            };
            if self.roots[root_index].state != ScanState::Online {
                continue;
            }
            let Some(current) = current else {
                // stat 失败但非 NotFound：保留 Pending，记录异常，下轮重试；
                // 绝不据此判定删除（不变量：不确定就不删）。
                self.roots[root_index].readdir_failures =
                    self.roots[root_index].readdir_failures.saturating_add(1);
                continue;
            };
            let outcome = self.pending.resolve(&path, current);
            match outcome {
                PendingOutcome::None => {}
                PendingOutcome::Confirmed { path, kind, entry } => {
                    let Some(root_index) = self.root_index(&path) else {
                        continue;
                    };
                    let parent = path
                        .parent()
                        .map(Path::to_path_buf)
                        .unwrap_or_else(|| self.roots[root_index].root.clone());
                    // 规则可能在条目等待确认期间被热更新：命中排除就不写索引、不发事件。
                    let root = self.roots[root_index].root.clone();
                    if self.is_excluded(&root, &parent, &entry.name, entry.is_dir) {
                        continue;
                    }
                    self.index.upsert_child(&parent, entry.clone());
                    let change = match kind {
                        PendingKind::Added => ChangeKind::Added(entry),
                        PendingKind::Modified => ChangeKind::Modified(entry),
                    };
                    self.push_changes(root_index, vec![(parent, change)]);
                }
                PendingOutcome::Vanished { path, kind } => {
                    let Some(root_index) = self.root_index(&path) else {
                        continue;
                    };
                    let Some(parent) = path.parent().map(Path::to_path_buf) else {
                        continue;
                    };
                    let name = path
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    self.index.remove_child(&parent, &name);
                    if kind == PendingKind::Modified {
                        let change = ChangeKind::Removed {
                            name,
                            is_dir: false,
                        };
                        self.push_changes(root_index, vec![(parent, change)]);
                    }
                }
            }
        }
    }

    async fn check_schedules(&mut self) {
        if self.paused {
            return;
        }
        let now = Instant::now();
        for index in 0..self.roots.len() {
            if self.roots[index].disabled {
                continue;
            }
            match self.roots[index].state {
                ScanState::Online => {
                    // 降级根定期尝试重建 watcher，恢复实时信号。
                    if self.roots[index].signal_mode.is_poll_only() {
                        let due = self.roots[index]
                            .next_rewatch
                            .map(|at| now >= at)
                            .unwrap_or(true);
                        if due && self.roots[index].watcher.is_none() {
                            self.spawn_watcher(index);
                        }
                    }
                    if self.roots[index].schedule.due(now) {
                        self.build_root(index, ScanMode::Full).await;
                    }
                }
                ScanState::Offline => {
                    if let Some(next_retry) = self.roots[index].next_retry {
                        if now >= next_retry {
                            self.try_recover(index).await;
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// 根探测：在阻塞线程池里访问共享根，避免 SMB 超时阻塞主循环。
    async fn probe_root(&self, root: &Path) -> Result<(), String> {
        let root = root.to_path_buf();
        tokio::task::spawn_blocking(move || {
            winfs::attributes(&root)
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .await
        .unwrap_or_else(|error| Err(error.to_string()))
    }

    async fn try_recover(&mut self, index: usize) {
        let root = self.roots[index].root.clone();
        match self.probe_root(&root).await {
            Ok(()) => {
                self.roots[index].state = ScanState::Indexing;
                self.roots[index].detail = Some("恢复连接，正在补报".to_string());
                self.emit_status_if_changed();
                if self.roots[index].watcher.is_none() {
                    self.spawn_watcher(index);
                }
                self.build_root(index, ScanMode::Recovering).await;
            }
            Err(error) => {
                let delay = self.roots[index].backoff.next_delay();
                self.roots[index].next_retry = Some(Instant::now() + delay);
                self.roots[index].detail = Some(format!("共享仍不可达：{error}"));
                self.publish_status();
            }
        }
    }

    /// 执行一次根扫描。
    ///
    /// - `mode = Initial`：启动建树，分片直接写入索引，**不产出变更事件**
    ///   （否则启动时会把整棵树当成“新增”刷屏）；
    /// - `mode = Recovering`：离线恢复，先补报 `recovered` 再发变更；
    /// - `mode = Full`：定时全量校验，流式逐目录 diff 并限批提交。
    async fn build_root(&mut self, index: usize, mode: ScanMode) {
        if self.roots[index].disabled || self.shutting_down {
            return;
        }
        let initial = mode == ScanMode::Initial;
        let recovering = mode == ScanMode::Recovering;
        let started = Instant::now();
        self.roots[index].state = ScanState::Indexing;
        self.roots[index].detail = Some(if initial {
            "正在建立索引".to_string()
        } else {
            "全量校验中".to_string()
        });
        self.scan_pending_tracked = 0;
        self.emit_status_if_changed();

        let root = self.roots[index].root.clone();
        let max = self.config.max_entries_per_root;
        let exclude = self.exclude.clone();
        // 每次扫描一个独立的取消标志：`self.cancel` 是 stop / shutdown 的单向闩锁，
        // 不能复用来中止“暂停打断的扫描”。
        let scan_cancel = Arc::new(AtomicBool::new(false));
        let builder_cancel = Arc::clone(&scan_cancel);

        // 流式扫描：枚举在阻塞线程池，逐目录把分片交给这里 diff。
        let (tx, mut rx) = mpsc::channel::<builder::BuildStep>(64);
        let handle = tokio::task::spawn_blocking(move || {
            builder::stream(&root, max, &builder_cancel, &exclude, |step| {
                // 通道满时阻塞枚举线程是期望行为：把背压传回扫描，而不是堆积内存。
                let _ = tx.blocking_send(step);
            })
        });

        let mut failed_dirs: Vec<PathBuf> = Vec::new();
        let mut batch: Vec<crate::index::DirShard> = Vec::new();
        let mut change_count = 0usize;
        let mut any_shard = false;
        let mut oversize = false;
        let mut cancelled = false;

        // 扫描期间也要响应停止、暂停与搜索：否则 `stop_scan` 会一直排在主循环的
        // `select!` 之外，等整个扫描结束才被处理（SMB 卡住时表现为界面挂死）。
        // 搜索只读内存索引，直接返回；其余会改状态的命令排队，扫描结束后按序回放。
        let mut stop_requested = false;
        let mut paused_abort = false;
        // 扫描期间收到的其他命令：扫描结束后按原顺序回放。
        let mut deferred: Vec<EngineCommand> = Vec::new();
        loop {
            tokio::select! {
                received = rx.recv() => {
                    let Some(step) = received else { break };
                    if self.cancel.load(Ordering::Relaxed) || scan_cancel.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    match step {
                        builder::BuildStep::Shard(shard) => {
                            any_shard = true;
                            batch.push(shard);
                            if batch.len() >= FULL_SCAN_YIELD_EVERY {
                                change_count += self.commit_scan_batch(index, &mut batch, mode);
                            }
                        }
                        builder::BuildStep::Failed(dir) => failed_dirs.push(dir),
                    }
                }
                command = self.cmd_rx.recv() => {
                    match command {
                        Some(EngineCommand::Stop) => {
                            // 置位取消标志：枚举线程在下一个取消点退出。
                            self.cancel.store(true, Ordering::Relaxed);
                            scan_cancel.store(true, Ordering::Relaxed);
                            stop_requested = true;
                            cancelled = true;
                            break;
                        }
                        Some(EngineCommand::SetPaused(paused)) => {
                            self.set_paused(paused);
                            // 初始建树不产出事件，也不应被打断（否则半成品索引会在
                            // 恢复后的全量校验里把整棵树误报成新增）；全量 / 恢复扫描
                            // 暂停时立刻中止，避免暂停期间继续产出变更事件。
                            if paused && !initial {
                                scan_cancel.store(true, Ordering::Relaxed);
                                paused_abort = true;
                                cancelled = true;
                                break;
                            }
                        }
                        Some(EngineCommand::Search { query, limit, reply }) => {
                            let _ = reply.send(Ok(self.search_index(&query, limit)));
                        }
                        // 其他命令留到扫描结束后处理：存起来再按时序回放，
                        // 避免在扫描中途改变根集合或并发触发第二次扫描。
                        Some(other) => deferred.push(other),
                        None => break,
                    }
                }
                Some(message) = self.watcher_rx.recv() => {
                    // 扫描期间持续消费 watcher 消息，避免有界通道被灌满后丢提示。
                    self.handle_watcher_msg(message);
                }
            }
        }
        // 先丢弃接收端：提前退出（Stop / 暂停）时枚举线程可能正阻塞在
        // `blocking_send` 上，丢弃 rx 让它立刻返回并在下一个取消点退出，避免
        // `handle.await` 死锁。
        drop(rx);
        // 枚举线程即使因取消提前结束，也要 join 掉，避免后台线程继续跑。
        let summary = match handle.await {
            Ok(summary) => summary,
            Err(error) => {
                self.roots[index].detail = Some(format!("全量校验失败：{error}"));
                self.enter_offline(index, "全量校验失败".to_string());
                return;
            }
        };
        oversize |= summary.oversize;
        cancelled |= summary.cancelled;

        if stop_requested {
            self.shutdown();
            return;
        }
        // 回放扫描期间积压的命令（Stop / 搜索已在上面单独处理）。重扫请求只标记
        // 调度，由下一次 `check_schedules` 统一执行，避免在扫描尾部递归开新扫描。
        let _ = self.apply_deferred_commands(deferred);
        if paused_abort {
            // 暂停打断了本次扫描：不宣告数据完整、不 flush 任何已累积事件。
            if recovering {
                // 恢复补报被暂停：回到离线（停 watcher、清脏队列），恢复后重新走恢复流程。
                if let Some(mut watcher) = self.roots[index].watcher.take() {
                    watcher.stop();
                }
                self.roots[index].overflow = None;
                self.roots[index].clear_dirty();
                self.roots[index].state = ScanState::Offline;
                self.roots[index].next_retry = Some(Instant::now());
                self.roots[index].detail = Some("已暂停，恢复后重新补报".to_string());
            } else {
                self.roots[index].state = ScanState::Online;
                self.roots[index].detail = Some("已暂停，恢复后将重新校验".to_string());
                self.roots[index].schedule.force(Instant::now());
            }
            self.emit_status_if_changed();
            return;
        }
        if cancelled || self.shutting_down {
            // 取消的扫描不能当成完整结果：不清理、不宣告 online 数据完整。
            self.roots[index].state = ScanState::Online;
            self.roots[index].detail = Some("扫描已取消，将重新校验".to_string());
            self.roots[index].schedule.force(Instant::now());
            self.emit_status_if_changed();
            return;
        }

        if !any_shard && !failed_dirs.is_empty() {
            if recovering {
                self.enter_offline(index, "恢复校验失败".to_string());
            } else if initial {
                self.enter_offline(index, "无法访问共享根目录".to_string());
            } else {
                self.enter_offline(index, "全量校验失败".to_string());
            }
            return;
        }

        // 提交最后一批，并逐条确认被 50% 保护挂起的删除候选。
        change_count += self.commit_scan_batch(index, &mut batch, mode);
        change_count += self.confirm_pending_deletes().await;

        if oversize {
            self.roots[index].state = ScanState::Online;
            self.roots[index].disabled = true;
            self.roots[index].detail = Some(format!(
                "索引超过 {} 条上限，已停止监控；请缩小根目录范围",
                self.config.max_entries_per_root
            ));
            self.emit_status_if_changed();
            return;
        }

        if recovering {
            let root = self.roots[index].root.clone();
            // 补报路径数要包含本次进入 Pending 的新增 / 修改文件——它们会在随后
            // 几个 tick 内确认上报，只算立即发出的目录变更会明显偏小。
            let missed = change_count + self.scan_pending_tracked;
            self.batcher.push_recovery(&root, missed);
        }
        // 恢复与全量的变更必须先于 `online` 到达前端：强制 flush，且顺序固定为
        // `recovered`（batcher 内已排首位）→ 变更 → `status: online`。
        self.force_flush_events();
        self.roots[index].state = ScanState::Online;
        self.roots[index].untrusted = false;
        self.roots[index].backoff.reset();
        self.roots[index].next_retry = None;
        self.roots[index].last_full_scan_at = Some(now_rfc3339());
        self.roots[index].last_scan_ms = Some(started.elapsed().as_millis() as u64);
        self.roots[index].schedule.mark_done(Instant::now());
        self.roots[index].detail = self.compose_detail(index, failed_dirs.len());
        // 扫描期间 watcher 通道若溢出，补一次强制全量校验（详情保留在 detail）。
        self.check_overflow_signals();
        self.publish_status();
        self.emit_status_if_changed();
    }

    /// 组合根状态说明：降级为仅轮询时必须始终可见，不能被扫描成功清掉。
    fn compose_detail(&self, index: usize, failed_dirs: usize) -> Option<String> {
        let poll_only = self.roots[index].signal_mode.is_poll_only();
        match (failed_dirs, poll_only) {
            (0, false) => None,
            (0, true) => Some("通知不可用，仅轮询".to_string()),
            (failed, false) => Some(format!("{failed} 个子目录不可读")),
            (failed, true) => Some(format!("{failed} 个子目录不可读；通知不可用，仅轮询")),
        }
    }

    /// 提交一批全量扫描分片：逐目录 diff + 替换分片。返回产出的变更数。
    ///
    /// 全量扫描是删除的**确认权威**，但与增量一样遵守“不确定就不删”：
    ///
    /// - 目录枚举成功且未被 50% 保护拦下 → 正常判定删除；
    /// - 被 50% 保护拦下（疑似 SMB 瞬时残缺）→ 先不删，把缺失条目记入
    ///   `pending_delete_candidates`，扫描结束后逐条 re-stat 确认。这样
    ///   `1 -> 0` 这种小目录删除不会陷入“跳过 → 全量 → 再跳过”的死循环。
    fn commit_scan_batch(
        &mut self,
        index: usize,
        batch: &mut Vec<crate::index::DirShard>,
        mode: ScanMode,
    ) -> usize {
        let mut count = 0usize;
        let root = self.roots[index].root.clone();
        for mut shard in batch.drain(..) {
            // 兜底过滤：枚举层已过滤，这里再保证任何进入索引的分片不含排除项
            // （例如规则在扫描期间被热更新）。
            let shard_path = shard.path.clone();
            shard.children.retain(|_, entry| {
                !self.is_excluded(&root, &shard_path, &entry.name, entry.is_dir)
            });
            if mode == ScanMode::Initial {
                // 启动建树：索引为空，直接落库，不产生“全部新增”事件。
                self.index.replace_shard(&shard.path, shard.children);
                continue;
            }
            // 索引里没有该目录的分片（全新目录、或离线恢复后首次枚举）时，
            // 旧集合视为空：这样里面的条目会作为新增产出，而不是被静默吞掉。
            let old_children = self
                .index
                .shard(&shard.path)
                .map(|old| old.children)
                .unwrap_or_default();
            let suspicious =
                reconcile::skip_deletes(old_children.len(), shard.children.len(), true, false);
            if suspicious {
                self.roots[index].skipped_deletes =
                    self.roots[index].skipped_deletes.saturating_add(1);
                for (key, entry) in &old_children {
                    if !shard.children.contains_key(key) {
                        self.pending_delete_candidates
                            .push((shard.path.clone(), entry.clone()));
                    }
                }
            }
            let changes = self.apply_children(
                index,
                &shard.path,
                &old_children,
                &shard.children,
                !suspicious,
            );
            count += changes.len();
            let stored = if suspicious {
                let mut retained = shard.children;
                for (key, entry) in &old_children {
                    retained.entry(key.clone()).or_insert_with(|| entry.clone());
                }
                retained
            } else {
                shard.children
            };
            self.index.replace_shard(&shard.path, stored);
            self.push_changes(index, changes);
        }
        count
    }

    /// 逐条确认全量扫描期间被 50% 保护挂起的候选删除。
    ///
    /// 只有 re-stat 明确返回“不存在”才判定删除；IO 错误一律保留索引并把该根重新
    /// 排入全量校验。确认在阻塞线程池执行，不阻塞主循环。
    async fn confirm_pending_deletes(&mut self) -> usize {
        if self.pending_delete_candidates.is_empty() {
            return 0;
        }
        let candidates = std::mem::take(&mut self.pending_delete_candidates);
        let stats = tokio::task::spawn_blocking(move || {
            candidates
                .into_iter()
                .map(|(parent, entry)| {
                    let path = parent.join(&entry.name);
                    // `stat_entry` 用 `Ok(None)` 表示“明确不存在”。
                    let exists = match winfs::stat_entry(&path) {
                        Ok(None) => Some(false),
                        Ok(Some(_)) => Some(true),
                        Err(_) => None,
                    };
                    (parent, entry, exists)
                })
                .collect::<Vec<(PathBuf, FileEntry, Option<bool>)>>()
        })
        .await
        .unwrap_or_default();

        let mut removed = 0usize;
        let mut uncertain = false;
        for (parent, entry, exists) in stats {
            match exists {
                Some(false) => {
                    let Some(index) = self.root_index(&parent) else {
                        continue;
                    };
                    let path = parent.join(&entry.name);
                    let outcome = self.pending.resolve(&path, None);
                    match outcome {
                        PendingOutcome::Vanished {
                            kind: PendingKind::Added,
                            ..
                        } => {
                            // 从未宣告：静默丢弃，不留索引。
                            self.index.remove_child(&parent, &entry.name);
                        }
                        PendingOutcome::Vanished {
                            kind: PendingKind::Modified,
                            ..
                        } => {
                            self.index.remove_child(&parent, &entry.name);
                            let change = ChangeKind::Removed {
                                name: entry.name.clone(),
                                is_dir: entry.is_dir,
                            };
                            self.push_changes(index, vec![(parent.clone(), change)]);
                            removed += 1;
                        }
                        PendingOutcome::None | PendingOutcome::Confirmed { .. } => {
                            if entry.is_dir {
                                self.index.remove_subtree(&path);
                                self.remove_pending_prefix(&path);
                            }
                            self.index.remove_child(&parent, &entry.name);
                            let change = ChangeKind::Removed {
                                name: entry.name.clone(),
                                is_dir: entry.is_dir,
                            };
                            self.push_changes(index, vec![(parent.clone(), change)]);
                            removed += 1;
                        }
                    }
                }
                Some(true) => {
                    // 条目仍在：本次枚举残缺，索引保持原样。
                }
                None => uncertain = true,
            }
        }
        if uncertain {
            for runtime in &mut self.roots {
                if runtime.state == ScanState::Online {
                    runtime.schedule.force(Instant::now());
                }
            }
        }
        removed
    }

    /// 回放扫描期间积压的命令。返回是否需要立即再执行一次全量校验。
    fn apply_deferred_commands(&mut self, deferred: Vec<EngineCommand>) -> bool {
        let mut rescan = false;
        for command in deferred {
            match command {
                EngineCommand::SetPaused(paused) => self.set_paused(paused),
                EngineCommand::Rescan(root) => {
                    self.request_rescan(root);
                    rescan = true;
                }
                EngineCommand::UpdateConfig(config) => self.apply_config(*config),
                EngineCommand::Search {
                    query,
                    limit,
                    reply,
                } => {
                    let _ = reply.send(Ok(self.search_index(&query, limit)));
                }
                // Stop 已在扫描循环里处理；重复到达时置位关闭标记。
                EngineCommand::Stop => self.shutting_down = true,
            }
        }
        rescan
    }

    fn enter_offline(&mut self, index: usize, reason: String) {
        if self.roots[index].state == ScanState::Offline {
            return;
        }
        if let Some(mut watcher) = self.roots[index].watcher.take() {
            watcher.stop();
        }
        // 旧 watcher 已停止：丢弃它留下的溢出信号，避免离线期间误触发全量。
        self.roots[index].overflow = None;
        self.roots[index].state = ScanState::Offline;
        self.roots[index].detail = Some(reason);
        self.roots[index].clear_dirty();
        let delay = self.roots[index].backoff.next_delay();
        self.roots[index].next_retry = Some(Instant::now() + delay);
        self.publish_status();
        self.emit_status_if_changed();
    }

    fn search_index(&self, query: &str, limit: usize) -> Vec<SearchHitDto> {
        let limit = limit.clamp(1, 100);
        self.index
            .search(query, limit)
            .into_iter()
            .map(|hit| {
                let root = self
                    .root_index(&hit.path)
                    .map(|index| self.roots[index].root.display().to_string())
                    .unwrap_or_default();
                SearchHitDto {
                    path: hit.path.display().to_string(),
                    name: hit.entry.name.clone(),
                    is_dir: hit.entry.is_dir,
                    size: if hit.entry.is_dir {
                        None
                    } else {
                        Some(hit.entry.size)
                    },
                    mtime: hit.entry.mtime_rfc3339(),
                    root,
                }
            })
            .collect()
    }

    fn request_rescan(&mut self, root: Option<PathBuf>) {
        let now = Instant::now();
        for runtime in &mut self.roots {
            let matches = root
                .as_ref()
                .map(|target| fold_path(target) == fold_path(&runtime.root))
                .unwrap_or(true);
            if matches {
                runtime.schedule.force(now);
                if runtime.state == ScanState::Offline {
                    runtime.next_retry = Some(now);
                }
            }
        }
    }

    fn set_paused(&mut self, paused: bool) {
        if self.paused == paused {
            return;
        }
        self.paused = paused;
        if !paused {
            // 恢复时立刻补一次全量，避免暂停期间的变更被漏掉；离线根也立即重试恢复。
            for runtime in &mut self.roots {
                runtime.schedule.force(Instant::now());
                if runtime.state == ScanState::Offline {
                    runtime.next_retry = Some(Instant::now());
                }
            }
        }
        // 用真实聚合状态发 status，不能硬编码 Online：根可能正在离线 / 索引中。
        self.emit_status_if_changed();
    }

    fn apply_config(&mut self, config: ScanConfig) {
        let Ok(config) = config.for_start_or_keep_roots(&self.config) else {
            return;
        };
        // 热更新不能丢事件：保留原有桶内待发内容，只替换阈值。
        self.batcher.set_config(&config);
        self.pending.set_checks(config.stability_checks);
        self.exclude = config.exclude_rules();
        for runtime in &mut self.roots {
            runtime.schedule =
                FullScanSchedule::new(Duration::from_secs(config.poll_full_interval_secs));
            runtime.schedule.mark_done(Instant::now());
            runtime.backoff = Backoff::new(config.backoff_sequence());
        }
        self.config = config;
    }

    fn push_changes(&mut self, root_index: usize, changes: Vec<(PathBuf, ChangeKind)>) {
        let root = self.roots[root_index].root.clone();
        for (parent, kind) in changes {
            // 兜底过滤：任何进入事件流的条目都必须仍在根内且未被排除。
            if !is_within(&parent, &root) {
                continue;
            }
            let name = change_name(&kind);
            if self.is_excluded(&root, &parent, &name, change_is_dir(&kind)) {
                continue;
            }
            self.record_recent(&root, &parent, &kind);
            self.batcher.push(&root, &parent, kind);
        }
    }

    fn record_recent(&self, root: &Path, parent: &Path, kind: &ChangeKind) {
        let dto = ChangeDto::from_change(root, parent, kind);
        if let Ok(mut recent) = self.recent.lock() {
            recent.push_front(dto.clone());
            while recent.len() > RECENT_CAP {
                recent.pop_back();
            }
        }
        // 历史落盘失败不影响事件流：错误记录在 history 内部，诊断面板可见。
        if let Ok(mut guard) = self.history.lock() {
            if let Some(history) = guard.as_mut() {
                history.append(&dto);
            }
        }
    }

    fn remove_pending_prefix(&mut self, prefix: &Path) {
        let matches: Vec<PathBuf> = self
            .pending
            .display_paths()
            .filter(|path| is_within(path, prefix))
            .map(Path::to_path_buf)
            .collect();
        for path in matches {
            self.pending.remove(&path);
        }
    }

    fn flush_events(&mut self) {
        // 暂停期间不对外 flush：已累积的变更保留到恢复后再发。
        if self.paused {
            return;
        }
        if self.last_flush.elapsed() < Duration::from_millis(self.config.emit_window_ms) {
            return;
        }
        self.force_flush_events();
    }

    /// 不受聚合窗口节流地立即排空批次。用于恢复 / 全量校验结束时保证事件顺序。
    fn force_flush_events(&mut self) {
        self.last_flush = Instant::now();
        for event in self.batcher.flush() {
            self.sink.emit(event);
        }
        // 历史写入是批量缓冲的：每个事件窗口顺带落盘，崩溃最多丢一个窗口。
        if let Ok(mut guard) = self.history.lock() {
            if let Some(history) = guard.as_mut() {
                history.flush();
            }
        }
    }

    fn publish_status(&mut self) {
        let now = Instant::now();
        // 只读遍历统计每根条目数，不克隆任何索引条目。
        let root_paths: Vec<PathBuf> = self.roots.iter().map(|root| root.root.clone()).collect();
        let per_root_entries = self.index.entry_counts_for_roots(&root_paths);
        // Pending 计数：一次分组统计，直接遍历内部 map，不克隆 / 排序全部路径。
        let pending_len = self.pending.len();
        let mut per_root_pending: Vec<usize> = vec![0; self.roots.len()];
        if pending_len > 0 && self.roots.len() > 1 {
            for path in self.pending.display_paths() {
                if let Some(index) = self.root_index(path) {
                    per_root_pending[index] += 1;
                }
            }
        } else if pending_len > 0 {
            per_root_pending[0] = pending_len;
        }
        let history_error = self.history.lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .and_then(|history| history.last_error().map(str::to_owned))
        });

        let roots: Vec<RootStatus> = self
            .roots
            .iter()
            .enumerate()
            .map(|(index, root)| RootStatus {
                root: root.root.display().to_string(),
                state: root.state,
                detail: root.detail.clone(),
                total_entries: per_root_entries[index],
                pending: per_root_pending[index],
                last_full_scan_at: root.last_full_scan_at.clone(),
                next_retry_secs: root
                    .next_retry
                    .map(|at| at.saturating_duration_since(now).as_secs()),
                signal_mode: root.signal_mode,
                degraded_count: root.degraded_count,
                skipped_deletes: root.skipped_deletes,
                readdir_failures: root.readdir_failures,
                untrusted_count: root.untrusted_count,
                last_scan_ms: root.last_scan_ms,
                pending_dropped: self.pending.dropped(),
            })
            .collect();
        let states: Vec<ScanState> = roots.iter().map(|root| root.state).collect();
        let state = if self.shutting_down {
            ScanState::Idle
        } else {
            aggregate_state(&states)
        };
        let offline = roots
            .iter()
            .filter(|root| root.state == ScanState::Offline)
            .count();
        let poll_only = roots
            .iter()
            .filter(|root| root.signal_mode.is_poll_only())
            .count();
        let detail = if self.paused {
            Some("已暂停".to_string())
        } else if offline > 0 {
            // 把首个离线根的原因带出来，否则用户只看到“1/1 个根离线”无法判断。
            let reason = roots
                .iter()
                .find(|root| root.state == ScanState::Offline)
                .and_then(|root| root.detail.clone())
                .unwrap_or_else(|| "共享不可达".to_string());
            Some(format!("{offline}/{} 个根离线：{reason}", roots.len()))
        } else if poll_only > 0 {
            Some(format!("{poll_only} 个根通知不可用，仅轮询"))
        } else {
            None
        };
        let status = ScanStatus {
            state: Some(state),
            roots,
            total_entries: self.index.total_entries(),
            pending_count: pending_len,
            detail,
            paused: self.paused,
            history_error,
        };
        if let Ok(mut guard) = self.status.write() {
            *guard = status;
        }
    }

    fn emit_status_if_changed(&mut self) {
        self.publish_status();
        let status = self.status.read().map(|s| s.clone()).unwrap_or_default();
        let state = status.state();
        let detail = status.detail.clone();
        if self.last_announced != Some((state, detail.clone())) {
            self.last_announced = Some((state, detail.clone()));
            self.sink.emit(ScanEvent::status(state, detail));
        }
    }

    fn shutdown(&mut self) {
        self.shutting_down = true;
        self.cancel.store(true, Ordering::Relaxed);
        for root in &mut self.roots {
            if let Some(mut watcher) = root.watcher.take() {
                watcher.stop();
            }
        }
        // 退出前把已确认但未发出的变更冲出去，避免“刚确认就退出”造成丢失。
        self.force_flush_events();
        let status = ScanStatus::idle();
        if let Ok(mut guard) = self.status.write() {
            *guard = status;
        }
        self.sink.emit(ScanEvent::status(ScanState::Idle, None));
        self.index.clear();
        self.pending.clear();
    }
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// stat 结果三态：`Some(Some(entry))` 存在、`Some(None)` 明确不存在、
/// `None` 是非 NotFound 的 IO 错误（必须保留 Pending，绝不能当成消失）。
fn classify_stat(result: std::io::Result<Option<FileEntry>>) -> Option<Option<FileEntry>> {
    // `Err` 只代表非 NotFound 的 IO 错误；转成 `None` 保留 Pending，不判删除。
    result.ok()
}

fn change_is_dir(kind: &ChangeKind) -> bool {
    match kind {
        ChangeKind::Added(entry) | ChangeKind::Modified(entry) => entry.is_dir,
        ChangeKind::Removed { is_dir, .. } | ChangeKind::Moved { is_dir, .. } => *is_dir,
    }
}

fn change_name(kind: &ChangeKind) -> String {
    match kind {
        ChangeKind::Added(entry) | ChangeKind::Modified(entry) => entry.name.clone(),
        ChangeKind::Removed { name, .. } => name.clone(),
        ChangeKind::Moved { to, .. } => to
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

// 保留 `ChangeSet` 在公开面上，供 Tauri 层与未来 API 使用。
#[allow(dead_code)]
fn _change_set_marker() -> ChangeSet {
    ChangeSet::default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ScanConfig;

    #[test]
    fn excluded_names_are_filtered_at_the_engine_boundary() {
        let config = ScanConfig {
            roots: vec![PathBuf::from(r"\\server\share")],
            exclude_patterns: vec!["*.tmp".into(), "docs\\cache\\**".into()],
            ..ScanConfig::default()
        };
        let status = Arc::new(RwLock::new(ScanStatus::default()));
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let history = Arc::new(Mutex::new(None));
        let (watcher_tx, watcher_rx) = mpsc::channel(WATCHER_CHANNEL_CAP);
        let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let runtime = Runtime::new(
            config,
            Arc::new(|_event: ScanEvent| {}),
            status,
            recent,
            history,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            Arc::new(AtomicBool::new(false)),
        );
        let root = PathBuf::from(r"\\server\share");
        assert!(runtime.is_excluded(&root, &root, "a.tmp", false));
        assert!(runtime.is_excluded(&root, &root.join("sub"), "b.TMP", false));
        assert!(runtime.is_excluded(&root, &root.join(r"docs\cache"), "x.log", false));
        assert!(!runtime.is_excluded(&root, &root, "a.txt", false));
        assert!(!runtime.is_excluded(&root, &root.join("docs"), "x.log", false));
    }

    #[test]
    fn stat_classification_keeps_pending_on_io_error() {
        // 非 NotFound 的 IO 错误必须返回 None（保留 Pending），不能当成“不存在”。
        let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        assert!(classify_stat(Err(error)).is_none());
        assert_eq!(classify_stat(Ok(None)), Some(None));
        let entry = FileEntry::new(
            "a.txt",
            false,
            1,
            std::time::UNIX_EPOCH + Duration::from_secs(1),
        );
        assert_eq!(classify_stat(Ok(Some(entry.clone()))), Some(Some(entry)));
    }

    #[test]
    fn overflow_signal_marks_root_untrusted_and_forces_full_scan() {
        let config = ScanConfig {
            roots: vec![PathBuf::from(r"\\server\share")],
            ..ScanConfig::default()
        };
        let status = Arc::new(RwLock::new(ScanStatus::default()));
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let history = Arc::new(Mutex::new(None));
        let (watcher_tx, watcher_rx) = mpsc::channel(WATCHER_CHANNEL_CAP);
        let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let mut runtime = Runtime::new(
            config,
            Arc::new(|_event: ScanEvent| {}),
            status,
            recent,
            history,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            Arc::new(AtomicBool::new(false)),
        );
        runtime.roots[0].schedule = FullScanSchedule::new(Duration::from_secs(3_600));
        runtime.roots[0].schedule.mark_done(Instant::now());
        assert!(!runtime.roots[0].schedule.due(Instant::now()));

        let overflow = OverflowSignal::new();
        runtime.roots[0].overflow = Some(Arc::clone(&overflow));
        overflow.trip();
        runtime.check_overflow_signals();

        assert!(runtime.roots[0].untrusted, "溢出必须标记通知不可信");
        assert_eq!(runtime.roots[0].untrusted_count, 1);
        assert!(
            runtime.roots[0].schedule.due(Instant::now()),
            "溢出必须强制一次全量校验"
        );
        assert!(!overflow.take(), "take() 后标志应清除");
    }

    #[test]
    fn status_detail_surfaces_first_offline_reason() {
        let config = ScanConfig {
            roots: vec![PathBuf::from(r"\\server\share")],
            ..ScanConfig::default()
        };
        let status = Arc::new(RwLock::new(ScanStatus::default()));
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let history = Arc::new(Mutex::new(None));
        let (watcher_tx, watcher_rx) = mpsc::channel(WATCHER_CHANNEL_CAP);
        let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let mut runtime = Runtime::new(
            config,
            Arc::new(|_event: ScanEvent| {}),
            status,
            recent,
            history,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            Arc::new(AtomicBool::new(false)),
        );
        runtime.roots[0].state = ScanState::Offline;
        runtime.roots[0].detail = Some("无法访问共享根目录".to_string());
        runtime.publish_status();
        let detail = runtime
            .status
            .read()
            .unwrap()
            .detail
            .clone()
            .unwrap_or_default();
        assert!(detail.contains("1/1 个根离线"), "detail = {detail}");
        assert!(detail.contains("无法访问共享根目录"), "detail = {detail}");
    }

    #[test]
    fn paused_status_is_reported() {
        let config = ScanConfig {
            roots: vec![PathBuf::from(r"\\server\share")],
            ..ScanConfig::default()
        };
        let status = Arc::new(RwLock::new(ScanStatus::default()));
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let history = Arc::new(Mutex::new(None));
        let (watcher_tx, watcher_rx) = mpsc::channel(WATCHER_CHANNEL_CAP);
        let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let mut runtime = Runtime::new(
            config,
            Arc::new(|_event: ScanEvent| {}),
            status,
            recent,
            history,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            Arc::new(AtomicBool::new(false)),
        );
        runtime.set_paused(true);
        runtime.publish_status();
        let status = runtime.status.read().unwrap().clone();
        assert!(status.paused);
        assert_eq!(status.detail.as_deref(), Some("已暂停"));
    }
}
