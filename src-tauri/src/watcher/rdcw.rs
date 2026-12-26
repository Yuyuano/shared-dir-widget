//! `ReadDirectoryChangesW` implementation plus the pure notification parser.
//!
//! The parsing layer (`parse_file_notify_buffer` / `resolve_notifications`)
//! is intentionally free of Win32 calls so unit tests can feed synthetic
//! `FILE_NOTIFY_INFORMATION` buffers without a live directory handle.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tokio::sync::mpsc::Sender;

use super::{WatcherError, WatcherMsg};
use crate::pathutil::{child_path, is_safe_relative_path, normalize_root};

/// Notification buffer size. 64 KB is a hard limit on SMB/UNC paths;
/// larger buffers make `ReadDirectoryChangesW` fail with
/// `ERROR_INVALID_PARAMETER` there.
pub const NOTIFY_BUFFER_SIZE: u32 = 64 * 1024;

/// `FILE_ACTION_*` values encoded in `FILE_NOTIFY_INFORMATION.Action`.
pub const FILE_ACTION_ADDED: u32 = 1;
pub const FILE_ACTION_REMOVED: u32 = 2;
pub const FILE_ACTION_MODIFIED: u32 = 3;
pub const FILE_ACTION_RENAMED_OLD_NAME: u32 = 4;
pub const FILE_ACTION_RENAMED_NEW_NAME: u32 = 5;

/// Win32 errors that select a branch of the watcher state machine.
pub const ERROR_INVALID_FUNCTION: u32 = 1;
pub const ERROR_ACCESS_DENIED: u32 = 5;
pub const ERROR_INVALID_HANDLE: u32 = 6;
pub const ERROR_NOT_SUPPORTED: u32 = 50;
pub const ERROR_BAD_NETPATH: u32 = 53;
pub const ERROR_NETNAME_DELETED: u32 = 64;
pub const ERROR_OPERATION_ABORTED: u32 = 995;
pub const ERROR_NOTIFY_ENUM_DIR: u32 = 1022;

/// Fixed part of `FILE_NOTIFY_INFORMATION`:
/// `NextEntryOffset` + `Action` + `FileNameLength`.
const NOTIFY_HEADER_SIZE: usize = 12;

/// Upper bound for draining a cancelled overlapped read during shutdown.
const STOP_DRAIN_TIMEOUT_MS: u32 = 5_000;

/// One entry of a `FILE_NOTIFY_INFORMATION` chain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotifyRecord {
    /// Raw `FILE_ACTION_*` value; unknown actions are kept as-is so callers
    /// can still conservatively mark the parent directory dirty.
    pub action: u32,
    /// File name, relative to the watched directory (may contain `\`).
    /// `FileNameLength` is measured in bytes and has no NUL terminator.
    pub name: String,
}

/// Why a notification buffer could not be trusted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParseError {
    /// `ReadDirectoryChangesW` reported zero transferred bytes.
    Empty,
    /// A record header or file name would read past the end of the buffer.
    TruncatedRecord {
        offset: usize,
        needed: usize,
        available: usize,
    },
    /// `FileNameLength` was odd, so it cannot be a UTF-16 byte count.
    OddFileNameLength { offset: usize, len: u32 },
    /// `NextEntryOffset` was not 4-byte aligned.
    MisalignedNextEntry { offset: usize, next: u32 },
    /// `NextEntryOffset` did not move past the current record or left the
    /// buffer, which means the linked list is corrupt.
    InvalidNextEntry { offset: usize, next: u32 },
    /// A file name contained an unpaired UTF-16 surrogate.
    InvalidUtf16 { offset: usize },
}

impl fmt::Display for ParseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(formatter, "notification buffer is empty"),
            Self::TruncatedRecord {
                offset,
                needed,
                available,
            } => write!(
                formatter,
                "truncated FILE_NOTIFY_INFORMATION at offset {offset}: need {needed} bytes, {available} available"
            ),
            Self::OddFileNameLength { offset, len } => write!(
                formatter,
                "invalid FILE_NOTIFY_INFORMATION name length {len} at offset {offset}: must be even"
            ),
            Self::MisalignedNextEntry { offset, next } => write!(
                formatter,
                "misaligned FILE_NOTIFY_INFORMATION next-entry offset {next} at offset {offset}"
            ),
            Self::InvalidNextEntry { offset, next } => write!(
                formatter,
                "invalid FILE_NOTIFY_INFORMATION next-entry offset {next} at offset {offset}"
            ),
            Self::InvalidUtf16 { offset } => write!(
                formatter,
                "invalid UTF-16 file name in FILE_NOTIFY_INFORMATION at offset {offset}"
            ),
        }
    }
}

impl std::error::Error for ParseError {}

/// The Outcome the watcher thread produces from one notification buffer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolvedMsg {
    Dirty { dir: PathBuf },
    Renamed { from: PathBuf, to: PathBuf },
    Untrusted { reason: String },
}

/// Realm classification of a Win32 error code as used by the read loop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Win32ErrorClass {
    /// The outstanding read was cancelled; only normal when stopping.
    Stop,
    /// The server-side notification queue overflowed: mark untrusted, keep
    /// using the same handle.
    Overflow,
    /// Notifications are not supported on this share: fall back to polling.
    Unsupported,
    /// Handle dead / share gone / other fatal error: report `Failed` and exit.
    Fatal,
}

