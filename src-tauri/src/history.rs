//! 变更历史持久化：JSONL 追加 + 启动恢复。
//!
//! 设计要点（`docs/architecture.md` §8）：
//!
//! - 只落盘**已经确认**的变更（`ChangeDto`），不落 Pending、不落扫描内部状态；
//! - 每行一个 JSON 对象，追加写；文件超过上限时重写为“最近 N 条”，避免无限增长；
//! - 写入失败（磁盘满、权限）只在 `last_error` 里记录并继续运行，绝不阻塞引擎；
//! - 损坏行（被截断的最后一行、手工改坏的内容）直接跳过，不影响其余记录；
//! - 读取时限制条数与单行长度，避免异常文件把内存吃满。

use crate::model::ChangeDto;
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

/// 磁盘上最多保留的变更条数。超出后压缩为最近这批。
pub const HISTORY_MAX_LINES: usize = 5_000;
/// 单行 JSON 上限；超过视为损坏并跳过（防止构造超长行撑爆内存）。
pub const HISTORY_MAX_LINE_BYTES: usize = 64 * 1024;
/// 启动恢复时最多读取的条数（前端时间线本身只保留 500 条）。
pub const HISTORY_RESTORE_LIMIT: usize = 500;

/// 单次落盘最多合并的记录数：引擎在事件窗口 flush 时统一写入，避免大拷贝时
/// 每条确认变更都 open/write/close 一次。
pub const HISTORY_BUFFER_LINES: usize = 64;

/// 只追加的变更历史文件。
pub struct ChangeHistory {
    path: PathBuf,
    /// 当前文件里的行数；用于判断何时压缩。
    lines: usize,
    last_error: Option<String>,
    /// 尚未落盘的 JSONL 片段（由 `flush` 批量写入）。
    buffer: String,
    buffered: usize,
}

