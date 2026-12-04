//! `workspace:*` and `editor:*` channels (port of `ipc/handlers/workspace.ts`, `editor.ts`,
//! `workspace/workspaceController.ts`, `workspaceRepository.ts`, `editorStateRepository.ts`).

use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::db::now_ms;
use crate::error::{IpcError, IpcResult};
use crate::fs::{self, mutate, pathsafe, watcher::WorkspaceWatcher, DirEntry};
use crate::ipc::{Ctx, NoArgs, Registry};

pub const LOCAL_ORGANIZATION_ID: &str = "local";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub workspace_id: String,
    pub project_id: String,
    pub local_path: String,
    pub workspace_name: String,
    pub git_root: Option<String>,
    pub last_opened_at: i64,
}

impl WorkspaceRecord {
    pub fn root(&self) -> PathBuf {
        PathBuf::from(&self.local_path)
    }
}

/// The open workspace and its watcher (one window, one workspace — like the Electron app).
#[derive(Default)]
pub struct WorkspaceState {
    pub active: parking_lot::RwLock<Option<WorkspaceRecord>>,
    watcher: Mutex<Option<WorkspaceWatcher>>,
    /// workspace id → files with unsaved edits in the editor (normalised, lower case) and, when
    /// reported, the sha256 of the buffer's text (line endings as LF). Every apply of a teammate's
    /// changes treats them as local edits and never writes under them, unless the buffer already
    /// holds exactly the text it would write (a shared buffer the live edit reached first).
    unsaved: Mutex<std::collections::HashMap<String, std::collections::HashMap<String, Option<String>>>>,
}

/// Most unsaved files one report may name.
pub const MAX_UNSAVED_PATHS: usize = 500;
const MAX_UNSAVED_PATH_CHARS: usize = 500;

impl WorkspaceState {
    pub fn active(&self) -> Option<WorkspaceRecord> {
        self.active.read().clone()
    }

    /// Replaces the files of `workspace_id` that have unsaved edits (the renderer's dirty tabs).
    pub fn set_unsaved(&self, workspace_id: &str, paths: std::collections::HashSet<String>) {
        self.set_unsaved_buffers(workspace_id, paths.into_iter().map(|p| (p, None)).collect());
    }

    /// [`Self::set_unsaved`] with each buffer's text hash (see [`unsaved_entries`]).
    pub fn set_unsaved_buffers(&self, workspace_id: &str, paths: std::collections::HashMap<String, Option<String>>) {
        let mut all = self.unsaved.lock();
        if paths.is_empty() {
            all.remove(workspace_id);
        } else {
            all.insert(workspace_id.to_string(), paths);
        }
    }

    /// Whether `rel` has unsaved edits in `workspace_id` (compared like claims: case-insensitive,
    /// slashes normalised, so reporting more can only make an apply more careful).
    pub fn is_unsaved(&self, workspace_id: &str, rel: &str) -> bool {
        let key = unsaved_key(rel).unwrap_or_else(|| rel.to_lowercase());
        self.unsaved.lock().get(workspace_id).is_some_and(|set| set.contains_key(&key))
    }

    /// Whether writing `text` (`None`: deleting) to `rel` would go under unsaved edits: the file
    /// has unsaved edits, and its buffer is not already exactly `text`.
    pub fn blocks_write(&self, workspace_id: &str, rel: &str, text: Option<&str>) -> bool {
        let key = unsaved_key(rel).unwrap_or_else(|| rel.to_lowercase());
        let all = self.unsaved.lock();
        let Some(entry) = all.get(workspace_id).and_then(|set| set.get(&key)) else { return false };
        match (entry, text) {
            (Some(hash), Some(text)) => *hash != buffer_sha256(text),
            _ => true,
        }
    }

    /// Drops the unsaved files of every workspace except `keep` (a workspace closed).
    fn keep_unsaved_only(&self, keep: &str) {
        self.unsaved.lock().retain(|ws, _| ws == keep);
    }
}