/// Map a Win32 error code to the watcher's error-handling branch.
pub fn classify_win32_error(code: u32) -> Win32ErrorClass {
    match code {
        ERROR_OPERATION_ABORTED => Win32ErrorClass::Stop,
        ERROR_NOTIFY_ENUM_DIR => Win32ErrorClass::Overflow,
        ERROR_INVALID_FUNCTION | ERROR_NOT_SUPPORTED => Win32ErrorClass::Unsupported,
        // Everything else is fatal: explicitly `ERROR_INVALID_HANDLE`,
        // `ERROR_ACCESS_DENIED`, `ERROR_BAD_NETPATH`, `ERROR_NETNAME_DELETED`
        // and any unknown failure. Exiting lets the offline state machine
        // decide whether to rebuild the watcher.
        _ => Win32ErrorClass::Fatal,
    }
}

/// Parse the `FILE_NOTIFY_INFORMATION` linked list returned by
/// `ReadDirectoryChangesW`.
///
/// `buffer` must be exactly the `bytes_returned` slice (no trailing garbage).
/// Every boundary, alignment and UTF-16 invariant is validated; any violation
/// is reported as a `ParseError` so the caller can mark the root untrusted.
pub fn parse_file_notify_buffer(buffer: &[u8]) -> Result<Vec<NotifyRecord>, ParseError> {
    if buffer.is_empty() {
        return Err(ParseError::Empty);
    }

    let mut records = Vec::new();
    let mut offset = 0usize;

    loop {
        // `offset < buffer.len()` is an invariant of this loop.
        let available = buffer.len() - offset;
        if available < NOTIFY_HEADER_SIZE {
            return Err(ParseError::TruncatedRecord {
                offset,
                needed: NOTIFY_HEADER_SIZE,
                available,
            });
        }

        let next_entry = read_u32(buffer, offset);
        let action = read_u32(buffer, offset + 4);
        let name_length = read_u32(buffer, offset + 8);

        // The byte count must be even to describe whole UTF-16 code units.
        if name_length & 1 != 0 {
            return Err(ParseError::OddFileNameLength {
                offset,
                len: name_length,
            });
        }

        let name_length = name_length as usize;
        let needed = NOTIFY_HEADER_SIZE + name_length;
        if needed > available {
            return Err(ParseError::TruncatedRecord {
                offset,
                needed,
                available,
            });
        }

        let name_start = offset + NOTIFY_HEADER_SIZE;
        let name_end = name_start + name_length;
        let name = decode_utf16_name(&buffer[name_start..name_end])
            .ok_or(ParseError::InvalidUtf16 { offset })?;

        records.push(NotifyRecord { action, name });

        if next_entry == 0 {
            break;
        }

        let next_entry = next_entry as usize;
        // `FILE_NOTIFY_INFORMATION` entries are 4-byte aligned.
        if next_entry & 3 != 0 {
            return Err(ParseError::MisalignedNextEntry {
                offset,
                next: next_entry as u32,
            });
        }
        // The next record must start past this one (no overlap) and must still
        // leave room for at least a header.
        if next_entry < needed || offset + next_entry >= buffer.len() {
            return Err(ParseError::InvalidNextEntry {
                offset,
                next: next_entry as u32,
            });
        }
        offset += next_entry;
    }

    Ok(records)
}

/// Turn a raw notification buffer into watcher messages.
///
/// - every record marks its parent directory dirty;
/// - `RENAMED_OLD_NAME` immediately followed by `RENAMED_NEW_NAME` becomes a
///   `Renamed` hint plus dirty parents (the old path is validated too);
/// - an orphaned OLD/NEW name only marks its parent dirty, so the reconciler
///   degrades it to a removal + addition;
/// - a corrupt buffer yields a single `Untrusted` message.
///
/// The watcher never emits final add/remove/modify conclusions here.
pub fn resolve_notifications(root: &Path, buffer: &[u8]) -> Vec<ResolvedMsg> {
    match parse_file_notify_buffer(buffer) {
        Ok(records) => resolve_records(root, &records),
        Err(error) => vec![ResolvedMsg::Untrusted {
            reason: format!("invalid directory notification buffer: {error}"),
        }],
    }
}

/// Same as [`resolve_notifications`], but for records that were already
/// parsed. Kept public so tests and future callers can exercise the
/// pairing/parent-directory logic without building a byte buffer.
///
/// 服务端返回的名称是不可信输入：绝对路径、盘符、`.`/`..` 段一律整条丢弃并
/// 升级为 `Untrusted`（触发全量校验），绝不让它们参与索引写入或目录枚举。
pub fn resolve_records(root: &Path, records: &[NotifyRecord]) -> Vec<ResolvedMsg> {
    let mut messages = Vec::with_capacity(records.len() + 1);
    let mut index = 0usize;

    while index < records.len() {
        let record = &records[index];
        let paired_rename = record.action == FILE_ACTION_RENAMED_OLD_NAME
            && records.get(index + 1).map(|next| next.action) == Some(FILE_ACTION_RENAMED_NEW_NAME);

        if paired_rename {
            let new_name = &records[index + 1].name;
            if !is_safe_relative_path(&record.name) || !is_safe_relative_path(new_name) {
                messages.push(ResolvedMsg::Untrusted {
                    reason: format!(
                        "notification rename escapes the watched root: {:?} -> {:?}",
                        record.name, new_name
                    ),
                });
                index += 2;
                continue;
            }
            messages.push(ResolvedMsg::Renamed {
                from: child_path(root, &record.name),
                to: child_path(root, new_name),
            });

            let from_parent = parent_dir_for(root, &record.name);
            let to_parent = parent_dir_for(root, new_name);
            messages.push(ResolvedMsg::Dirty {
                dir: from_parent.clone(),
            });
            if to_parent != from_parent {
                messages.push(ResolvedMsg::Dirty { dir: to_parent });
            }

            index += 2;
            continue;
        }

        // ADDED / REMOVED / MODIFIED / orphaned OLD / orphaned NEW / unknown
        // actions all make the parent directory worth re-reading. 空名称是唯一的
        // 合法特例（部分服务端用它表示“整个目录有变化”），映射为根自身。
        if !record.name.is_empty() && !is_safe_relative_path(&record.name) {
            messages.push(ResolvedMsg::Untrusted {
                reason: format!(
                    "notification path escapes the watched root: {:?}",
                    record.name
                ),
            });
            index += 1;
            continue;
        }
        messages.push(ResolvedMsg::Dirty {
            dir: parent_dir_for(root, &record.name),
        });
        index += 1;
    }

    messages
}

