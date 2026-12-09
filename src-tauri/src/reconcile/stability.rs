//! 稳定性（Pending）队列。
//!
//! 新增与修改的文件不会立刻对外宣告：Reconciler 先把它们记在这里，只有在连续
//! `checks` 轮观测到指纹 `(size, mtime, is_dir)` 不变之后才确认。这样一次大文件拷贝
//! 不会产生一串半成品条目——文件还在增长时指纹一直在变，稳定计数反复归零，
//! 队列不会发出任何事件（见 `docs/agent-guides/reconcile-and-stability.md` §4）。
//!
//! 队列只存在于内存里，从不访问文件系统：调用方自己 stat 路径，再把当前的
//! [`FileEntry`]（路径已不存在时传 `None`）交给 [`PendingQueue::resolve`]。

use crate::model::{FileEntry, Fingerprint};
use crate::pathutil::{fold_path, strip_prefix_ci};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

/// 路径进入 Pending 的原因：尚未宣告的新增，或已宣告存在文件的修改仍在变化。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PendingKind {
    Added,
    Modified,
}

/// 一轮稳定检查的结论。
#[derive(Clone, Debug)]
pub enum PendingOutcome {
    /// 继续留在 Pending，暂时没有可宣告的内容。
    None,
    /// 连续 `checks` 轮指纹不变：可以宣告了。
    Confirmed {
        path: PathBuf,
        kind: PendingKind,
        entry: FileEntry,
    },
    /// 路径已不存在。`Added` 从未宣告过，因此静默丢弃；`Modified` 需要调用方据此
    /// 产出 `Removed`。
    Vanished { path: PathBuf, kind: PendingKind },
}

#[derive(Debug)]
struct PendingItem {
    /// 展示路径（保留原始大小写），用于确认事件。
    display: PathBuf,
    kind: PendingKind,
    /// 最近一次观测到的条目，确认时直接用它上报。
    entry: FileEntry,
    fingerprint: Fingerprint,
    stable_count: u32,
    first_seen: Instant,
    /// 插入序号，用于在 `Instant` 相同时给出确定的淘汰顺序。
    seq: u64,
}

/// 有界、线程内使用的待稳定队列。
///
/// map 的 key 用 [`fold_path`] 折叠，因此路径查找是大小写不敏感的（Windows 语义），
/// 而展示路径保留原始大小写。
pub struct PendingQueue {
    checks: u32,
    max_entries: usize,
    internal: HashMap<PathBuf, PendingItem>,
    seq: u64,
}

impl PendingQueue {
    /// `checks` 是确认前要求的连续稳定观测轮数，会被钳制为至少 1。
    /// `max_entries == 0` 表示不设上限；正常调用方会传配置里的上限（如 100_000）。
    pub fn new(checks: u32, max_entries: usize) -> Self {
        Self {
            checks: checks.max(1),
            max_entries,
            internal: HashMap::new(),
            seq: 0,
        }
    }

    /// 正在等待确认的条目数。
    pub fn len(&self) -> usize {
        self.internal.len()
    }

    pub fn is_empty(&self) -> bool {
        self.internal.is_empty()
    }

    /// 需要的连续稳定观测轮数。
    pub fn checks(&self) -> u32 {
        self.checks
    }

    /// 配置的容量上限（0 表示不设上限）。
    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    /// 插入或刷新一个 Pending 路径。
    ///
    /// * 已存在的路径保留"更早宣告状态"的 kind：已经 `Added` 的条目遇到后续
    ///   `Modified` 观测仍是 `Added`（文件是刚创建的）；已经 `Modified` 的条目遇到
    ///   `Added` 观测仍是 `Modified`（文件本来就在）。
    /// * 保存的 entry 始终更新为最近一次观测。
    /// * 只有指纹变化时才把 `stable_count` 清零。用相同指纹重复调用 `track`
    ///   **不得**重置计数，否则条目永远无法稳定。
    /// * 容量限制只对"新路径"生效：优先淘汰最旧的 `Added`（它还没宣告过），
    ///   没有 `Added` 时再淘汰最旧条目。
    pub fn track(&mut self, path: PathBuf, kind: PendingKind, entry: FileEntry) {
        let key = fold_path(&path);
        let fingerprint = entry.fingerprint();

        if let Some(item) = self.internal.get_mut(&key) {
            if item.fingerprint != fingerprint {
                item.stable_count = 0;
            }
            item.display = path;
            item.entry = entry;
            item.fingerprint = fingerprint;
            // 这里刻意不替换 kind：合并规则见上面的说明。
            return;
        }

        if self.max_entries > 0 && self.internal.len() >= self.max_entries {
            self.evict_oldest();
        }

        self.seq += 1;
        self.internal.insert(
            key,
            PendingItem {
                display: path,
                kind,
                entry,
                fingerprint,
                stable_count: 0,
                first_seen: Instant::now(),
                seq: self.seq,
            },
        );
    }

