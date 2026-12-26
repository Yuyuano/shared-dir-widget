//! Watcher abstraction. The concrete RDCW implementation lives in `rdcw`.
//!
//! Each watched root gets one blocking thread that calls
//! `ReadDirectoryChangesW`. The thread only produces *hints* (`Dirty` /
//! `Renamed`) and reliability signals (`Untrusted` / `Failed` / `Stopped`);
//! deciding what actually changed is the reconciler's job.

pub mod rdcw;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::JoinHandle;
use thiserror::Error;
use tokio::sync::mpsc::Sender;

use rdcw::StopToken;

pub use self::rdcw::OverflowSignal;

#[derive(Debug, Error)]
pub enum WatcherError {
    #[error("{0}")]
    Message(String),
}

#[derive(Clone, Debug)]
pub enum WatcherMsg {
    /// The parent directory of an affected entry is potentially stale.
    Dirty { root: PathBuf, dir: PathBuf },
    /// A `RENAMED_OLD_NAME` + `RENAMED_NEW_NAME` hint. Only a hint: the
    /// reconciler still has to confirm it in the index.
    Renamed {
        root: PathBuf,
        from: PathBuf,
        to: PathBuf,
    },
    /// The notification stream cannot be trusted for this root right now
    /// (overflow, corrupt buffer, unsupported notifications, ...).
    Untrusted { root: PathBuf, reason: String },
    /// The watcher handle died (share offline, access denied, ...). The
    /// offline state machine owns the retry/rebuild decision.
    Failed { root: PathBuf, error: String },
    /// The watcher thread finished. Sent on every exit path, including a
    /// user-requested stop, so the engine can tell "watcher gone" from
    /// "watcher alive".
    Stopped { root: PathBuf },
}

pub struct WatcherHandle {
    root: PathBuf,
    stop: Arc<StopToken>,
    overflow: Arc<OverflowSignal>,
    join: Option<JoinHandle<()>>,
}

impl WatcherHandle {
    pub(crate) fn new(
        root: PathBuf,
        stop: Arc<StopToken>,
        overflow: Arc<OverflowSignal>,
        join: JoinHandle<()>,
    ) -> Self {
        Self {
            root,
            stop,
            overflow,
            join: Some(join),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 通道满时由 watcher 线程置位的溢出信号（`take()` 读取并清除）。
    pub fn overflow_signal(&self) -> Arc<OverflowSignal> {
        Arc::clone(&self.overflow)
    }

    /// Signal the watcher thread and wait for it to finish.
    ///
    /// The worker always waits on a manual-reset stop event, so this returns
    /// promptly: the shutdown path cancels the outstanding read and bounds the
    /// I/O drain wait. Joining a panicked thread is not an error for us; the
    /// panic was already reported as `WatcherMsg::Failed` by the worker.
    pub fn stop(&mut self) {
        self.stop.signal();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start watching `root` (recursively) and forward hints through `tx`.
///
/// The directory handle is opened synchronously so a root that cannot be
/// watched surfaces as `Err` immediately instead of as a thread that dies
/// right away.
#[cfg(windows)]
pub fn start(root: &Path, tx: Sender<WatcherMsg>) -> Result<WatcherHandle, WatcherError> {
    let normalized = crate::pathutil::normalize_root(root.to_string_lossy().as_ref())
        .map_err(|error| WatcherError::Message(error.to_string()))?;
    let stop = Arc::new(StopToken::new()?);
    let overflow = OverflowSignal::new();
    let join = rdcw::spawn(
        normalized.clone(),
        tx,
        Arc::clone(&stop),
        Arc::clone(&overflow),
    )?;
    Ok(WatcherHandle::new(normalized, stop, overflow, join))
}

/// `ReadDirectoryChangesW` does not exist on non-Windows targets; keep the
/// crate compilable so the pure parser and the rest of the engine can still be
/// built and tested there.
#[cfg(not(windows))]
pub fn start(_root: &Path, _tx: Sender<WatcherMsg>) -> Result<WatcherHandle, WatcherError> {
    Err(WatcherError::Message(
        "ReadDirectoryChangesW watcher is only available on Windows".to_string(),
    ))
}
