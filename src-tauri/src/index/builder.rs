//! Parallel startup/full-scan enumeration.
//!
//! The builder produces a list of shards instead of mutating `IndexStore`
//! directly. The engine/reconciler owns the only write path into the index.

use super::DirShard;
use crate::exclude::ExcludeRules;
use crate::pathutil::{fold_name, normalize_root};
use crate::winfs;
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Default)]
pub struct BuildOutcome {
    pub root: PathBuf,
    /// 仅在“先收集整棵树”的旧接口中使用；流式接口不会填充它。
    pub shards: Vec<DirShard>,
    pub failed_dirs: Vec<PathBuf>,
    pub total_entries: usize,
    pub oversize: bool,
    pub cancelled: bool,
}

/// 流式枚举的逐目录结果。
///
/// `failed_dirs` 只记录失败的目录（目录本身不可读，或其子树无法枚举），调用方据此
/// 决定“这些子树不做删除判定”。它**不会**被截断：截断会让超额失败目录的旧分片
/// 被当成 stale 而误报删除。
pub enum BuildStep {
    /// 一个目录成功枚举出的分片。
    Shard(DirShard),
    /// 一个目录枚举失败；其子树不会被下探。
    Failed(PathBuf),
}

/// 一次流式枚举的汇总。
#[derive(Debug, Default)]
pub struct StreamSummary {
    pub total_entries: usize,
    pub oversize: bool,
    pub cancelled: bool,
    /// 是否至少枚举成功了一个目录（根可读性与空目录的区分）。
    pub any_shard: bool,
}

/// 逐层并行枚举，每完成一个目录就通过 `on_event` 交给调用方处理。
///
/// 与 [`build`] 的区别：不在内存里保留整棵树，调用方可以边枚举边 diff 并限批提交，
/// 从而把全量校验的峰值内存压到“当前层 + 已提交分片”。`on_event` 在枚举线程上
/// 同步调用，必须是短小的非阻塞操作（把分片塞进 channel 或直接 diff+提交）。
///
/// `exclude` 命中的条目在枚举阶段就被过滤：既不进入分片、不计入条目上限，目录
/// 也不会被继续下探，因此被排除的大目录不会拖慢建树或触发超限。
///
/// `cancel` 为真时尽快停止并返回 `cancelled = true`，已交出的分片由调用方决定如何
/// 处理（应当丢弃或回滚，不得当成一次完整扫描）。
pub fn stream<F>(
    root: &Path,
    max_entries: usize,
    cancel: &AtomicBool,
    exclude: &ExcludeRules,
    mut on_event: F,
) -> StreamSummary
where
    F: FnMut(BuildStep),
{
    let root = normalize_root(&root.to_string_lossy()).unwrap_or_else(|_| root.to_path_buf());
    let mut summary = StreamSummary::default();
    let max_entries = max_entries.max(1);

    match winfs::attributes(&root) {
        Ok(attr) if attr.is_dir => {}
        Ok(_) => {
            on_event(BuildStep::Failed(root));
            summary.cancelled = false;
            return summary;
        }
        Err(_) => {
            on_event(BuildStep::Failed(root));
            return summary;
        }
    }

    let mut frontier = vec![root.clone()];
    while !frontier.is_empty() {
        if cancel.load(Ordering::Relaxed) {
            summary.cancelled = true;
            break;
        }

        let scans: Vec<DirScan> = frontier
            .par_iter()
            .cloned()
            .map(|dir| scan_dir(&root, dir, exclude))
            .collect::<Vec<_>>();

        let mut next = Vec::new();
        let mut stop = false;
        for scan in scans {
            if cancel.load(Ordering::Relaxed) {
                summary.cancelled = true;
                stop = true;
                break;
            }
            match scan.result {
                Ok((shard, subdirs)) => {
                    if summary.total_entries + shard.children.len() > max_entries {
                        summary.oversize = true;
                        stop = true;
                        break;
                    }
                    summary.total_entries += shard.children.len();
                    summary.any_shard = true;
                    on_event(BuildStep::Shard(shard));
                    next.extend(subdirs);
                    if summary.total_entries >= max_entries {
                        summary.oversize = true;
                        stop = true;
                        break;
                    }
                }
                Err(_) => {
                    on_event(BuildStep::Failed(scan.dir));
                }
            }
        }

        if stop {
            break;
        }
        frontier = next;
    }

    summary
}

/// 逐层枚举并在内存中收集整棵树。
///
/// 保留该接口用于“需要完整快照”的场景（目前只有测试与启动建树）；全量校验请用
/// [`stream`]，避免 `shards` + 旧索引 + 克隆三份数据同时驻留。
pub fn build(root: &Path, max_entries: usize, cancel: &AtomicBool) -> BuildOutcome {
    let root = normalize_root(&root.to_string_lossy()).unwrap_or_else(|_| root.to_path_buf());
    let mut outcome = BuildOutcome {
        root: root.clone(),
        ..BuildOutcome::default()
    };
    let summary = stream(
        &root,
        max_entries,
        cancel,
        &ExcludeRules::empty(),
        |event| match event {
            BuildStep::Shard(shard) => outcome.shards.push(shard),
            BuildStep::Failed(dir) => outcome.failed_dirs.push(dir),
        },
    );
    outcome.total_entries = summary.total_entries;
    outcome.oversize = summary.oversize;
    outcome.cancelled = summary.cancelled;
    outcome
}