    /// 从队列移除一个路径（例如已在别处确认，或所在目录被删除）。
    pub fn remove(&mut self, path: &Path) {
        self.internal.remove(&fold_path(path));
    }

    /// 目录重命名后改写所有 Pending 路径的前缀。
    ///
    /// 匹配大小写不敏感、按路径边界安全（`C:\a` 不会匹配 `C:\ab`），前缀之后的部分
    /// 原样保留。若改写后的路径已经在队列里，保留已有记录，丢弃旧前缀下的过期记录。
    pub fn rename_prefix(&mut self, from: &Path, to: &Path) {
        let mut moved: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new();
        for (key, item) in &self.internal {
            if let Some(rest) = strip_prefix_ci(&item.display, from) {
                let new_display = if rest.as_os_str().is_empty() {
                    to.to_path_buf()
                } else {
                    to.join(&rest)
                };
                moved.push((key.clone(), new_display.clone(), fold_path(&new_display)));
            }
        }

        for (old_key, new_display, new_key) in moved {
            if old_key == new_key {
                if let Some(item) = self.internal.get_mut(&old_key) {
                    item.display = new_display;
                }
                continue;
            }
            if self.internal.contains_key(&new_key) {
                // 目标路径已经在跟踪中：保留这条有效记录，丢弃旧前缀下的过期记录。
                self.internal.remove(&old_key);
                continue;
            }
            if let Some(mut item) = self.internal.remove(&old_key) {
                item.display = new_display;
                self.internal.insert(new_key, item);
            }
        }
    }

    /// 当前 Pending 的展示路径，按折叠路径排序，便于诊断与测试稳定比较。
    pub fn paths(&self) -> Vec<PathBuf> {
        let mut paths: Vec<PathBuf> = self
            .internal
            .values()
            .map(|item| item.display.clone())
            .collect();
        paths.sort_by_key(|path| fold_path(path));
        paths
    }

    /// 对 `path` 执行一轮稳定检查。
    ///
    /// `current` 是最新 stat 到的条目，路径不存在时为 `None`。不在队列里的路径一律
    /// 返回 [`PendingOutcome::None`]——尤其是 `current == None` 并不构成事件。
    pub fn resolve(&mut self, path: &Path, current: Option<FileEntry>) -> PendingOutcome {
        let key = fold_path(path);
        if !self.internal.contains_key(&key) {
            return PendingOutcome::None;
        }

        match current {
            None => {
                let item = self.internal.remove(&key).expect("上一步已确认存在");
                PendingOutcome::Vanished {
                    path: item.display,
                    kind: item.kind,
                }
            }
            Some(entry) => {
                let fingerprint = entry.fingerprint();
                let confirmed = {
                    let item = self.internal.get_mut(&key).expect("上一步已确认存在");
                    item.entry = entry;
                    if item.fingerprint != fingerprint {
                        item.fingerprint = fingerprint;
                        item.stable_count = 0;
                        false
                    } else {
                        item.stable_count = item.stable_count.saturating_add(1);
                        item.stable_count >= self.checks
                    }
                };

                if confirmed {
                    let item = self.internal.remove(&key).expect("上一步已确认存在");
                    PendingOutcome::Confirmed {
                        path: item.display,
                        kind: item.kind,
                        entry: item.entry,
                    }
                } else {
                    PendingOutcome::None
                }
            }
        }
    }

    /// 清空所有 Pending 条目，不产生任何事件。
    pub fn clear(&mut self) {
        self.internal.clear();
    }

