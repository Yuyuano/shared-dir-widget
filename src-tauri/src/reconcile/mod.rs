//! 目录差集与防误删判定。
//!
//! 本模块只产出"变更结论"，不碰文件系统、也不写索引：Reconciler 把内存索引里的
//! 旧分片和一次新枚举结果交给它，拿回确定性的 [`DirDiff`]，再据此更新索引、生成
//! `ChangeSet`。
//!
//! 规则（见 `docs/agent-guides/reconcile-and-stability.md` §2.1 与 §3）：
//! - 只有新枚举里有 => 新增；只有旧分片里有 => 删除；
//! - `is_dir` 变化 => "删除 + 新增"，绝不判为修改；
//! - 两个文件在 `size` 或 `mtime` 上有差异 => 修改；
//! - 两个目录 `mtime` 不同 => **忽略**（目录内容变化由子分片负责）；
//! - 读取失败、全量校验进行中、或条目数骤降超过 50% => 跳过删除判定。

pub mod stability;

use crate::model::FileEntry;
use std::collections::HashMap;

/// 一个目录分片与一次新枚举结果的差集。
///
/// 三个向量都按展示名排序，因此无论 `HashMap` 的遍历顺序如何，输出都是确定的，
/// 测试与诊断可以稳定比较。
#[derive(Debug, Default)]
pub struct DirDiff {
    pub added: Vec<FileEntry>,
    pub removed: Vec<FileEntry>,
    pub modified: Vec<FileEntry>,
}

impl DirDiff {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.modified.is_empty()
    }
}

/// 比较一个目录分片。
///
/// `old` 与 `new` 的 key 都是 `fold_name(name)` 折叠后的名字，所以纯大小写重命名不会
/// 出现在这里；它由 rename 路径产出 `Moved`。
pub fn diff_dir(old: &HashMap<String, FileEntry>, new: &HashMap<String, FileEntry>) -> DirDiff {
    let mut diff = DirDiff::default();

    for (key, new_entry) in new {
        match old.get(key) {
            None => diff.added.push(new_entry.clone()),
            Some(old_entry) => {
                if old_entry.is_dir != new_entry.is_dir {
                    // 类型变化是旧对象消失、新对象出现，永远不是"修改"。
                    diff.removed.push(old_entry.clone());
                    diff.added.push(new_entry.clone());
                } else if !new_entry.is_dir
                    && (old_entry.size != new_entry.size || old_entry.mtime != new_entry.mtime)
                {
                    diff.modified.push(new_entry.clone());
                }
                // 两个目录的 mtime 不同时忽略：目录自身的时间戳会随任何子项变化而变，
                // 而子项变化已经由子分片负责。
            }
        }
    }

    for (key, old_entry) in old {
        if !new.contains_key(key) {
            diff.removed.push(old_entry.clone());
        }
    }

    diff.added.sort_by(|a, b| a.name.cmp(&b.name));
    diff.removed.sort_by(|a, b| a.name.cmp(&b.name));
    diff.modified.sort_by(|a, b| a.name.cmp(&b.name));
    diff
}