/// The comparison key of a project-relative path (`None`: not a project-relative path).
fn unsaved_key(raw: &str) -> Option<String> {
    crate::domains::team::normalize_rel_path(raw).map(|p| p.to_lowercase())
}

/// The sha256 (hex) of a buffer's text with line endings as LF, as the editor reports it.
pub fn buffer_sha256(text: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(text.replace("\r\n", "\n").as_bytes()))
}

/// A report's entries: each path's key with its buffer hash, when one was given for that path
/// (a 64-character lower-case hex sha256; anything else is refused).
pub fn unsaved_entries(paths: &[String], hashes: &std::collections::HashMap<String, String>) -> IpcResult<std::collections::HashMap<String, Option<String>>> {
    let keys = unsaved_keys(paths)?;
    if hashes.len() > MAX_UNSAVED_PATHS {
        return Err(IpcError::invalid(format!("bufferSha256 may name at most {MAX_UNSAVED_PATHS} files.")));
    }
    let mut out: std::collections::HashMap<String, Option<String>> = keys.into_iter().map(|k| (k, None)).collect();
    for (raw, hash) in hashes {
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(IpcError::invalid("Each buffer hash must be a lower-case hex sha256."));
        }
        if let Some(slot) = unsaved_key(raw).and_then(|k| out.get_mut(&k)) {
            *slot = Some(hash.clone());
        }
    }
    Ok(out)
}

/// The keys of a `workspace:setUnsavedPaths` report (at most [`MAX_UNSAVED_PATHS`], each a
/// project-relative path of at most 500 characters).
pub fn unsaved_keys(paths: &[String]) -> IpcResult<std::collections::HashSet<String>> {
    if paths.len() > MAX_UNSAVED_PATHS {
        return Err(IpcError::invalid(format!("paths may name at most {MAX_UNSAVED_PATHS} files.")));
    }
    paths
        .iter()
        .map(|p| {
            if p.chars().count() > MAX_UNSAVED_PATH_CHARS {
                return Err(IpcError::invalid("Each path must be at most 500 characters."));
            }
            unsaved_key(p).ok_or_else(|| IpcError::invalid("Each path must be relative to the workspace root."))
        })
        .collect()
}

/// The renderer may only act on the workspace that is actually open.
pub fn require_active(ctx: &Ctx, workspace_id: &str) -> IpcResult<WorkspaceRecord> {
    match ctx.core.workspace.active() {
        Some(w) if w.workspace_id == workspace_id => Ok(w),
        _ => Err(IpcError::unauthorized("That workspace is not currently open.")),
    }
}

pub fn detect_git_root(start: &Path) -> Option<String> {
    let mut current = Some(start);
    while let Some(dir) = current {
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        current = dir.parent();
    }
    None
}

// ------------------------------------------------------------------ repository

fn row_to_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceRecord> {
    Ok(WorkspaceRecord {
        workspace_id: r.get("workspace_id")?,
        project_id: r.get("project_id")?,
        local_path: r.get("local_path")?,
        workspace_name: r.get("workspace_name")?,
        git_root: r.get("git_root")?,
        last_opened_at: r.get("last_opened_at")?,
    })
}

