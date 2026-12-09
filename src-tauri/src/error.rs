use std::io;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("configuration error: {0}")]
    Config(#[from] crate::config::ConfigError),
    #[error("path error: {0}")]
    Path(#[from] crate::pathutil::PathError),
    #[error("{0}")]
    Other(String),
}

pub type AppResult<T> = Result<T, AppError>;
