//! Local projection of shared (server) project state and the sync bookkeeping around it
//! (port of `cloud/cloudSyncStore.ts`, TASK-DB-003, database.md #29-#39).
//!
//! "Apply event + record it in the inbox + advance the cursor" is one SQLite transaction
//! (database.md #35), as is a snapshot rebuild (#38) and "optimistic row + outbox entry".

use std::sync::Arc;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::{now_ms, Db};
use crate::state::Core;

/// Access to the local database (the app's `Core`, or a bare `Db` in tests).
pub trait DbSource: Send + Sync {
    fn db(&self) -> &Db;
}

impl DbSource for Db {
    fn db(&self) -> &Db {
        self
    }
}

impl DbSource for Core {
    fn db(&self) -> &Db {
        &self.db
    }
}

fn default_status() -> String {
    "active".into()
}
fn default_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ServerProject {
    pub project_id: String,
    #[serde(default)]
    pub organization_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default)]
    pub your_role: Option<String>,
    #[serde(default = "default_version")]
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectRow {
    pub project: ServerProject,
    pub linked_workspace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActorRef {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ServerTask {
    pub task_id: String,
    #[serde(default)]
    pub project_id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    #[serde(default)]
    pub assignee: Option<ActorRef>,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    #[serde(default)]
    pub created_by: Option<ActorRef>,
    pub version: i64,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ServerEvent {
    pub event_id: String,
    #[serde(default)]
    pub project_id: String,
    pub sequence: i64,
    pub event_type: String,
    #[serde(default)]
    pub payload: Value,
}

/// Mirrors `cloudTaskSchema` (snake_case as stored).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CloudTaskRow {
    pub task_id: String,
    pub project_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    pub assignee_type: Option<String>,
    pub assignee_id: Option<String>,
    pub blocked_reason: Option<String>,
    pub version: i64,
    pub created_by_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
    pub origin: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SyncStateRow {
    pub project_id: String,
    pub connection_state: String,
    pub last_server_sequence: i64,
    pub last_successful_sync_at: Option<i64>,
    pub snapshot_sequence: Option<i64>,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OutboxRow {
    pub operation_id: String,
    pub local_seq: i64,
    pub project_id: String,
    pub command_type: String,
    pub aggregate_type: Option<String>,
    pub aggregate_id: Option<String>,
    pub payload_json: String,
    pub idempotency_key: String,
    pub state: String,
    pub attempt_count: i64,
    pub next_attempt_at: Option<i64>,
    pub last_error: Option<String>,
    pub server_sequence: Option<i64>,
}

pub struct NewOperation<'a> {
    pub operation_id: &'a str,
    pub project_id: &'a str,
    pub command_type: &'a str,
    pub aggregate_type: &'a str,
    pub aggregate_id: &'a str,
    pub payload: &'a Value,
    pub idempotency_key: &'a str,
}

#[derive(Debug, Default, Clone)]
pub struct MarkPatch {
    pub last_error: Option<String>,
    pub server_sequence: Option<i64>,
    pub next_attempt_at: Option<i64>,
    pub increment_attempt: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ApplyResult {
    pub applied: usize,
    pub duplicates: usize,
    pub gap_at: Option<i64>,
}

fn ms(iso: Option<&str>) -> Option<i64> {
    iso.and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis())
}

fn task_row(r: &Row<'_>) -> rusqlite::Result<CloudTaskRow> {
    Ok(CloudTaskRow {
        task_id: r.get("task_id")?,
        project_id: r.get("project_id")?,
        title: r.get("title")?,
        description: r.get("description")?,
        status: r.get("status")?,
        priority: r.get("priority")?,
        assignee_type: r.get("assignee_type")?,
        assignee_id: r.get("assignee_id")?,
        blocked_reason: r.get("blocked_reason")?,
        version: r.get("version")?,
        created_by_id: r.get("created_by_id")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        completed_at: r.get("completed_at")?,
        origin: r.get("origin")?,
    })
}

fn state_row(r: &Row<'_>) -> rusqlite::Result<SyncStateRow> {
    Ok(SyncStateRow {
        project_id: r.get("project_id")?,
        connection_state: r.get("connection_state")?,
        last_server_sequence: r.get("last_server_sequence")?,
        last_successful_sync_at: r.get("last_successful_sync_at")?,
        snapshot_sequence: r.get("snapshot_sequence")?,
        last_error: r.get("last_error")?,
        updated_at: r.get("updated_at")?,
    })
}

fn outbox_row(r: &Row<'_>) -> rusqlite::Result<OutboxRow> {
    Ok(OutboxRow {
        operation_id: r.get("operation_id")?,
        local_seq: r.get("local_seq")?,
        project_id: r.get("project_id")?,
        command_type: r.get("command_type")?,
        aggregate_type: r.get("aggregate_type")?,
        aggregate_id: r.get("aggregate_id")?,
        payload_json: r.get("payload_json")?,
        idempotency_key: r.get("idempotency_key")?,
        state: r.get("state")?,
        attempt_count: r.get("attempt_count")?,
        next_attempt_at: r.get("next_attempt_at")?,
        last_error: r.get("last_error")?,
        server_sequence: r.get("server_sequence")?,
    })
}

fn project_row(r: &Row<'_>) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        project: ServerProject {
            project_id: r.get("project_id")?,
            organization_id: r.get("organization_id")?,
            name: r.get("name")?,
            slug: r.get("slug")?,
            description: r.get("description")?,
            status: r.get("status")?,
            your_role: r.get("your_role")?,
            version: r.get("version")?,
        },
        linked_workspace_id: r.get("linked_workspace_id")?,
    })
}

