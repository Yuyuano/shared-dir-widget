//! 事件节流、合并与合批。
//!
//! [`EventBatcher`] 是把已确认变更转换成 [`ScanEvent`] 的唯一出口：在同一个聚合
//! 窗口内合并同一路径的重复动作，把超阈值的窗口降级为 `batch` 事件，并把跨窗口
//! 的突发累计成 `huge` 聚合。
//!
//! 本模块不做任何 I/O、不接触 Tauri、不阻塞。定时器（`emit_window_ms`）由驱动方
//! 持有，由工作线程每个 tick 调用一次 [`EventBatcher::flush`]。
//!
//! # 本实现固定的语义
//!
//! * 每个根一个桶。路径用 [`crate::pathutil::fold_path`] 折叠（Windows 大小写
//!   不敏感），所以 `A.txt` 与 `a.txt` 合并为一条；展示大小写取最新快照。
//! * `batch.count` 始终是该根在本次窗口内**合并后**的最终条目数，不是原始 push
//!   次数，也不是“同一文件 5 次修改”算 5。
//! * `huge` batch 上报的是**累计突发数**：突发期间每个非空 flush 都把本窗口最终
//!   条目数累加到 `burst_count`，用该运行总数发一条 huge batch，因此突发持续
//!   期间该值严格递增，不会重复发送同一个累计值。
//! * 突发结束（连续 3 次空 flush）后，下一个非空 flush 先发一条收尾汇总 batch
//!   （`huge: Some(true)`）：`count` 是已结束突发的总数，`sample` 是该突发最后
//!   一次的 sample；这条收尾只发一次，绝不重复。

use crate::config::ScanConfig;
use crate::model::{ChangeKind, FileDto, FileEntry, ScanEvent};
use crate::pathutil::fold_path;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// `batch` 事件 `sample` 携带的最大条目数。
pub const BATCH_SAMPLE_LIMIT: usize = 20;

/// 单根单个聚合窗口内允许累积的条目上限。
///
/// 超过后立即把当前窗口降级为一条 `batch`（保留已累积摘要），后续条目只累加计数，
/// 防止极端大拷贝窗口把 `BTreeMap` 撑到几十万条。
pub const WINDOW_ENTRY_CAP: usize = 50_000;

/// 连续多少次空 flush 之后视为一次突发结束。
pub const BURST_IDLE_WINDOWS: u32 = 3;

/// 合并后当前仍存在的文件/目录。
#[derive(Clone, Debug)]
struct Present {
    parent: PathBuf,
    entry: FileEntry,
    /// 本窗口内该路径是否仍按 `added` 上报。
    ///
    /// 合并表并不对称：Added 之后再被 Modified 仍保持 Added，而 Modified 之后再
    /// 出现 Added 仍是 Modified（“不降级为 Added”）。因此窗口内最早的一次观测
    /// 决定该路径最终对外的事件类型。
    added: bool,
}

/// 合并后已删除的路径。
#[derive(Clone, Debug)]
struct Removed {
    parent: PathBuf,
    name: String,
    is_dir: bool,
}

/// 窗口内单一路径的最终状态。
#[derive(Clone, Debug)]
enum Pending {
    Present(Present),
    Removed(Removed),
}

/// 移动是终止事件，与路径快照分开记录。
#[derive(Clone, Debug)]
struct MoveRecord {
    from: PathBuf,
    to: PathBuf,
    is_dir: bool,
}

/// 单根的待发窗口，以及跨窗口的突发记账。
#[derive(Debug, Default)]
struct RootBucket {
    root: PathBuf,
    /// 折叠后的完整路径 -> 本窗口最终快照。
    entries: BTreeMap<PathBuf, Pending>,
    /// 折叠后的 `(from, to)` -> 移动，窗口内按此键去重。
    moves: BTreeMap<(PathBuf, PathBuf), MoveRecord>,
    /// 待发的离线恢复标记（`missed_count`），同窗口累加。
    recovery: Option<usize>,
    /// 当前突发累计的最终条目数。
    burst_count: usize,
    /// 连续无内容的 flush 次数。
    idle_windows: u32,
    /// 当前突发是否处于 huge 聚合模式。
    huge_active: bool,
    /// 是否还欠一条收尾的 huge 汇总（在下一个非空 flush 发送）。
    huge_closing: bool,
    /// 本次突发的总数，供收尾汇总使用。
    huge_total: usize,
    /// 最近一次 huge batch 的 sample，收尾汇总复用。
    last_sample: Vec<FileDto>,
    /// 本窗口是否已触顶并丢弃过明细；触顶后 flush 直接按 huge 收口。
    overflowed: bool,
    /// 本窗口因触顶而被丢弃的明细数（只计数、不再保留快照）。
    overflow_dropped: usize,
}