impl ChangeHistory {
    /// 打开（或创建）历史文件，并统计现有行数。
    pub fn open(path: PathBuf) -> Self {
        let lines = count_lines(&path).unwrap_or(0);
        Self {
            path,
            lines,
            last_error: None,
            buffer: String::new(),
            buffered: 0,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// 追加一条已确认变更到内存缓冲；达到批量或文件行数上限时落盘。
    /// 失败只记录错误，不影响调用方。
    pub fn append(&mut self, dto: &ChangeDto) {
        let Ok(line) = serde_json::to_string(dto) else {
            return;
        };
        self.buffer.push_str(&line);
        self.buffer.push('\n');
        self.buffered += 1;
        if self.buffered >= HISTORY_BUFFER_LINES
            || self.lines.saturating_add(self.buffered) > HISTORY_MAX_LINES
        {
            self.flush();
        }
    }

    /// 把缓冲区里的记录一次性追加到文件；失败只记录错误。
    pub fn flush(&mut self) {
        if self.buffer.is_empty() {
            return;
        }
        let data = std::mem::take(&mut self.buffer);
        let buffered = std::mem::replace(&mut self.buffered, 0);
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let result = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .and_then(|mut file| {
                file.write_all(data.as_bytes())?;
                // 不强制 sync：历史只是体验增强，崩溃最多丢最后一个窗口，可以接受。
                Ok(())
            });
        match result {
            Ok(()) => {
                self.lines = self.lines.saturating_add(buffered);
                self.last_error = None;
                if self.lines > HISTORY_MAX_LINES {
                    self.compact();
                }
            }
            Err(error) => {
                self.last_error = Some(format!("写入变更历史失败：{error}"));
            }
        }
    }

    /// 把文件压缩为最近 `HISTORY_MAX_LINES` 条（原子替换）。
    fn compact(&mut self) {
        let keep = HISTORY_MAX_LINES / 2;
        let Ok(records) = read_history(&self.path, keep) else {
            return;
        };
        if self.rewrite(&records).is_ok() {
            self.lines = records.len();
        }
    }

    fn rewrite(&self, records: &[ChangeDto]) -> std::io::Result<()> {
        let tmp = self.path.with_extension("jsonl.tmp");
        {
            let mut file = File::create(&tmp)?;
            for record in records {
                if let Ok(line) = serde_json::to_string(record) {
                    file.write_all(line.as_bytes())?;
                    file.write_all(b"\n")?;
                }
            }
            file.sync_all()?;
        }
        std::fs::rename(&tmp, &self.path)
    }

    /// 清空历史（设置里“清除历史”用）。缓冲区记录一并丢弃。
    pub fn clear(&mut self) {
        self.buffer.clear();
        self.buffered = 0;
        match std::fs::remove_file(&self.path) {
            Ok(()) => {
                self.lines = 0;
                self.last_error = None;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.lines = 0;
            }
            Err(error) => {
                self.last_error = Some(format!("清除变更历史失败：{error}"));
            }
        }
    }
}

/// 读取最近 `limit` 条记录（按写入顺序，最旧在前）。损坏行与超长行被跳过。
///
/// 单行长度上限在读取阶段就生效：超过 `HISTORY_MAX_LINE_BYTES` 的行会边读边丢弃，
/// 不会先整行读进内存再检查。
pub fn read_history(path: &Path, limit: usize) -> std::io::Result<Vec<ChangeDto>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut ring: VecDeque<ChangeDto> = VecDeque::with_capacity(limit.min(1_024));
    let mut reader = BufReader::new(file);
    for_each_bounded_line(&mut reader, HISTORY_MAX_LINE_BYTES, |line| {
        if line.is_empty() || limit == 0 {
            return;
        }
        let Ok(text) = std::str::from_utf8(line) else {
            return;
        };
        let Ok(dto) = serde_json::from_str::<ChangeDto>(text) else {
            // 损坏行（截断、手工编辑）跳过，不打断其余记录。
            return;
        };
        ring.push_back(dto);
        if ring.len() > limit {
            ring.pop_front();
        }
    })?;
    Ok(ring.into())
}

/// 逐行读取，单行超过 `max_bytes` 时丢弃整行并继续，不会把超长行读进内存。
fn for_each_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
    mut on_line: impl FnMut(&[u8]),
) -> std::io::Result<()> {
    let mut line: Vec<u8> = Vec::new();
    let mut oversized = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        let newline = available.iter().position(|&byte| byte == b'\n');
        let chunk_len = newline.unwrap_or(available.len());
        if !oversized {
            if line.len().saturating_add(chunk_len) > max_bytes {
                oversized = true;
                line.clear();
            } else {
                line.extend_from_slice(&available[..chunk_len]);
            }
        }
        let consumed = chunk_len + usize::from(newline.is_some());
        reader.consume(consumed);
        if newline.is_some() {
            if !oversized {
                let trimmed = line.strip_suffix(b"\r").unwrap_or(&line);
                on_line(trimmed);
            }
            line.clear();
            oversized = false;
        }
    }
    if !oversized && !line.is_empty() {
        let trimmed = line.strip_suffix(b"\r").unwrap_or(&line);
        on_line(trimmed);
    }
    Ok(())
}

