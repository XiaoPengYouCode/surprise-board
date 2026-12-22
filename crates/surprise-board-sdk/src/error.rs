use std::path::PathBuf;
use surprise_board_protocol::ValidationError;
use thiserror::Error;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Error)]
#[non_exhaustive]
pub enum Error {
    #[error("validation error: {0}")]
    Validation(#[from] ValidationError),

    #[error("missing required configuration `{0}`")]
    MissingConfig(&'static str),

    #[error("HTTP request failed for {method} {url}: {message}")]
    Http {
        method: &'static str,
        url: String,
        status: Option<u16>,
        message: String,
    },

    #[error("I/O error at `{path}`: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("background worker channel closed")]
    WorkerClosed,

    #[error("background worker queue is full; batch dropped to keep training non-blocking")]
    QueueFull,

    #[error("media upload is not supported in `{0}` mode")]
    UnsupportedInMode(&'static str),
}