impl RootBucket {
    fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            ..Self::default()
        }
    }

    fn push_change(&mut self, parent: &Path, kind: ChangeKind) {
        match kind {
            ChangeKind::Added(entry) => self.push_present(parent, entry, true),
            ChangeKind::Modified(entry) => self.push_present(parent, entry, false),
            ChangeKind::Removed { name, is_dir } => self.push_removed(parent, &name, is_dir),
            ChangeKind::Moved { from, to, is_dir } => self.push_moved(from, to, is_dir),
        }
    }

    fn push_present(&mut self, parent: &Path, entry: FileEntry, added: bool) {
        let key = fold_path(&parent.join(&entry.name));
        if !self.admit_change(&key) {
            return;
        }
        let added = match self.entries.get(&key) {
            // Added 保持 Added；Modified 不升级为 Added。
            Some(Pending::Present(previous)) => previous.added,
            // 已删除的路径再次出现，视为被替换/重建。
            Some(Pending::Removed(_)) => false,
            None => added,
        };
        self.entries.insert(
            key,
            Pending::Present(Present {
                parent: parent.to_path_buf(),
                entry,
                added,
            }),
        );
    }

    fn push_removed(&mut self, parent: &Path, name: &str, is_dir: bool) {
        let key = fold_path(&parent.join(name));
        if !self.admit_change(&key) {
            return;
        }
        // Added + Removed => 抵消：该路径尚未对外宣告，不能变成删除事件。
        // 已知路径（Modified）被删除时上报 Removed；Removed + Removed 保留最新
        // 快照（name/is_dir 可能带刷新后的元数据）。
        if matches!(self.entries.get(&key), Some(Pending::Present(present)) if present.added) {
            self.entries.remove(&key);
            return;
        }
        self.entries.insert(
            key,
            Pending::Removed(Removed {
                parent: parent.to_path_buf(),
                name: name.to_string(),
                is_dir,
            }),
        );
    }

    fn push_moved(&mut self, from: PathBuf, to: PathBuf, is_dir: bool) {
        let from_key = fold_path(&from);
        let to_key = fold_path(&to);
        // 重复移动只更新快照；新键在触顶时与 present/removed 一样降级为计数。
        if !self.moves.contains_key(&(from_key.clone(), to_key.clone())) && self.at_capacity() {
            self.overflowed = true;
            self.overflow_dropped = self.overflow_dropped.saturating_add(1);
            return;
        }
        // “Added + Moved => 丢弃 Added，保留 Moved”：移动优先于两端的任何快照。
        // 因此旧路径上一条重复的 Removed 永远不会变成误报的删除事件。
        self.entries.remove(&from_key);
        self.entries.remove(&to_key);
        self.moves
            .insert((from_key, to_key), MoveRecord { from, to, is_dir });
    }

    /// 判断路径 `key` 的非移动变更能否进入本窗口。
    ///
    /// * 以 `key` 为起点的待发 Moved 优先：移动已经解释了该路径，冲突的变更被
    ///   丢弃；
    /// * 以 `key` 为目标的待发 Moved 被新快照取代（“以新路径为准”），移动被丢弃。
    fn admit_change(&mut self, key: &Path) -> bool {
        if self.at_capacity() {
            // 触顶：丢弃明细、只保留计数，`flush` 会按 huge batch 收口。
            self.overflowed = true;
            self.overflow_dropped = self.overflow_dropped.saturating_add(1);
            return false;
        }
        if self.moves.keys().any(|(from, _)| from == key) {
            return false;
        }
        self.moves.retain(|(_, to), _| to != key);
        true
    }

    /// 窗口条目数是否已达上限：达到后不再累积明细，只累加计数。
    fn at_capacity(&self) -> bool {
        self.entries.len().saturating_add(self.moves.len()) >= WINDOW_ENTRY_CAP
    }

    /// 空窗口足够多之后结束当前突发。
    fn finish_burst(&mut self) {
        if self.huge_active {
            // 收尾汇总交给下一个非空 flush 发送，避免把它夹在一条本该为空的
            // 事件里；这样它与结束空闲期的变更一起被前端看到。
            self.huge_closing = true;
        }
        self.huge_active = false;
        self.burst_count = 0;
        self.idle_windows = 0;
        // `huge_total` / `last_sample` 保留到收尾 batch 发出为止。
    }

    /// 合并、合批并把本桶内容排空写入 `out`。
    fn flush(&mut self, config: &ScanConfig, out: &mut Vec<ScanEvent>) {
        let root = self.root.display().to_string();
        let entries = std::mem::take(&mut self.entries);
        let moves = std::mem::take(&mut self.moves);
        let recovery = self.recovery.take();
        let dropped = std::mem::take(&mut self.overflow_dropped);
        let count = entries
            .len()
            .saturating_add(moves.len())
            .saturating_add(dropped);

        if count == 0 {
            // 只有恢复标记不算“内容”：它不能延续突发，但仍必须恰好发一次。
            self.idle_windows = self.idle_windows.saturating_add(1);
            if self.idle_windows >= BURST_IDLE_WINDOWS {
                self.finish_burst();
            }
            if let Some(missed_count) = recovery {
                out.push(ScanEvent::Recovered { root, missed_count });
            }
            return;
        }

        self.idle_windows = 0;
        self.burst_count = self.burst_count.saturating_add(count);

        // 契约：`recovered` 必须排在同批补报的变更之前。
        if let Some(missed_count) = recovery {
            out.push(ScanEvent::Recovered {
                root: root.clone(),
                missed_count,
            });
        }

        // 上一段突发的收尾汇总：排在本窗口变更之前，且只发一次。
        if self.huge_closing {
            self.huge_closing = false;
            let summary_count = self.huge_total;
            self.huge_total = 0;
            out.push(ScanEvent::Batch {
                root: root.clone(),
                count: summary_count,
                sample: std::mem::take(&mut self.last_sample),
                huge: Some(true),
            });
        }

        // 窗口条目数触顶：本窗口直接按 huge batch 收口，防止 `BTreeMap` 无界增长。
        // 明细已经在 `push_*` 阶段按上限丢弃（见 `admit_change`），这里只需上报累计数。
        if self.overflowed {
            self.huge_active = true;
            self.huge_total = self.burst_count;
            self.overflowed = false;
            let mut sample: Vec<FileDto> = Vec::new();
            for pending in entries.values() {
                if let Pending::Present(present) = pending {
                    sample.push(FileDto::from_entry(&present.parent, &present.entry));
                }
                if sample.len() >= BATCH_SAMPLE_LIMIT {
                    break;
                }
            }
            for record in moves.values() {
                if sample.len() >= BATCH_SAMPLE_LIMIT {
                    break;
                }
                sample.push(move_dto(record));
            }
            sort_dtos(&mut sample);
            self.last_sample = sample.clone();
            out.push(ScanEvent::Batch {
                root,
                count: self.burst_count,
                sample,
                huge: Some(true),
            });
            return;
        }

        let mut added: Vec<FileDto> = Vec::new();
        let mut modified: Vec<FileDto> = Vec::new();
        let mut removed: Vec<String> = Vec::new();
        let mut removed_dirs: Vec<bool> = Vec::new();
        let mut sample: Vec<FileDto> = Vec::new();

        for pending in entries.values() {
            match pending {
                Pending::Present(present) => {
                    let dto = FileDto::from_entry(&present.parent, &present.entry);
                    if present.added {
                        added.push(dto.clone());
                    } else {
                        modified.push(dto.clone());
                    }
                    sample.push(dto);
                }
                Pending::Removed(removed_entry) => {
                    let dto = FileDto::removed(
                        &removed_entry.parent,
                        &removed_entry.name,
                        removed_entry.is_dir,
                    );
                    removed.push(dto.path.clone());
                    removed_dirs.push(removed_entry.is_dir);
                    sample.push(dto);
                }
            }
        }

        let mut moved_events: Vec<(String, String, bool)> = Vec::with_capacity(moves.len());
        for record in moves.values() {
            sample.push(move_dto(record));
            moved_events.push((
                record.from.display().to_string(),
                record.to.display().to_string(),
                record.is_dir,
            ));
        }

        // 跨窗口累计聚合。跨过阈值的那一个窗口本身就按 huge batch 上报（变更只
        // 通过 sample 体现），所以同一窗口不会既发逐条事件又发 huge batch。
        if self.huge_active || self.burst_count > config.huge_batch_threshold {
            self.huge_active = true;
            self.huge_total = self.burst_count;
            sort_and_truncate(&mut sample);
            self.last_sample = sample.clone();
            out.push(ScanEvent::Batch {
                root,
                count: self.burst_count,
                sample,
                huge: Some(true),
            });
            return;
        }

        if count > config.batch_threshold {
            sort_and_truncate(&mut sample);
            out.push(ScanEvent::Batch {
                root,
                count,
                sample,
                huge: None,
            });
            return;
        }

        sort_dtos(&mut added);
        sort_dtos(&mut modified);
        removed.sort_unstable();

        if !added.is_empty() {
            out.push(ScanEvent::Added {
                root: root.clone(),
                files: added,
            });
        }
        if !modified.is_empty() {
            out.push(ScanEvent::Modified {
                root: root.clone(),
                files: modified,
            });
        }
        if !removed.is_empty() {
            out.push(ScanEvent::Removed {
                root: root.clone(),
                paths: removed,
                is_dir: Some(removed_dirs),
            });
        }
        moved_events.sort_unstable();
        for (from, to, is_dir) in moved_events {
            out.push(ScanEvent::Moved {
                root: root.clone(),
                from,
                to,
                is_dir,
            });
        }
    }
}