/// 本次差集产生的删除是否必须跳过。
///
/// 以下任一情况跳过删除：
/// - 目录读取失败（`read_ok == false`）：空结果或残缺结果绝不能被当成"全删了"；
/// - 全量校验进行中（`full_scan_active`）：以全量结果为准，删除在遍历成功结束后确认；
/// - 条目数骤降超过 50%（`new_count * 2 < old_count`，等价于 `new_count < ceil(old/2)`）：
///   `10 -> 4` 跳过，`10 -> 5` 不跳过；`1 -> 0` 也跳过（`0 < ceil(1/2) == 1`），
///   小目录的删除因此会延迟到全量校验确认——这是有意的，用几秒延迟换不误报。
///
/// `old_count == 0` 永远不会跳过：没有旧条目可删。
pub fn skip_deletes(
    old_count: usize,
    new_count: usize,
    read_ok: bool,
    full_scan_active: bool,
) -> bool {
    if !read_ok || full_scan_active {
        return true;
    }
    old_count > 0 && new_count < old_count.div_ceil(2)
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

    fn dir(name: &str, secs: u64) -> FileEntry {
        FileEntry::new(name, true, 0, mtime(secs))
    }

    fn shard(entries: Vec<FileEntry>) -> HashMap<String, FileEntry> {
        entries
            .into_iter()
            .map(|entry| (crate::pathutil::fold_name(&entry.name), entry))
            .collect()
    }

    fn names(entries: &[FileEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.name.as_str()).collect()
    }

    #[test]
    fn empty_diff_is_empty() {
        let old = HashMap::new();
        let new = HashMap::new();
        assert!(diff_dir(&old, &new).is_empty());
    }

    #[test]
    fn detects_added_removed_and_modified() {
        let old = shard(vec![
            file("keep.txt", 1, 1),
            file("gone.txt", 1, 1),
            file("edit.txt", 1, 1),
        ]);
        let new = shard(vec![
            file("keep.txt", 1, 1),
            file("edit.txt", 2, 1),
            file("fresh.txt", 1, 1),
        ]);

        let diff = diff_dir(&old, &new);

        assert_eq!(names(&diff.added), vec!["fresh.txt"]);
        assert_eq!(names(&diff.removed), vec!["gone.txt"]);
        assert_eq!(names(&diff.modified), vec!["edit.txt"]);
        assert_eq!(diff.modified[0].size, 2);
    }

    #[test]
    fn same_size_different_mtime_is_modified() {
        let old = shard(vec![file("a.txt", 7, 100)]);
        let new = shard(vec![file("a.txt", 7, 200)]);

        let diff = diff_dir(&old, &new);
        assert_eq!(names(&diff.modified), vec!["a.txt"]);
        assert!(diff.added.is_empty());
        assert!(diff.removed.is_empty());
    }

    #[test]
    fn unchanged_file_is_not_reported() {
        let old = shard(vec![file("a.txt", 7, 100)]);
        let new = shard(vec![file("a.txt", 7, 100)]);
        assert!(diff_dir(&old, &new).is_empty());
    }

    #[test]
    fn type_change_is_removed_plus_added_never_modified() {
        let old = shard(vec![dir("thing", 1)]);
        let new = shard(vec![file("thing", 10, 2)]);

        let diff = diff_dir(&old, &new);
        assert!(diff.modified.is_empty(), "类型变化不能被判为修改");
        assert_eq!(names(&diff.removed), vec!["thing"]);
        assert_eq!(names(&diff.added), vec!["thing"]);
        assert!(diff.removed[0].is_dir);
        assert!(!diff.added[0].is_dir);
        assert_eq!(diff.added[0].size, 10);

        // 反方向（文件变目录）行为一致。
        let diff = diff_dir(&new, &old);
        assert!(diff.modified.is_empty());
        assert!(!diff.removed[0].is_dir);
        assert!(diff.added[0].is_dir);
    }

    #[test]
    fn directory_mtime_change_is_ignored() {
        let old = shard(vec![dir("sub", 1), dir("keep", 1)]);
        let new = shard(vec![dir("sub", 999), dir("keep", 1)]);

        assert!(diff_dir(&old, &new).is_empty());
    }

    #[test]
    fn directory_added_and_removed_are_reported() {
        let old = shard(vec![dir("old-dir", 1)]);
        let new = shard(vec![dir("new-dir", 1)]);

        let diff = diff_dir(&old, &new);
        assert_eq!(names(&diff.added), vec!["new-dir"]);
        assert_eq!(names(&diff.removed), vec!["old-dir"]);
    }

    #[test]
    fn diff_output_is_sorted_by_name() {
        let old = shard(vec![
            file("z.txt", 1, 1),
            file("a.txt", 1, 1),
            file("m.txt", 1, 1),
        ]);
        let new = shard(vec![
            file("b.txt", 1, 1),
            file("a.txt", 2, 1),
            file("y.txt", 1, 1),
        ]);

        let diff = diff_dir(&old, &new);
        assert_eq!(names(&diff.added), vec!["b.txt", "y.txt"]);
        assert_eq!(names(&diff.removed), vec!["m.txt", "z.txt"]);
        assert_eq!(names(&diff.modified), vec!["a.txt"]);

        // 换一个插入顺序构建同样的输入，输出顺序必须不变。
        let old = shard(vec![
            file("m.txt", 1, 1),
            file("z.txt", 1, 1),
            file("a.txt", 1, 1),
        ]);
        let new = shard(vec![
            file("y.txt", 1, 1),
            file("a.txt", 2, 1),
            file("b.txt", 1, 1),
        ]);
        let diff = diff_dir(&old, &new);
        assert_eq!(names(&diff.added), vec!["b.txt", "y.txt"]);
        assert_eq!(names(&diff.removed), vec!["m.txt", "z.txt"]);
    }

    #[test]
    fn case_folded_keys_do_not_produce_duplicate_events() {
        // `A.txt` -> `a.txt` 是纯大小写重命名：折叠 key 不变。
        let old = shard(vec![file("A.txt", 1, 1)]);
        let new = shard(vec![file("a.txt", 1, 1)]);

        assert!(diff_dir(&old, &new).is_empty());
    }

    #[test]
    fn skip_deletes_follows_the_50_percent_rule() {
        // 1 -> 0 仍然跳过，因为 0 < ceil(1 / 2)。
        assert!(skip_deletes(1, 0, true, false));
        // 恰好剩一半：允许删除。
        assert!(!skip_deletes(10, 5, true, false));
        // 消失超过一半：可疑，跳过。
        assert!(skip_deletes(10, 4, true, false));
        // 奇数按 ceil 计算。
        assert!(!skip_deletes(11, 6, true, false));
        assert!(skip_deletes(11, 5, true, false));
        // 增长与空分片永不跳过。
        assert!(!skip_deletes(10, 11, true, false));
        assert!(!skip_deletes(0, 0, true, false));
        // 删掉最后一条也要走 50% 规则。
        assert!(skip_deletes(5, 0, true, false));
    }

    #[test]
    fn skip_deletes_honors_io_and_full_scan_flags() {
        assert!(skip_deletes(10, 10, false, false));
        assert!(skip_deletes(0, 0, false, false));
        assert!(skip_deletes(10, 10, true, true));
        assert!(skip_deletes(0, 0, true, true));
        assert!(!skip_deletes(10, 10, true, false));
    }
}