    /// 淘汰一条条目：优先最旧的 `Added`，否则最旧条目。
    fn evict_oldest(&mut self) {
        let oldest_added = self
            .internal
            .iter()
            .filter(|(_, item)| item.kind == PendingKind::Added)
            .min_by_key(|(_, item)| (item.first_seen, item.seq))
            .map(|(key, _)| key.clone());
        let victim = oldest_added.or_else(|| {
            self.internal
                .iter()
                .min_by_key(|(_, item)| (item.first_seen, item.seq))
                .map(|(key, _)| key.clone())
        });
        if let Some(key) = victim {
            self.internal.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn mtime(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    fn file(name: &str, size: u64, secs: u64) -> FileEntry {
        FileEntry::new(name, false, size, mtime(secs))
    }

    fn path(text: &str) -> PathBuf {
        PathBuf::from(text)
    }

    fn display(paths: &[PathBuf]) -> Vec<String> {
        paths
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn confirms_only_after_required_checks() {
        let mut queue = PendingQueue::new(2, 100);
        queue.track(
            path("C:\\root\\a.txt"),
            PendingKind::Added,
            file("a.txt", 10, 1),
        );

        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\a.txt"), Some(file("a.txt", 10, 1))),
            PendingOutcome::None
        ));
        assert_eq!(queue.len(), 1, "一轮稳定还不够");

        match queue.resolve(Path::new("C:\\root\\a.txt"), Some(file("a.txt", 10, 1))) {
            PendingOutcome::Confirmed {
                path: reported,
                kind,
                entry,
            } => {
                assert_eq!(reported, path("C:\\root\\a.txt"));
                assert_eq!(kind, PendingKind::Added);
                assert_eq!(entry, file("a.txt", 10, 1));
            }
            other => panic!("期望确认，实际为 {other:?}"),
        }
        assert!(queue.is_empty(), "确认后要移出队列");
    }

    #[test]
    fn growth_resets_the_stability_counter() {
        let mut queue = PendingQueue::new(2, 100);
        queue.track(
            path("C:\\root\\big.iso"),
            PendingKind::Added,
            file("big.iso", 10, 1),
        );

        // 仍在写入：每轮指纹都在变。
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\big.iso"), Some(file("big.iso", 20, 2))),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\big.iso"), Some(file("big.iso", 30, 3))),
            PendingOutcome::None
        ));

        // 不再增长，计数从零重新开始。
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\big.iso"), Some(file("big.iso", 30, 3))),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\big.iso"), Some(file("big.iso", 30, 3))),
            PendingOutcome::Confirmed { .. }
        ));
        assert!(queue.is_empty());
    }

    #[test]
    fn added_entry_vanishes_without_event_kind_added() {
        let mut queue = PendingQueue::new(2, 100);
        queue.track(
            path("C:\\root\\temp.txt"),
            PendingKind::Added,
            file("temp.txt", 1, 1),
        );

        match queue.resolve(Path::new("C:\\root\\temp.txt"), None) {
            PendingOutcome::Vanished {
                path: reported,
                kind,
            } => {
                assert_eq!(reported, path("C:\\root\\temp.txt"));
                assert_eq!(kind, PendingKind::Added);
            }
            other => panic!("期望消失，实际为 {other:?}"),
        }
        assert!(queue.is_empty());
        // 已经消失后再检查也没有任何结论。
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\temp.txt"), None),
            PendingOutcome::None
        ));
    }

    #[test]
    fn modified_entry_vanishes_reported_as_modified() {
        let mut queue = PendingQueue::new(2, 100);
        queue.track(
            path("C:\\root\\doc.txt"),
            PendingKind::Modified,
            file("doc.txt", 1, 1),
        );

        match queue.resolve(Path::new("C:\\root\\doc.txt"), None) {
            PendingOutcome::Vanished { kind, .. } => assert_eq!(kind, PendingKind::Modified),
            other => panic!("期望消失，实际为 {other:?}"),
        }
        assert!(queue.is_empty());
    }

    #[test]
    fn resolve_untracked_path_is_always_none() {
        let mut queue = PendingQueue::new(1, 100);
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\unknown.txt"), None),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(
                Path::new("C:\\root\\unknown.txt"),
                Some(file("unknown.txt", 1, 1))
            ),
            PendingOutcome::None
        ));
        assert!(queue.is_empty());
    }

    #[test]
    fn track_is_idempotent_and_does_not_reset_the_counter() {
        let mut queue = PendingQueue::new(3, 100);
        let entry = file("a.txt", 5, 1);
        let target = path("C:\\root\\a.txt");

        for _ in 0..5 {
            queue.track(target.clone(), PendingKind::Added, entry.clone());
        }
        assert_eq!(queue.len(), 1);

        assert!(matches!(
            queue.resolve(&target, Some(entry.clone())),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(&target, Some(entry.clone())),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(&target, Some(entry.clone())),
            PendingOutcome::Confirmed { .. }
        ));
    }

    #[test]
    fn track_with_changed_fingerprint_resets_the_counter() {
        let mut queue = PendingQueue::new(2, 100);
        let target = path("C:\\root\\a.txt");

        queue.track(target.clone(), PendingKind::Added, file("a.txt", 5, 1));
        assert!(matches!(
            queue.resolve(&target, Some(file("a.txt", 5, 1))),
            PendingOutcome::None
        ));
        // 文件还在写入，期间又观测到一次变化。
        queue.track(target.clone(), PendingKind::Added, file("a.txt", 9, 2));
        assert!(matches!(
            queue.resolve(&target, Some(file("a.txt", 9, 2))),
            PendingOutcome::None
        ));
        assert!(matches!(
            queue.resolve(&target, Some(file("a.txt", 9, 2))),
            PendingOutcome::Confirmed { .. }
        ));
    }

    #[test]
    fn added_then_modified_stays_added() {
        let mut queue = PendingQueue::new(1, 100);
        let target = path("C:\\root\\a.txt");

        queue.track(target.clone(), PendingKind::Added, file("a.txt", 1, 1));
        queue.track(target.clone(), PendingKind::Modified, file("a.txt", 2, 2));

        match queue.resolve(&target, Some(file("a.txt", 2, 2))) {
            PendingOutcome::Confirmed { kind, entry, .. } => {
                assert_eq!(kind, PendingKind::Added, "刚新增的文件必须保持 Added");
                assert_eq!(entry.size, 2);
            }
            other => panic!("期望确认，实际为 {other:?}"),
        }
    }

    #[test]
    fn modified_then_added_stays_modified() {
        let mut queue = PendingQueue::new(1, 100);
        let target = path("C:\\root\\a.txt");

        queue.track(target.clone(), PendingKind::Modified, file("a.txt", 1, 1));
        queue.track(target.clone(), PendingKind::Added, file("a.txt", 2, 2));

        match queue.resolve(&target, Some(file("a.txt", 2, 2))) {
            PendingOutcome::Confirmed { kind, .. } => {
                assert_eq!(
                    kind,
                    PendingKind::Modified,
                    "本来就存在的文件必须保持 Modified"
                );
            }
            other => panic!("期望确认，实际为 {other:?}"),
        }
    }

    #[test]
    fn capacity_evicts_the_oldest_added_entry_first() {
        let mut queue = PendingQueue::new(1, 2);
        queue.track(
            path("C:\\root\\1.txt"),
            PendingKind::Added,
            file("1.txt", 1, 1),
        );
        queue.track(
            path("C:\\root\\2.txt"),
            PendingKind::Modified,
            file("2.txt", 1, 1),
        );

        queue.track(
            path("C:\\root\\3.txt"),
            PendingKind::Added,
            file("3.txt", 1, 1),
        );

        assert_eq!(queue.len(), 2);
        assert_eq!(
            display(&queue.paths()),
            vec!["C:\\root\\2.txt", "C:\\root\\3.txt"],
            "优先淘汰最旧的 Added 条目"
        );
    }

    #[test]
    fn capacity_falls_back_to_the_oldest_entry_when_nothing_is_added() {
        let mut queue = PendingQueue::new(1, 2);
        queue.track(
            path("C:\\root\\1.txt"),
            PendingKind::Modified,
            file("1.txt", 1, 1),
        );
        queue.track(
            path("C:\\root\\2.txt"),
            PendingKind::Modified,
            file("2.txt", 1, 1),
        );

        queue.track(
            path("C:\\root\\3.txt"),
            PendingKind::Modified,
            file("3.txt", 1, 1),
        );

        assert_eq!(
            display(&queue.paths()),
            vec!["C:\\root\\2.txt", "C:\\root\\3.txt"],
            "没有 Added 时淘汰最旧条目"
        );
    }

    #[test]
    fn tracking_an_existing_path_never_evicts() {
        let mut queue = PendingQueue::new(1, 1);
        let target = path("C:\\root\\a.txt");
        queue.track(target.clone(), PendingKind::Added, file("a.txt", 1, 1));

        // 容量已满时刷新同一路径，不得淘汰任何条目。
        queue.track(target.clone(), PendingKind::Added, file("a.txt", 2, 2));

        assert_eq!(queue.len(), 1);
        assert_eq!(display(&queue.paths()), vec!["C:\\root\\a.txt"]);
    }

    #[test]
    fn rename_prefix_is_case_insensitive_and_keeps_the_suffix() {
        let mut queue = PendingQueue::new(1, 100);
        queue.track(
            path("C:\\Root\\Old\\sub\\a.txt"),
            PendingKind::Added,
            file("a.txt", 1, 1),
        );

        queue.rename_prefix(Path::new("c:\\root\\old"), Path::new("C:\\Root\\New"));

        assert_eq!(display(&queue.paths()), vec!["C:\\Root\\New\\sub\\a.txt"]);
        // 新路径下仍然可以正常确认。
        assert!(matches!(
            queue.resolve(
                Path::new("C:\\Root\\New\\sub\\a.txt"),
                Some(file("a.txt", 1, 1))
            ),
            PendingOutcome::Confirmed { .. }
        ));
        assert!(queue.is_empty());
    }

    #[test]
    fn rename_prefix_does_not_match_sibling_directories() {
        let mut queue = PendingQueue::new(1, 100);
        queue.track(
            path("C:\\root\\ab\\x.txt"),
            PendingKind::Added,
            file("x.txt", 1, 1),
        );

        queue.rename_prefix(Path::new("C:\\root\\a"), Path::new("C:\\root\\c"));

        assert_eq!(
            display(&queue.paths()),
            vec!["C:\\root\\ab\\x.txt"],
            "边界安全匹配不能改写 C:\\root\\ab"
        );
    }

    #[test]
    fn rename_prefix_keeps_existing_destination_records() {
        let mut queue = PendingQueue::new(1, 100);
        queue.track(
            path("C:\\root\\old\\a.txt"),
            PendingKind::Added,
            file("a.txt", 1, 1),
        );
        queue.track(
            path("C:\\root\\new\\a.txt"),
            PendingKind::Modified,
            file("a.txt", 2, 2),
        );

        queue.rename_prefix(Path::new("C:\\root\\old"), Path::new("C:\\root\\new"));

        assert_eq!(queue.len(), 1);
        assert_eq!(display(&queue.paths()), vec!["C:\\root\\new\\a.txt"]);
        match queue.resolve(Path::new("C:\\root\\new\\a.txt"), Some(file("a.txt", 2, 2))) {
            PendingOutcome::Confirmed { kind, .. } => assert_eq!(kind, PendingKind::Modified),
            other => panic!("期望确认，实际为 {other:?}"),
        }
    }

    #[test]
    fn remove_clear_len_and_settings_are_reported() {
        let mut queue = PendingQueue::new(4, 1234);
        assert_eq!(queue.checks(), 4);
        assert_eq!(queue.max_entries(), 1234);
        assert!(queue.is_empty());

        queue.track(
            path("C:\\root\\a.txt"),
            PendingKind::Added,
            file("a.txt", 1, 1),
        );
        queue.track(
            path("C:\\root\\b.txt"),
            PendingKind::Added,
            file("b.txt", 1, 1),
        );
        assert_eq!(queue.len(), 2);

        queue.remove(Path::new("C:\\ROOT\\A.TXT"));
        assert_eq!(queue.len(), 1);

        queue.clear();
        assert!(queue.is_empty());
        assert!(queue.paths().is_empty());
    }

    #[test]
    fn checks_are_clamped_to_at_least_one() {
        let mut queue = PendingQueue::new(0, 10);
        assert_eq!(queue.checks(), 1);

        queue.track(
            path("C:\\root\\a.txt"),
            PendingKind::Added,
            file("a.txt", 1, 1),
        );
        assert!(matches!(
            queue.resolve(Path::new("C:\\root\\a.txt"), Some(file("a.txt", 1, 1))),
            PendingOutcome::Confirmed { .. }
        ));
    }
}
