//! `terminal:*` channels and the `terminal:data` / `terminal:exit` events (port of
//! `ipc/handlers/terminal.ts`, `terminal/terminalService.ts`, `terminal/shellDetection.ts`,
//! `terminal/terminalStateRepository.ts`).
//!
//! Sessions belong to the open workspace: they are created inside it (cwd via path safety),
//! can only be driven while it is open, and are killed when another workspace opens, on
//! `terminal:dispose`, and on app exit (`shutdown`). Shells get `process::sanitized_env`.
//! The desktop policy check for `terminal:create` / `terminal:write` runs in `ipc::policy`.

pub mod session;
pub mod shells;

use std::sync::Arc;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use self::session::{SpawnSpec, TerminalEvent, TerminalManager, TerminalSessionInfo};
use super::workspace::require_active;
use crate::db::{now_ms, Db};
use crate::error::{IpcError, IpcResult};
use crate::fs::pathsafe;
use crate::ipc::{Ctx, Registry};
use crate::services::process;
use crate::state::Core;

const MAX_WRITE_UTF16_UNITS: usize = 1024 * 1024;
const MAX_DIMENSION: u32 = 2000;
const MAX_PERSISTED_TABS: usize = 8;

// ------------------------------------------------------------------ validation

fn required(field: &str, value: &str) -> IpcResult<()> {
    if value.is_empty() {
        return Err(IpcError::invalid(format!("{field} must not be empty.")));
    }
    Ok(())
}

fn dimension(field: &str, value: u32) -> IpcResult<()> {
    if !(1..=MAX_DIMENSION).contains(&value) {
        return Err(IpcError::invalid(format!("{field} must be between 1 and {MAX_DIMENSION}.")));
    }
    Ok(())
}

fn wsl_distro_name(value: &str) -> IpcResult<()> {
    if value.is_empty() || value.chars().count() > 200 {
        return Err(IpcError::invalid("wslDistro must be 1-200 characters."));
    }
    // WSL distribution names are [A-Za-z0-9._-]; anything else cannot name a real distro.
    if value.starts_with('-') || !value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        return Err(IpcError::invalid("wslDistro is not a valid WSL distribution name."));
    }
    Ok(())
}

// ------------------------------------------------------------------ persisted tab state

/// Mirrors `terminalPersistedTabSchema` (unknown keys dropped, like zod).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedTab {
    pub shell_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
}

/// Mirrors `terminalPersistedStateSchema`. `activeIndex` is required but nullable.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub tabs: Vec<PersistedTab>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub active_index: Option<u32>,
}

impl PersistedState {
    pub fn validate(&self) -> IpcResult<()> {
        if self.tabs.len() > MAX_PERSISTED_TABS {
            return Err(IpcError::invalid(format!("At most {MAX_PERSISTED_TABS} terminal tabs can be saved.")));
        }
        for tab in &self.tabs {
            required("shellId", &tab.shell_id)?;
            required("title", &tab.title)?;
            if let Some(d) = &tab.wsl_distro {
                if d.is_empty() || d.chars().count() > 200 {
                    return Err(IpcError::invalid("wslDistro must be 1-200 characters."));
                }
            }
        }
        Ok(())
    }
}

