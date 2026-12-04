//! Shared-project sync (port of `cloud/cloudSyncService.ts`, Phase 3 S4, database.md #29-#39):
//!
//!   UI command → optimistic local row + outbox entry (one SQLite transaction)
//!              → flush in causal order with an Idempotency-Key per operation
//!              → acknowledged / conflict (refetch) / rejected (roll back) / retry with backoff
//!   server     → bootstrap (REPLAY or SNAPSHOT) → events applied atomically with the cursor
//!
//! Commands survive restarts and offline periods (the outbox is durable); duplicates are
//! impossible because retries reuse the operation's idempotency key.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use futures_util::future::{BoxFuture, FutureExt, Shared};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::task::AbortHandle;

use super::store::{CloudStore, CloudTaskRow, MarkPatch, NewOperation, OutboxRow, ProjectRow, ServerEvent, ServerProject, ServerTask, SyncStateRow};
use crate::domains::auth::service::encode_component as enc;
use crate::domains::auth::{Api, ApiResponse};
use crate::services::tasks;

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub const MAX_ATTEMPTS: i64 = 10;
const POLL: Duration = Duration::from_secs(15);

/// ULID (time-ordered, 26 chars Crockford base32) for client-generated ids.
pub fn ulid(now: i64) -> String {
    let mut out = [0u8; 26];
    let mut t = now.max(0) as u64;
    for i in (0..10).rev() {
        out[i] = CROCKFORD[(t % 32) as usize];
        t /= 32;
    }
    let random: [u8; 16] = rand::random();
    for (i, byte) in random.iter().enumerate() {
        out[10 + i] = CROCKFORD[(*byte % 32) as usize];
    }
    String::from_utf8(out.to_vec()).expect("ascii")
}

/// `cloud:changed` payload.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CloudChange {
    pub project_id: Option<String>,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub type ChangeListener = Arc<dyn Fn(&CloudChange) + Send + Sync>;

/// The realtime channel, when connected, replaces polling for the projects it streams.
pub trait LiveChannel: Send + Sync {
    fn watch(&self, project_id: &str);
    fn unwatch(&self, project_id: &str);
    fn is_live(&self, project_id: &str) -> bool;
}

#[derive(Debug, Clone, Default)]
pub struct TaskInput {
    pub title: String,
    pub description: Option<String>,
    pub priority: Option<String>,
    pub status: Option<String>,
}

/// `cloud:updateTask` patch. `description: Some(None)` clears it.
#[derive(Debug, Clone, Default)]
pub struct TaskPatch {
    pub title: Option<String>,
    pub description: Option<Option<String>>,
    pub priority: Option<String>,
    pub status: Option<String>,
    pub blocked_reason: Option<String>,
}