// ------------------------------------------------------------------ statements on a connection

fn upsert_project(c: &Connection, p: &ServerProject, now: i64) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO cloud_projects (project_id, organization_id, name, slug, description, status, your_role, version, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(project_id) DO UPDATE SET
           organization_id = excluded.organization_id, name = excluded.name, slug = excluded.slug,
           description = excluded.description, status = excluded.status,
           your_role = COALESCE(excluded.your_role, cloud_projects.your_role),
           version = MAX(cloud_projects.version, excluded.version), updated_at = excluded.updated_at",
        params![p.project_id, p.organization_id, p.name, p.slug, p.description, p.status, p.your_role, p.version, now],
    )?;
    ensure_state(c, &p.project_id, now)
}

/// Creates the checkpoint row for a cached project (never for an unknown one: the row
/// references `cloud_projects`).
fn ensure_state(c: &Connection, project_id: &str, now: i64) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO sync_state (project_id, updated_at) SELECT ?1, ?2
         WHERE EXISTS (SELECT 1 FROM cloud_projects WHERE project_id = ?1)
         ON CONFLICT(project_id) DO NOTHING",
        params![project_id, now],
    )?;
    Ok(())
}

fn remove_project_in(c: &Connection, project_id: &str) -> rusqlite::Result<()> {
    c.execute("DELETE FROM sync_inbox WHERE project_id = ?1", [project_id])?;
    c.execute("DELETE FROM sync_outbox WHERE project_id = ?1 AND state IN ('acknowledged','rejected','dead_letter')", [project_id])?;
    c.execute("DELETE FROM cloud_projects WHERE project_id = ?1", [project_id])?;
    Ok(())
}

/// Server state wins when it is at least as new as what we hold (or ours is only optimistic).
fn upsert_server_task(c: &Connection, t: &ServerTask) -> rusqlite::Result<()> {
    let now = now_ms();
    c.execute(
        "INSERT INTO cloud_tasks (task_id, project_id, title, description, status, priority, assignee_type, assignee_id,
           blocked_reason, version, created_by_id, created_at, updated_at, completed_at, origin)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'server')
         ON CONFLICT(task_id) DO UPDATE SET
           title = excluded.title, description = excluded.description, status = excluded.status,
           priority = excluded.priority, assignee_type = excluded.assignee_type, assignee_id = excluded.assignee_id,
           blocked_reason = excluded.blocked_reason, version = excluded.version, updated_at = excluded.updated_at,
           completed_at = excluded.completed_at, origin = 'server'
         WHERE excluded.version >= cloud_tasks.version OR cloud_tasks.origin = 'local'",
        params![
            t.task_id,
            t.project_id,
            t.title,
            t.description,
            t.status,
            t.priority,
            t.assignee.as_ref().map(|a| a.kind.clone()),
            t.assignee.as_ref().map(|a| a.id.clone()),
            t.blocked_reason,
            t.version,
            t.created_by.as_ref().map(|a| a.id.clone()),
            ms(t.created_at.as_deref()).unwrap_or(now),
            ms(t.updated_at.as_deref()).unwrap_or(now),
            ms(t.completed_at.as_deref()),
        ],
    )?;
    Ok(())
}

