//! `app:*` and `window:*` channels (port of `ipc/handlers/app.ts`, `resilience/crashMarker.ts`,
//! `windows/taskbarService.ts`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{Manager, UserAttentionType};

use crate::db::now_ms;
use crate::error::IpcError;
use crate::ipc::{Ctx, NoArgs, Registry};

// ------------------------------------------------------------------ crash marker

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionMarker {
    pub pid: u32,
    pub started_at: i64,
    #[serde(default)]
    pub last_workspace_id: Option<String>,
    #[serde(default)]
    pub safe_mode: bool,
}

/// A marker file exists while the app runs; finding one at start-up means the previous
/// session did not exit cleanly.
pub struct CrashMarker {
    marker: PathBuf,
    previous: Option<SessionMarker>,
}

impl CrashMarker {
    pub fn initialize(dir: &Path) -> Self {
        let marker = dir.join("active-session.json");
        let previous = std::fs::read_to_string(&marker).ok().and_then(|s| serde_json::from_str(&s).ok());
        let me = Self { marker, previous };
        me.mark_active(None);
        me
    }

    pub fn previous(&self) -> Option<&SessionMarker> {
        self.previous.as_ref()
    }

    pub fn mark_active(&self, last_workspace_id: Option<String>) {
        let m = SessionMarker {
            pid: std::process::id(),
            started_at: now_ms(),
            last_workspace_id,
            safe_mode: std::env::args().any(|a| a == "--safe-mode"),
        };
        if let Ok(json) = serde_json::to_string_pretty(&m) {
            let _ = std::fs::write(&self.marker, json);
        }
    }

    pub fn clear(&self) {
        let _ = std::fs::remove_file(&self.marker);
    }
}

// ------------------------------------------------------------------ handlers

#[derive(Serialize)]
struct Version {
    version: String,
}

#[derive(Deserialize)]
struct PingRequest {
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PingResponse {
    message: String,
    received_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CrashReport {
    has_unclean_exit: bool,
    last_session: Option<SessionMarker>,
}

#[derive(Deserialize)]
struct TaskbarProgress {
    progress: f64,
    #[serde(default = "normal")]
    mode: String,
}
fn normal() -> String {
    "normal".into()
}

#[derive(Deserialize)]
struct Flash {
    flag: bool,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

pub fn register(r: &mut Registry) {
    r.add("app:getVersion", |ctx: Ctx, _: NoArgs| async move { Ok(Version { version: ctx.core.version.clone() }) });

    r.add("app:ping", |_ctx: Ctx, req: PingRequest| async move {
        let len = req.message.chars().count();
        if len == 0 || len > 500 {
            return Err(IpcError::invalid("message must be 1-500 characters"));
        }
        Ok(PingResponse { message: req.message, received_at: now_ms() })
    });

    r.add("app:getCrashReport", |ctx: Ctx, _: NoArgs| async move {
        let previous = ctx.core.crash.previous().cloned();
        Ok(CrashReport { has_unclean_exit: previous.is_some(), last_session: previous })
    });

    r.add("window:setTaskbarProgress", |ctx: Ctx, req: TaskbarProgress| async move {
        if !(-1.0..=1.0).contains(&req.progress) {
            return Err(IpcError::invalid("progress must be between -1 and 1"));
        }
        let status = match req.mode.as_str() {
            "none" => ProgressBarStatus::None,
            "normal" => ProgressBarStatus::Normal,
            "indeterminate" => ProgressBarStatus::Indeterminate,
            "error" => ProgressBarStatus::Error,
            "paused" => ProgressBarStatus::Paused,
            _ => return Err(IpcError::invalid("unknown progress mode")),
        };
        let Some(window) = ctx.app.get_webview_window("main") else { return Ok(Success { success: false }) };
        // Electron semantics: a negative value removes the bar.
        let state = if req.progress < 0.0 {
            ProgressBarState { status: Some(ProgressBarStatus::None), progress: None }
        } else {
            ProgressBarState { status: Some(status), progress: Some((req.progress * 100.0).round() as u64) }
        };
        Ok(Success { success: window.set_progress_bar(state).is_ok() })
    });

    r.add("window:flashFrame", |ctx: Ctx, req: Flash| async move {
        let Some(window) = ctx.app.get_webview_window("main") else { return Ok(Success { success: false }) };
        let attention = if req.flag { Some(UserAttentionType::Informational) } else { None };
        Ok(Success { success: window.request_user_attention(attention).is_ok() })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_detects_unclean_exit() {
        let dir = std::env::temp_dir().join(format!("conflux-crash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = CrashMarker::initialize(&dir);
        assert!(first.previous().is_none());
        // No clear(): the "process" died.
        let second = CrashMarker::initialize(&dir);
        assert_eq!(second.previous().map(|m| m.pid), Some(std::process::id()));
        second.clear();
        let third = CrashMarker::initialize(&dir);
        assert!(third.previous().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
