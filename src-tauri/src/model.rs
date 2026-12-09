//! Domain model shared by the scanner, reconciler, emitter and the Tauri shell.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// A single directory entry snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: SystemTime,
}

impl FileEntry {
    pub fn new(name: impl Into<String>, is_dir: bool, size: u64, mtime: SystemTime) -> Self {
        Self {
            name: name.into(),
            is_dir,
            size,
            mtime,
        }
    }

    pub fn fingerprint(&self) -> Fingerprint {
        Fingerprint {
            size: self.size,
            is_dir: self.is_dir,
            mtime: self.mtime,
        }
    }

    pub fn mtime_rfc3339(&self) -> Option<String> {
        self.mtime.duration_since(UNIX_EPOCH).ok().map(|d| {
            DateTime::<Utc>::from(UNIX_EPOCH + d).to_rfc3339_opts(SecondsFormat::Millis, true)
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fingerprint {
    pub size: u64,
    pub is_dir: bool,
    pub mtime: SystemTime,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChangeKind {
    Added(FileEntry),
    Modified(FileEntry),
    Removed {
        name: String,
        is_dir: bool,
    },
    Moved {
        from: PathBuf,
        to: PathBuf,
        is_dir: bool,
    },
}

impl ChangeKind {
    pub fn is_dir(&self) -> bool {
        match self {
            Self::Added(e) | Self::Modified(e) => e.is_dir,
            Self::Removed { is_dir, .. } => *is_dir,
            Self::Moved { is_dir, .. } => *is_dir,
        }
    }
}

#[derive(Clone, Debug)]
pub struct RecoveryMarker {
    pub missed_count: usize,
}

/// A batch of confirmed changes produced by the reconciler and consumed by the
/// event emitter.
#[derive(Clone, Debug, Default)]
pub struct ChangeSet {
    pub root: PathBuf,
    pub changes: Vec<(PathBuf, ChangeKind)>,
    pub skipped_deletes: bool,
    pub full_scan: bool,
    pub recovery: Option<RecoveryMarker>,
}

impl ChangeSet {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            ..Self::default()
        }
    }

    pub fn is_empty(&self) -> bool {
        self.changes.is_empty() && self.recovery.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDto {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<String>,
}

impl FileDto {
    pub fn from_entry(parent: &Path, entry: &FileEntry) -> Self {
        Self {
            path: join_display_path(parent, &entry.name),
            name: entry.name.clone(),
            is_dir: entry.is_dir,
            size: if entry.is_dir { None } else { Some(entry.size) },
            mtime: entry.mtime_rfc3339(),
        }
    }

    pub fn removed(parent: &Path, name: &str, is_dir: bool) -> Self {
        Self {
            path: join_display_path(parent, name),
            name: name.to_string(),
            is_dir,
            size: None,
            mtime: None,
        }
    }
}

fn join_display_path(parent: &Path, name: &str) -> String {
    let parent = parent.to_string_lossy();
    if parent.ends_with('\\') {
        format!("{parent}{name}")
    } else {
        format!("{parent}\\{name}")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanState {
    Indexing,
    Online,
    Offline,
    Idle,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootStatus {
    pub root: String,
    pub state: ScanState,
    pub detail: Option<String>,
    pub total_entries: usize,
    pub pending: usize,
    pub last_full_scan_at: Option<String>,
    pub next_retry_secs: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStatus {
    pub state: Option<ScanState>,
    pub roots: Vec<RootStatus>,
    pub total_entries: usize,
    pub pending_count: usize,
    pub detail: Option<String>,
}

impl ScanStatus {
    pub fn idle() -> Self {
        Self {
            state: Some(ScanState::Idle),
            ..Self::default()
        }
    }

    pub fn state(&self) -> ScanState {
        self.state.unwrap_or(ScanState::Idle)
    }
}

/// The stable event contract consumed by the React frontend.
#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ScanEvent {
    Added {
        root: String,
        files: Vec<FileDto>,
    },
    Modified {
        root: String,
        files: Vec<FileDto>,
    },
    Removed {
        root: String,
        paths: Vec<String>,
    },
    Moved {
        root: String,
        from: String,
        to: String,
        is_dir: bool,
    },
    Batch {
        root: String,
        count: usize,
        sample: Vec<FileDto>,
        #[serde(skip_serializing_if = "Option::is_none")]
        huge: Option<bool>,
    },
    Status {
        state: ScanState,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    Recovered {
        root: String,
        missed_count: usize,
    },
}

impl ScanEvent {
    pub fn status(state: ScanState, detail: impl Into<Option<String>>) -> Self {
        Self::Status {
            state,
            detail: detail.into(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeDto {
    pub kind: String,
    pub root: String,
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<String>,
    pub at: String,
}

/// One file/folder hit from the in-memory index search. Search never reads
/// file contents; it only matches the observed path/name.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitDto {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<String>,
    pub root: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntryDto {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseListing {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<BrowseEntryDto>,
    pub truncated: bool,
}

impl ChangeDto {
    pub fn from_change(root: &Path, parent: &Path, kind: &ChangeKind) -> Self {
        let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        match kind {
            ChangeKind::Added(entry) | ChangeKind::Modified(entry) => Self {
                kind: if matches!(kind, ChangeKind::Added(_)) {
                    "added"
                } else {
                    "modified"
                }
                .into(),
                root: root.display().to_string(),
                path: join_display_path(parent, &entry.name),
                name: entry.name.clone(),
                is_dir: entry.is_dir,
                size: if entry.is_dir { None } else { Some(entry.size) },
                mtime: entry.mtime_rfc3339(),
                at,
            },
            ChangeKind::Removed { name, is_dir } => Self {
                kind: "removed".into(),
                root: root.display().to_string(),
                path: join_display_path(parent, name),
                name: name.clone(),
                is_dir: *is_dir,
                size: None,
                mtime: None,
                at,
            },
            ChangeKind::Moved { to, is_dir, .. } => Self {
                kind: "moved".into(),
                root: root.display().to_string(),
                path: to.display().to_string(),
                name: to
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| to.display().to_string()),
                is_dir: *is_dir,
                size: None,
                mtime: None,
                at: at.clone(),
            },
        }
    }
}

/// A minimal result type used by the engine to distinguish "not found" from
/// transient I/O errors.
pub type StatResult = Result<Option<FileEntry>, String>;
