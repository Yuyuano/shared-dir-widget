//! In-memory directory-sharded index. Only the reconciler is allowed to mutate
//! it; the builder constructs initial shards during startup/full scans.

pub mod builder;

use crate::model::FileEntry;
use crate::pathutil::{fold_name, fold_path, strip_prefix_ci};
use dashmap::DashMap;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Clone, Debug)]
pub struct DirShard {
    /// Display path (original casing) for events and diagnostics.
    pub path: PathBuf,
    /// Folded child name -> entry.
    pub children: HashMap<String, FileEntry>,
}

impl DirShard {
    pub fn new(path: impl Into<PathBuf>, children: HashMap<String, FileEntry>) -> Self {
        Self {
            path: path.into(),
            children,
        }
    }

    pub fn len(&self) -> usize {
        self.children.len()
    }

    pub fn is_empty(&self) -> bool {
        self.children.is_empty()
    }
}

/// 单次检索最多检查的条目数，避免宽泛查询长时间阻塞引擎线程。
pub const MAX_SEARCH_ENTRIES: usize = 1_000_000;

#[derive(Clone, Debug)]
pub struct IndexHit {
    pub path: PathBuf,
    pub entry: FileEntry,
}

#[derive(Debug, thiserror::Error)]
pub enum RenameTooLarge {
    #[error("subtree contains {0} shards, exceeds the atomic rename limit")]
    TooLarge(usize),
}

#[derive(Default)]
pub struct IndexStore {
    dirs: DashMap<PathBuf, DirShard>,
    total_entries: AtomicUsize,
}