/// A corrupt or since-changed blob is treated as "no saved state" rather than blocking.
pub fn load_state(db: &Db, workspace_id: &str) -> IpcResult<Option<PersistedState>> {
    let json: Option<String> = db.with(|c| {
        c.query_row("SELECT state_json FROM workspace_terminal_state WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
            .optional()
    })?;
    Ok(json
        .and_then(|j| serde_json::from_str::<PersistedState>(&j).ok())
        .filter(|s| s.validate().is_ok()))
}

pub fn save_state(db: &Db, workspace_id: &str, state: &PersistedState) -> IpcResult<()> {
    let json = serde_json::to_string(state)?;
    db.with(|c| {
        c.execute(
            "INSERT INTO workspace_terminal_state (workspace_id, state_json, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(workspace_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
            params![workspace_id, json, now_ms()],
        )
    })?;
    Ok(())
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOnly {
    workspace_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellSummary {
    id: &'static str,
    display_name: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListShellsResponse {
    shells: Vec<ShellSummary>,
    default_shell_id: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRequest {
    workspace_id: String,
    shell_id: Option<String>,
    cwd: Option<String>,
    cols: u32,
    rows: u32,
    wsl_distro: Option<String>,
}

#[derive(Serialize)]
struct CreateResponse {
    session: TerminalSessionInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteRequest {
    session_id: String,
    data: String,
}

#[derive(Serialize)]
struct Written {
    written: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResizeRequest {
    session_id: String,
    cols: u32,
    rows: u32,
}

#[derive(Serialize)]
struct Resized {
    resized: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DisposeRequest {
    session_id: String,
}

#[derive(Serialize)]
struct Disposed {
    disposed: bool,
}

#[derive(Serialize)]
struct StateResponse {
    state: Option<PersistedState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveStateRequest {
    workspace_id: String,
    state: PersistedState,
}

#[derive(Serialize)]
struct Saved {
    saved: bool,
}

// ------------------------------------------------------------------ wiring

fn manager(ctx: &Ctx) -> Arc<TerminalManager> {
    ctx.app.state::<Arc<TerminalManager>>().inner().clone()
}

fn active_workspace_id(ctx: &Ctx) -> Option<String> {
    ctx.core.workspace.active().map(|w| w.workspace_id)
}

/// Runs blocking PTY work off the async runtime.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IpcResult<T> + Send + 'static) -> IpcResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| IpcError::internal(format!("terminal task failed: {e}")))?
}

pub fn register(r: &mut Registry) {
    r.add("terminal:listShells", |ctx: Ctx, req: WorkspaceOnly| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let shells = shells::detect();
        let default_shell = shells::default_shell(&shells);
        Ok(ListShellsResponse {
            shells: shells.iter().map(|s| ShellSummary { id: s.id, display_name: s.display_name }).collect(),
            default_shell_id: default_shell.id,
        })
    });

    r.add("terminal:create", |ctx: Ctx, req: CreateRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        dimension("cols", req.cols)?;
        dimension("rows", req.rows)?;
        if let Some(id) = &req.shell_id {
            required("shellId", id)?;
        }
        if let Some(cwd) = &req.cwd {
            if cwd.chars().count() > 4096 {
                return Err(IpcError::invalid("cwd is too long."));
            }
        }
        if let Some(d) = &req.wsl_distro {
            wsl_distro_name(d)?;
        }
        let ws = require_active(&ctx, &req.workspace_id)?;

        let cwd = match req.cwd.as_deref().filter(|c| !c.is_empty()) {
            Some(rel) => pathsafe::resolve_within(&ws.root(), rel).map_err(|e| IpcError::invalid(e.0))?,
            None => ws.root(),
        };
        if !cwd.is_dir() {
            return Err(IpcError::invalid("The terminal working directory does not exist."));
        }

        let available = shells::detect();
        let mut shell = match &req.shell_id {
            Some(id) => available
                .iter()
                .find(|s| s.id == id)
                .cloned()
                .ok_or_else(|| IpcError::not_found(format!("Requested shell '{id}' is not available.")))?,
            None => shells::default_shell(&available),
        };
        // A specific WSL distribution was requested — launch it rather than the default one.
        if shell.id == "wsl" {
            if let Some(distro) = req.wsl_distro {
                shell.args = vec!["-d".into(), distro];
            }
        }

        let spec = SpawnSpec {
            workspace_id: ws.workspace_id,
            shell_id: shell.id.to_string(),
            program: shell.executable_path,
            args: shell.args,
            cwd,
            cols: req.cols,
            rows: req.rows,
            env: process::sanitized_env(&[]),
        };
        let m = manager(&ctx);
        let session = blocking(move || m.create(spec)).await?;
        Ok(CreateResponse { session })
    });

    r.add("terminal:write", |ctx: Ctx, req: WriteRequest| async move {
        required("sessionId", &req.session_id)?;
        if req.data.encode_utf16().count() > MAX_WRITE_UTF16_UNITS {
            return Err(IpcError::invalid("Terminal input is too large."));
        }
        let (m, active) = (manager(&ctx), active_workspace_id(&ctx));
        blocking(move || m.write(&req.session_id, active.as_deref(), req.data.as_bytes())).await?;
        Ok(Written { written: true })
    });

    r.add("terminal:resize", |ctx: Ctx, req: ResizeRequest| async move {
        required("sessionId", &req.session_id)?;
        dimension("cols", req.cols)?;
        dimension("rows", req.rows)?;
        let (m, active) = (manager(&ctx), active_workspace_id(&ctx));
        blocking(move || m.resize(&req.session_id, active.as_deref(), req.cols, req.rows)).await?;
        Ok(Resized { resized: true })
    });

    r.add("terminal:dispose", |ctx: Ctx, req: DisposeRequest| async move {
        required("sessionId", &req.session_id)?;
        let (m, active) = (manager(&ctx), active_workspace_id(&ctx));
        blocking(move || {
            m.dispose(&req.session_id, active.as_deref());
            Ok(())
        })
        .await?;
        Ok(Disposed { disposed: true })
    });

    r.add("terminal:getState", |ctx: Ctx, req: WorkspaceOnly| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(StateResponse { state: load_state(&ctx.core.db, &req.workspace_id)? })
    });

    r.add("terminal:saveState", |ctx: Ctx, req: SaveStateRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        req.state.validate()?;
        require_active(&ctx, &req.workspace_id)?;
        save_state(&ctx.core.db, &req.workspace_id, &req.state)?;
        Ok(Saved { saved: true })
    });
}

/// Owns the PTY sessions, forwards their output as events and kills a closed workspace's
/// terminals when another workspace opens.
/// Ctrl+C reaches a shell's programs only if they process it. "Ignore Ctrl+C" is inherited
/// from whoever started CONFLUX (e.g. a launcher that used `CREATE_NEW_PROCESS_GROUP`) and
/// would pass on to every terminal, so Ctrl+C / Interrupt would silently do nothing. Restore
/// normal processing here; the setting is inherited by the shells spawned afterwards.
#[cfg(windows)]
fn restore_ctrl_c_for_children() {
    // SAFETY: a NULL handler only toggles this process's ignore-Ctrl+C attribute.
    if let Err(e) = unsafe { windows::Win32::System::Console::SetConsoleCtrlHandler(None, false) } {
        log::debug!("could not re-enable Ctrl+C processing: {e}");
    }
}

#[cfg(not(windows))]
fn restore_ctrl_c_for_children() {}

pub fn init(app: &AppHandle) {
    restore_ctrl_c_for_children();
    let emit_app = app.clone();
    let sink: session::Sink = Arc::new(move |event| {
        let result = match event {
            TerminalEvent::Data(p) => emit_app.emit_to("main", "terminal:data", p),
            TerminalEvent::Exit(p) => emit_app.emit_to("main", "terminal:exit", p),
        };
        if let Err(e) = result {
            log::debug!("terminal event not delivered: {e}");
        }
    });
    let manager = Arc::new(TerminalManager::new(sink));
    app.manage(manager.clone());

    let core = app.state::<Arc<Core>>().inner().clone();
    let mut opened = core.workspace_opened.subscribe();
    tauri::async_runtime::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            match opened.recv().await {
                Ok(_) | Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => break,
            }
            let active = core.workspace.active().map(|w| w.workspace_id);
            let m = manager.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                m.dispose_where(|s| Some(&s.workspace_id) == active.as_ref());
            })
            .await;
        }
    });
}