/// Parent directory that must be marked dirty for `relative_name` under
/// `root`. A root-level entry maps to `root` itself; deeper entries map to
/// their containing directory. The result is normalized through
/// `pathutil::normalize_root`.
pub fn parent_dir_for(root: &Path, relative_name: &str) -> PathBuf {
    if relative_name.is_empty() {
        return root.to_path_buf();
    }

    let full = child_path(root, relative_name);
    match full.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            normalize_root(parent.to_string_lossy().as_ref())
                .unwrap_or_else(|_| parent.to_path_buf())
        }
        _ => root.to_path_buf(),
    }
}

fn read_u32(buffer: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        buffer[offset],
        buffer[offset + 1],
        buffer[offset + 2],
        buffer[offset + 3],
    ])
}

fn decode_utf16_name(bytes: &[u8]) -> Option<String> {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16(&units).ok()
}

// ---------------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_FAILED, WAIT_OBJECT_0};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED,
    FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
    FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING,
};
#[cfg(windows)]
use windows::Win32::System::Threading::{
    CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE,
};
#[cfg(windows)]
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

/// 通知通道满了之后的降级信号。
///
/// watcher 线程从不阻塞在发送上：通道满时置位该标志并丢弃这条提示，由引擎把它
/// 翻译成“该根通知不可信 + 强制全量校验”。这样队列有界，也不会让通知线程卡死
/// （卡死会让 `stop()` 无法 join）。
#[derive(Debug, Default)]
pub struct OverflowSignal {
    overflowed: AtomicBool,
}

impl OverflowSignal {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn trip(&self) {
        self.overflowed
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// 读取并清除标志（返回“自上次检查以来是否溢出过”）。
    pub fn take(&self) -> bool {
        self.overflowed
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }
}

/// Cooperative stop flag shared by `WatcherHandle::stop` and the worker.
///
/// On Windows this also owns a manual-reset Win32 event so the worker can wait
/// for "I/O completed" and "please stop" at the same time.
pub struct StopToken {
    stopped: AtomicBool,
    #[cfg(windows)]
    event: HANDLE,
}

impl StopToken {
    #[cfg(windows)]
    pub fn new() -> Result<Self, WatcherError> {
        // SAFETY: all arguments are constant; the returned handle is wrapped
        // in `StopToken`, which closes it exactly once in `Drop`.
        let event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|error| WatcherError::Message(format!("CreateEventW failed: {error}")))?;
        Ok(Self {
            stopped: AtomicBool::new(false),
            event,
        })
    }

    #[cfg(not(windows))]
    pub fn new() -> Result<Self, WatcherError> {
        Ok(Self {
            stopped: AtomicBool::new(false),
        })
    }

    /// Set the flag and wake the worker. Idempotent.
    pub fn signal(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        {
            // SAFETY: `event` is a manual-reset event owned by `self`; it stays
            // valid until `StopToken` is dropped, and `WatcherHandle` keeps the
            // token alive while the worker thread runs.
            unsafe {
                let _ = SetEvent(self.event);
            }
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    #[cfg(windows)]
    fn event_handle(&self) -> HANDLE {
        self.event
    }
}

impl Drop for StopToken {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            // SAFETY: the event handle was created by `CreateEventW` and is
            // closed exactly once, after the worker thread was joined.
            unsafe {
                if !self.event.is_invalid() {
                    let _ = CloseHandle(self.event);
                }
            }
        }
    }
}

// SAFETY: a Win32 HANDLE is a process-wide kernel object reference. `StopToken`
// only exposes `SetEvent`, `CloseHandle` and an atomic flag, all of which are
// safe to use from any thread; ownership is enforced by `Arc`.
#[cfg(windows)]
unsafe impl Send for StopToken {}
#[cfg(windows)]
unsafe impl Sync for StopToken {}

/// Owned Win32 handle closed on drop (directory or event handle).
#[cfg(windows)]
struct OwnedHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: `OwnedHandle` is the unique owner; the handle is closed once
        // and never used afterwards.
        unsafe {
            if !self.0.is_invalid() {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

// SAFETY: the raw handle is a process-wide kernel object. Moving the owner into
// the watcher thread transfers the only reference; there is no concurrent use.
#[cfg(windows)]
unsafe impl Send for OwnedHandle {}

/// Open `root` for `ReadDirectoryChangesW`, create the I/O event and start the
/// worker thread. The handle is opened here (not on the worker) so that an
/// unreachable root is reported through `start`'s `Result`.
#[cfg(windows)]
pub fn spawn(
    root: PathBuf,
    tx: Sender<WatcherMsg>,
    stop: Arc<StopToken>,
    overflow: Arc<OverflowSignal>,
) -> Result<std::thread::JoinHandle<()>, WatcherError> {
    let directory = open_directory(&root)?;
    let io_event = create_event()?;
    std::thread::Builder::new()
        .name("rdcw-watcher".to_string())
        .spawn(move || worker(root, tx, stop, overflow, directory, io_event))
        .map_err(|error| WatcherError::Message(format!("failed to spawn watcher thread: {error}")))
}

#[cfg(windows)]
fn open_directory(root: &Path) -> Result<OwnedHandle, WatcherError> {
    let wide = crate::pathutil::wide_api_path(root);
    // SAFETY: `wide` is a NUL-terminated UTF-16 buffer that outlives the call;
    // the returned handle is immediately owned by `OwnedHandle`.
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            FILE_LIST_DIRECTORY.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
            HANDLE::default(),
        )
    }
    .map_err(|error| {
        WatcherError::Message(format!(
            "cannot open directory {} for watching: {error}",
            root.display()
        ))
    })?;
    Ok(OwnedHandle(handle))
}

