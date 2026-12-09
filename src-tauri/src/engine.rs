//! The single-writer engine: owns the index, consumes watcher messages, runs
//! periodic full scans, drives stability checks and feeds the event batcher.

use crate::config::ScanConfig;
use crate::emit::EventBatcher;
use crate::index::{builder, IndexStore};
use crate::model::{
    ChangeDto, ChangeKind, ChangeSet, FileEntry, RootStatus, ScanEvent, ScanState, ScanStatus,
    SearchHitDto,
};
use crate::offline::Backoff;
use crate::pathutil::{fold_path, is_within};
use crate::reconcile::{
    self,
    stability::{PendingKind, PendingOutcome, PendingQueue},
};
use crate::scheduler::{aggregate_state, FullScanSchedule};
use crate::watcher::{self, WatcherHandle, WatcherMsg};
use crate::winfs;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

const DIRTY_CAP: usize = 50_000;
const RENAME_CAP: usize = 20_000;
const RECENT_CAP: usize = 1_000;
const DIRTY_BUDGET_PER_TICK: usize = 64;
const RENAME_BUDGET_PER_TICK: usize = 32;
const PENDING_TICK: Duration = Duration::from_secs(2);
const STATUS_PUBLISH_INTERVAL: Duration = Duration::from_secs(1);

/// Event sink abstraction so the engine is testable without Tauri.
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
    join: Option<tokio::task::JoinHandle<()>>,
}

/// Cloneable handle for one-off read-only commands. It deliberately contains
/// no `JoinHandle`, so a Tauri async command can drop the engine mutex before
/// awaiting the response.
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

    /// Query the in-memory index. This is a command round-trip so the search
    /// runs on the engine thread and never races index writes.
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
        let config = config.for_start().map_err(|error| error.to_string())?;
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (watcher_tx, watcher_rx) = mpsc::unbounded_channel();
        let status = Arc::new(RwLock::new(ScanStatus {
            state: Some(ScanState::Indexing),
            detail: Some("正在建立索引".to_string()),
            ..ScanStatus::default()
        }));
        let recent = Arc::new(Mutex::new(VecDeque::new()));
        let cancel = Arc::new(AtomicBool::new(false));

        // Announce the transition before the first (possibly slow) directory
        // enumeration, otherwise the UI sits in `idle` until the first build
        // completes.
        sink.emit(ScanEvent::status(
            ScanState::Indexing,
            Some("正在建立索引".to_string()),
        ));

        let mut runtime = Runtime::new(
            config,
            sink,
            status.clone(),
            recent.clone(),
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
            join: Some(join),
        })
    }
}

#[derive(Debug)]
enum EngineCommand {
    Stop,
    Rescan(Option<PathBuf>),
    UpdateConfig(Box<ScanConfig>),
    Search {
        query: String,
        limit: usize,
        reply: tokio::sync::oneshot::Sender<Result<Vec<SearchHitDto>, String>>,
    },
}

struct RootRuntime {
    root: PathBuf,
    state: ScanState,
    untrusted: bool,
    disabled: bool,
    watcher: Option<WatcherHandle>,
    dirty: VecDeque<PathBuf>,
    dirty_keys: HashSet<PathBuf>,
    rename_hints: VecDeque<(PathBuf, PathBuf)>,
    pending_tick: Instant,
    schedule: FullScanSchedule,
    backoff: Backoff,
    next_retry: Option<Instant>,
    last_full_scan_at: Option<String>,
    detail: Option<String>,
    skipped_deletes: usize,
    readdir_failures: usize,
}

impl RootRuntime {
    fn new(root: PathBuf, config: &ScanConfig) -> Self {
        Self {
            root,
            state: ScanState::Indexing,
            untrusted: false,
            disabled: false,
            watcher: None,
            dirty: VecDeque::new(),
            dirty_keys: HashSet::new(),
            rename_hints: VecDeque::new(),
            pending_tick: Instant::now() + PENDING_TICK,
            schedule: FullScanSchedule::new(Duration::from_secs(config.poll_full_interval_secs)),
            backoff: Backoff::new(config.backoff_sequence()),
            next_retry: None,
            last_full_scan_at: None,
            detail: None,
            skipped_deletes: 0,
            readdir_failures: 0,
        }
    }