/// 移动事件 sample 使用的 DTO：以目标路径作为存活条目。
fn move_dto(record: &MoveRecord) -> FileDto {
    let name = record
        .to
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| record.to.display().to_string());
    FileDto {
        path: record.to.display().to_string(),
        name,
        is_dir: record.is_dir,
        size: None,
        mtime: None,
    }
}

fn sort_dtos(files: &mut [FileDto]) {
    files.sort_by(|a, b| a.path.cmp(&b.path));
}

fn sort_and_truncate(sample: &mut Vec<FileDto>) {
    sort_dtos(sample);
    sample.truncate(BATCH_SAMPLE_LIMIT);
}

/// 把已确认变更节流、合并、合批成前端事件。
///
/// 每个根一个桶；`flush` 按确定顺序（折叠后的根路径升序）排空所有桶，因此输出
/// 序列对测试和 UI 时间线都是稳定的。
#[derive(Debug)]
pub struct EventBatcher {
    config: ScanConfig,
    roots: BTreeMap<PathBuf, RootBucket>,
}

impl EventBatcher {
    pub fn new(config: &ScanConfig) -> Self {
        Self {
            config: config.clone(),
            roots: BTreeMap::new(),
        }
    }

    /// 热更新阈值：保留各桶已累积的待发内容，只替换配置快照。
    ///
    /// 用 `EventBatcher::new` 重建会丢掉当前窗口里尚未 flush 的变更与恢复标记，
    /// 因此在运行中更新配置必须走这个方法。
    pub fn set_config(&mut self, config: &ScanConfig) {
        self.config = config.clone();
    }

