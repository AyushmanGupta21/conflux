use serde::Serialize;

/// Error crossing the bridge. Mirrors `IpcError` in `packages/ipc/src/result.ts`:
/// handlers never throw across the boundary; they return a code and a safe message.
#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("{code}: {message}")]
pub struct IpcError {
    pub code: &'static str,
    pub message: String,
}

impl IpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_PAYLOAD", message)
    }
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new("UNAUTHORIZED", message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("CONFLICT", message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL_ERROR", message)
    }
}

impl From<rusqlite::Error> for IpcError {
    fn from(e: rusqlite::Error) -> Self {
        log::error!("database error: {e}");
        IpcError::internal("A local database operation failed.")
    }
}

impl From<std::io::Error> for IpcError {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => IpcError::not_found("The file or folder no longer exists."),
            std::io::ErrorKind::PermissionDenied => IpcError::unauthorized("Permission denied by the operating system."),
            _ => IpcError::internal(e.to_string()),
        }
    }
}

impl From<anyhow::Error> for IpcError {
    fn from(e: anyhow::Error) -> Self {
        IpcError::internal(e.to_string())
    }
}

impl From<serde_json::Error> for IpcError {
    fn from(e: serde_json::Error) -> Self {
        IpcError::internal(format!("serialization failed: {e}"))
    }
}

pub type IpcResult<T> = Result<T, IpcError>;
