//! Core (non-Tauri) engine for the shared-directory change monitor.

pub mod config;
pub mod emit;
pub mod engine;
pub mod error;
pub mod exclude;
pub mod history;
pub mod index;
pub mod model;
pub mod offline;
pub mod pathutil;
pub mod reconcile;
pub mod scheduler;
pub mod watcher;
pub mod winfs;

pub use config::ScanConfig;
pub use engine::{Engine, EngineHandle};
pub use error::AppError;
pub use model::{
    ChangeDto, ChangeKind, ChangeSet, FileDto, FileEntry, ScanEvent, ScanState, ScanStatus,
};