    fn push_dirty(&mut self, dir: PathBuf) {
        let key = fold_path(&dir);
        if self.dirty_keys.insert(key) {
            if self.dirty.len() >= DIRTY_CAP {
                self.dirty.clear();
                self.dirty_keys.clear();
                self.dirty.push_back(self.root.clone());
                self.dirty_keys.insert(fold_path(&self.root));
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

struct Runtime {
    config: ScanConfig,
    sink: Arc<dyn EventSink>,
    status: Arc<RwLock<ScanStatus>>,
    recent: Arc<Mutex<VecDeque<ChangeDto>>>,
    roots: Vec<RootRuntime>,
    index: IndexStore,
    pending: PendingQueue,
    batcher: EventBatcher,
    watcher_tx: UnboundedSender<WatcherMsg>,
    watcher_rx: UnboundedReceiver<WatcherMsg>,
    cmd_rx: UnboundedReceiver<EngineCommand>,
    cancel: Arc<AtomicBool>,
    shutting_down: bool,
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
        watcher_tx: UnboundedSender<WatcherMsg>,
        watcher_rx: UnboundedReceiver<WatcherMsg>,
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
        Self {
            config,
            sink,
            status,
            recent,
            roots,
            index: IndexStore::new(),
            pending,
            batcher,
            watcher_tx,
            watcher_rx,
            cmd_rx,
            cancel,
            shutting_down: false,
            last_flush: Instant::now(),
            last_status_publish: Instant::now(),
            last_announced: None,
        }
    }

    async fn run(&mut self) {
        self.start_watchers();
        self.build_initial_index().await;
        self.drain_watcher_messages();
        self.process_renames(RENAME_BUDGET_PER_TICK);
        self.process_dirty(DIRTY_BUDGET_PER_TICK);
        self.publish_status();
        self.emit_status_if_changed();
        let mut ticker = tokio::time::interval(Duration::from_millis(100));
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
                        EngineCommand::Search {
                            query,
                            limit,
                            reply,
                        } => {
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
        for root in &mut self.roots {
            match watcher::start(&root.root, self.watcher_tx.clone()) {
                Ok(handle) => root.watcher = Some(handle),
                Err(error) => {
                    root.untrusted = true;
                    root.detail = Some(format!("通知不可用，仅轮询：{error}"));
                }
            }
        }
    }

    async fn build_initial_index(&mut self) {
        for index in 0..self.roots.len() {
            if self.cancel.load(Ordering::Relaxed) {
                return;
            }
            let outcome = self.build_root(index).await;
            if outcome.cancelled {
                return;
            }
            let root_display = self.roots[index].root.clone();
            if !outcome.failed_dirs.is_empty() && outcome.shards.is_empty() {
                self.enter_offline(index, "无法访问共享根目录".to_string());
                continue;
            }
            for shard in outcome.shards {
                self.index.insert_shard(shard);
            }
            self.roots[index].last_full_scan_at = Some(now_rfc3339());
            self.roots[index].schedule.mark_done(Instant::now());
            if outcome.oversize {
                self.roots[index].disabled = true;
                self.roots[index].state = ScanState::Online;
                self.roots[index].detail = Some(format!(
                    "索引超过 {} 条上限，已停止监控；请缩小根目录范围",
                    self.config.max_entries_per_root
                ));
            } else {
                self.roots[index].state = ScanState::Online;
                if !outcome.failed_dirs.is_empty() {
                    self.roots[index].detail = Some(format!(
                        "{} 个子目录不可读，已忽略",
                        outcome.failed_dirs.len()
                    ));
                }
            }
            let _ = root_display;
        }
    }

    async fn build_root(&self, index: usize) -> builder::BuildOutcome {
        let root = self.roots[index].root.clone();
        let max = self.config.max_entries_per_root;
        let cancel = self.cancel.clone();
        let fallback_root = root.clone();
        match tokio::task::spawn_blocking(move || builder::build(&root, max, &cancel)).await {
            Ok(outcome) => outcome,
            Err(_) => builder::BuildOutcome {
                root: fallback_root.clone(),
                failed_dirs: vec![fallback_root],
                ..builder::BuildOutcome::default()
            },
        }
    }

    async fn on_tick(&mut self) {
        self.drain_watcher_messages();
        // Rename hints must be applied before the parent-directory diff: the
        // dirty parent scan would otherwise turn the rename into remove + add
        // and the hint would no longer find its old index entry.
        self.process_renames(RENAME_BUDGET_PER_TICK);
        self.process_dirty(DIRTY_BUDGET_PER_TICK);
        self.process_pending();
        self.check_schedules().await;
        self.flush_events();
        if self.last_status_publish.elapsed() >= STATUS_PUBLISH_INTERVAL {
            self.publish_status();
            self.last_status_publish = Instant::now();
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
                    if self.roots[index].state == ScanState::Online && !self.roots[index].disabled {
                        self.roots[index].push_dirty(dir);
                    }
                }
            }
            WatcherMsg::Renamed { root, from, to } => {
                if let Some(index) = self.root_index(&root) {
                    let entry = self.roots[index].rename_hints.len();
                    if entry >= RENAME_CAP {
                        self.roots[index].dirty.push_back(root.clone());
                        self.roots[index].dirty_keys.insert(fold_path(&root));
                        self.roots[index].rename_hints.clear();
                    } else {
                        self.roots[index].rename_hints.push_back((from, to));
                    }
                }
            }
            WatcherMsg::Untrusted { root, reason } => {
                if let Some(index) = self.root_index(&root) {
                    self.roots[index].untrusted = true;
                    self.roots[index].detail = Some(format!("通知不可信，等待全量校验：{reason}"));
                    self.roots[index].schedule.force(Instant::now());
                    self.emit_status_if_changed();
                }
            }
            WatcherMsg::Failed { root, error } => {
                if let Some(index) = self.root_index(&root) {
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
        let old = self.index.shard(&dir);
        let entries = match winfs::read_dir_entries(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                self.roots[root_index].readdir_failures += 1;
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
            new_children.insert(crate::pathutil::fold_name(&entry.name), entry);
        }

        let old_children = old
            .as_ref()
            .map(|shard| shard.children.clone())
            .unwrap_or_default();
        let old_exists = old.is_some();
        let allow_deletes = old_exists
            && !reconcile::skip_deletes(old_children.len(), new_children.len(), true, false)
            && !self.roots[root_index].untrusted;
        if old_exists && !allow_deletes {
            self.roots[root_index].skipped_deletes += 1;
            self.roots[root_index].schedule.force(Instant::now());
        }

        let changes = self.apply_children(
            root_index,
            &dir,
            &old_children,
            &new_children,
            allow_deletes,
        );
        // When deletions are skipped we must retain the old entries in the
        // index. Replacing the shard with the suspicious empty read would make
        // the next full scan compare empty-vs-empty and silently lose the
        // pending removal forever.
        let stored = if allow_deletes {
            new_children
        } else {
            let mut retained = new_children;
            for (key, entry) in &old_children {
                retained.entry(key.clone()).or_insert_with(|| entry.clone());
            }
            retained
        };
        self.index.replace_shard(&dir, stored);
        self.push_changes(root_index, changes);
        self.publish_status();
    }

    /// Apply one directory's diff. The parent shard is replaced by the caller;
    /// this method handles pending bookkeeping, subtree cleanup and event
    /// production. Files are gated by the stability queue; directories are not.
    fn apply_children(
        &mut self,
        root_index: usize,
        dir: &Path,
        old: &HashMap<String, FileEntry>,
        new: &HashMap<String, FileEntry>,
        allow_deletes: bool,
    ) -> Vec<(PathBuf, ChangeKind)> {
        let diff = reconcile::diff_dir(old, new);
        let mut changes = Vec::new();
        let root = self.roots[root_index].root.clone();

        for entry in diff.added {
            let path = dir.join(&entry.name);
            if entry.is_dir {
                changes.push((dir.to_path_buf(), ChangeKind::Added(entry)));
            } else {
                self.pending.track(path, PendingKind::Added, entry);
            }
        }

        for entry in diff.modified {
            if !entry.is_dir {
                let path = dir.join(&entry.name);
                self.pending.track(path, PendingKind::Modified, entry);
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
                        // never announced: drop silently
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

        let _ = root;
        changes.sort_by(|a, b| {
            let a_name = change_name(&a.1);
            let b_name = change_name(&b.1);
            a_name.cmp(&b_name)
        });
        changes
    }

    fn process_renames(&mut self, budget: usize) {
        let mut remaining = budget;
        for root_index in 0..self.roots.len() {
            while remaining > 0 {
                let hint = self.roots[root_index].rename_hints.pop_front();
                let Some((from, to)) = hint else { break };
                self.process_rename(root_index, from, to);
                remaining -= 1;
            }
        }
    }

    fn process_rename(&mut self, root_index: usize, from: PathBuf, to: PathBuf) {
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

        self.index.remove_child(&from_parent, &from_name);
        self.index.upsert_child(&to_parent, to_entry.clone());
        if to_entry.is_dir && from != to && self.index.rename_subtree(&from, &to, 5_000).is_err() {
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

    fn process_pending(&mut self) {
        let now = Instant::now();
        if self.roots.iter().all(|root| now < root.pending_tick) {
            return;
        }
        for root in &mut self.roots {
            if now >= root.pending_tick {
                root.pending_tick = now + PENDING_TICK;
            }
        }

        let paths = self.pending.paths();
        for path in paths {
            let current = match winfs::stat_entry(&path) {
                Ok(current) => current,
                Err(_) => continue,
            };
            let outcome = self.pending.resolve(&path, current.clone());
            match outcome {
                PendingOutcome::None => {}
                PendingOutcome::Confirmed { path, kind, entry } => {
                    let Some(root_index) = self.root_index(&path) else {
                        self.pending.remove(&path);
                        continue;
                    };
                    if self.roots[root_index].state != ScanState::Online {
                        continue;
                    }
                    let parent = path
                        .parent()
                        .map(Path::to_path_buf)
                        .unwrap_or_else(|| self.roots[root_index].root.clone());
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
                    if self.roots[root_index].state != ScanState::Online {
                        continue;
                    }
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
        let now = Instant::now();
        for index in 0..self.roots.len() {
            if self.roots[index].disabled {
                continue;
            }
            match self.roots[index].state {
                ScanState::Online => {
                    if self.roots[index].schedule.due(now) {
                        self.run_full_scan(index, false).await;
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

    async fn run_full_scan(&mut self, index: usize, recovering: bool) {
        if self.roots[index].disabled {
            return;
        }
        self.roots[index].state = ScanState::Indexing;
        self.roots[index].detail = Some("全量校验中".to_string());
        self.emit_status_if_changed();
        let outcome = self.build_root(index).await;
        if self.shutting_down || outcome.cancelled {
            return;
        }
        if !outcome.failed_dirs.is_empty() && outcome.shards.is_empty() {
            if recovering {
                self.enter_offline(index, "恢复校验失败".to_string());
            } else {
                self.enter_offline(index, "全量校验失败".to_string());
            }
            return;
        }
        if outcome.oversize {
            self.roots[index].state = ScanState::Online;
            self.roots[index].disabled = true;
            self.roots[index].detail = Some(format!(
                "索引超过 {} 条上限，已停止监控",
                self.config.max_entries_per_root
            ));
            self.emit_status_if_changed();
            return;
        }

        let changes = self.apply_full_scan(index, &outcome);
        if recovering {
            if let Some(root) = self.roots.get(index) {
                self.batcher.push_recovery(&root.root, changes.len());
            }
        }
        self.push_changes(index, changes);
        self.roots[index].state = ScanState::Online;
        self.roots[index].untrusted = false;
        self.roots[index].backoff.reset();
        self.roots[index].next_retry = None;
        self.roots[index].last_full_scan_at = Some(now_rfc3339());
        self.roots[index].schedule.mark_done(Instant::now());
        self.roots[index].detail = if outcome.failed_dirs.is_empty() {
            None
        } else {
            Some(format!("{} 个子目录不可读", outcome.failed_dirs.len()))
        };
        self.flush_events();
        self.publish_status();
        self.emit_status_if_changed();
    }

    fn apply_full_scan(
        &mut self,
        index: usize,
        outcome: &builder::BuildOutcome,
    ) -> Vec<(PathBuf, ChangeKind)> {
        let root = self.roots[index].root.clone();
        let mut scanned = HashSet::new();
        let mut changes = Vec::new();
        for shard in &outcome.shards {
            scanned.insert(fold_path(&shard.path));
            let old = self.index.shard(&shard.path);
            let old_children = old
                .as_ref()
                .map(|shard| shard.children.clone())
                .unwrap_or_default();
            let dir_changes =
                self.apply_children(index, &shard.path, &old_children, &shard.children, true);
            changes.extend(dir_changes);
            self.index.insert_shard(shard.clone());
        }

        // Remove shards that disappeared. Skip anything below a failed dir,
        // and process shallow paths before their descendants.
        let mut stale: Vec<PathBuf> = self
            .index
            .shard_paths_under(&root)
            .into_iter()
            .filter(|path| !scanned.contains(&fold_path(path)))
            .collect();
        stale.sort_by_key(|path| path.components().count());
        let failed: Vec<PathBuf> = outcome.failed_dirs.clone();
        let mut removed_prefixes: Vec<PathBuf> = Vec::new();
        for path in stale {
            if failed.iter().any(|dir| is_within(&path, dir)) {
                continue;
            }
            if removed_prefixes
                .iter()
                .any(|prefix| is_within(&path, prefix))
            {
                continue;
            }
            let parent = path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| root.clone());
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            self.index.remove_subtree(&path);
            self.remove_pending_prefix(&path);
            removed_prefixes.push(path);
            changes.push((parent, ChangeKind::Removed { name, is_dir: true }));
        }
        changes
    }

    async fn try_recover(&mut self, index: usize) {
        let root = self.roots[index].root.clone();
        match winfs::attributes(&root) {
            Ok(_) => {
                self.roots[index].state = ScanState::Indexing;
                self.roots[index].detail = Some("恢复连接，正在补报".to_string());
                self.emit_status_if_changed();
                if self.roots[index].watcher.is_none() {
                    match watcher::start(&root, self.watcher_tx.clone()) {
                        Ok(handle) => self.roots[index].watcher = Some(handle),
                        Err(error) => {
                            self.roots[index].untrusted = true;
                            self.roots[index].detail = Some(format!("通知不可用，仅轮询：{error}"));
                        }
                    }
                }
                self.run_full_scan(index, true).await;
            }
            Err(error) => {
                let delay = self.roots[index].backoff.next_delay();
                self.roots[index].next_retry = Some(Instant::now() + delay);
                self.roots[index].detail = Some(format!("共享仍不可达：{error}"));
                self.publish_status();
            }
        }
    }

    fn enter_offline(&mut self, index: usize, reason: String) {
        if self.roots[index].state == ScanState::Offline {
            return;
        }
        if let Some(mut watcher) = self.roots[index].watcher.take() {
            watcher.stop();
        }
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

    fn apply_config(&mut self, config: ScanConfig) {
        if let Ok(config) = config.for_start() {
            self.config = config.clone();
            for runtime in &mut self.roots {
                runtime.schedule =
                    FullScanSchedule::new(Duration::from_secs(self.config.poll_full_interval_secs));
                runtime.schedule.mark_done(Instant::now());
            }
            self.batcher = EventBatcher::new(&self.config);
        }
    }

    fn push_changes(&mut self, root_index: usize, changes: Vec<(PathBuf, ChangeKind)>) {
        let root = self.roots[root_index].root.clone();
        for (parent, kind) in changes {
            self.record_recent(&root, &parent, &kind);
            self.batcher.push(&root, &parent, kind);
        }
    }

    fn record_recent(&self, root: &Path, parent: &Path, kind: &ChangeKind) {
        let dto = ChangeDto::from_change(root, parent, kind);
        if let Ok(mut recent) = self.recent.lock() {
            recent.push_front(dto);
            while recent.len() > RECENT_CAP {
                recent.pop_back();
            }
        }
    }

    fn remove_pending_prefix(&mut self, prefix: &Path) {
        for path in self.pending.paths() {
            if is_within(&path, prefix) {
                self.pending.remove(&path);
            }
        }
    }

    fn flush_events(&mut self) {
        if self.last_flush.elapsed() < Duration::from_millis(self.config.emit_window_ms) {
            return;
        }
        self.last_flush = Instant::now();
        for event in self.batcher.flush() {
            self.sink.emit(event);
        }
    }

    fn publish_status(&mut self) {
        let now = Instant::now();
        let pending_paths = self.pending.paths();
        let roots: Vec<RootStatus> = self
            .roots
            .iter()
            .map(|root| RootStatus {
                root: root.root.display().to_string(),
                state: root.state,
                detail: root.detail.clone(),
                total_entries: self.index.total_entries_under(&root.root),
                pending: pending_paths
                    .iter()
                    .filter(|path| is_within(path, &root.root))
                    .count(),
                last_full_scan_at: root.last_full_scan_at.clone(),
                next_retry_secs: root
                    .next_retry
                    .map(|at| at.saturating_duration_since(now).as_secs()),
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
        let detail = if offline > 0 {
            Some(format!("{offline}/{} 个根离线", roots.len()))
        } else if roots.iter().any(|root| {
            root.detail
                .as_deref()
                .is_some_and(|detail| detail.contains("通知不可用"))
        }) {
            Some("通知不可用，仅轮询".to_string())
        } else {
            None
        };
        let status = ScanStatus {
            state: Some(state),
            roots,
            total_entries: self.index.total_entries(),
            pending_count: pending_paths.len(),
            detail,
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

// Keep `ChangeSet` in the public surface for the Tauri layer and future API use.
#[allow(dead_code)]
fn _change_set_marker() -> ChangeSet {
    ChangeSet::default()
}
