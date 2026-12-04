use std::collections::HashMap;
use std::path::PathBuf;

use parking_lot::RwLock;

use crate::db::Db;
use crate::domains::app::CrashMarker;
use crate::domains::workspace::{WorkspaceRecord, WorkspaceState};
use crate::fs::watcher::FileChange;

#[derive(Debug, Clone)]
pub struct PolicySession {
    pub user_id: String,
    pub org_id: String,
    pub default_role: String,
    pub enforcement_enabled: bool,
}

impl Default for PolicySession {
    fn default() -> Self {
        Self {
            user_id: "local-dev-user".into(),
            org_id: "org-local".into(),
            default_role: "owner".into(),
            enforcement_enabled: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Membership {
    pub role: String,
    pub status: String,
}

/// Paths owned by the app (replaces Electron's `app.getPath("userData")`).
#[derive(Debug, Clone)]
pub struct Paths {
    pub data_dir: PathBuf,
    pub db_file: PathBuf,
    pub logs_dir: PathBuf,
}

/// Process-wide state shared by every handler.
pub struct Core {
    pub paths: Paths,
    pub db: Db,
    pub version: String,
    pub crash: CrashMarker,
    pub policy_session: RwLock<PolicySession>,
    /// (user id, project or workspace id) → membership.
    pub memberships: RwLock<HashMap<(String, String), Membership>>,
    pub workspace: WorkspaceState,
    pub secrets: crate::services::secrets::SecretStore,
    /// Internal bus: file changes in the open workspace (search index, verification).
    pub file_changes: tokio::sync::broadcast::Sender<FileChange>,
    /// Internal bus: a workspace was opened.
    pub workspace_opened: tokio::sync::broadcast::Sender<WorkspaceRecord>,
}