struct DirScan {
    dir: PathBuf,
    result: std::io::Result<(DirShard, Vec<PathBuf>)>,
}

fn scan_dir(root: &Path, dir: PathBuf, exclude: &ExcludeRules) -> DirScan {
    let result = (|| {
        let entries = winfs::read_dir_entries(&dir)?;
        let mut children = HashMap::with_capacity(entries.len());
        let mut subdirs = Vec::new();
        for (entry, reparse) in entries {
            if exclude.matches_entry(root, &dir, &entry.name, entry.is_dir) {
                continue;
            }
            if entry.is_dir && !reparse {
                subdirs.push(dir.join(&entry.name));
            }
            children.insert(fold_name(&entry.name), entry);
        }
        Ok((DirShard::new(dir.clone(), children), subdirs))
    })();
    DirScan { dir, result }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn builds_shards_for_nested_tree() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"a").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("b.txt"), b"bb").unwrap();

        let outcome = build(dir.path(), 100, &AtomicBool::new(false));
        assert!(!outcome.oversize);
        assert!(!outcome.cancelled);
        assert_eq!(outcome.failed_dirs.len(), 0);
        assert_eq!(outcome.total_entries, 3); // a.txt + sub + b.txt
        assert_eq!(outcome.shards.len(), 2);
        assert!(outcome
            .shards
            .iter()
            .any(|shard| shard.path.ends_with("sub")));
    }

    #[test]
    fn includes_empty_directories() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("empty")).unwrap();
        let outcome = build(dir.path(), 100, &AtomicBool::new(false));
        assert_eq!(outcome.total_entries, 1);
        assert!(outcome.shards.iter().any(|shard| shard.children.is_empty()));
    }

    #[test]
    fn reports_oversize_without_indexing_beyond_limit() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..5 {
            fs::write(dir.path().join(format!("{i}.txt")), b"x").unwrap();
        }
        let outcome = build(dir.path(), 2, &AtomicBool::new(false));
        assert!(outcome.oversize);
        assert!(outcome.total_entries <= 2);
    }

    #[test]
    fn missing_root_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let outcome = build(&missing, 100, &AtomicBool::new(false));
        assert_eq!(outcome.failed_dirs, vec![missing]);
        assert!(outcome.shards.is_empty());
    }

    #[test]
    fn cancelled_build_does_not_claim_success() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"a").unwrap();
        let cancel = AtomicBool::new(true);
        let outcome = build(dir.path(), 100, &cancel);
        assert!(outcome.cancelled);
        assert!(outcome.shards.is_empty());
    }

    #[test]
    fn stream_reports_each_shard_without_accumulating_a_tree() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("b.txt"), b"bb").unwrap();

        let mut seen = Vec::new();
        let summary = stream(
            dir.path(),
            100,
            &AtomicBool::new(false),
            &ExcludeRules::empty(),
            |step| match step {
                BuildStep::Shard(shard) => seen.push(shard.path),
                BuildStep::Failed(path) => panic!("unexpected failure: {}", path.display()),
            },
        );
        assert!(summary.any_shard);
        assert_eq!(summary.total_entries, 2);
        assert!(!summary.oversize);
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn missing_root_streams_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let mut failed = Vec::new();
        let summary = stream(
            &missing,
            100,
            &AtomicBool::new(false),
            &ExcludeRules::empty(),
            |step| {
                if let BuildStep::Failed(path) = step {
                    failed.push(path);
                }
            },
        );
        assert!(!summary.any_shard);
        assert_eq!(failed, vec![missing]);
    }

    #[test]
    fn stream_stops_when_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"a").unwrap();
        let cancel = AtomicBool::new(true);
        let summary = stream(dir.path(), 100, &cancel, &ExcludeRules::empty(), |_| {});
        assert!(summary.cancelled);
        assert!(!summary.any_shard);
    }

    #[test]
    fn stream_filters_excluded_entries_and_prunes_directories() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("keep.txt"), b"k").unwrap();
        fs::write(dir.path().join("noise.tmp"), b"n").unwrap();
        fs::create_dir(dir.path().join("node_modules")).unwrap();
        fs::write(dir.path().join("node_modules").join("deep.js"), b"j").unwrap();

        let raw = vec!["*.tmp".to_string(), "node_modules\\**".to_string()];
        let (exclude, errors) = ExcludeRules::compile(&raw);
        assert!(errors.is_empty());

        let mut shards = Vec::new();
        let summary = stream(
            dir.path(),
            100,
            &AtomicBool::new(false),
            &exclude,
            |step| match step {
                BuildStep::Shard(shard) => shards.push(shard),
                BuildStep::Failed(path) => panic!("unexpected failure: {}", path.display()),
            },
        );
        assert!(!summary.oversize);
        assert_eq!(summary.total_entries, 1, "排除项不计入条目数");
        assert_eq!(shards.len(), 1, "被排除目录不再下探");
        let children: Vec<&str> = shards[0]
            .children
            .values()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(children, vec!["keep.txt"]);
    }
}