fn count_lines(path: &Path) -> std::io::Result<usize> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut reader = BufReader::new(file);
    let mut count = 0usize;
    let mut last_byte = 0u8;
    let mut any = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        any = true;
        count += available.iter().filter(|&&byte| byte == b'\n').count();
        last_byte = available.last().copied().unwrap_or(0);
        let len = available.len();
        reader.consume(len);
    }
    if any && last_byte != b'\n' {
        count += 1;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dto(name: &str) -> ChangeDto {
        ChangeDto {
            kind: "added".to_string(),
            root: r"\\server\share".to_string(),
            path: format!(r"\\server\share\{name}"),
            name: name.to_string(),
            is_dir: false,
            size: Some(1),
            mtime: None,
            at: "2026-01-01T00:00:00.000Z".to_string(),
        }
    }

    #[test]
    fn appends_and_reads_back_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut history = ChangeHistory::open(path.clone());
        history.append(&dto("a.txt"));
        history.append(&dto("b.txt"));
        history.flush();

        let records = read_history(&path, 10).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].name, "a.txt");
        assert_eq!(records[1].name, "b.txt");
        assert!(history.last_error().is_none());
    }

    #[test]
    fn append_buffers_until_flush_or_threshold() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut history = ChangeHistory::open(path.clone());
        history.append(&dto("buffered.txt"));
        // 未达批量阈值：还在内存缓冲里，文件尚未创建。
        assert!(!path.exists());
        history.flush();
        assert!(path.exists());
        let records = read_history(&path, 10).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].name, "buffered.txt");

        // 达到批量阈值后自动落盘。
        for index in 0..HISTORY_BUFFER_LINES {
            history.append(&dto(&format!("batch-{index}.txt")));
        }
        assert_eq!(
            read_history(&path, 1_000).unwrap().len(),
            HISTORY_BUFFER_LINES + 1
        );
    }

    #[test]
    fn read_history_keeps_only_the_newest_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut history = ChangeHistory::open(path.clone());
        for index in 0..20 {
            history.append(&dto(&format!("{index}.txt")));
        }
        history.flush();
        let records = read_history(&path, 5).unwrap();
        assert_eq!(records.len(), 5);
        assert_eq!(records[0].name, "15.txt");
        assert_eq!(records[4].name, "19.txt");
    }

    #[test]
    fn corrupt_and_oversized_lines_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut text = String::new();
        text.push_str(&serde_json::to_string(&dto("ok.txt")).unwrap());
        text.push('\n');
        text.push_str("{ not json\n");
        text.push_str(&"x".repeat(HISTORY_MAX_LINE_BYTES + 10));
        text.push('\n');
        text.push_str(&serde_json::to_string(&dto("later.txt")).unwrap());
        text.push('\n');
        std::fs::write(&path, text).unwrap();

        let records = read_history(&path, 10).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].name, "ok.txt");
        assert_eq!(records[1].name, "later.txt");
    }

    #[test]
    fn missing_file_reads_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let records = read_history(&dir.path().join("none.jsonl"), 10).unwrap();
        assert!(records.is_empty());
    }

    #[test]
    fn clear_removes_file_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut history = ChangeHistory::open(path.clone());
        history.append(&dto("a.txt"));
        history.flush();
        assert!(path.exists());
        history.clear();
        assert!(!path.exists());
        // 再清一次不应报错。
        history.clear();
        assert!(history.last_error().is_none());
    }

    #[test]
    fn compaction_keeps_the_file_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        // 直接写超量记录，构造一个“已经很大”的文件。
        let mut text = String::new();
        for index in 0..(HISTORY_MAX_LINES + 10) {
            text.push_str(&serde_json::to_string(&dto(&format!("{index}.txt"))).unwrap());
            text.push('\n');
        }
        std::fs::write(&path, text).unwrap();

        let mut history = ChangeHistory::open(path.clone());
        history.append(&dto("trigger.txt"));
        history.flush();
        // 压缩后文件应远小于原始行数。
        let count = count_lines(&path).unwrap();
        assert!(count <= HISTORY_MAX_LINES, "file has {count} lines");
        let records = read_history(&path, HISTORY_MAX_LINES).unwrap();
        assert_eq!(
            records.last().map(|record| record.name.as_str()),
            Some("trigger.txt")
        );
    }

    #[test]
    fn oversized_line_without_newline_does_not_exhaust_memory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let mut text = String::new();
        text.push_str(&serde_json::to_string(&dto("ok.txt")).unwrap());
        text.push('\n');
        // 一条远超上限、且没有换行的“行”。
        text.push_str(&"x".repeat(HISTORY_MAX_LINE_BYTES * 4));
        std::fs::write(&path, text).unwrap();

        let records = read_history(&path, 10).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].name, "ok.txt");
    }
}
