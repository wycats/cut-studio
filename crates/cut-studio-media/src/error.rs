use std::path::PathBuf;

use thiserror::Error;

pub type Result<T> = std::result::Result<T, MediaError>;

#[derive(Debug, Error)]
pub enum MediaError {
    #[error(transparent)]
    Core(#[from] cut_studio_core::CoreError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("invalid dimensions {width}x{height}: {reason}")]
    InvalidDimensions {
        width: u32,
        height: u32,
        reason: String,
    },

    #[error("invalid image buffer: expected {expected} bytes, got {actual}")]
    InvalidBufferLength { expected: usize, actual: usize },

    #[error("PNG decode error: {0}")]
    PngDecode(String),

    #[error("SVG rasterization error: {0}")]
    SvgRaster(String),

    #[error("MP4 demux error: {0}")]
    Mp4Demux(String),

    #[error("MP4 mux error: {0}")]
    Mp4Mux(String),

    #[error("H.264 codec error: {0}")]
    Codec(String),

    #[error("scaling error: {0}")]
    Scale(String),

    #[error("source verification failed for {path}: {reason}")]
    SourceVerification { path: PathBuf, reason: String },

    #[error("missing media file for take \"{take}\": {path}")]
    MissingMediaFile { take: String, path: PathBuf },

    #[error("ingest error: {0}")]
    Ingest(String),
}
