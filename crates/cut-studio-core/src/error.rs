use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CoreError {
    #[error("{0}")]
    Validation(String),

    #[error("Time outside cut")]
    TimeOutsideCut,

    #[error("Missing take: {0}")]
    MissingTake(String),

    #[error("Missing target at start: {0}")]
    MissingTargetAtStart(String),

    #[error("{0}")]
    Policy(String),

    #[error("{0}")]
    InvalidState(String),
}

pub type Result<T> = std::result::Result<T, CoreError>;