    /// 记录一条针对 `root` 的已确认变更。`parent` 是受影响条目所在的目录
    /// （见 [`ChangeKind`]）。
    pub fn push(&mut self, root: &Path, parent: &Path, kind: ChangeKind) {
        self.bucket_mut(root).push_change(parent, kind);
    }

    /// 标记 `root` 有 `missed` 个不同路径在离线恢复中漏报。同一窗口的多个标记
    /// 累加；`flush` 会清掉它。
    pub fn push_recovery(&mut self, root: &Path, missed: usize) {
        let bucket = self.bucket_mut(root);
        bucket.recovery = Some(bucket.recovery.unwrap_or(0).saturating_add(missed));
    }

    /// 排空所有桶，返回本窗口的事件。
    ///
    /// 无内容时返回空 Vec。桶总会被清空（待发条目、移动、恢复标记），而跨窗口
    /// 的突发计数会保留到该突发结束。
    pub fn flush(&mut self) -> Vec<ScanEvent> {
        let mut events = Vec::new();
        let config = &self.config;
        for bucket in self.roots.values_mut() {
            bucket.flush(config, &mut events);
        }
        events
    }

    /// 没有待发窗口内容时返回 `true`。
    pub fn is_empty(&self) -> bool {
        self.roots.values().all(|bucket| {
            bucket.entries.is_empty() && bucket.moves.is_empty() && bucket.recovery.is_none()
        })
    }