impl IndexStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn total_entries(&self) -> usize {
        self.total_entries.load(Ordering::Relaxed)
    }

    pub fn dir_count(&self) -> usize {
        self.dirs.len()
    }

    pub fn shard(&self, path: &Path) -> Option<DirShard> {
        self.dirs.get(&fold_path(path)).map(|entry| entry.clone())
    }

    pub fn contains_dir(&self, path: &Path) -> bool {
        self.dirs.contains_key(&fold_path(path))
    }

    pub fn insert_shard(&self, shard: DirShard) -> Option<DirShard> {
        let key = fold_path(&shard.path);
        let new_len = shard.children.len();
        let old = self.dirs.insert(key, shard);
        let old_len = old.as_ref().map(|shard| shard.children.len()).unwrap_or(0);
        if new_len >= old_len {
            self.total_entries
                .fetch_add(new_len - old_len, Ordering::Relaxed);
        } else {
            self.total_entries
                .fetch_sub(old_len - new_len, Ordering::Relaxed);
        }
        old
    }

    pub fn replace_shard(
        &self,
        path: &Path,
        children: HashMap<String, FileEntry>,
    ) -> Option<DirShard> {
        self.insert_shard(DirShard::new(path.to_path_buf(), children))
    }

    pub fn remove_shard(&self, path: &Path) -> Option<DirShard> {
        let removed = self.dirs.remove(&fold_path(path)).map(|(_, shard)| shard);
        if let Some(shard) = &removed {
            self.total_entries
                .fetch_sub(shard.children.len(), Ordering::Relaxed);
        }
        removed
    }

    /// Remove a directory and every shard below it. Returns the number of
    /// shards removed.
    pub fn remove_subtree(&self, path: &Path) -> usize {
        let keys: Vec<PathBuf> = self
            .dirs
            .iter()
            .filter(|entry| strip_prefix_ci(entry.key(), path).is_some())
            .map(|entry| entry.key().clone())
            .collect();
        let mut removed = 0;
        for key in keys {
            if let Some((_, shard)) = self.dirs.remove(&key) {
                self.total_entries
                    .fetch_sub(shard.children.len(), Ordering::Relaxed);
                removed += 1;
            }
        }
        removed
    }

    /// Rewrite the path prefix of every shard inside a directory. Returns the
    /// number of shards touched; fails without modifying anything if the
    /// subtree is too large to rewrite while holding the reconciler.
    pub fn rename_subtree(
        &self,
        from: &Path,
        to: &Path,
        max_shards: usize,
    ) -> Result<usize, RenameTooLarge> {
        let matches: Vec<(PathBuf, DirShard)> = self
            .dirs
            .iter()
            .filter(|entry| strip_prefix_ci(entry.key(), from).is_some())
            .map(|entry| (entry.key().clone(), entry.value().clone()))
            .collect();
        if matches.len() > max_shards {
            return Err(RenameTooLarge::TooLarge(matches.len()));
        }
        for (key, _shard) in &matches {
            self.dirs.remove(key);
        }
        for (key, mut shard) in matches {
            let rest = strip_prefix_ci(&key, from).unwrap_or_default();
            let new_display = if rest.as_os_str().is_empty() {
                to.to_path_buf()
            } else {
                to.join(&rest)
            };
            shard.path = new_display;
            self.dirs.insert(fold_path(&shard.path), shard);
        }
        Ok(self
            .dirs
            .iter()
            .filter(|entry| strip_prefix_ci(entry.key(), to).is_some())
            .count())
    }

    pub fn upsert_child(&self, parent: &Path, entry: FileEntry) -> bool {
        let mut shard = match self.dirs.get_mut(&fold_path(parent)) {
            Some(shard) => shard,
            None => return false,
        };
        let key = fold_name(&entry.name);
        let old = shard.children.insert(key, entry);
        if old.is_none() {
            self.total_entries.fetch_add(1, Ordering::Relaxed);
        }
        true
    }

    pub fn remove_child(&self, parent: &Path, name: &str) -> Option<FileEntry> {
        let removed = {
            let mut shard = self.dirs.get_mut(&fold_path(parent))?;
            shard.children.remove(&fold_name(name))
        };
        if removed.is_some() {
            self.total_entries.fetch_sub(1, Ordering::Relaxed);
        }
        removed
    }

    pub fn find_child(&self, parent: &Path, name: &str) -> Option<FileEntry> {
        self.dirs
            .get(&fold_path(parent))
            .and_then(|shard| shard.children.get(&fold_name(name)).cloned())
    }

    /// Collect all shards. Used by full-scan reconciliation; callers must not
    /// hold references while mutating the index.
    pub fn snapshot_shards(&self) -> Vec<DirShard> {
        self.dirs
            .iter()
            .map(|entry| entry.value().clone())
            .collect()
    }

    /// 按根统计条目数（每个 shard 只归属第一个包含它的根），不克隆任何条目。
    /// 用于周期性的状态发布热路径。
    pub fn entry_counts_for_roots(&self, roots: &[PathBuf]) -> Vec<usize> {
        let mut counts = vec![0usize; roots.len()];
        if roots.is_empty() {
            return counts;
        }
        for entry in self.dirs.iter() {
            for (index, root) in roots.iter().enumerate() {
                if strip_prefix_ci(entry.key(), root).is_some() {
                    counts[index] += entry.children.len();
                    break;
                }
            }
        }
        counts
    }

    /// Number of entries under a root (sum of the shards' direct children).
    pub fn total_entries_under(&self, root: &Path) -> usize {
        self.dirs
            .iter()
            .filter(|entry| strip_prefix_ci(entry.key(), root).is_some())
            .map(|entry| entry.children.len())
            .sum()
    }

    /// Shard paths under a root, used by full-scan reconciliation.
    pub fn shard_paths_under(&self, root: &Path) -> Vec<PathBuf> {
        self.dirs
            .iter()
            .filter(|entry| strip_prefix_ci(entry.key(), root).is_some())
            .map(|entry| entry.value().path.clone())
            .collect()
    }

    pub fn clear(&self) {
        self.dirs.clear();
        self.total_entries.store(0, Ordering::Relaxed);
    }

    /// Case-insensitive substring search over the in-memory index. Every
    /// whitespace-separated term must occur in the full path. Results are
    /// ranked by name match quality, then path length, and capped at `limit`.
    ///
    /// 扫描量有上界（`MAX_SEARCH_ENTRIES`）：极端大索引 + 宽泛查询（如 `.`）
    /// 不能无限制占住引擎线程；达到上界时返回已收集的最优结果。
    pub fn search(&self, query: &str, limit: usize) -> Vec<IndexHit> {
        let terms: Vec<String> = query
            .split_whitespace()
            .map(|term| term.to_lowercase())
            .filter(|term| !term.is_empty())
            .collect();
        let limit = limit.max(1);
        if terms.is_empty() {
            return Vec::new();
        }
        let joined = terms.join(" ");
        let mut hits: Vec<(u8, usize, IndexHit)> = Vec::new();
        let mut examined = 0usize;

        for shard in self.dirs.iter() {
            for entry in shard.children.values() {
                let path = shard.path.join(&entry.name);
                let folded = path.to_string_lossy().to_lowercase();
                if !terms.iter().all(|term| folded.contains(term)) {
                    continue;
                }
                let name = entry.name.to_lowercase();
                let score = if name == joined {
                    0
                } else if name.starts_with(&joined) {
                    1
                } else if name.contains(&joined) {
                    2
                } else {
                    3
                };
                hits.push((
                    score,
                    path.as_os_str().len(),
                    IndexHit {
                        path,
                        entry: entry.clone(),
                    },
                ));
            }
            examined += shard.children.len();
            if hits.len() > limit * 8 {
                hits.sort_by(|a, b| {
                    a.0.cmp(&b.0)
                        .then_with(|| a.1.cmp(&b.1))
                        .then_with(|| a.2.path.cmp(&b.2.path))
                });
                hits.truncate(limit * 4);
            }
            if examined >= MAX_SEARCH_ENTRIES {
                break;
            }
        }

        hits.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.path.cmp(&b.2.path))
        });
        hits.truncate(limit);
        hits.into_iter().map(|(_, _, hit)| hit).collect()
    }

    pub fn debug_assert_total(&self) {
        let actual: usize = self.dirs.iter().map(|entry| entry.children.len()).sum();
        debug_assert_eq!(
            actual,
            self.total_entries.load(Ordering::Relaxed),
            "index total_entries drifted from sum of shards"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    fn entry(name: &str) -> FileEntry {
        FileEntry::new(name, false, 1, UNIX_EPOCH)
    }

    fn shard(path: &str, names: &[&str]) -> DirShard {
        let mut children = HashMap::new();
        for name in names {
            children.insert(fold_name(name), entry(name));
        }
        DirShard::new(PathBuf::from(path), children)
    }

    #[test]
    fn tracks_total_entries_across_replace_and_remove() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root", &["a", "b"]));
        assert_eq!(index.total_entries(), 2);
        index.replace_shard(Path::new("C:\\root"), HashMap::new());
        assert_eq!(index.total_entries(), 0);
        index.insert_shard(shard("C:\\root", &["a"]));
        assert_eq!(index.total_entries(), 1);
        index.remove_shard(Path::new("C:\\ROOT"));
        assert_eq!(index.total_entries(), 0);
        index.debug_assert_total();
    }

    #[test]
    fn remove_subtree_only_removes_below_prefix_boundary() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root", &[]));
        index.insert_shard(shard("C:\\root\\a", &["x"]));
        index.insert_shard(shard("C:\\root\\ab", &["y"]));
        assert_eq!(index.remove_subtree(Path::new("C:\\root\\a")), 1);
        assert!(index.contains_dir(Path::new("C:\\root\\ab")));
        assert_eq!(index.total_entries(), 1);
    }

    #[test]
    fn rename_subtree_rewrites_keys() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root\\old", &["a"]));
        index.insert_shard(shard("C:\\root\\old\\sub", &["b"]));
        index
            .rename_subtree(Path::new("C:\\root\\old"), Path::new("C:\\root\\new"), 10)
            .unwrap();
        assert!(index.contains_dir(Path::new("C:\\root\\new")));
        assert!(index.contains_dir(Path::new("C:\\root\\new\\sub")));
        assert!(!index.contains_dir(Path::new("C:\\root\\old")));
    }

    #[test]
    fn rename_subtree_refuses_large_trees() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root\\old", &["a"]));
        index.insert_shard(shard("C:\\root\\old\\sub", &["b"]));
        assert!(index
            .rename_subtree(Path::new("C:\\root\\old"), Path::new("C:\\root\\new"), 1)
            .is_err());
        assert!(index.contains_dir(Path::new("C:\\root\\old")));
    }

    #[test]
    fn child_mutations_update_total() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root", &[]));
        assert!(index.upsert_child(Path::new("C:\\root"), entry("A")));
        assert!(index.upsert_child(Path::new("C:\\root"), entry("a")));
        assert_eq!(index.total_entries(), 1);
        assert!(index.remove_child(Path::new("C:\\root"), "A").is_some());
        assert_eq!(index.total_entries(), 0);
        assert!(!index.upsert_child(Path::new("C:\\missing"), entry("x")));
    }

    #[test]
    fn entry_counts_are_grouped_by_root() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root\\a", &["x", "y"]));
        index.insert_shard(shard("C:\\root\\ab", &["z"]));
        index.insert_shard(shard("C:\\other", &["q"]));
        let counts = index.entry_counts_for_roots(&[
            PathBuf::from("C:\\root\\a"),
            PathBuf::from("C:\\root\\ab"),
            PathBuf::from("C:\\other"),
        ]);
        assert_eq!(counts, vec![2, 1, 1]);
        assert_eq!(index.total_entries(), 4);
    }

    #[test]
    fn search_matches_paths_case_insensitively_and_ranks_names() {
        let index = IndexStore::new();
        index.insert_shard(shard("C:\\root\\docs", &["Report.txt", "report-notes.md"]));
        index.insert_shard(shard("C:\\root\\other", &["archive-Report.zip"]));

        let hits = index.search("report", 10);
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[0].entry.name, "Report.txt");
        assert_eq!(hits[1].entry.name, "report-notes.md");

        let limited = index.search("report", 1);
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].entry.name, "Report.txt");
        assert!(index.search("   ", 10).is_empty());
        assert!(index.search("missing", 10).is_empty());
    }
}