/// Optimistic local change, confirmed or replaced when the server acknowledges.
pub fn put_local_task_in(c: &Connection, t: &CloudTaskRow) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO cloud_tasks (task_id, project_id, title, description, status, priority, assignee_type, assignee_id,
           blocked_reason, version, created_by_id, created_at, updated_at, completed_at, origin)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'local')
         ON CONFLICT(task_id) DO UPDATE SET title = excluded.title, description = excluded.description,
           status = excluded.status, priority = excluded.priority, assignee_type = excluded.assignee_type,
           assignee_id = excluded.assignee_id, blocked_reason = excluded.blocked_reason,
           updated_at = excluded.updated_at, completed_at = excluded.completed_at, origin = 'local'",
        params![
            t.task_id,
            t.project_id,
            t.title,
            t.description,
            t.status,
            t.priority,
            t.assignee_type,
            t.assignee_id,
            t.blocked_reason,
            t.version,
            t.created_by_id,
            t.created_at,
            t.updated_at,
            t.completed_at
        ],
    )?;
    Ok(())
}

pub fn enqueue_in(c: &Connection, op: &NewOperation<'_>) -> rusqlite::Result<()> {
    let now = now_ms();
    let next: i64 = c.query_row("SELECT COALESCE(MAX(local_seq), 0) + 1 FROM sync_outbox", [], |r| r.get(0))?;
    c.execute(
        "INSERT INTO sync_outbox (operation_id, local_seq, project_id, command_type, aggregate_type, aggregate_id, payload_json,
           idempotency_key, state, attempt_count, next_attempt_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', 0, NULL, ?9, ?9)",
        params![
            op.operation_id,
            next,
            op.project_id,
            op.command_type,
            op.aggregate_type,
            op.aggregate_id,
            op.payload.to_string(),
            op.idempotency_key,
            now
        ],
    )?;
    Ok(())
}

fn mark_in(c: &Connection, operation_id: &str, state: &str, patch: &MarkPatch) -> rusqlite::Result<()> {
    c.execute(
        "UPDATE sync_outbox SET state = ?1, last_error = COALESCE(?2, last_error), server_sequence = COALESCE(?3, server_sequence),
           next_attempt_at = ?4, attempt_count = attempt_count + ?5, updated_at = ?6 WHERE operation_id = ?7",
        params![
            state,
            patch.last_error,
            patch.server_sequence,
            patch.next_attempt_at,
            i64::from(patch.increment_attempt),
            now_ms(),
            operation_id
        ],
    )?;
    Ok(())
}

fn get_state_in(c: &Connection, project_id: &str) -> rusqlite::Result<Option<SyncStateRow>> {
    c.query_row("SELECT * FROM sync_state WHERE project_id = ?1", [project_id], state_row).optional()
}