pub fn upsert_workspace(ctx: &Ctx, local_path: &str, name: &str, git_root: Option<String>) -> IpcResult<WorkspaceRecord> {
    let now = now_ms();
    Ok(ctx.core.db.tx(|tx| {
        let existing = tx
            .query_row("SELECT * FROM project_workspaces WHERE local_path = ?1", [local_path], row_to_record)
            .optional()?;
        if let Some(mut w) = existing {
            tx.execute(
                "UPDATE project_workspaces SET last_opened_at = ?1, git_root = ?2, workspace_name = ?3 WHERE workspace_id = ?4",
                params![now, git_root, name, w.workspace_id],
            )?;
            w.last_opened_at = now;
            w.git_root = git_root;
            w.workspace_name = name.to_string();
            return Ok(w);
        }
        let project_id = uuid::Uuid::new_v4().to_string();
        let workspace_id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![project_id, LOCAL_ORGANIZATION_ID, name, now],
        )?;
        tx.execute(
            "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, git_root, created_at, last_opened_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![workspace_id, project_id, local_path, name, git_root, now],
        )?;
        Ok(WorkspaceRecord {
            workspace_id,
            project_id,
            local_path: local_path.to_string(),
            workspace_name: name.to_string(),
            git_root,
            last_opened_at: now,
        })
    })?)
}

fn list_recent(ctx: &Ctx, limit: u32) -> IpcResult<Vec<WorkspaceRecord>> {
    Ok(ctx.core.db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM project_workspaces ORDER BY last_opened_at DESC LIMIT ?1")?;
        let rows = stmt.query_map([limit], row_to_record)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })?)
}

// ------------------------------------------------------------------ controller

/// Opens `path` as the active workspace, restarts the watcher and notifies listeners.
pub fn open_at_path(ctx: &Ctx, path: &str) -> IpcResult<WorkspaceRecord> {
    let root = pathsafe::canonical(Path::new(path))
        .ok()
        .filter(|p| p.is_dir())
        .ok_or_else(|| IpcError::not_found("This folder no longer exists or isn't accessible."))?;
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| root.to_string_lossy().into_owned());
    let record = upsert_workspace(ctx, &root.to_string_lossy(), &name, detect_git_root(&root))?;

    let emit_ctx = ctx.clone();
    let watcher = WorkspaceWatcher::start(&root, move |change| {
        let _ = emit_ctx.core.file_changes.send(change.clone());
        emit_ctx.emit("workspace:fileChanged", change);
    })
    .map_err(|e| {
        log::warn!("file watcher failed to start: {e}");
        e
    })
    .ok();
    *ctx.core.workspace.watcher.lock() = watcher;
    // Another folder's editor buffers are closed with it.
    ctx.core.workspace.keep_unsaved_only(&record.workspace_id);
    *ctx.core.workspace.active.write() = Some(record.clone());
    ctx.core.crash.mark_active(Some(record.workspace_id.clone()));
    let _ = ctx.core.workspace_opened.send(record.clone());
    Ok(record)
}

/// Re-detects the git root of the active workspace (after `git init` / clone).
pub fn refresh_git_root(ctx: &Ctx) -> IpcResult<Option<WorkspaceRecord>> {
    let Some(active) = ctx.core.workspace.active() else { return Ok(None) };
    let updated = upsert_workspace(ctx, &active.local_path, &active.workspace_name, detect_git_root(&active.root()))?;
    *ctx.core.workspace.active.write() = Some(updated.clone());
    Ok(Some(updated))
}

fn restore_last(ctx: &Ctx) -> IpcResult<Option<WorkspaceRecord>> {
    let Some(last) = list_recent(ctx, 1)?.into_iter().next() else { return Ok(None) };
    match open_at_path(ctx, &last.local_path) {
        Ok(w) => Ok(Some(w)),
        Err(e) if e.code == "NOT_FOUND" => Ok(None),
        Err(e) => Err(e),
    }
}

// ------------------------------------------------------------------ requests

#[derive(Deserialize, Default)]
struct OpenFolder {
    #[serde(default)]
    path: Option<String>,
}