#[cfg(windows)]
fn create_event() -> Result<OwnedHandle, WatcherError> {
    // SAFETY: all arguments are constants; the returned handle is owned by
    // `OwnedHandle`. Manual-reset event, initially unsignaled.
    let handle = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
        .map_err(|error| WatcherError::Message(format!("cannot create watcher event: {error}")))?;
    Ok(OwnedHandle(handle))
}

#[cfg(windows)]
fn worker(
    root: PathBuf,
    tx: Sender<WatcherMsg>,
    stop: Arc<StopToken>,
    overflow: Arc<OverflowSignal>,
    directory: OwnedHandle,
    io_event: OwnedHandle,
) {
    // A panic must not take the process down: report it as `Failed` so the
    // scheduler can decide whether to rebuild the watcher.
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        read_loop(&root, &tx, &stop, &overflow, directory, io_event)
    }));

    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            // 终态消息（Failed / Stopped）必须尽力送达：通道满时阻塞等待而不是丢弃，
            // 否则引擎会把“watcher 已死”误判成“仍在监听”。
            blocking_send(
                &tx,
                WatcherMsg::Failed {
                    root: root.clone(),
                    error,
                },
            );
        }
        Err(panic) => {
            blocking_send(
                &tx,
                WatcherMsg::Failed {
                    root: root.clone(),
                    error: format!("watcher thread panicked: {}", panic_message(panic.as_ref())),
                },
            );
        }
    }

    // Always tell the engine the watcher is gone, including a user stop.
    blocking_send(&tx, WatcherMsg::Stopped { root });
}