/// Kills every PTY child (app exit).
pub fn shutdown(app: &AppHandle) {
    if let Some(m) = app.try_state::<Arc<TerminalManager>>() {
        m.dispose_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db_with_workspace() -> (Db, String) {
        let db = Db::memory().unwrap();
        let ws = "ws-1".to_string();
        db.with(|c| {
            c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p1', 'local', 'P', 0)", [])?;
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, git_root, created_at, last_opened_at)
                 VALUES (?1, 'p1', 'C:\\p', 'p', NULL, 0, 0)",
                [&ws],
            )
        })
        .unwrap();
        (db, ws)
    }

    #[test]
    fn state_round_trips_and_overwrites() {
        let (db, ws) = db_with_workspace();
        assert_eq!(load_state(&db, &ws).unwrap(), None);
        let state = PersistedState {
            tabs: vec![
                PersistedTab { shell_id: "pwsh".into(), title: "pwsh".into(), wsl_distro: None },
                PersistedTab { shell_id: "wsl".into(), title: "Ubuntu".into(), wsl_distro: Some("Ubuntu".into()) },
            ],
            active_index: Some(1),
        };
        save_state(&db, &ws, &state).unwrap();
        assert_eq!(load_state(&db, &ws).unwrap(), Some(state.clone()));
        let cleared = PersistedState { tabs: vec![], active_index: None };
        save_state(&db, &ws, &cleared).unwrap();
        assert_eq!(load_state(&db, &ws).unwrap(), Some(cleared));
    }

    #[test]
    fn corrupt_state_reads_as_none() {
        let (db, ws) = db_with_workspace();
        for blob in ["not json", r#"{"tabs":[]}"#, r#"{"tabs":[{"shellId":"","title":"x"}],"activeIndex":0}"#] {
            db.with(|c| {
                c.execute(
                    "INSERT OR REPLACE INTO workspace_terminal_state (workspace_id, state_json, updated_at) VALUES (?1, ?2, 0)",
                    params![ws, blob],
                )
            })
            .unwrap();
            assert_eq!(load_state(&db, &ws).unwrap(), None, "{blob}");
        }
    }

    #[test]
    fn request_parsing_matches_the_contract() {
        // activeIndex is required (nullable); unknown keys are ignored.
        let ok: PersistedState = serde_json::from_str(r#"{"tabs":[],"activeIndex":null,"extra":1}"#).unwrap();
        assert_eq!(ok.active_index, None);
        assert!(serde_json::from_str::<PersistedState>(r#"{"tabs":[]}"#).is_err());
        assert!(serde_json::from_str::<PersistedState>(r#"{"tabs":[],"activeIndex":-1}"#).is_err());
        let too_many = PersistedState {
            tabs: vec![PersistedTab { shell_id: "cmd".into(), title: "cmd".into(), wsl_distro: None }; 9],
            active_index: Some(0),
        };
        assert_eq!(too_many.validate().unwrap_err().code, "INVALID_PAYLOAD");
        // Serialized form omits an absent wslDistro (zod `optional` rejects null).
        let json = serde_json::to_value(PersistedTab { shell_id: "cmd".into(), title: "t".into(), wsl_distro: None }).unwrap();
        assert_eq!(json, serde_json::json!({ "shellId": "cmd", "title": "t" }));
    }

    #[test]
    fn validates_dimensions_and_distro_names() {
        assert!(dimension("cols", 0).is_err());
        assert!(dimension("cols", 2001).is_err());
        assert!(dimension("cols", 2000).is_ok());
        assert!(wsl_distro_name("Ubuntu-22.04").is_ok());
        for bad in ["", "-e", "a b", "x;y", &"a".repeat(201)] {
            assert!(wsl_distro_name(bad).is_err(), "{bad:?}");
        }
    }
}