#[derive(Serialize)]
struct WorkspaceResponse {
    workspace: Option<WorkspaceRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnsavedPathsRequest {
    workspace_id: String,
    paths: Vec<String>,
    #[serde(default)]
    buffer_sha256: std::collections::HashMap<String, String>,
}

#[derive(Serialize)]
struct OkResponse {
    ok: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirRequest {
    workspace_id: String,
    #[serde(default)]
    relative_path: String,
}

#[derive(Serialize)]
struct Entries {
    entries: Vec<DirEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LazyDirRequest {
    workspace_id: String,
    #[serde(default)]
    relative_path: String,
    limit: Option<u32>,
    offset: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LazyEntries {
    entries: Vec<DirEntry>,
    total_count: usize,
    has_more: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteRequest {
    workspace_id: String,
    relative_path: String,
    content: String,
    expected_modified_at: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Modified {
    modified_at: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecentRequest {
    #[serde(default = "ten")]
    max_results: u32,
}
fn ten() -> u32 {
    10
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recent {
    recent_workspaces: Vec<WorkspaceRecord>,
}

#[derive(Serialize)]
struct Revealed {
    revealed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOnly {
    workspace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorTab {
    relative_path: String,
    pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorCursor {
    line_number: u32,
    column: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorSelection {
    start_line_number: u32,
    start_column: u32,
    end_line_number: u32,
    end_column: u32,
}

/// Mirrors `editorPersistedStateSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorState {
    open_tabs: Vec<EditorTab>,
    active_relative_path: Option<String>,
    active_cursor: Option<EditorCursor>,
    active_selection: Option<EditorSelection>,
    #[serde(default)]
    recent_relative_paths: Vec<String>,
}

impl EditorState {
    fn validate(&self) -> IpcResult<()> {
        if self.open_tabs.len() > 200 || self.recent_relative_paths.len() > 20 {
            return Err(IpcError::invalid("Editor state has too many entries."));
        }
        let paths = self.open_tabs.iter().map(|t| &t.relative_path).chain(self.recent_relative_paths.iter()).chain(self.active_relative_path.iter());
        if paths.into_iter().any(|p| p.len() > 4096) {
            return Err(IpcError::invalid("A path in the editor state is too long."));
        }
        let positive = |n: u32| n > 0;
        if let Some(c) = &self.active_cursor {
            if !positive(c.line_number) || !positive(c.column) {
                return Err(IpcError::invalid("Cursor positions start at 1."));
            }
        }
        Ok(())
    }
}

pub fn load_editor_state(ctx: &Ctx, workspace_id: &str) -> IpcResult<Option<EditorState>> {
    let json: Option<String> = ctx.core.db.with(|c| {
        c.query_row("SELECT state_json FROM workspace_editor_state WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
            .optional()
    })?;
    Ok(json.and_then(|j| serde_json::from_str(&j).ok()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveEditorState {
    workspace_id: String,
    state: EditorState,
}

#[derive(Serialize)]
struct EditorStateResponse {
    state: Option<EditorState>,
}

#[derive(Serialize)]
struct Saved {
    saved: bool,
}

/// `workspace:createFile`, `createDirectory`, `deletePath`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PathRequest {
    workspace_id: String,
    relative_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameRequest {
    workspace_id: String,
    relative_path: String,
    new_relative_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatedFile {
    relative_path: String,
    modified_at: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatedDirectory {
    relative_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RenamedPath {
    relative_path: String,
    new_relative_path: String,
    is_directory: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedPath {
    relative_path: String,
    is_directory: bool,
}

/// Audits an explorer file action by the person at this device (`tool` category, like the
/// renderer's audit filter knows it): success with what changed, or the refusal and why.
fn audit_file_action(ctx: &Ctx, ws: &WorkspaceRecord, action: &str, requested: &str, outcome: Result<serde_json::Value, &IpcError>) {
    let user = crate::domains::auth::service(&ctx.app).current_user_id().unwrap_or_else(|| "local_user".into());
    let requested: String = requested.chars().take(500).collect();
    let (status, metadata) = match outcome {
        Ok(details) => ("success", json!({ "requested": requested, "result": details })),
        Err(e) => (
            if e.code == "UNAUTHORIZED" { "denied" } else { "failure" },
            json!({ "requested": requested, "errorCode": e.code, "error": e.message }),
        ),
    };
    crate::services::audit::record_quiet(
        &ctx.core.db,
        crate::services::audit::Record {
            workspace_id: &ws.workspace_id,
            category: "tool",
            action,
            actor: crate::services::audit::Actor::user(&user),
            status,
            resource_id: Some(&requested),
            resource_type: Some("file"),
            metadata,
        },
    );
}

fn check_relative(p: &str) -> IpcResult<()> {
    if p.len() > 4096 {
        return Err(IpcError::invalid("The path is too long."));
    }
    Ok(())
}

pub fn register(r: &mut Registry) {
    r.add("workspace:openFolder", |ctx: Ctx, req: OpenFolder| async move {
        if let Some(path) = req.path.filter(|p| !p.is_empty()) {
            return Ok(WorkspaceResponse { workspace: Some(open_at_path(&ctx, &path)?) });
        }
        let picked = pick_folder(&ctx).await;
        match picked {
            Some(path) => Ok(WorkspaceResponse { workspace: Some(open_at_path(&ctx, &path.to_string_lossy())?) }),
            None => Ok(WorkspaceResponse { workspace: None }),
        }
    });

    r.add("workspace:getActive", |ctx: Ctx, _: NoArgs| async move {
        let active = match ctx.core.workspace.active() {
            Some(w) => Some(w),
            None => restore_last(&ctx)?,
        };
        Ok(WorkspaceResponse { workspace: active })
    });

    r.add("workspace:listDirectory", |ctx: Ctx, req: DirRequest| async move {
        check_relative(&req.relative_path)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Entries { entries: fs::list_directory(&ws.root(), &req.relative_path)? })
    });

    r.add("workspace:listDirectoryLazy", |ctx: Ctx, req: LazyDirRequest| async move {
        check_relative(&req.relative_path)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let all = fs::list_directory(&ws.root(), &req.relative_path)?;
        let total = all.len();
        let offset = req.offset.unwrap_or(0) as usize;
        let limit = req.limit.filter(|l| *l > 0).unwrap_or(500) as usize;
        let entries: Vec<_> = all.into_iter().skip(offset).take(limit).collect();
        Ok(LazyEntries { entries, total_count: total, has_more: offset + limit < total })
    });

    r.add("workspace:readFile", |ctx: Ctx, req: DirRequest| async move {
        check_relative(&req.relative_path)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        fs::read_text_file(&ws.root(), &req.relative_path)
    });

    r.add("workspace:writeFile", |ctx: Ctx, req: WriteRequest| async move {
        check_relative(&req.relative_path)?;
        if req.expected_modified_at.is_some_and(|m| m < 0.0) {
            return Err(IpcError::invalid("expectedModifiedAt must be non-negative"));
        }
        let ws = require_active(&ctx, &req.workspace_id)?;
        let modified_at = fs::write_text_file(&ws.root(), &req.relative_path, &req.content, req.expected_modified_at)?;
        Ok(Modified { modified_at })
    });

    // The explorer's file actions. Policy (`write:files`) ran before the handler; the path rules
    // (root, `.git`, names, links, the workspace boundary) are in `fs::mutate`. Each is audited.
    r.add("workspace:createFile", |ctx: Ctx, req: PathRequest| async move {
        let ws = require_active(&ctx, &req.workspace_id)?;
        let result = mutate::create_file(&ws.root(), &req.relative_path);
        audit_file_action(&ctx, &ws, "workspace.file_created", &req.relative_path, result.as_ref().map(|c| json!({ "path": c.relative })));
        let created = result?;
        Ok(CreatedFile { relative_path: created.relative, modified_at: created.modified_at })
    });

    r.add("workspace:createDirectory", |ctx: Ctx, req: PathRequest| async move {
        let ws = require_active(&ctx, &req.workspace_id)?;
        let result = mutate::create_directory(&ws.root(), &req.relative_path);
        audit_file_action(&ctx, &ws, "workspace.folder_created", &req.relative_path, result.as_ref().map(|c| json!({ "path": c.relative })));
        Ok(CreatedDirectory { relative_path: result?.relative })
    });

    r.add("workspace:renamePath", |ctx: Ctx, req: RenameRequest| async move {
        let ws = require_active(&ctx, &req.workspace_id)?;
        let result = mutate::rename_path(&ws.root(), &req.relative_path, &req.new_relative_path);
        audit_file_action(
            &ctx,
            &ws,
            "workspace.path_renamed",
            &req.relative_path,
            result.as_ref().map(|r| json!({ "from": r.from, "to": r.to, "isDirectory": r.is_directory })),
        );
        let renamed = result?;
        Ok(RenamedPath { relative_path: renamed.from, new_relative_path: renamed.to, is_directory: renamed.is_directory })
    });

    r.add("workspace:deletePath", |ctx: Ctx, req: PathRequest| async move {
        let ws = require_active(&ctx, &req.workspace_id)?;
        let result = mutate::delete_path(&ws.root(), &req.relative_path);
        let kind = |k: &mutate::Deleted| match k {
            mutate::Deleted::File => "file",
            mutate::Deleted::Directory => "directory",
            mutate::Deleted::Link => "link",
        };
        audit_file_action(&ctx, &ws, "workspace.path_deleted", &req.relative_path, result.as_ref().map(|(p, k)| json!({ "path": p, "kind": kind(k) })));
        let (relative_path, deleted) = result?;
        Ok(DeletedPath { relative_path, is_directory: deleted == mutate::Deleted::Directory })
    });

    // The editor's unsaved files (replaced on every report): teammates' changes are never
    // written under them. Only for the open workspace.
    r.add("workspace:setUnsavedPaths", |ctx: Ctx, req: UnsavedPathsRequest| async move {
        let entries = unsaved_entries(&req.paths, &req.buffer_sha256)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        ctx.core.workspace.set_unsaved_buffers(&ws.workspace_id, entries);
        Ok(OkResponse { ok: true })
    });

    r.add("workspace:listRecent", |ctx: Ctx, req: RecentRequest| async move {
        if !(1..=50).contains(&req.max_results) {
            return Err(IpcError::invalid("maxResults must be 1-50"));
        }
        Ok(Recent { recent_workspaces: list_recent(&ctx, req.max_results)? })
    });

    r.add("workspace:revealInExplorer", |ctx: Ctx, req: DirRequest| async move {
        check_relative(&req.relative_path)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let target = pathsafe::resolve_within(&ws.root(), &req.relative_path)?;
        let revealed = ctx.app.opener().reveal_item_in_dir(&target).is_ok();
        Ok(Revealed { revealed })
    });

    r.add("editor:getState", |ctx: Ctx, req: WorkspaceOnly| async move {
        require_active(&ctx, &req.workspace_id)?;
        Ok(EditorStateResponse { state: load_editor_state(&ctx, &req.workspace_id)? })
    });

    r.add("editor:saveState", |ctx: Ctx, req: SaveEditorState| async move {
        require_active(&ctx, &req.workspace_id)?;
        req.state.validate()?;
        let json = serde_json::to_string(&req.state)?;
        ctx.core.db.with(|c| {
            c.execute(
                "INSERT INTO workspace_editor_state (workspace_id, state_json, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(workspace_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
                params![req.workspace_id, json, now_ms()],
            )
        })?;
        Ok(Saved { saved: true })
    });
}

/// Native folder picker on a blocking thread (never blocks the async runtime).
pub async fn pick_folder(ctx: &Ctx) -> Option<PathBuf> {
    if let Some(picked) = crate::services::testhooks::picked_folder() {
        return picked;
    }
    let app = ctx.app.clone();
    tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .ok()
        .flatten()
        .and_then(|p| p.into_path().ok())
}