/// Projects one server event onto the cached rows.
fn project_event(c: &Connection, project_id: &str, event: &ServerEvent) -> rusqlite::Result<()> {
    if event.event_type.starts_with("task.") {
        if let Some(mut task) = event.payload.get("task").and_then(|t| serde_json::from_value::<ServerTask>(t.clone()).ok()) {
            task.project_id = project_id.to_string();
            upsert_server_task(c, &task)?;
        }
    } else if event.event_type.starts_with("project.") {
        if let Some(project) = event.payload.get("project").and_then(|p| serde_json::from_value::<ServerProject>(p.clone()).ok()) {
            upsert_project(c, &project, now_ms())?;
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ store

pub struct CloudStore {
    src: Arc<dyn DbSource>,
}

impl CloudStore {
    pub fn new(src: Arc<dyn DbSource>) -> Self {
        Self { src }
    }

    pub fn db(&self) -> &Db {
        self.src.db()
    }

    pub fn upsert_projects(&self, projects: &[ServerProject], replace_all: bool) -> rusqlite::Result<()> {
        let now = now_ms();
        self.db().tx(|c| {
            for p in projects {
                upsert_project(c, p, now)?;
            }
            if replace_all {
                // Projects the server no longer lists (removed from them, deleted) leave the cache.
                let ids: Vec<String> = {
                    let mut stmt = c.prepare("SELECT project_id FROM cloud_projects")?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    rows
                };
                for id in ids.iter().filter(|id| !projects.iter().any(|p| &p.project_id == *id)) {
                    remove_project_in(c, id)?;
                }
            }
            Ok(())
        })
    }

    pub fn list_projects(&self) -> rusqlite::Result<Vec<ProjectRow>> {
        self.db().with(|c| {
            let mut stmt = c.prepare("SELECT * FROM cloud_projects ORDER BY name COLLATE NOCASE")?;
            let rows = stmt.query_map([], project_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn get_project(&self, project_id: &str) -> rusqlite::Result<Option<ProjectRow>> {
        self.db().with(|c| c.query_row("SELECT * FROM cloud_projects WHERE project_id = ?1", [project_id], project_row).optional())
    }

    pub fn link_workspace(&self, project_id: &str, workspace_id: Option<&str>) -> rusqlite::Result<()> {
        self.db().tx(|c| {
            // One shared project per local folder.
            if let Some(ws) = workspace_id {
                c.execute("UPDATE cloud_projects SET linked_workspace_id = NULL WHERE linked_workspace_id = ?1", [ws])?;
            }
            c.execute("UPDATE cloud_projects SET linked_workspace_id = ?1 WHERE project_id = ?2", params![workspace_id, project_id])?;
            Ok(())
        })
    }

    /// The shared project linked to a local workspace, if any (one per folder).
    pub fn project_for_workspace(&self, workspace_id: &str) -> rusqlite::Result<Option<String>> {
        self.db().with(|c| {
            c.query_row("SELECT project_id FROM cloud_projects WHERE linked_workspace_id = ?1 LIMIT 1", [workspace_id], |r| r.get(0)).optional()
        })
    }

    pub fn remove_project(&self, project_id: &str) -> rusqlite::Result<()> {
        self.db().tx(|c| remove_project_in(c, project_id))
    }

    pub fn list_tasks(&self, project_id: &str) -> rusqlite::Result<Vec<CloudTaskRow>> {
        self.db().with(|c| {
            let mut stmt = c.prepare("SELECT * FROM cloud_tasks WHERE project_id = ?1 ORDER BY created_at DESC, task_id DESC")?;
            let rows = stmt.query_map([project_id], task_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn get_task(&self, task_id: &str) -> rusqlite::Result<Option<CloudTaskRow>> {
        self.db().with(|c| c.query_row("SELECT * FROM cloud_tasks WHERE task_id = ?1", [task_id], task_row).optional())
    }

    pub fn apply_server_task(&self, task: &ServerTask) -> rusqlite::Result<()> {
        self.db().tx(|c| upsert_server_task(c, task))
    }

    pub fn drop_local_task(&self, task_id: &str) -> rusqlite::Result<()> {
        self.db().with(|c| c.execute("DELETE FROM cloud_tasks WHERE task_id = ?1 AND origin = 'local'", [task_id])).map(|_| ())
    }

    pub fn get_state(&self, project_id: &str) -> rusqlite::Result<Option<SyncStateRow>> {
        self.db().with(|c| get_state_in(c, project_id))
    }

    pub fn set_connection_state(&self, project_id: &str, state: &str, error: Option<&str>) -> rusqlite::Result<()> {
        let now = now_ms();
        self.db().with(|c| {
            ensure_state(c, project_id, now)?;
            c.execute(
                "UPDATE sync_state SET connection_state = ?1, last_error = ?2, updated_at = ?3 WHERE project_id = ?4",
                params![state, error, now, project_id],
            )?;
            Ok(())
        })
    }

    /// Applies server events in sequence order. Each event is applied, recorded in the inbox
    /// and the cursor advanced in one transaction. Duplicates are skipped; a gap stops
    /// application at the gap (the caller re-syncs from the cursor).
    pub fn apply_events(&self, project_id: &str, events: &[ServerEvent]) -> rusqlite::Result<ApplyResult> {
        let mut result = ApplyResult::default();
        let mut sorted: Vec<&ServerEvent> = events.iter().collect();
        sorted.sort_by_key(|e| e.sequence);
        for event in sorted {
            let cursor = self.get_state(project_id)?.map(|s| s.last_server_sequence).unwrap_or(0);
            if event.sequence <= cursor {
                result.duplicates += 1;
                continue;
            }
            if event.sequence != cursor + 1 {
                result.gap_at = Some(cursor + 1);
                break;
            }
            self.db().tx(|c| {
                let now = now_ms();
                let inserted = c.execute(
                    "INSERT OR IGNORE INTO sync_inbox (event_id, project_id, sequence, event_type, payload_json, applied_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![event.event_id, project_id, event.sequence, event.event_type, event.payload.to_string(), now],
                )?;
                if inserted == 1 {
                    project_event(c, project_id, event)?;
                }
                c.execute(
                    "UPDATE sync_state SET last_server_sequence = ?1, last_successful_sync_at = ?2, updated_at = ?2 WHERE project_id = ?3",
                    params![event.sequence, now, project_id],
                )?;
                Ok(())
            })?;
            result.applied += 1;
        }
        Ok(result)
    }

    /// Replaces the projection with a server snapshot at `sequence` (database.md #38).
    pub fn apply_snapshot(&self, project_id: &str, sequence: i64, project: &ServerProject, tasks: &[ServerTask]) -> rusqlite::Result<()> {
        let now = now_ms();
        self.db().tx(|c| {
            upsert_project(c, project, now)?;
            // Keep optimistic local tasks: they are still pending in the outbox.
            c.execute("DELETE FROM cloud_tasks WHERE project_id = ?1 AND origin = 'server'", [project_id])?;
            for task in tasks {
                upsert_server_task(c, task)?;
            }
            c.execute("DELETE FROM sync_inbox WHERE project_id = ?1", [project_id])?;
            c.execute(
                "UPDATE sync_state SET last_server_sequence = ?1, snapshot_sequence = ?1, last_successful_sync_at = ?2, updated_at = ?2 WHERE project_id = ?3",
                params![sequence, now, project_id],
            )?;
            Ok(())
        })
    }

    pub fn due_operations(&self, now: i64) -> rusqlite::Result<Vec<OutboxRow>> {
        self.db().with(|c| {
            let mut stmt = c.prepare(
                "SELECT * FROM sync_outbox WHERE state IN ('pending', 'sending') AND (next_attempt_at IS NULL OR next_attempt_at <= ?1) ORDER BY local_seq",
            )?;
            let rows = stmt.query_map([now], outbox_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn pending_count(&self, project_id: Option<&str>) -> rusqlite::Result<i64> {
        self.db().with(|c| match project_id {
            Some(p) => c.query_row("SELECT COUNT(*) FROM sync_outbox WHERE project_id = ?1 AND state IN ('pending','sending')", [p], |r| r.get(0)),
            None => c.query_row("SELECT COUNT(*) FROM sync_outbox WHERE state IN ('pending','sending')", [], |r| r.get(0)),
        })
    }

    pub fn failed_operations(&self, project_id: &str) -> rusqlite::Result<Vec<OutboxRow>> {
        self.db().with(|c| {
            let mut stmt = c.prepare(
                "SELECT * FROM sync_outbox WHERE project_id = ?1 AND state IN ('rejected','conflict','dead_letter') ORDER BY local_seq DESC LIMIT 20",
            )?;
            let rows = stmt.query_map([project_id], outbox_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn get_operation(&self, operation_id: &str) -> rusqlite::Result<Option<OutboxRow>> {
        self.db().with(|c| c.query_row("SELECT * FROM sync_outbox WHERE operation_id = ?1", [operation_id], outbox_row).optional())
    }

    pub fn mark_operation(&self, operation_id: &str, state: &str, patch: MarkPatch) -> rusqlite::Result<()> {
        self.db().with(|c| mark_in(c, operation_id, state, &patch))
    }

    /// Success: the server's task replaces the optimistic row and the operation is acknowledged.
    pub fn acknowledge(&self, operation_id: &str, task: Option<&ServerTask>, sequence: Option<i64>) -> rusqlite::Result<()> {
        self.db().tx(|c| {
            if let Some(task) = task {
                upsert_server_task(c, task)?;
            }
            mark_in(c, operation_id, "acknowledged", &MarkPatch { server_sequence: sequence, ..Default::default() })
        })
    }

    /// Housekeeping: acknowledged operations older than a day are not needed (database.md #77).
    pub fn prune_acknowledged(&self) -> rusqlite::Result<()> {
        let cutoff = now_ms() - 24 * 60 * 60 * 1000;
        self.db().with(|c| c.execute("DELETE FROM sync_outbox WHERE state = 'acknowledged' AND updated_at < ?1", [cutoff])).map(|_| ())
    }
}