impl TaskPatch {
    fn to_json(&self) -> Map<String, Value> {
        let mut m = Map::new();
        if let Some(v) = &self.title {
            m.insert("title".into(), json!(v));
        }
        if let Some(v) = &self.description {
            m.insert("description".into(), json!(v));
        }
        if let Some(v) = &self.priority {
            m.insert("priority".into(), json!(v));
        }
        if let Some(v) = &self.status {
            m.insert("status".into(), json!(v));
        }
        if let Some(v) = &self.blocked_reason {
            m.insert("blocked_reason".into(), json!(v));
        }
        m
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FailedOperation {
    pub operation_id: String,
    pub command_type: String,
    pub state: String,
    pub last_error: Option<String>,
    pub aggregate_id: Option<String>,
}

pub struct ProjectListing {
    pub row: ProjectRow,
    pub pending_operations: i64,
    pub sync: Option<SyncStateRow>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSharing {
    pub share_agent_changes: Option<bool>,
    /// Owners and admins may change it.
    pub can_change: bool,
}

impl ProjectSharing {
    fn from_dto(data: &Value) -> Self {
        let role = data.get("your_role").and_then(Value::as_str).unwrap_or_default();
        Self { share_agent_changes: data.get("share_agent_changes").and_then(Value::as_bool), can_change: matches!(role, "owner" | "admin") }
    }
}

pub struct ProjectDetail {
    pub listing: ProjectListing,
    pub tasks: Vec<CloudTaskRow>,
    pub failed_operations: Vec<FailedOperation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Ok,
    Retry,
    Stop,
}

type Job = Shared<BoxFuture<'static, ()>>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("cloud sync database error: {e}");
    "A local database operation failed.".to_string()
}

pub struct CloudSync {
    me: Weak<CloudSync>,
    pub store: CloudStore,
    api: Arc<dyn Api>,
    listeners: Mutex<Vec<ChangeListener>>,
    flushing: Mutex<Option<Job>>,
    syncing: Mutex<HashMap<String, Job>>,
    watched: Mutex<BTreeSet<String>>,
    poll: Mutex<Option<AbortHandle>>,
    live: Mutex<Option<Weak<dyn LiveChannel>>>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl CloudSync {
    pub fn new(store: CloudStore, api: Arc<dyn Api>, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Arc<Self> {
        Arc::new_cyclic(|me| CloudSync {
            me: me.clone(),
            store,
            api,
            listeners: Mutex::new(vec![]),
            flushing: Mutex::new(None),
            syncing: Mutex::new(HashMap::new()),
            watched: Mutex::new(BTreeSet::new()),
            poll: Mutex::new(None),
            live: Mutex::new(None),
            now,
        })
    }

    fn me(&self) -> Arc<CloudSync> {
        self.me.upgrade().expect("cloud sync is alive while in use")
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn live(&self) -> Option<Arc<dyn LiveChannel>> {
        self.live.lock().as_ref().and_then(Weak::upgrade)
    }

    pub fn set_live_channel(&self, channel: Weak<dyn LiveChannel>) {
        *self.live.lock() = Some(channel);
        if let Some(live) = self.live() {
            for id in self.watched.lock().clone() {
                live.watch(&id);
            }
        }
    }

    pub fn on_change(&self, listener: ChangeListener) {
        self.listeners.lock().push(listener);
    }

    fn emit(&self, project_id: Option<&str>, kind: &'static str, message: Option<String>) {
        let change = CloudChange { project_id: project_id.map(str::to_string), kind, message };
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener(&change);
        }
    }

    /// Realtime path: same atomic apply as REST replay; returns the gap, if any.
    pub fn apply_live_events(&self, project_id: &str, events: &[ServerEvent]) -> Option<i64> {
        if !matches!(self.store.get_project(project_id), Ok(Some(_))) {
            return None;
        }
        match self.store.apply_events(project_id, events) {
            Ok(result) => {
                if result.applied > 0 {
                    let _ = self.store.set_connection_state(project_id, "synced", None);
                    self.emit(Some(project_id), "tasks", None);
                }
                result.gap_at
            }
            Err(e) => {
                log::error!("applying live events failed: {e}");
                None
            }
        }
    }

    pub fn cursor(&self, project_id: &str) -> i64 {
        self.store.get_state(project_id).ok().flatten().map(|s| s.last_server_sequence).unwrap_or(0)
    }

    pub fn link_workspace(&self, project_id: &str, workspace_id: Option<&str>) -> Result<(), String> {
        self.store.link_workspace(project_id, workspace_id).map_err(db_err)?;
        self.emit(None, "projects", None);
        Ok(())
    }

    /// The shared project a local workspace is linked to (`cloud:linkWorkspace`), if any.
    /// `Err` when the link cannot be read (callers fail closed rather than assume "unlinked").
    pub fn linked_project_for(&self, workspace_id: &str) -> Result<Option<String>, String> {
        self.store.project_for_workspace(workspace_id).map_err(db_err)
    }

    /// Access to the project was revoked (removed from it): drop the local copy.
    pub fn drop_project(&self, project_id: &str) {
        self.watched.lock().remove(project_id);
        if let Err(e) = self.store.remove_project(project_id) {
            log::error!("dropping a shared project failed: {e}");
        }
        self.emit(None, "projects", None);
    }

    // ------------------------------------------------------------------ reads

    fn listing(&self, row: ProjectRow) -> Result<ProjectListing, String> {
        let id = row.project.project_id.clone();
        Ok(ProjectListing {
            pending_operations: self.store.pending_count(Some(&id)).map_err(db_err)?,
            sync: self.store.get_state(&id).map_err(db_err)?,
            row,
        })
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectListing>, String> {
        self.store.list_projects().map_err(db_err)?.into_iter().map(|row| self.listing(row)).collect()
    }

    pub fn get_project(&self, project_id: &str) -> Result<Option<ProjectDetail>, String> {
        let Some(row) = self.store.get_project(project_id).map_err(db_err)? else { return Ok(None) };
        Ok(Some(ProjectDetail {
            listing: self.listing(row)?,
            tasks: self.store.list_tasks(project_id).map_err(db_err)?,
            failed_operations: self
                .store
                .failed_operations(project_id)
                .map_err(db_err)?
                .into_iter()
                .map(|op| FailedOperation {
                    operation_id: op.operation_id,
                    command_type: op.command_type,
                    state: op.state,
                    last_error: op.last_error,
                    aggregate_id: op.aggregate_id,
                })
                .collect(),
        }))
    }

    // ------------------------------------------------------------------ projects

    pub async fn refresh_projects(&self) -> Result<(), String> {
        if !self.api.is_signed_in() {
            return Ok(());
        }
        let res = self.api.request("GET", "/projects?limit=200&status=all", None, vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not load shared projects."));
        }
        let projects: Vec<ServerProject> = serde_json::from_value(res.data).map_err(|_| "The server sent an unexpected project list.".to_string())?;
        self.store.upsert_projects(&projects, true).map_err(db_err)?;
        self.emit(None, "projects", None);
        Ok(())
    }

    /// Project creation needs the server; it is not queued offline. A dropped connection is
    /// retried with the same idempotency key, so a slow server can neither fail the request
    /// spuriously nor create the project twice.
    pub async fn create_project(&self, name: &str, description: Option<&str>) -> Result<String, String> {
        let key = format!("op_{}", ulid(self.now()));
        let mut body = json!({ "name": name });
        if let Some(d) = description.filter(|d| !d.is_empty()) {
            body["description"] = json!(d);
        }
        let mut res = None;
        for attempt in 0..3 {
            match self.api.request("POST", "/projects", Some(body.clone()), vec![("idempotency-key".into(), key.clone())]).await {
                Ok(r) => {
                    res = Some(r);
                    break;
                }
                Err(e) if attempt == 2 => return Err(e),
                Err(_) => {}
            }
        }
        let res = res.ok_or_else(|| "Could not create the project.".to_string())?;
        if res.status != 201 {
            return Err(res.error_message("Could not create the project."));
        }
        let project: ServerProject = serde_json::from_value(res.data).map_err(|_| "Could not create the project.".to_string())?;
        self.store.upsert_projects(std::slice::from_ref(&project), false).map_err(db_err)?;
        self.sync_project(&project.project_id).await;
        self.emit(None, "projects", None);
        Ok(project.project_id)
    }

    // ------------------------------------------------------------------ sharing agents' changes (online only)

    /// Whether the project shares agents' changes between devices (slice 7), and whether this
    /// member may change it (owners and admins). `None` when the server does not say (an older
    /// server without the setting).
    pub async fn sharing(&self, project_id: &str) -> Result<ProjectSharing, String> {
        let res = self.api.request("GET", &format!("/projects/{}", enc(project_id)), None, vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not load the project."));
        }
        Ok(ProjectSharing::from_dto(&res.data))
    }

    /// Turns sharing agents' changes on or off for everyone in the project (owners and admins;
    /// the server checks `project.settings` too).
    pub async fn set_sharing(&self, project_id: &str, enabled: bool) -> Result<ProjectSharing, String> {
        let route = format!("/projects/{}", enc(project_id));
        let res = self.api.request("PATCH", &route, Some(json!({ "share_agent_changes": enabled })), vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not change the setting."));
        }
        // The PATCH answer carries the project without this member's role: ask again.
        let now = self.sharing(project_id).await?;
        if now.share_agent_changes != Some(enabled) {
            return Err("The server did not keep the setting.".into());
        }
        Ok(now)
    }

    // ------------------------------------------------------------------ members (online only)

    pub async fn list_members(&self, project_id: &str) -> Result<Vec<Value>, String> {
        let res = self.api.request("GET", &format!("/projects/{}/members", enc(project_id)), None, vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not load members."));
        }
        Ok(res.data.as_array().cloned().unwrap_or_default())
    }

    /// One retry on a dropped/slow connection or a transient server error (5xx); if the first
    /// attempt actually landed, the retry answers "already a member", the outcome wanted.
    pub async fn add_member(&self, project_id: &str, email: &str, role: &str) -> Result<Vec<Value>, String> {
        let route = format!("/projects/{}/members", enc(project_id));
        for attempt in 0..2 {
            let res = match self.api.request("POST", &route, Some(json!({ "email": email, "role": role })), vec![]).await {
                Ok(res) => res,
                Err(e) if attempt == 1 => return Err(e),
                Err(_) => continue,
            };
            let already = res.status == 409 && res.error_message("").to_lowercase().contains("already a member");
            if res.status == 201 || (attempt == 1 && already) {
                return self.list_members(project_id).await;
            }
            if attempt == 0 && res.status >= 500 {
                continue;
            }
            return Err(res.error_message("Could not add the member."));
        }
        Err("Could not add the member.".into())
    }

    pub async fn remove_member(&self, project_id: &str, user_id: &str) -> Result<Vec<Value>, String> {
        let route = format!("/projects/{}/members/{}", enc(project_id), enc(user_id));
        let res = self.api.request("DELETE", &route, None, vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not remove the member."));
        }
        if Some(user_id) == self.api.current_user_id().as_deref() {
            self.drop_project(project_id);
            return Ok(vec![]);
        }
        self.list_members(project_id).await
    }

    /// This person's pending project invitations (server data: ids checked, text cleaned).
    pub async fn my_invitations(&self) -> Result<Vec<Invitation>, String> {
        let res = self.api.request("GET", "/me/invitations", None, vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message("Could not load your invitations."));
        }
        Ok(parse_invitations(&res.data))
    }

    /// Accepts (joins the project) or declines an invitation. After accepting, the project
    /// list is refreshed so it shows up right away.
    pub async fn respond_invitation(&self, invitation_id: &str, accept: bool) -> Result<Option<String>, String> {
        let action = if accept { "accept" } else { "decline" };
        let route = format!("/me/invitations/{}/{action}", enc(invitation_id));
        let res = self.api.request("POST", &route, Some(json!({})), vec![]).await?;
        if res.status != 200 {
            return Err(res.error_message(if accept { "Could not join the project." } else { "Could not decline the invitation." }));
        }
        if !accept {
            return Ok(None);
        }
        let project_id = res.data.get("project_id").and_then(Value::as_str).filter(|id| crate::domains::team::client::valid_id(id, "proj_")).map(str::to_string);
        Ok(project_id)
    }

    /// Keep a project fresh while the UI shows it (polling unless the realtime channel streams it).
    pub fn watch(&self, project_id: &str) {
        self.watched.lock().insert(project_id.to_string());
        if let Some(live) = self.live() {
            live.watch(project_id);
        }
        self.ensure_polling();
    }

    pub fn unwatch(&self, project_id: &str) {
        self.watched.lock().remove(project_id);
        if let Some(live) = self.live() {
            live.unwatch(project_id);
        }
    }

    // ------------------------------------------------------------------ sync

    /// Catches a project up from its cursor. Concurrent calls share one job, which runs to
    /// completion even when nobody awaits it.
    pub fn sync_project(&self, project_id: &str) -> Job {
        let mut map = self.syncing.lock();
        if let Some(job) = map.get(project_id) {
            return job.clone();
        }
        let this = self.me();
        let id = project_id.to_string();
        let job = async move {
            this.do_sync(&id).await;
            this.syncing.lock().remove(&id);
        }
        .boxed()
        .shared();
        map.insert(project_id.to_string(), job.clone());
        drop(map);
        let driver = job.clone();
        tasks::spawn(async move { driver.await });
        job
    }

    async fn do_sync(&self, project_id: &str) {
        if !self.api.is_signed_in() {
            return;
        }
        let _ = self.store.set_connection_state(project_id, "syncing", None);
        match self.catch_up(project_id).await {
            Ok(true) => {}
            Ok(false) => {
                let _ = self.store.set_connection_state(project_id, "synced", None);
                self.emit(Some(project_id), "tasks", None);
            }
            Err(message) => {
                let _ = self.store.set_connection_state(project_id, "offline", Some(&message));
                self.emit(Some(project_id), "sync", None);
            }
        }
    }

    /// `Ok(true)` when the project is gone (removed from it, or deleted).
    async fn catch_up(&self, project_id: &str) -> Result<bool, String> {
        for _round in 0..3 {
            let cursor = self.cursor(project_id);
            let route = format!("/projects/{}/sync/bootstrap?after={cursor}", enc(project_id));
            let res = self.api.request("GET", &route, None, vec![]).await?;
            if res.status == 404 {
                self.store.remove_project(project_id).map_err(db_err)?;
                self.emit(None, "projects", None);
                return Ok(true);
            }
            if res.status != 200 {
                return Err(res.error_message(&format!("sync failed ({})", res.status)));
            }
            let data = res.data;
            let snapshot_sequence = data.get("snapshot_sequence").and_then(Value::as_i64);
            let snapshot_project = data.pointer("/snapshot/project").and_then(|p| serde_json::from_value::<ServerProject>(p.clone()).ok());
            if data.get("mode").and_then(Value::as_str) == Some("SNAPSHOT_REQUIRED") {
                if let (Some(sequence), Some(project)) = (snapshot_sequence, snapshot_project) {
                    let full = self.fetch_all_tasks(project_id).await?;
                    self.store.apply_snapshot(project_id, sequence, &project, &full).map_err(db_err)?;
                }
            }
            let events = parse_events(data.get("events"));
            let applied = self.store.apply_events(project_id, &events).map_err(db_err)?;
            if applied.gap_at.is_none() {
                break; // caught up
            }
        }
        Ok(false)
    }

    async fn fetch_all_tasks(&self, project_id: &str) -> Result<Vec<ServerTask>, String> {
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut route = format!("/projects/{}/tasks?limit=200", enc(project_id));
            if let Some(c) = &cursor {
                route.push_str(&format!("&cursor={}", enc(c)));
            }
            let res = self.api.request("GET", &route, None, vec![]).await?;
            if res.status != 200 {
                return Err(res.error_message("Could not load tasks."));
            }
            let page: Vec<ServerTask> = serde_json::from_value(res.data).map_err(|_| "The server sent an unexpected task list.".to_string())?;
            all.extend(page);
            cursor = res.next_cursor;
            if cursor.is_none() {
                return Ok(all);
            }
        }
    }

    // ------------------------------------------------------------------ commands

    pub fn create_task(&self, project_id: &str, input: &TaskInput) -> Result<String, String> {
        let now = self.now();
        let task_id = format!("task_{}", ulid(now));
        let operation_id = format!("op_{}", ulid(now));
        let status = input.status.clone().unwrap_or_else(|| "backlog".into());
        let priority = input.priority.clone().unwrap_or_else(|| "medium".into());
        let row = CloudTaskRow {
            task_id: task_id.clone(),
            project_id: project_id.into(),
            title: input.title.clone(),
            description: input.description.clone(),
            status: status.clone(),
            priority: priority.clone(),
            assignee_type: None,
            assignee_id: None,
            blocked_reason: None,
            version: 0,
            created_by_id: self.api.current_user_id(),
            created_at: now,
            updated_at: now,
            completed_at: None,
            origin: "local".into(),
        };
        let mut payload = json!({ "task_id": task_id, "title": input.title, "priority": priority, "status": status });
        if let Some(d) = &input.description {
            payload["description"] = json!(d);
        }
        self.store
            .db()
            .tx(|c| {
                super::store::put_local_task_in(c, &row)?;
                super::store::enqueue_in(
                    c,
                    &NewOperation {
                        operation_id: &operation_id,
                        project_id,
                        command_type: "task.create",
                        aggregate_type: "task",
                        aggregate_id: &task_id,
                        payload: &payload,
                        idempotency_key: &operation_id,
                    },
                )
            })
            .map_err(db_err)?;
        self.emit(Some(project_id), "tasks", None);
        let _ = self.flush(false);
        Ok(task_id)
    }

    pub fn update_task(&self, project_id: &str, task_id: &str, patch: &TaskPatch) -> Result<(), String> {
        let payload = patch.to_json();
        self.queue_task_command(project_id, task_id, "task.update", payload, |row| {
            if let Some(t) = &patch.title {
                row.title = t.clone();
            }
            if let Some(d) = &patch.description {
                row.description = d.clone();
            }
            if let Some(p) = &patch.priority {
                row.priority = p.clone();
            }
            if let Some(s) = &patch.status {
                row.blocked_reason = if s == "blocked" { patch.blocked_reason.clone().or(row.blocked_reason.clone()) } else { None };
                row.status = s.clone();
            }
        })
    }

    pub fn claim_task(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let me = self.api.current_user_id();
        self.queue_task_command(project_id, task_id, "task.claim", Map::new(), |row| {
            row.status = "in_progress".into();
            row.assignee_type = Some("human".into());
            row.assignee_id = me.clone();
        })
    }

    pub fn complete_task(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let now = self.now();
        self.queue_task_command(project_id, task_id, "task.complete", Map::new(), |row| {
            row.status = "done".into();
            row.completed_at = Some(now);
        })
    }

    fn queue_task_command(
        &self,
        project_id: &str,
        task_id: &str,
        command_type: &str,
        mut payload: Map<String, Value>,
        optimistic: impl FnOnce(&mut CloudTaskRow),
    ) -> Result<(), String> {
        let current = self.store.get_task(task_id).map_err(db_err)?.filter(|t| t.project_id == project_id).ok_or_else(|| "Task not found.".to_string())?;
        let operation_id = format!("op_{}", ulid(self.now()));
        let mut next = current.clone();
        optimistic(&mut next);
        next.updated_at = self.now();
        // The version we based the change on; a newer server version means a conflict.
        payload.insert("expected_version".into(), if current.origin == "server" { json!(current.version) } else { Value::Null });
        let payload = Value::Object(payload);
        self.store
            .db()
            .tx(|c| {
                super::store::put_local_task_in(c, &next)?;
                super::store::enqueue_in(
                    c,
                    &NewOperation {
                        operation_id: &operation_id,
                        project_id,
                        command_type,
                        aggregate_type: "task",
                        aggregate_id: task_id,
                        payload: &payload,
                        idempotency_key: &operation_id,
                    },
                )
            })
            .map_err(db_err)?;
        self.emit(Some(project_id), "tasks", None);
        let _ = self.flush(false);
        Ok(())
    }

    // ------------------------------------------------------------------ outbox

    /// Sends due operations in order. Serialised (concurrent callers share the running
    /// flush); safe to call often. `force` ignores the retry backoff (the user asked to sync).
    pub fn flush(&self, force: bool) -> Job {
        let mut slot = self.flushing.lock();
        if let Some(job) = slot.as_ref() {
            return job.clone();
        }
        let this = self.me();
        let job = async move {
            this.do_flush(force).await;
            *this.flushing.lock() = None;
        }
        .boxed()
        .shared();
        *slot = Some(job.clone());
        drop(slot);
        let driver = job.clone();
        tasks::spawn(async move { driver.await });
        job
    }

    async fn do_flush(&self, force: bool) {
        if !self.api.is_signed_in() {
            return;
        }
        let due = match self.store.due_operations(if force { i64::MAX } else { self.now() }) {
            Ok(due) => due,
            Err(e) => {
                log::error!("reading the outbox failed: {e}");
                return;
            }
        };
        let mut blocked: HashSet<String> = HashSet::new();
        for op in due {
            if blocked.contains(&op.project_id) {
                continue; // keep causal order per project
            }
            let _ = self.store.mark_operation(&op.operation_id, "sending", MarkPatch::default());
            let outcome = match self.send(&op).await {
                Ok(outcome) => outcome,
                Err(message) => self.retry(&op, &message),
            };
            if outcome != Outcome::Ok {
                blocked.insert(op.project_id.clone());
            }
            if outcome == Outcome::Stop {
                break;
            }
        }
        let _ = self.store.prune_acknowledged();
    }

    async fn send(&self, op: &OutboxRow) -> Result<Outcome, String> {
        let payload: Value = serde_json::from_str(&op.payload_json).unwrap_or_else(|_| json!({}));
        let base = format!("/projects/{}/tasks", enc(&op.project_id));
        let mut headers = vec![("idempotency-key".to_string(), op.idempotency_key.clone())];
        if let Some(expected) = payload.get("expected_version").and_then(Value::as_i64) {
            headers.push(("if-match".into(), format!("\"{expected}\"")));
        }
        let mut body = payload;
        if let Some(map) = body.as_object_mut() {
            map.remove("expected_version");
        }
        let aggregate = op.aggregate_id.clone().unwrap_or_default();
        let res: ApiResponse = match op.command_type.as_str() {
            "task.create" => self.api.request("POST", &base, Some(body), headers).await?,
            "task.update" => self.api.request("PATCH", &format!("{base}/{aggregate}"), Some(body), headers).await?,
            "task.claim" => self.api.request("POST", &format!("{base}/{aggregate}/claim"), None, headers).await?,
            "task.complete" => self.api.request("POST", &format!("{base}/{aggregate}/complete"), None, headers).await?,
            other => {
                let patch = MarkPatch { last_error: Some(format!("unknown command {other}")), ..Default::default() };
                let _ = self.store.mark_operation(&op.operation_id, "dead_letter", patch);
                return Ok(Outcome::Ok);
            }
        };

        if (200..300).contains(&res.status) {
            let sequence = res.meta.get("event_sequence").and_then(Value::as_i64);
            let task = (!res.data.is_null()).then(|| serde_json::from_value::<ServerTask>(res.data.clone()).ok()).flatten();
            self.store.acknowledge(&op.operation_id, task.as_ref(), sequence).map_err(db_err)?;
            self.emit(Some(&op.project_id), "tasks", None);
            let _ = self.sync_project(&op.project_id);
            return Ok(Outcome::Ok);
        }
        if res.status == 401 {
            // Signed out or expired: keep the operation; it is sent after the next sign-in.
            let _ = self.store.mark_operation(&op.operation_id, "pending", MarkPatch::default());
            return Ok(Outcome::Stop);
        }
        if res.status == 409 || res.status == 412 {
            let message = res.error_message("conflict");
            let _ = self.store.mark_operation(&op.operation_id, "conflict", MarkPatch { last_error: Some(message), ..Default::default() });
            self.reconcile_task(op).await;
            self.emit(Some(&op.project_id), "conflict", Some(res.error_message("Someone changed this task first.")));
            return Ok(Outcome::Ok);
        }
        if res.status == 429 || res.status >= 500 {
            return Ok(self.retry(op, &res.error_message(&format!("server error {}", res.status))));
        }
        // 400/403/404: the server will never accept this operation.
        let message = res.error_message(&format!("rejected ({})", res.status));
        let _ = self.store.mark_operation(&op.operation_id, "rejected", MarkPatch { last_error: Some(message), ..Default::default() });
        self.reconcile_task(op).await;
        self.emit(Some(&op.project_id), "conflict", Some(res.error_message("The change was rejected.")));
        Ok(Outcome::Ok)
    }

    fn retry(&self, op: &OutboxRow, message: &str) -> Outcome {
        let attempts = op.attempt_count + 1;
        if attempts >= MAX_ATTEMPTS {
            let patch = MarkPatch { last_error: Some(message.into()), increment_attempt: true, ..Default::default() };
            let _ = self.store.mark_operation(&op.operation_id, "dead_letter", patch);
            let this = self.me();
            let owned = op.clone();
            tasks::spawn(async move { this.reconcile_task(&owned).await });
            self.emit(Some(&op.project_id), "conflict", Some("A change could not be delivered and was set aside.".into()));
            return Outcome::Retry;
        }
        let delay = (5 * 60_000i64).min(2_000i64.saturating_mul(1i64 << (attempts - 1).clamp(0, 20)));
        let patch = MarkPatch { last_error: Some(message.into()), next_attempt_at: Some(self.now() + delay), increment_attempt: true, ..Default::default() };
        let _ = self.store.mark_operation(&op.operation_id, "pending", patch);
        self.emit(Some(&op.project_id), "sync", None);
        Outcome::Retry
    }

    /// After a conflict/rejection: replace optimistic state with the server's truth.
    async fn reconcile_task(&self, op: &OutboxRow) {
        if op.aggregate_type.as_deref() != Some("task") {
            return;
        }
        let Some(task_id) = op.aggregate_id.as_deref() else { return };
        let route = format!("/projects/{}/tasks/{task_id}", enc(&op.project_id));
        // A failure here is fine: the next sync reconciles.
        if let Ok(res) = self.api.request("GET", &route, None, vec![]).await {
            if res.status == 200 {
                if let Ok(task) = serde_json::from_value::<ServerTask>(res.data) {
                    let _ = self.store.apply_server_task(&task);
                }
            } else if res.status == 404 {
                let _ = self.store.drop_local_task(task_id);
            }
        }
        self.emit(Some(&op.project_id), "tasks", None);
    }

    // ------------------------------------------------------------------ lifecycle

    fn ensure_polling(&self) {
        let mut poll = self.poll.lock();
        if poll.is_some() {
            return;
        }
        let me = self.me.clone();
        *poll = Some(tasks::spawn(async move {
            let mut interval = tokio::time::interval(POLL);
            interval.tick().await; // the first tick is immediate
            loop {
                interval.tick().await;
                let Some(this) = me.upgrade() else { return };
                this.tick().await;
            }
        }));
    }

    /// One sync round: send pending changes, then catch up watched projects.
    pub async fn tick(&self) {
        if !self.api.is_signed_in() {
            return;
        }
        self.flush(false).await;
        // Polling is only the fallback for projects without a live stream.
        let live = self.live();
        let ids: Vec<String> = self.watched.lock().iter().filter(|id| !live.as_ref().is_some_and(|l| l.is_live(id))).cloned().collect();
        futures_util::future::join_all(ids.iter().map(|id| self.sync_project(id))).await;
    }

    pub fn dispose(&self) {
        if let Some(poll) = self.poll.lock().take() {
            poll.abort();
        }
    }
}

/// Events from a bootstrap or realtime frame; malformed entries are skipped (the gap check
/// then triggers a re-sync).
pub fn parse_events(value: Option<&Value>) -> Vec<ServerEvent> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|e| serde_json::from_value(e.clone()).ok()).collect())
        .unwrap_or_default()
}

