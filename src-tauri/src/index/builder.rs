//! Parallel startup/full-scan enumeration.
//!
//! The builder produces a list of shards instead of mutating `IndexStore`
//! directly. The engine/reconciler owns the only write path into the index.

use super::DirShard;
use crate::pathutil::{fold_name, normalize_root};
use crate::winfs;
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Default)]
pub struct BuildOutcome {
    pub root: PathBuf,
    pub shards: Vec<DirShard>,
    pub failed_dirs: Vec<PathBuf>,
    pub total_entries: usize,
    pub oversize: bool,
    pub cancelled: bool,
}

struct DirScan {
    dir: PathBuf,
    result: std::io::Result<(DirShard, Vec<PathBuf>)>,
}

fn scan_dir(dir: PathBuf) -> DirScan {
    let result = (|| {
        let entries = winfs::read_dir_entries(&dir)?;
        let mut children = HashMap::with_capacity(entries.len());
        let mut subdirs = Vec::new();
        for (entry, reparse) in entries {
            if entry.is_dir && !reparse {
                subdirs.push(dir.join(&entry.name));
            }
            children.insert(fold_name(&entry.name), entry);
        }
        Ok((DirShard::new(dir.clone(), children), subdirs))
    })();
    DirScan { dir, result }
}

/// Enumerate `root` level by level with rayon. Filesystem errors on a directory
/// leave that subtree without a shard (unknown state, never "empty"), which the
/// reconciler treats as "do not infer deletions here".
pub fn build(root: &Path, max_entries: usize, cancel: &AtomicBool) -> BuildOutcome {
    let root = normalize_root(&root.to_string_lossy()).unwrap_or_else(|_| root.to_path_buf());
    let mut outcome = BuildOutcome {
        root: root.clone(),
        ..BuildOutcome::default()
    };
    let max_entries = max_entries.max(1);

    match winfs::attributes(&root) {
        Ok(attr) if attr.is_dir => {}
        Ok(_) => {
            outcome.failed_dirs.push(root);
            return outcome;
        }
        Err(_) => {
            outcome.failed_dirs.push(root);
            return outcome;
        }
    }

    let mut frontier = vec![root];
    while !frontier.is_empty() {
        if cancel.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            break;
        }

        let scans: Vec<DirScan> = frontier
            .par_iter()
            .cloned()
            .map(scan_dir)
            .collect::<Vec<_>>();

        let mut next = Vec::new();
        let mut stop = false;
        for scan in scans {
            if cancel.load(Ordering::Relaxed) {
                outcome.cancelled = true;
                stop = true;
                break;
            }
            match scan.result {
                Ok((shard, subdirs)) => {
                    if outcome.total_entries + shard.children.len() > max_entries {
                        outcome.oversize = true;
                        stop = true;
                        break;
                    }
                    outcome.total_entries += shard.children.len();
                    outcome.shards.push(shard);
                    next.extend(subdirs);
                    if outcome.total_entries >= max_entries {
                        outcome.oversize = true;
                        stop = true;
                        break;
                    }
                }
                Err(_) => {
                    if outcome.failed_dirs.len() < 512 {
                        outcome.failed_dirs.push(scan.dir);
                    }
                }
            }
        }

        if stop {
            break;
        }
        frontier = next;
    }

    outcome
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
}