#[cfg(windows)]
fn panic_message(panic: &(dyn std::any::Any + Send)) -> String {
    if let Some(text) = panic.downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = panic.downcast_ref::<String>() {
        text.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

#[cfg(windows)]
fn read_loop(
    root: &Path,
    tx: &Sender<WatcherMsg>,
    stop: &StopToken,
    overflow: &OverflowSignal,
    directory: OwnedHandle,
    io_event: OwnedHandle,
) -> Result<(), String> {
    let directory_handle = directory.0;
    let io_event_handle = io_event.0;
    let stop_event_handle = stop.event_handle();

    // Boxed so the addresses handed to the kernel stay stable for the whole
    // loop; neither allocation is ever moved or reassigned.
    let mut buffer: Box<[u8]> = vec![0u8; NOTIFY_BUFFER_SIZE as usize].into_boxed_slice();
    let mut overlapped = Box::new(OVERLAPPED::default());
    // The event handle is owned by `io_event`, which outlives the loop; the
    // `OVERLAPPED` structure itself lives in a stable heap allocation.
    overlapped.hEvent = io_event_handle;

    let filter = FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_LAST_WRITE;

    let mut pending = false;
    let mut outcome = Ok(());

    loop {
        if stop.is_stopped() {
            break;
        }

        // The I/O event is manual-reset; clear it before re-arming the read so
        // a stale completion cannot be mistaken for the next one.
        // SAFETY: `io_event_handle` is a valid event handle owned by `io_event`.
        unsafe {
            let _ = ResetEvent(io_event_handle);
        }

        // SAFETY: the directory handle was opened with FILE_FLAG_OVERLAPPED;
        // `buffer` and `overlapped` are stable heap allocations for the whole
        // loop; `lpBytesReturned` must be NULL for overlapped I/O.
        let issued = unsafe {
            ReadDirectoryChangesW(
                directory_handle,
                buffer.as_mut_ptr().cast(),
                NOTIFY_BUFFER_SIZE,
                true,
                filter,
                None,
                Some(&mut *overlapped as *mut OVERLAPPED),
                None,
            )
        };

        if let Err(error) = issued {
            match classify_win32_error(win32_error_code(&error)) {
                Win32ErrorClass::Stop => {
                    if stop.is_stopped() {
                        break;
                    }
                    outcome = Err(format!("ReadDirectoryChangesW was canceled: {error}"));
                    break;
                }
                Win32ErrorClass::Overflow => {
                    if !send_untrusted(tx, overflow, root, "notification buffer overflow") {
                        break;
                    }
                    continue;
                }
                Win32ErrorClass::Unsupported => {
                    // Notifications unsupported: report it, then keep the
                    // handle alive (idle) so the engine does not mistake a
                    // normal exit for a dead watcher. Polling owns detection
                    // until the root is rebuilt.
                    if send_untrusted(tx, overflow, root, "notification unsupported") {
                        wait_for_stop(stop_event_handle);
                    }
                    break;
                }
                Win32ErrorClass::Fatal => {
                    outcome = Err(format!("ReadDirectoryChangesW failed: {error}"));
                    break;
                }
            }
        }

        pending = true;
        let handles = [io_event_handle, stop_event_handle];
        // SAFETY: both handles stay valid for the duration of the wait (owned
        // by `directory`/`io_event` and by the shared `StopToken`).
        let waited = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };

        if waited == WAIT_OBJECT_0 {
            let mut bytes: u32 = 0;
            // SAFETY: the overlapped operation just completed; `overlapped` is
            // valid and stable and `bytes` is an out-parameter.
            let completed =
                unsafe { GetOverlappedResult(directory_handle, &*overlapped, &mut bytes, false) };
            pending = false;

            match completed {
                Ok(()) => {
                    if bytes == 0 {
                        if stop.is_stopped() {
                            break;
                        }
                        if !send_untrusted(
                            tx,
                            overflow,
                            root,
                            "directory notification returned no data",
                        ) {
                            break;
                        }
                        continue;
                    }

                    let bytes = (bytes as usize).min(buffer.len());
                    // `GetOverlappedResult` reported `bytes` bytes written into
                    // `buffer`; clamp to the buffer length so a bogus length can
                    // never panic, and stop using the slice before the next read
                    // is armed.
                    let notification = &buffer[..bytes];

                    let mut receiver_alive = true;
                    for message in resolve_notifications(root, notification) {
                        if !send_resolved(tx, overflow, root, message) {
                            receiver_alive = false;
                            break;
                        }
                    }
                    if !receiver_alive {
                        break;
                    }
                }
                Err(error) => match classify_win32_error(win32_error_code(&error)) {
                    Win32ErrorClass::Stop => {
                        if stop.is_stopped() {
                            break;
                        }
                        outcome = Err(format!("directory notification was canceled: {error}"));
                        break;
                    }
                    Win32ErrorClass::Overflow => {
                        if !send_untrusted(tx, overflow, root, "notification buffer overflow") {
                            break;
                        }
                    }
                    Win32ErrorClass::Unsupported => {
                        if send_untrusted(tx, overflow, root, "notification unsupported") {
                            wait_for_stop(stop_event_handle);
                        }
                        break;
                    }
                    Win32ErrorClass::Fatal => {
                        outcome = Err(format!("ReadDirectoryChangesW completion failed: {error}"));
                        break;
                    }
                },
            }
        } else if waited.0 == WAIT_OBJECT_0.0 + 1 {
            // Stop event signaled; cancel the outstanding read during cleanup.
            break;
        } else if waited == WAIT_FAILED {
            // SAFETY: called immediately after the failed wait; no other Win32
            // call has overwritten this thread's last-error value.
            let code = unsafe { GetLastError() };
            outcome = Err(format!(
                "WaitForMultipleObjects failed: Win32 error {}",
                code.0
            ));
            break;
        } else {
            outcome = Err(format!(
                "WaitForMultipleObjects returned unexpected value 0x{:x}",
                waited.0
            ));
            break;
        }
    }

    if pending {
        // SAFETY: `overlapped` identifies the outstanding read on
        // `directory_handle`. CancelIoEx may fail when the operation already
        // completed, in which case there is nothing left to drain.
        let _ = unsafe { CancelIoEx(directory_handle, Some(&*overlapped)) };
        // Bound the drain so `stop()` can never block forever; the event is
        // signaled for both a cancelled and a naturally completed read.
        // SAFETY: valid event handle owned by `io_event`.
        let waited = unsafe { WaitForSingleObject(io_event_handle, STOP_DRAIN_TIMEOUT_MS) };
        if waited == WAIT_OBJECT_0 {
            let mut bytes = 0u32;
            // SAFETY: valid handle and overlapped structure; a cancelled
            // operation is expected to report an error and is ignored here.
            unsafe {
                let _ = GetOverlappedResult(directory_handle, &*overlapped, &mut bytes, false);
            }
        } else {
            // The driver never confirmed completion inside the timeout. Keep
            // the handle, event and I/O buffers alive so the kernel can never
            // write into freed memory; this leaks one small allocation only in
            // the pathological "cancellation never completes" case.
            std::mem::forget(directory);
            std::mem::forget(io_event);
            std::mem::forget(buffer);
            std::mem::forget(overlapped);
        }
    }

    outcome
}

#[cfg(windows)]
fn win32_error_code(error: &windows::core::Error) -> u32 {
    // `windows_core::Error::from_win32` stores the Win32 code in the low 16
    // bits of the HRESULT (FACILITY_WIN32); mask it back out.
    (error.code().0 as u32) & 0xFFFF
}

/// Block until `stop` is signaled. Used by the "notifications unsupported"
/// mode, where the worker has nothing to read but must stay alive so the
/// engine does not interpret a normal exit as a dead watcher.
#[cfg(windows)]
fn wait_for_stop(stop_event: HANDLE) {
    // SAFETY: `stop_event` is a valid manual-reset event owned by the shared
    // `StopToken`, which outlives the worker thread.
    unsafe {
        let _ = WaitForSingleObject(stop_event, INFINITE);
    }
}

#[cfg(windows)]
fn send_untrusted(
    tx: &Sender<WatcherMsg>,
    overflow: &OverflowSignal,
    root: &Path,
    reason: &str,
) -> bool {
    send_or_overflow(
        tx,
        overflow,
        WatcherMsg::Untrusted {
            root: root.to_path_buf(),
            reason: reason.to_string(),
        },
    )
}

#[cfg(windows)]
/// 从非 async 的 watcher 线程阻塞发送一条终态消息。
///
/// `Sender::send` 是 async 的，在普通线程里 `blocking_send` 才是正确用法；通道关闭
/// 或接收端已丢弃时返回 false，调用方不必关心。
fn blocking_send(tx: &Sender<WatcherMsg>, message: WatcherMsg) -> bool {
    tx.blocking_send(message).is_ok()
}

/// 非阻塞发送：通道满时把该根标记为“需全量校验”并丢弃这条提示。
///
/// 通知线程绝不能阻塞在发送上：队列被塞满说明引擎正在做长任务（全量校验 / 离线
/// 恢复），此时最省事也最正确的做法是让引擎稍后做一次全量校验。
fn send_or_overflow(
    tx: &Sender<WatcherMsg>,
    overflow: &OverflowSignal,
    message: WatcherMsg,
) -> bool {
    match tx.try_send(message) {
        Ok(()) => true,
        Err(tokio::sync::mpsc::error::TrySendError::Full(dropped)) => {
            // 先置位共享溢出信号：即使下面补发的 `Untrusted` 因通道仍满而失败，
            // 引擎也会通过 `OverflowSignal::take()` 发现溢出并强制一次全量校验。
            overflow.trip();
            mark_overflow(tx, &dropped);
            true
        }
        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => false,
    }
}

/// 通道满时补发一条 `Untrusted`（若再失败则依赖引擎侧的全量校验节奏）。
fn mark_overflow(tx: &Sender<WatcherMsg>, dropped: &WatcherMsg) {
    let root = match dropped {
        WatcherMsg::Dirty { root, .. }
        | WatcherMsg::Renamed { root, .. }
        | WatcherMsg::Untrusted { root, .. }
        | WatcherMsg::Failed { root, .. }
        | WatcherMsg::Stopped { root } => root.clone(),
    };
    // `try_send` 仍可能失败；这没关系：引擎侧的全量校验与状态发布不依赖这条消息
    // 一定能送达，通道恢复后脏目录会自然补齐。
    let _ = tx.try_send(WatcherMsg::Untrusted {
        root,
        reason: "watcher 通知队列已满，丢弃部分提示".to_string(),
    });
}

fn send_resolved(
    tx: &Sender<WatcherMsg>,
    overflow: &OverflowSignal,
    root: &Path,
    message: ResolvedMsg,
) -> bool {
    let message = match message {
        ResolvedMsg::Dirty { dir } => WatcherMsg::Dirty {
            root: root.to_path_buf(),
            dir,
        },
        ResolvedMsg::Renamed { from, to } => WatcherMsg::Renamed {
            root: root.to_path_buf(),
            from,
            to,
        },
        ResolvedMsg::Untrusted { reason } => WatcherMsg::Untrusted {
            root: root.to_path_buf(),
            reason,
        },
    };
    send_or_overflow(tx, overflow, message)
}

// ---------------------------------------------------------------------------
// Tests: pure parsing and message resolution, no live watcher required.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a `FILE_NOTIFY_INFORMATION` chain. Entries are padded to a
    /// 4-byte boundary, exactly like the kernel does.
    fn chain(records: &[(u32, &str)]) -> Vec<u8> {
        let mut buffer = Vec::new();
        for (index, (action, name)) in records.iter().enumerate() {
            let units: Vec<u16> = name.encode_utf16().collect();
            let entry_len = NOTIFY_HEADER_SIZE + units.len() * 2;
            let padded_len = (entry_len + 3) & !3;
            let next_entry = if index + 1 == records.len() {
                0
            } else {
                padded_len as u32
            };

            buffer.extend_from_slice(&next_entry.to_le_bytes());
            buffer.extend_from_slice(&action.to_le_bytes());
            buffer.extend_from_slice(&((units.len() * 2) as u32).to_le_bytes());
            for unit in units {
                buffer.extend_from_slice(&unit.to_le_bytes());
            }
            buffer.resize(buffer.len() + (padded_len - entry_len), 0);
        }
        buffer
    }

    fn raw_record(next: u32, action: u32, name_units: &[u16]) -> Vec<u8> {
        let mut buffer = Vec::new();
        buffer.extend_from_slice(&next.to_le_bytes());
        buffer.extend_from_slice(&action.to_le_bytes());
        buffer.extend_from_slice(&((name_units.len() * 2) as u32).to_le_bytes());
        for unit in name_units {
            buffer.extend_from_slice(&unit.to_le_bytes());
        }
        buffer
    }

    fn unc_root() -> PathBuf {
        PathBuf::from(r"\\server\share\docs")
    }

    #[test]
    fn parses_single_record() {
        let buffer = chain(&[(FILE_ACTION_ADDED, "a.txt")]);
        let records = parse_file_notify_buffer(&buffer).unwrap();
        assert_eq!(
            records,
            vec![NotifyRecord {
                action: FILE_ACTION_ADDED,
                name: "a.txt".to_string(),
            }]
        );
    }

    #[test]
    fn parses_multiple_records_in_order() {
        let buffer = chain(&[
            (FILE_ACTION_ADDED, "new.txt"),
            (FILE_ACTION_MODIFIED, "edited.txt"),
            (FILE_ACTION_REMOVED, "gone.txt"),
        ]);
        let records = parse_file_notify_buffer(&buffer).unwrap();
        let actions: Vec<u32> = records.iter().map(|record| record.action).collect();
        assert_eq!(
            actions,
            vec![FILE_ACTION_ADDED, FILE_ACTION_MODIFIED, FILE_ACTION_REMOVED]
        );
        let names: Vec<&str> = records.iter().map(|record| record.name.as_str()).collect();
        assert_eq!(names, vec!["new.txt", "edited.txt", "gone.txt"]);
    }

    #[test]
    fn resolves_paired_rename_and_dirties_parent_once() {
        let root = unc_root();
        let buffer = chain(&[
            (FILE_ACTION_RENAMED_OLD_NAME, "old.txt"),
            (FILE_ACTION_RENAMED_NEW_NAME, "new.txt"),
        ]);
        let messages = resolve_notifications(&root, &buffer);
        assert_eq!(
            messages,
            vec![
                ResolvedMsg::Renamed {
                    from: root.join("old.txt"),
                    to: root.join("new.txt"),
                },
                ResolvedMsg::Dirty { dir: root.clone() },
            ]
        );
    }

    #[test]
    fn resolves_rename_across_directories() {
        let root = unc_root();
        let buffer = chain(&[
            (FILE_ACTION_RENAMED_OLD_NAME, r"from\old.txt"),
            (FILE_ACTION_RENAMED_NEW_NAME, r"to\new.txt"),
        ]);
        let messages = resolve_notifications(&root, &buffer);
        assert_eq!(
            messages,
            vec![
                ResolvedMsg::Renamed {
                    from: root.join(r"from\old.txt"),
                    to: root.join(r"to\new.txt"),
                },
                ResolvedMsg::Dirty {
                    dir: root.join("from"),
                },
                ResolvedMsg::Dirty {
                    dir: root.join("to"),
                },
            ]
        );
    }

    #[test]
    fn orphaned_old_name_only_dirties_parent() {
        let root = unc_root();
        let buffer = chain(&[(FILE_ACTION_RENAMED_OLD_NAME, "orphan.txt")]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty { dir: root }]
        );
    }

    #[test]
    fn orphaned_new_name_only_dirties_parent() {
        let root = unc_root();
        let buffer = chain(&[(FILE_ACTION_RENAMED_NEW_NAME, "orphan.txt")]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty { dir: root }]
        );
    }

    #[test]
    fn old_name_followed_by_other_action_is_not_a_rename() {
        let root = unc_root();
        let buffer = chain(&[
            (FILE_ACTION_RENAMED_OLD_NAME, "old.txt"),
            (FILE_ACTION_MODIFIED, "old.txt"),
        ]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![
                ResolvedMsg::Dirty { dir: root.clone() },
                ResolvedMsg::Dirty { dir: root },
            ]
        );
    }

    #[test]
    fn unknown_action_dirties_parent() {
        let root = unc_root();
        let buffer = chain(&[(42, "mystery.txt")]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty { dir: root }]
        );
    }

    #[test]
    fn zero_length_name_dirties_root_not_its_parent() {
        let root = unc_root();
        let buffer = raw_record(0, FILE_ACTION_MODIFIED, &[]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty { dir: root }]
        );
    }

    #[cfg(windows)]
    #[test]
    fn deep_entry_parent_is_computed_and_normalized() {
        let root = unc_root();
        let buffer = chain(&[(FILE_ACTION_ADDED, r"sub\dir\file.txt")]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty {
                dir: root.join("sub").join("dir"),
            }]
        );
    }

    #[test]
    fn empty_buffer_is_untrusted() {
        assert_eq!(parse_file_notify_buffer(&[]), Err(ParseError::Empty));
        let messages = resolve_notifications(&unc_root(), &[]);
        assert_eq!(messages.len(), 1);
        assert!(matches!(
            &messages[0],
            ResolvedMsg::Untrusted { reason } if reason.contains("empty")
        ));
    }

    #[test]
    fn truncated_name_is_rejected() {
        let mut buffer = chain(&[(FILE_ACTION_ADDED, "a.txt")]);
        buffer.truncate(buffer.len() - 4);
        assert!(matches!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::TruncatedRecord { .. })
        ));
        let messages = resolve_notifications(&unc_root(), &buffer);
        assert!(matches!(
            &messages[0],
            ResolvedMsg::Untrusted { reason }
                if reason.starts_with("invalid directory notification buffer:")
        ));
    }

    #[test]
    fn truncated_header_is_rejected() {
        assert_eq!(
            parse_file_notify_buffer(&[0u8; 6]),
            Err(ParseError::TruncatedRecord {
                offset: 0,
                needed: NOTIFY_HEADER_SIZE,
                available: 6,
            })
        );
    }

    #[test]
    fn odd_file_name_length_is_rejected() {
        let mut buffer = Vec::new();
        buffer.extend_from_slice(&0u32.to_le_bytes());
        buffer.extend_from_slice(&FILE_ACTION_ADDED.to_le_bytes());
        buffer.extend_from_slice(&3u32.to_le_bytes());
        buffer.extend_from_slice(&[0u8; 4]);
        assert_eq!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::OddFileNameLength { offset: 0, len: 3 })
        );
    }

    #[test]
    fn misaligned_next_entry_is_rejected() {
        let mut buffer = chain(&[(FILE_ACTION_ADDED, "a.txt"), (FILE_ACTION_ADDED, "b.txt")]);
        buffer[0..4].copy_from_slice(&15u32.to_le_bytes());
        assert_eq!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::MisalignedNextEntry {
                offset: 0,
                next: 15
            })
        );
    }

    #[test]
    fn next_entry_inside_current_record_is_rejected() {
        let mut buffer = chain(&[(FILE_ACTION_ADDED, "a.txt"), (FILE_ACTION_ADDED, "b.txt")]);
        buffer[0..4].copy_from_slice(&4u32.to_le_bytes());
        assert_eq!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::InvalidNextEntry { offset: 0, next: 4 })
        );
    }

    #[test]
    fn next_entry_past_buffer_is_rejected() {
        let mut buffer = chain(&[(FILE_ACTION_ADDED, "a.txt")]);
        buffer[0..4].copy_from_slice(&1024u32.to_le_bytes());
        assert_eq!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::InvalidNextEntry {
                offset: 0,
                next: 1024,
            })
        );
    }

    #[test]
    fn invalid_utf16_surrogate_is_rejected() {
        // 0xD800 is an unpaired high surrogate: valid bytes, invalid UTF-16.
        let buffer = raw_record(0, FILE_ACTION_ADDED, &[0xD800]);
        assert_eq!(
            parse_file_notify_buffer(&buffer),
            Err(ParseError::InvalidUtf16 { offset: 0 })
        );
        let messages = resolve_notifications(&unc_root(), &buffer);
        assert!(matches!(
            &messages[0],
            ResolvedMsg::Untrusted { reason } if reason.contains("invalid UTF-16")
        ));
    }

    #[test]
    fn rejects_absolute_and_parent_dir_names() {
        let root = unc_root();
        // 绝对路径与盘符：不能 join 到根下，也不能写进索引。
        let hostile_names = [
            r"\\other\share\a.txt",
            r"C:\Windows\System32\a.dll",
            r"..\..\secret.txt",
            r"a\..\..\b.txt",
            "evil:stream",
        ];
        for hostile in hostile_names {
            let buffer = chain(&[(FILE_ACTION_ADDED, hostile)]);
            let messages = resolve_notifications(&root, &buffer);
            assert!(
                messages
                    .iter()
                    .any(|message| matches!(message, ResolvedMsg::Untrusted { .. })),
                "hostile name {hostile:?} must be rejected, got {messages:?}"
            );
            assert!(
                !messages
                    .iter()
                    .any(|message| matches!(message, ResolvedMsg::Dirty { .. })),
                "hostile name {hostile:?} must not produce a dirty dir, got {messages:?}"
            );
        }
    }

    #[test]
    fn rejects_rename_where_one_side_escapes_the_root() {
        let root = unc_root();
        let buffer = chain(&[
            (FILE_ACTION_RENAMED_OLD_NAME, "ok.txt"),
            (FILE_ACTION_RENAMED_NEW_NAME, r"..\..\evil.txt"),
        ]);
        let messages = resolve_notifications(&root, &buffer);
        assert!(matches!(&messages[0], ResolvedMsg::Untrusted { .. }));
        assert!(!messages
            .iter()
            .any(|message| matches!(message, ResolvedMsg::Renamed { .. })));
    }

    #[test]
    fn accepts_normal_nested_names() {
        let root = unc_root();
        let buffer = chain(&[(FILE_ACTION_ADDED, r"sub\dir\file.txt")]);
        assert_eq!(
            resolve_notifications(&root, &buffer),
            vec![ResolvedMsg::Dirty {
                dir: root.join("sub").join("dir"),
            }]
        );
    }

    #[test]
    fn classifies_win32_error_codes() {
        assert_eq!(
            classify_win32_error(ERROR_OPERATION_ABORTED),
            Win32ErrorClass::Stop
        );
        assert_eq!(
            classify_win32_error(ERROR_NOTIFY_ENUM_DIR),
            Win32ErrorClass::Overflow
        );
        assert_eq!(
            classify_win32_error(ERROR_INVALID_FUNCTION),
            Win32ErrorClass::Unsupported
        );
        assert_eq!(
            classify_win32_error(ERROR_NOT_SUPPORTED),
            Win32ErrorClass::Unsupported
        );
        for fatal in [
            ERROR_ACCESS_DENIED,
            ERROR_INVALID_HANDLE,
            ERROR_BAD_NETPATH,
            ERROR_NETNAME_DELETED,
            12345,
        ] {
            assert_eq!(classify_win32_error(fatal), Win32ErrorClass::Fatal);
        }
    }

    /// Local NTFS smoke test: a real watcher thread must mark the root dirty
    /// for a new file and `stop()` must join promptly (never hang forever).
    #[cfg(windows)]
    #[test]
    fn watcher_marks_dirty_and_stops_promptly() {
        use crate::watcher::{start, WatcherMsg};

        let directory = tempfile::tempdir().unwrap();
        let normalized =
            crate::pathutil::normalize_root(directory.path().to_string_lossy().as_ref()).unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::channel(1_024);
        let mut handle = start(directory.path(), tx).unwrap();
        assert_eq!(handle.root(), normalized.as_path());

        // Files created before the first read is armed would legitimately be
        // missed, so keep creating candidates until one is observed.
        let mut dirty_root = false;
        let mut failed = None;
        let mut attempt = 0u32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if attempt < 40 {
                let name = format!("hello-{attempt}.txt");
                let _ = std::fs::write(directory.path().join(name), b"hi");
                attempt += 1;
            }
            while let Ok(message) = rx.try_recv() {
                match message {
                    WatcherMsg::Dirty { dir, .. } if dir == normalized => dirty_root = true,
                    WatcherMsg::Failed { error, .. } => failed = Some(error),
                    _ => {}
                }
            }
            if dirty_root || failed.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(failed, None, "watcher reported a fatal error");
        assert!(dirty_root, "expected a Dirty hint for the watched root");

        let started = std::time::Instant::now();
        handle.stop();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "stop() blocked for {:?}",
            started.elapsed()
        );

        let mut stopped = false;
        while let Ok(message) = rx.try_recv() {
            if matches!(message, WatcherMsg::Stopped { .. }) {
                stopped = true;
            }
        }
        assert!(stopped, "watcher thread did not report Stopped");
    }

    #[test]
    fn full_channel_trips_overflow_signal_without_blocking() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let overflow = OverflowSignal::new();
        let root = PathBuf::from("\\\\server\\share");

        // 先占满唯一的槽位。
        tx.try_send(WatcherMsg::Dirty {
            root: root.clone(),
            dir: root.clone(),
        })
        .unwrap();

        let started = std::time::Instant::now();
        let accepted = send_or_overflow(
            &tx,
            &overflow,
            WatcherMsg::Dirty {
                root: root.clone(),
                dir: root.clone(),
            },
        );
        assert!(accepted, "通道满时不应阻塞或终止 watcher");
        assert!(
            started.elapsed() < std::time::Duration::from_millis(200),
            "send_or_overflow blocked for {:?}",
            started.elapsed()
        );
        assert!(overflow.take(), "通道满必须置位 OverflowSignal");
        assert!(!overflow.take(), "take() 读取后应清除标志");

        // 槽位里仍是第一条消息；补发的 Untrusted 因通道满被丢弃，但信号已置位。
        let first = rx.try_recv().expect("原始消息仍在队列里");
        assert!(matches!(first, WatcherMsg::Dirty { .. }));
        assert!(rx.try_recv().is_err());
    }
}