    fn bucket_mut(&mut self, root: &Path) -> &mut RootBucket {
        let key = fold_path(root);
        self.roots
            .entry(key)
            .or_insert_with(|| RootBucket::new(root))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::time::{Duration, UNIX_EPOCH};

    const ROOT: &str = "\\\\server\\share";
    const PARENT: &str = "\\\\server\\share\\docs";

    fn cfg(batch_threshold: usize, huge_batch_threshold: usize) -> ScanConfig {
        ScanConfig {
            batch_threshold,
            huge_batch_threshold,
            ..ScanConfig::default()
        }
    }

    fn root() -> PathBuf {
        PathBuf::from(ROOT)
    }

    fn parent() -> PathBuf {
        PathBuf::from(PARENT)
    }

    fn file(name: &str) -> FileEntry {
        file_sized(name, 1)
    }

    fn file_sized(name: &str, size: u64) -> FileEntry {
        FileEntry::new(
            name,
            false,
            size,
            UNIX_EPOCH + Duration::from_secs(1_600_000_000),
        )
    }

    fn dir(name: &str) -> FileEntry {
        FileEntry::new(
            name,
            true,
            0,
            UNIX_EPOCH + Duration::from_secs(1_600_000_000),
        )
    }

    fn json(event: &ScanEvent) -> Value {
        serde_json::to_value(event).expect("ScanEvent 必须可序列化")
    }

    fn added(event: &ScanEvent) -> &Vec<FileDto> {
        match event {
            ScanEvent::Added { files, .. } => files,
            other => panic!("期望 added 事件，实际为 {other:?}"),
        }
    }

    fn batch(event: &ScanEvent) -> (&usize, &Vec<FileDto>, &Option<bool>) {
        match event {
            ScanEvent::Batch {
                count,
                sample,
                huge,
                ..
            } => (count, sample, huge),
            other => panic!("期望 batch 事件，实际为 {other:?}"),
        }
    }

    fn is_sorted_by_path(files: &[FileDto]) -> bool {
        files.windows(2).all(|pair| pair[0].path < pair[1].path)
    }

    // ---------------------------------------------------------------- 合并表

    #[test]
    fn merge_table_added_then_modified_keeps_added_with_latest_entry() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Added(file_sized("a.txt", 1)),
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Modified(file_sized("a.txt", 2)),
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let files = added(&events[0]);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "a.txt");
        assert_eq!(files[0].size, Some(2));
    }

    #[test]
    fn merge_table_added_then_removed_cancels() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        assert!(batcher.flush().is_empty());
        assert!(batcher.is_empty());
    }

    #[test]
    fn merge_table_modified_then_removed_removes() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Modified(file("a.txt")));
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        match &events[0] {
            ScanEvent::Removed { paths, .. } => {
                assert_eq!(paths, &vec![format!("{PARENT}\\a.txt")]);
            }
            other => panic!("期望 removed 事件，实际为 {other:?}"),
        }
    }

    #[test]
    fn merge_table_removed_then_added_degrades_to_modified() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Added(file_sized("a.txt", 7)),
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        match &events[0] {
            ScanEvent::Modified { files, .. } => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].size, Some(7));
            }
            other => panic!("期望 modified（文件被替换），实际为 {other:?}"),
        }
    }

    #[test]
    fn merge_table_removed_then_modified_degrades_to_modified() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Modified(file_sized("a.txt", 3)),
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        match &events[0] {
            ScanEvent::Modified { files, .. } => assert_eq!(files[0].size, Some(3)),
            other => panic!("期望 modified 事件，实际为 {other:?}"),
        }
    }

    #[test]
    fn merge_table_modified_then_added_stays_modified() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Modified(file_sized("a.txt", 1)),
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Added(file_sized("a.txt", 2)),
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        match &events[0] {
            ScanEvent::Modified { files, .. } => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].size, Some(2));
            }
            other => panic!("期望 modified（不降级为 added），实际为 {other:?}"),
        }
    }

    #[test]
    fn repeated_added_and_modified_take_latest_snapshot() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        for size in [1, 2, 3, 4] {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file_sized("a.txt", size)),
            );
        }
        for size in [5, 6] {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Modified(file_sized("a.txt", size)),
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let files = added(&events[0]);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].size, Some(6));
        assert_eq!(files[0].mtime.as_deref(), Some("2020-09-13T12:26:40.000Z"));
    }

    #[test]
    fn repeated_removed_keeps_single_removal() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        match &events[0] {
            ScanEvent::Removed { paths, .. } => assert_eq!(paths.len(), 1),
            other => panic!("期望 removed 事件，实际为 {other:?}"),
        }
    }

    #[test]
    fn same_path_is_folded_case_insensitively_and_keeps_latest_casing() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("A.TXT")));
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        let events = batcher.flush();
        let files = added(&events[0]);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "a.txt");
        assert_eq!(files[0].path, format!("{PARENT}\\a.txt"));
    }

    #[test]
    fn directories_and_files_are_merged_independently() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        batcher.push(&root(), &parent(), ChangeKind::Added(dir("sub")));
        let events = batcher.flush();
        let files = added(&events[0]);
        assert_eq!(files.len(), 2);
        assert!(files[0].path < files[1].path);
        let sub = files.iter().find(|f| f.name == "sub").expect("目录存在");
        assert!(sub.is_dir);
        assert_eq!(sub.size, None);
    }

    // ------------------------------------------------------------------ 移动

    #[test]
    fn moved_events_are_deduplicated_per_window() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        let from = parent().join("old.txt");
        let to = parent().join("new.txt");
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: from.clone(),
                to: to.clone(),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from,
                to: to.clone(),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        match &events[0] {
            ScanEvent::Moved {
                from: event_from,
                to: event_to,
                is_dir,
                ..
            } => {
                assert_eq!(event_from, &format!("{PARENT}\\old.txt"));
                assert_eq!(event_to, &format!("{PARENT}\\new.txt"));
                assert!(!is_dir);
            }
            other => panic!("期望 moved 事件，实际为 {other:?}"),
        }
    }

    #[test]
    fn moved_supersedes_added_at_target_path() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("new.txt")));
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("old.txt"),
                to: parent().join("new.txt"),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], ScanEvent::Moved { .. }));
    }

    #[test]
    fn moved_wins_over_removed_of_source_and_is_not_a_bogus_deletion() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "old.txt".into(),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("old.txt"),
                to: parent().join("new.txt"),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], ScanEvent::Moved { .. }));
    }

    #[test]
    fn removed_at_target_supersedes_pending_move() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("old.txt"),
                to: parent().join("new.txt"),
                is_dir: false,
            },
        );
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "new.txt".into(),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], ScanEvent::Removed { .. }));
    }

    #[test]
    fn added_at_target_after_move_supersedes_move_without_panic() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("old.txt"),
                to: parent().join("new.txt"),
                is_dir: false,
            },
        );
        batcher.push(&root(), &parent(), ChangeKind::Added(file("new.txt")));
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], ScanEvent::Added { .. }));
    }

    // ------------------------------------------------------------------ 合批

    #[test]
    fn batch_boundary_is_strictly_above_threshold() {
        // 恰好 `batch_threshold`（200）条 -> 逐条事件。
        let mut batcher = EventBatcher::new(&cfg(200, 200_000));
        for index in (0..200).rev() {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("f{index:03}.txt"))),
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let files = added(&events[0]);
        assert_eq!(files.len(), 200);
        assert!(is_sorted_by_path(files));

        // 201 条 -> 单条 batch，sample 恰好 20 条且有序。
        let mut batcher = EventBatcher::new(&cfg(200, 200_000));
        for index in (0..201).rev() {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("f{index:03}.txt"))),
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let (count, sample, huge) = batch(&events[0]);
        assert_eq!(*count, 201);
        assert_eq!(sample.len(), BATCH_SAMPLE_LIMIT);
        assert_eq!(sample[0].name, "f000.txt");
        assert_eq!(sample[19].name, "f019.txt");
        assert!(is_sorted_by_path(sample));
        assert!(huge.is_none());
    }

    #[test]
    fn batch_count_uses_final_merged_entries_not_raw_pushes() {
        let mut batcher = EventBatcher::new(&cfg(20, 200_000));
        for _ in 0..500 {
            batcher.push(&root(), &parent(), ChangeKind::Added(file("same.txt")));
        }
        batcher.push(&root(), &parent(), ChangeKind::Modified(file("same.txt")));
        let events = batcher.flush();
        // 合并后只有 1 条，低于阈值：仍是普通 Added 事件。
        assert_eq!(events.len(), 1);
        assert_eq!(added(&events[0]).len(), 1);
    }

    #[test]
    fn batch_sample_mixes_added_modified_and_removed_sorted_by_path() {
        let mut batcher = EventBatcher::new(&cfg(20, 200_000));
        for index in 0..21 {
            let name = format!("a{index:03}.txt");
            if index % 3 == 0 {
                batcher.push(
                    &root(),
                    &parent(),
                    ChangeKind::Removed {
                        name,
                        is_dir: false,
                    },
                );
            } else if index % 3 == 1 {
                batcher.push(&root(), &parent(), ChangeKind::Modified(file(&name)));
            } else {
                batcher.push(&root(), &parent(), ChangeKind::Added(file(&name)));
            }
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let (count, sample, _) = batch(&events[0]);
        assert_eq!(*count, 21);
        assert_eq!(sample.len(), 20);
        assert!(is_sorted_by_path(sample));
        // 删除样本仍使用 removed 的 DTO 形状（size/mtime 为 null）。
        let removed_sample = sample
            .iter()
            .find(|dto| dto.name == "a000.txt")
            .expect("存在删除样本");
        assert_eq!(removed_sample.size, None);
        assert_eq!(removed_sample.mtime, None);
    }

    // ------------------------------------------------------------------ 超大

    #[test]
    fn huge_batches_accumulate_across_windows_and_close_exactly_once() {
        // batch 阈值 20，huge 阈值 25：跨过阈值的那一个窗口本身已按 huge batch
        // 上报。
        let mut batcher = EventBatcher::new(&cfg(20, 25));

        // 窗口 1：30 条 -> huge batch，累计数 30。
        for index in 0..30 {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("a{index:02}.txt"))),
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1, "huge 窗口恰好发一条 batch");
        let (count, sample, huge) = batch(&events[0]);
        assert_eq!(*count, 30);
        assert_eq!(sample.len(), BATCH_SAMPLE_LIMIT);
        assert_eq!(*huge, Some(true));

        // 窗口 2：5 条 -> 累计数 35，绝不是本窗口条数。
        for index in 0..5 {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("b{index:02}.txt"))),
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let (count, sample, huge) = batch(&events[0]);
        assert_eq!(*count, 35);
        assert_eq!(sample.len(), 5);
        assert_eq!(*huge, Some(true));

        // 连续 3 个空窗口结束突发。
        for _ in 0..BURST_IDLE_WINDOWS {
            assert!(batcher.flush().is_empty(), "空窗口不发事件");
        }

        // 退出 huge 后的第一个非空窗口：收尾汇总 + 本窗口变更。
        batcher.push(&root(), &parent(), ChangeKind::Added(file("c.txt")));
        let events = batcher.flush();
        assert_eq!(events.len(), 2);
        let (count, sample, huge) = batch(&events[0]);
        assert_eq!(*count, 35, "收尾汇总上报已结束突发的总数");
        assert_eq!(sample.len(), 5, "收尾汇总复用最后一次 sample");
        assert_eq!(*huge, Some(true));
        assert_eq!(added(&events[1]).len(), 1);

        // 收尾 batch 绝不重复发送。
        batcher.push(&root(), &parent(), ChangeKind::Added(file("d.txt")));
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], ScanEvent::Added { .. }));

        assert!(batcher.is_empty());
    }

    #[test]
    fn huge_batch_counts_strictly_grow_while_burst_continues() {
        let mut batcher = EventBatcher::new(&cfg(20, 25));

        // 突发 10、20：未到 huge 阈值，照常发事件。
        for window in 0..2 {
            for index in 0..10 {
                batcher.push(
                    &root(),
                    &parent(),
                    ChangeKind::Added(file(&format!("w{window}-{index:02}.txt"))),
                );
            }
            let events = batcher.flush();
            assert_eq!(events.len(), 1);
            assert!(matches!(&events[0], ScanEvent::Added { .. }));
        }

        // 突发 30、40、50：跨阈值的窗口本身即 huge batch，count 为累计突发数，
        // 严格递增。
        let mut counts = Vec::new();
        for window in 2..5 {
            for index in 0..10 {
                batcher.push(
                    &root(),
                    &parent(),
                    ChangeKind::Added(file(&format!("w{window}-{index:02}.txt"))),
                );
            }
            let events = batcher.flush();
            assert_eq!(events.len(), 1);
            let (count, _, huge) = batch(&events[0]);
            assert_eq!(*huge, Some(true));
            counts.push(*count);
        }
        assert_eq!(counts, vec![30, 40, 50]);
        assert!(counts.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn huge_mode_is_per_root() {
        let mut batcher = EventBatcher::new(&cfg(20, 25));
        let other_root = PathBuf::from("\\\\server\\other");
        for index in 0..30 {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("a{index:02}.txt"))),
            );
        }
        batcher.push(
            &other_root,
            &other_root,
            ChangeKind::Added(file("only.txt")),
        );
        let events = batcher.flush();
        assert_eq!(events.len(), 2);
        // 根顺序确定：\\server\other 先于 \\server\share。
        assert!(matches!(&events[0], ScanEvent::Added { root, .. } if root == "\\\\server\\other"));
        let (count, _, huge) = batch(&events[1]);
        assert_eq!(*count, 30);
        assert_eq!(*huge, Some(true));
    }

    #[test]
    fn window_cap_bounds_moves_and_reports_huge_batch() {
        let mut batcher = EventBatcher::new(&cfg(20, 100_000));
        let total = WINDOW_ENTRY_CAP + 5;
        for index in 0..total {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Moved {
                    from: parent().join(format!("old-{index:06}.txt")),
                    to: parent().join(format!("new-{index:06}.txt")),
                    is_dir: false,
                },
            );
        }
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        let (count, sample, huge) = batch(&events[0]);
        assert_eq!(*count, total);
        assert_eq!(sample.len(), BATCH_SAMPLE_LIMIT);
        assert_eq!(*huge, Some(true));
        // 触发触顶后进入 huge 模式；再推一条会按累计突发数继续上报，而不是无界累积。
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("late-old.txt"),
                to: parent().join("late-new.txt"),
                is_dir: false,
            },
        );
        let events = batcher.flush();
        let (count, _, huge) = batch(&events[0]);
        assert_eq!(*count, total + 1);
        assert_eq!(*huge, Some(true));
    }

    // ------------------------------------------------------------------ 恢复

    #[test]
    fn recovery_precedes_changes_and_is_cleared_by_flush() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push_recovery(&root(), 42);
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        let events = batcher.flush();
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            ScanEvent::Recovered {
                missed_count: 42,
                ..
            }
        ));
        assert!(matches!(&events[1], ScanEvent::Added { .. }));
        assert!(batcher.is_empty());
        assert!(batcher.flush().is_empty());
    }

    #[test]
    fn recovery_only_window_is_emitted_once() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push_recovery(&root(), 0);
        assert!(!batcher.is_empty());
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            ScanEvent::Recovered {
                missed_count: 0,
                ..
            }
        ));
        assert!(batcher.is_empty());
    }

    #[test]
    fn repeated_recovery_markers_are_summed() {
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push_recovery(&root(), 3);
        batcher.push_recovery(&root(), 4);
        let events = batcher.flush();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            ScanEvent::Recovered {
                missed_count: 7,
                ..
            }
        ));
    }

    // ------------------------------------------------------- 多根 / 排空状态

    #[test]
    fn multiple_roots_flush_in_deterministic_order() {
        let mut batcher = EventBatcher::new(&cfg(20, 200_000));
        let root_b = PathBuf::from("\\\\server\\zshare");
        let root_a = PathBuf::from("\\\\server\\ashare");
        // 故意逆序 push：输出必须按根排序。
        batcher.push(&root_b, &root_b, ChangeKind::Added(file("b.txt")));
        batcher.push(&root_a, &root_a, ChangeKind::Added(file("a.txt")));
        let events = batcher.flush();
        assert_eq!(events.len(), 2);
        match &events[0] {
            ScanEvent::Added { root, files } => {
                assert_eq!(root, "\\\\server\\ashare");
                assert_eq!(files[0].name, "a.txt");
            }
            other => panic!("期望 added 事件，实际为 {other:?}"),
        }
        match &events[1] {
            ScanEvent::Added { root, .. } => assert_eq!(root, "\\\\server\\zshare"),
            other => panic!("期望 added 事件，实际为 {other:?}"),
        }
        assert!(batcher.is_empty());
    }

    #[test]
    fn flush_clears_state_and_is_empty_reports_content() {
        let mut batcher = EventBatcher::new(&cfg(20, 200_000));
        assert!(batcher.is_empty());
        assert!(batcher.flush().is_empty());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        assert!(!batcher.is_empty());
        let _ = batcher.flush();
        assert!(batcher.is_empty());
        assert!(batcher.flush().is_empty());
    }

    // ------------------------------------------------------------ serde 契约

    #[test]
    fn serialized_events_use_camel_case_type_tags() {
        // added
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Added(file("a.txt")));
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "added");
        assert_eq!(value["files"][0]["path"], format!("{PARENT}\\a.txt"));
        assert_eq!(value["files"][0]["isDir"], false);
        assert_eq!(value["files"][0]["size"], 1);

        // modified
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(&root(), &parent(), ChangeKind::Modified(file("a.txt")));
        assert_eq!(json(&batcher.flush()[0])["type"], "modified");

        // removed
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Removed {
                name: "a.txt".into(),
                is_dir: false,
            },
        );
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "removed");
        assert_eq!(value["paths"][0], format!("{PARENT}\\a.txt"));

        // moved
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push(
            &root(),
            &parent(),
            ChangeKind::Moved {
                from: parent().join("old.txt"),
                to: parent().join("new.txt"),
                is_dir: true,
            },
        );
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "moved");
        assert_eq!(value["from"], format!("{PARENT}\\old.txt"));
        assert_eq!(value["to"], format!("{PARENT}\\new.txt"));
        assert_eq!(value["isDir"], true);

        // recovered
        let mut batcher = EventBatcher::new(&ScanConfig::default());
        batcher.push_recovery(&root(), 9);
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "recovered");
        assert_eq!(value["missedCount"], 9);
    }

    #[test]
    fn serialized_batch_carries_count_and_sample_and_optional_huge() {
        let mut batcher = EventBatcher::new(&cfg(200, 200_000));
        for index in 0..201 {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("f{index:03}.txt"))),
            );
        }
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "batch");
        assert_eq!(value["count"], 201);
        assert!(value["sample"].as_array().is_some_and(|a| a.len() == 20));
        assert!(value.get("huge").is_none(), "普通 batch 不带 huge 字段");

        // 超大 batch 设置 `huge: true`。
        let mut batcher = EventBatcher::new(&cfg(20, 25));
        for index in 0..30 {
            batcher.push(
                &root(),
                &parent(),
                ChangeKind::Added(file(&format!("f{index:03}.txt"))),
            );
        }
        let value = json(&batcher.flush()[0]);
        assert_eq!(value["type"], "batch");
        assert_eq!(value["huge"], true);
        assert_eq!(value["count"], 30);
    }
}
