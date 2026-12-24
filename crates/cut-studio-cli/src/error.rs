use cut_studio_core::{CoreError, CutManifest};
use cut_studio_media::MediaError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CliError {
    #[error(transparent)]
    Core(#[from] CoreError),

    #[error(transparent)]
    Media(#[from] MediaError),

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error(transparent)]
    Json(#[from] serde_json::Error),

    #[error(transparent)]
    Toml(#[from] toml::de::Error),

    #[error("{0}")]
    Config(String),

    #[error("{0}")]
    Stage(String),

    #[error("{0}")]
    Ipc(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    Usage(String),

    #[error("Cut changed on disk since this tab loaded.")]
    Conflict {
        current: Box<CutManifest>,
        revision: String,
    },

    #[error("{0}")]
    Message(String),
}

pub type Result<T> = std::result::Result<T, CliError>;