// ------------------------------------------------------------------ project invitations

/// A pending invitation to a shared project (the invitee's view). Server data, cleaned.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub invitation_id: String,
    pub project_id: String,
    pub project_name: String,
    pub role: String,
    pub invited_by_name: String,
    pub created_at: String,
    pub expires_at: String,
}

const INVITATION_ROLES: [&str; 6] = ["member", "developer", "reviewer", "maintainer", "admin", "owner"];

/// Parses `GET /me/invitations`: malformed rows are dropped, the list is capped.
pub fn parse_invitations(data: &Value) -> Vec<Invitation> {
    use crate::domains::team::client::{clean_text, valid_id};
    let Some(items) = data.as_array() else { return Vec::new() };
    items
        .iter()
        .take(100)
        .filter_map(|v| {
            let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default();
            let invitation_id = s("invitation_id");
            let project_id = s("project_id");
            let role = s("role");
            if !valid_id(invitation_id, "inv_") || !valid_id(project_id, "proj_") || !INVITATION_ROLES.contains(&role) {
                return None;
            }
            let inviter = v.get("invited_by").and_then(|b| b.get("name")).and_then(Value::as_str).unwrap_or_default();
            Some(Invitation {
                invitation_id: invitation_id.to_string(),
                project_id: project_id.to_string(),
                project_name: Some(clean_text(s("project_name"), 120, false)).filter(|n| !n.is_empty()).unwrap_or_else(|| "A shared project".into()),
                role: role.to_string(),
                invited_by_name: Some(clean_text(inviter, 80, false)).filter(|n| !n.is_empty()).unwrap_or_else(|| "A teammate".into()),
                created_at: clean_text(s("created_at"), 40, false),
                expires_at: clean_text(s("expires_at"), 40, false),
            })
        })
        .collect()
}

#[cfg(test)]
mod invitation_tests {
    use super::*;

    #[test]
    fn invitations_from_the_server_are_checked_and_cleaned() {
        let list = parse_invitations(&json!([
            { "invitation_id": "inv_01ARZ3NDEKTSV4RRFFQ69G5FAV", "project_id": "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", "project_name": "Demo\u{1b}[2J", "role": "developer",
              "invited_by": { "user_id": "usr_x", "name": "Ayushman" }, "created_at": "2026-12-04T10:00:00.000Z", "expires_at": "2026-12-18T10:00:00.000Z" },
            { "invitation_id": "../../x", "project_id": "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", "role": "developer" },
            { "invitation_id": "inv_01ARZ3NDEKTSV4RRFFQ69G5FAW", "project_id": "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", "role": "superuser" },
            { "invitation_id": "inv_01ARZ3NDEKTSV4RRFFQ69G5FAX", "project_id": "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", "role": "member" }
        ]));
        assert_eq!(list.len(), 2);
        assert!(!list[0].project_name.contains('\u{1b}'));
        assert!(list[0].project_name.starts_with("Demo"));
        assert_eq!(list[0].invited_by_name, "Ayushman");
        assert_eq!(list[1].project_name, "A shared project");
        assert_eq!(list[1].invited_by_name, "A teammate");
        assert!(parse_invitations(&json!({ "not": "a list" })).is_empty());
    }
}
