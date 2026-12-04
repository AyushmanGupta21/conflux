//! `cloud:*` and `collab:*` channels and the `cloud:changed`, `cloud:presence`,
//! `cloud:realtimeStatus`, `collab:remote`, `collab:status` events (port of
//! `ipc/handlers/cloudHandlers.ts`, `cloud/cloudBootstrap.ts` and the wiring in `main/index.ts`).
//!
//! The renderer reads the local projection and issues commands; Rust owns HTTP, tokens, the
//! outbox, retries and the realtime socket. Signing in starts the realtime channel and flushes
//! queued commands; signing out (or expiring) stops it.

pub mod collab;
pub mod realtime;
pub mod store;
pub mod sync;
#[cfg(test)]
mod tests;
pub mod textdiff;

use std::sync::{Arc, OnceLock, Weak};

use async_trait::async_trait;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use self::collab::{Collab, CollabEvent, CollabTransport};
use self::realtime::{Realtime, RealtimeHost};
use self::store::{CloudStore, CloudTaskRow, ServerEvent};
use self::sync::{CloudSync, FailedOperation, LiveChannel, ProjectListing, TaskInput, TaskPatch};
use super::auth::{self, ulid_id, AuthService, AuthState};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::state::Core;

/// The shared-project services (one per app).
pub struct CloudState {
    pub sync: Arc<CloudSync>,
    pub realtime: Arc<Realtime>,
    pub collab: Arc<Collab>,
    listener: ListenerSlot,
}

impl CloudState {
    /// Who reacts to live realtime traffic besides the renderer (team coordination: agents
    /// waiting on blocked work wake on coordination events instead of polling). Set once.
    pub fn set_live_listener(&self, listener: Weak<dyn LiveListener>) {
        let _ = self.listener.set(listener);
    }
}

/// Live realtime traffic, for another domain. Only ever a **wake signal**: event payloads are
/// untrusted, so a listener re-reads the authoritative state from the server.
pub trait LiveListener: Send + Sync {
    /// Events of `project_id` arrived (and were applied to the local projection).
    fn on_live_events(&self, project_id: &str, events: &[ServerEvent]);
    /// Events of `project_id` may have been missed (a gap, a snapshot, access revoked).
    fn on_live_gap(&self, project_id: &str);
    /// The realtime channel's status changed (`live` = (re)connected).
    fn on_live_status(&self, status: &'static str);
}

type ListenerSlot = Arc<OnceLock<Weak<dyn LiveListener>>>;

pub fn state(app: &AppHandle) -> Arc<CloudState> {
    app.state::<Arc<CloudState>>().inner().clone()
}

type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Realtime host: auth for tokens, the sync service for cursors/events, collab for documents.
struct Host {
    auth: Arc<AuthService>,
    sync: Weak<CloudSync>,
    collab: OnceLock<Weak<Collab>>,
    emit: Emit,
    listener: ListenerSlot,
}

impl Host {
    fn collab(&self) -> Option<Arc<Collab>> {
        self.collab.get().and_then(Weak::upgrade)
    }

    fn listener(&self) -> Option<Arc<dyn LiveListener>> {
        self.listener.get().and_then(Weak::upgrade)
    }
}

#[async_trait]
impl RealtimeHost for Host {
    fn api_url(&self) -> String {
        self.auth.api_url()
    }
    fn is_signed_in(&self) -> bool {
        self.auth.is_signed_in()
    }
    async fn access_token(&self) -> Result<String, String> {
        self.auth.access_token().await.map_err(|e| e.message)
    }
    async fn refresh_session(&self) -> bool {
        self.auth.refresh().await
    }
    fn cursor(&self, project_id: &str) -> i64 {
        self.sync.upgrade().map(|s| s.cursor(project_id)).unwrap_or(0)
    }
    fn apply_events(&self, project_id: &str, events: &[ServerEvent]) -> Option<i64> {
        let gap = self.sync.upgrade().and_then(|s| s.apply_live_events(project_id, events));
        // Agents, runs, claims or dependencies changed on some device: the Team view refetches
        // `team:getStatus` (only event types go out; payloads stay in Rust).
        if let Some(payload) = super::team::changed_payload(project_id, events) {
            (self.emit)("team:changed", payload);
        }
        // A teammate wrote in the team chat: the window fetches the new messages (only the
        // project id goes out).
        if let Some(payload) = super::team::chat::chat_changed_payload(project_id, events) {
            (self.emit)("team:chatChanged", payload);
        }
        // Agents waiting on blocked work, and runs' message delivery, wake on these.
        if let Some(listener) = self.listener() {
            listener.on_live_events(project_id, events);
        }
        gap
    }
    fn resync(&self, project_id: &str) {
        if let Some(sync) = self.sync.upgrade() {
            let _ = sync.sync_project(project_id);
        }
        if let Some(listener) = self.listener() {
            listener.on_live_gap(project_id);
        }
    }
    fn revoked(&self, project_id: &str) {
        if let Some(sync) = self.sync.upgrade() {
            sync.drop_project(project_id);
        }
        if let Some(listener) = self.listener() {
            listener.on_live_gap(project_id);
        }
    }
    fn on_status(&self, status: &'static str) {
        if let Some(listener) = self.listener() {
            listener.on_live_status(status);
        }
        // Documents rejoin (state-vector exchange) whenever the socket comes back.
        if let Some(collab) = self.collab() {
            if status == "live" {
                collab.rejoin_all();
            } else {
                collab.disconnected();
            }
        }
        (self.emit)("cloud:realtimeStatus", json!({ "status": status }));
    }
    fn on_presence(&self, project_id: &str, members: Vec<Value>) {
        (self.emit)("cloud:presence", json!({ "projectId": project_id, "members": members }));
    }
    fn on_doc_message(&self, message: Value) {
        if let Some(collab) = self.collab() {
            collab.handle_message(&message);
        }
    }
    fn device_label(&self) -> Option<String> {
        self.auth.device_label()
    }
}

struct Transport(Weak<Realtime>);

impl CollabTransport for Transport {
    fn send(&self, message: Value) -> bool {
        self.0.upgrade().is_some_and(|rt| rt.send_message(&message))
    }
    fn is_live(&self) -> bool {
        self.0.upgrade().is_some_and(|rt| rt.status() == "live")
    }
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let auth = auth::service(app);
    let emitter = app.clone();
    let emit: Emit = Arc::new(move |event, payload| {
        if let Err(e) = emitter.emit_to("main", event, payload) {
            log::warn!("emit {event} failed: {e}");
        }
    });

    let sync = CloudSync::new(CloudStore::new(core.clone()), auth.clone(), Box::new(crate::db::now_ms));
    let listener: ListenerSlot = Arc::default();
    let host = Arc::new(Host { auth: auth.clone(), sync: Arc::downgrade(&sync), collab: OnceLock::new(), emit: emit.clone(), listener: listener.clone() });
    let realtime = Realtime::new(host.clone());
    let live: Arc<dyn LiveChannel> = realtime.clone();
    sync.set_live_channel(Arc::downgrade(&live));
    let collab_emit = emit.clone();
    let collab = Collab::new(
        core,
        auth.clone(),
        Arc::new(Transport(Arc::downgrade(&realtime))),
        Arc::new(move |event| match event {
            CollabEvent::Remote { document_id, update, agent } => {
                let mut payload = json!({ "documentId": document_id, "update": update });
                if let Some(a) = agent {
                    payload["agent"] = json!({ "agentId": a.agent_id, "userId": a.user_id });
                }
                collab_emit("collab:remote", payload)
            }
            CollabEvent::Status { document_id, live, can_edit } => {
                collab_emit("collab:status", json!({ "documentId": document_id, "live": live, "canEdit": can_edit }))
            }
        }),
    );
    let _ = host.collab.set(Arc::downgrade(&collab));

    let change_emit = emit;
    sync.on_change(Arc::new(move |change| change_emit("cloud:changed", serde_json::to_value(change).unwrap_or(Value::Null))));

    // Signing in (again) releases commands queued while signed out and opens the realtime
    // channel; signing out or expiring closes it.
    let (s, rt) = (sync.clone(), realtime.clone());
    auth.on_state_changed(Arc::new(move |state: &AuthState| {
        if state.status == "signed_in" {
            let s = s.clone();
            crate::services::tasks::spawn(async move { s.tick().await });
            rt.start();
        } else {
            rt.stop();
        }
    }));

    app.manage(Arc::new(CloudState { sync, realtime, collab, listener }));
}

pub fn shutdown(app: &AppHandle) {
    if let Some(cloud) = app.try_state::<Arc<CloudState>>() {
        cloud.collab.dispose();
        cloud.realtime.stop();
        cloud.sync.dispose();
    }
}

// ------------------------------------------------------------------ validation

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn trimmed(field: &str, value: &str, min: usize, max: usize) -> IpcResult<String> {
    let v = value.trim().to_string();
    if js_len(&v) < min || js_len(&v) > max {
        return Err(IpcError::invalid(format!("{field} must be {min}-{max} characters.")));
    }
    Ok(v)
}

fn max_len(field: &str, value: &str, max: usize) -> IpcResult<()> {
    if js_len(value) > max {
        return Err(IpcError::invalid(format!("{field} must be at most {max} characters.")));
    }
    Ok(())
}

fn one_of(field: &str, value: &str, allowed: &[&str]) -> IpcResult<()> {
    super::checks::one_of(field, value, allowed)
}

const PRIORITIES: [&str; 4] = ["low", "medium", "high", "urgent"];
const TASK_STATUSES: [&str; 8] = ["backlog", "ready", "in_progress", "blocked", "in_review", "verifying", "done", "cancelled"];

fn project_id(value: &str) -> IpcResult<()> {
    ulid_id("projectId", value, "proj_")
}

fn task_id(value: &str) -> IpcResult<()> {
    ulid_id("taskId", value, "task_")
}

fn document_id(value: &str) -> IpcResult<()> {
    ulid_id("documentId", value, "doc_")
}

/// zod's `.email()` (`^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$`, case-insensitive).
fn email(value: &str) -> IpcResult<()> {
    static RE: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"(?i)^[A-Z0-9_'+\-.]*[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$").expect("valid regex"));
    if value.starts_with('.') || value.contains("..") || !RE.is_match(value) || js_len(value) > 320 {
        return Err(IpcError::invalid("email must be a valid email address."));
    }
    Ok(())
}

/// Present-but-null (`Some(None)`) vs absent (`None`) for `.nullable().optional()` fields.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
    Ok(Some(Option::deserialize(d)?))
}

fn signed_in(ctx: &Ctx) -> IpcResult<()> {
    if !auth::service(&ctx.app).is_signed_in() {
        return Err(IpcError::unauthorized("Sign in to use shared projects."));
    }
    Ok(())
}

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize, Default)]
struct ListRequest {
    refresh: Option<bool>,
}

/// Mirrors `cloudProjectSummarySchema` (mixed casing, as in the contract).
#[derive(Serialize)]
struct Summary {
    project_id: String,
    organization_id: String,
    name: String,
    description: Option<String>,
    status: String,
    your_role: Option<String>,
    #[serde(rename = "pendingOperations")]
    pending_operations: i64,
    #[serde(rename = "syncState")]
    sync_state: Option<String>,
    #[serde(rename = "lastSyncedAt")]
    last_synced_at: Option<i64>,
    #[serde(rename = "lastError")]
    last_error: Option<String>,
    #[serde(rename = "linkedWorkspaceId")]
    linked_workspace_id: Option<String>,
}

fn summary(listing: ProjectListing) -> Summary {
    let p = listing.row.project;
    Summary {
        project_id: p.project_id,
        organization_id: p.organization_id,
        name: p.name,
        description: p.description,
        status: p.status,
        your_role: p.your_role,
        pending_operations: listing.pending_operations,
        sync_state: listing.sync.as_ref().map(|s| s.connection_state.clone()),
        last_synced_at: listing.sync.as_ref().and_then(|s| s.last_successful_sync_at),
        last_error: listing.sync.as_ref().and_then(|s| s.last_error.clone()),
        linked_workspace_id: listing.row.linked_workspace_id,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListResponse {
    signed_in: bool,
    projects: Vec<Summary>,
}

#[derive(Deserialize)]
struct CreateProjectRequest {
    name: String,
    description: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectIdResponse {
    project_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetProjectRequest {
    project_id: String,
    sync: Option<bool>,
    watch: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Detail {
    project: Summary,
    tasks: Vec<CloudTaskRow>,
    failed_operations: Vec<FailedOperation>,
}

#[derive(Serialize)]
struct DetailResponse {
    detail: Option<Detail>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTaskRequest {
    project_id: String,
    title: String,
    description: Option<String>,
    priority: Option<String>,
    status: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskIdResponse {
    task_id: String,
}

#[derive(Deserialize, Default)]
struct PatchRequest {
    title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    description: Option<Option<String>>,
    priority: Option<String>,
    status: Option<String>,
    blocked_reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateTaskRequest {
    project_id: String,
    task_id: String,
    patch: PatchRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskActionRequest {
    project_id: String,
    task_id: String,
    action: String,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

const OK: Done = Done { ok: true };

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOnly {
    project_id: String,
}

#[derive(Serialize)]
struct PresenceResponse {
    status: &'static str,
    members: Vec<Value>,
}

#[derive(Deserialize)]
struct Cursor {
    line: f64,
    column: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePresenceRequest {
    project_id: String,
    status: String,
    #[serde(default, deserialize_with = "present")]
    active_file: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    cursor: Option<Option<Cursor>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkRequest {
    project_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    workspace_id: Option<String>,
}

#[derive(Serialize)]
struct MembersResponse {
    members: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RespondInvitationRequest {
    invitation_id: String,
    accept: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddMemberRequest {
    project_id: String,
    email: String,
    role: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveMemberRequest {
    project_id: String,
    user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollabOpenRequest {
    project_id: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CollabOpenResponse {
    document_id: String,
    created: bool,
    can_edit: bool,
    live: bool,
    state: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetSharingRequest {
    project_id: String,
    enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharingResponse {
    sharing: sync::ProjectSharing,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollabUseDiskRequest {
    document_id: String,
    workspace_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CollabUseDiskResponse {
    /// False when the shared text already was the file on disk.
    replaced: bool,
    edits: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollabUpdateRequest {
    document_id: String,
    update: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollabCloseRequest {
    document_id: String,
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("cloud:listProjects", |ctx: Ctx, req: ListRequest| async move {
        let signed = auth::service(&ctx.app).is_signed_in();
        let cloud = state(&ctx.app);
        if signed && req.refresh == Some(true) {
            let _ = cloud.sync.refresh_projects().await;
        }
        let projects = if signed { cloud.sync.list_projects().map_err(internal)?.into_iter().map(summary).collect() } else { vec![] };
        Ok(ListResponse { signed_in: signed, projects })
    });

    r.add("cloud:createProject", |ctx: Ctx, req: CreateProjectRequest| async move {
        let name = trimmed("name", &req.name, 1, 120)?;
        let description = req.description.as_deref().map(|d| trimmed("description", d, 0, 2000)).transpose()?;
        signed_in(&ctx)?;
        let id = state(&ctx.app).sync.create_project(&name, description.as_deref()).await.map_err(internal)?;
        Ok(ProjectIdResponse { project_id: id })
    });

    r.add("cloud:getProject", |ctx: Ctx, req: GetProjectRequest| async move {
        project_id(&req.project_id)?;
        signed_in(&ctx)?;
        let sync = state(&ctx.app).sync.clone();
        if req.watch == Some(true) {
            sync.watch(&req.project_id);
        }
        if req.sync == Some(true) {
            sync.flush(true).await;
            sync.sync_project(&req.project_id).await;
        }
        let detail = sync.get_project(&req.project_id).map_err(internal)?.map(|d| Detail {
            project: summary(d.listing),
            tasks: d.tasks,
            failed_operations: d.failed_operations,
        });
        Ok(DetailResponse { detail })
    });

    r.add("cloud:createTask", |ctx: Ctx, req: CreateTaskRequest| async move {
        project_id(&req.project_id)?;
        let title = trimmed("title", &req.title, 1, 300)?;
        if let Some(d) = &req.description {
            max_len("description", d, 20_000)?;
        }
        if let Some(p) = &req.priority {
            one_of("priority", p, &PRIORITIES)?;
        }
        if let Some(s) = &req.status {
            one_of("status", s, &["backlog", "ready"])?;
        }
        signed_in(&ctx)?;
        let input = TaskInput { title, description: req.description, priority: req.priority, status: req.status };
        let id = state(&ctx.app).sync.create_task(&req.project_id, &input).map_err(internal)?;
        Ok(TaskIdResponse { task_id: id })
    });

    r.add("cloud:updateTask", |ctx: Ctx, req: UpdateTaskRequest| async move {
        project_id(&req.project_id)?;
        task_id(&req.task_id)?;
        let p = req.patch;
        let patch = TaskPatch {
            title: p.title.as_deref().map(|t| trimmed("title", t, 1, 300)).transpose()?,
            description: match &p.description {
                Some(Some(d)) => {
                    max_len("description", d, 20_000)?;
                    Some(Some(d.clone()))
                }
                other => other.clone(),
            },
            priority: p.priority.clone(),
            status: p.status.clone(),
            blocked_reason: p.blocked_reason.as_deref().map(|b| trimmed("blocked_reason", b, 1, 1000)).transpose()?,
        };
        if let Some(v) = &patch.priority {
            one_of("priority", v, &PRIORITIES)?;
        }
        if let Some(v) = &patch.status {
            one_of("status", v, &TASK_STATUSES)?;
        }
        let empty = patch.title.is_none() && patch.description.is_none() && patch.priority.is_none() && patch.status.is_none() && patch.blocked_reason.is_none();
        if empty {
            return Err(IpcError::invalid("patch must change at least one field."));
        }
        signed_in(&ctx)?;
        state(&ctx.app).sync.update_task(&req.project_id, &req.task_id, &patch).map_err(internal)?;
        Ok(OK)
    });

    r.add("cloud:taskAction", |ctx: Ctx, req: TaskActionRequest| async move {
        project_id(&req.project_id)?;
        task_id(&req.task_id)?;
        one_of("action", &req.action, &["claim", "complete"])?;
        signed_in(&ctx)?;
        let sync = state(&ctx.app).sync.clone();
        if req.action == "claim" {
            sync.claim_task(&req.project_id, &req.task_id).map_err(internal)?;
        } else {
            sync.complete_task(&req.project_id, &req.task_id).map_err(internal)?;
        }
        Ok(OK)
    });

    r.add("cloud:getPresence", |ctx: Ctx, req: ProjectOnly| async move {
        project_id(&req.project_id)?;
        let rt = state(&ctx.app).realtime.clone();
        Ok(PresenceResponse { status: rt.status(), members: rt.presence_for(&req.project_id) })
    });

    // The window asks once it listens: the realtime channel may have gone live before it loaded.
    r.add("cloud:getRealtimeStatus", |ctx: Ctx, _: NoArgs| async move {
        Ok(json!({ "status": state(&ctx.app).realtime.status() }))
    });

    r.add("cloud:updatePresence", |ctx: Ctx, req: UpdatePresenceRequest| async move {
        project_id(&req.project_id)?;
        one_of("status", &req.status, &["active", "idle", "away"])?;
        if let Some(Some(file)) = &req.active_file {
            max_len("activeFile", file, 500)?;
        }
        let cursor = match req.cursor {
            Some(Some(c)) => {
                let line = super::checks::int_in("cursor.line", c.line, Some(0.0), None)?;
                let column = super::checks::int_in("cursor.column", c.column, Some(0.0), None)?;
                Some(Some(json!({ "line": line, "column": column })))
            }
            Some(None) => Some(None),
            None => None,
        };
        signed_in(&ctx)?;
        state(&ctx.app).realtime.update_presence(&req.project_id, &req.status, req.active_file, cursor);
        Ok(OK)
    });

    r.add("cloud:linkWorkspace", |ctx: Ctx, req: LinkRequest| async move {
        project_id(&req.project_id)?;
        if let Some(ws) = &req.workspace_id {
            if ws.is_empty() || js_len(ws) > 200 {
                return Err(IpcError::invalid("workspaceId must be 1-200 characters."));
            }
        }
        signed_in(&ctx)?;
        state(&ctx.app).sync.link_workspace(&req.project_id, req.workspace_id.as_deref()).map_err(internal)?;
        Ok(OK)
    });

    // Slice 7: whether agents' changes travel between the project's devices (owners/admins change it).
    r.add("cloud:getSharing", |ctx: Ctx, req: ProjectOnly| async move {
        project_id(&req.project_id)?;
        signed_in(&ctx)?;
        let sharing = state(&ctx.app).sync.sharing(&req.project_id).await.map_err(internal)?;
        Ok(SharingResponse { sharing })
    });

    r.add("cloud:setSharing", |ctx: Ctx, req: SetSharingRequest| async move {
        project_id(&req.project_id)?;
        signed_in(&ctx)?;
        let sync = state(&ctx.app).sync.clone();
        let current = sync.sharing(&req.project_id).await.map_err(internal)?;
        if !current.can_change {
            return Err(IpcError::unauthorized("Only the project's owners and admins can change this."));
        }
        let sharing = sync.set_sharing(&req.project_id, req.enabled).await.map_err(internal)?;
        crate::domains::security::audit_app_event(
            &ctx.core,
            "cloud",
            "project.shareAgentChanges.set",
            "success",
            Some((&req.project_id, "project")),
            json!({ "enabled": req.enabled }),
        );
        Ok(SharingResponse { sharing })
    });

    r.add("cloud:listMembers", |ctx: Ctx, req: ProjectOnly| async move {
        project_id(&req.project_id)?;
        signed_in(&ctx)?;
        let members = state(&ctx.app).sync.list_members(&req.project_id).await.map_err(internal)?;
        Ok(MembersResponse { members })
    });

    r.add("cloud:addMember", |ctx: Ctx, req: AddMemberRequest| async move {
        project_id(&req.project_id)?;
        email(&req.email)?;
        one_of("role", &req.role, &crate::ipc::policy::ROLES)?;
        signed_in(&ctx)?;
        let members = state(&ctx.app).sync.add_member(&req.project_id, &req.email, &req.role).await.map_err(internal)?;
        Ok(MembersResponse { members })
    });

    // The invitee's side: pending invitations, and accepting (joining) or declining one.
    r.add("cloud:listInvitations", |ctx: Ctx, _: NoArgs| async move {
        signed_in(&ctx)?;
        let invitations = state(&ctx.app).sync.my_invitations().await.map_err(internal)?;
        Ok(json!({ "invitations": invitations }))
    });

    r.add("cloud:respondInvitation", |ctx: Ctx, req: RespondInvitationRequest| async move {
        ulid_id("invitationId", &req.invitation_id, "inv_")?;
        signed_in(&ctx)?;
        let project_id = state(&ctx.app).sync.respond_invitation(&req.invitation_id, req.accept).await.map_err(internal)?;
        crate::domains::security::audit_app_event(
            &ctx.core,
            "cloud",
            if req.accept { "project.invitation.accepted" } else { "project.invitation.declined" },
            "success",
            project_id.as_deref().map(|id| (id, "project")),
            json!({ "invitationId": req.invitation_id }),
        );
        Ok(json!({ "projectId": project_id }))
    });

    r.add("cloud:removeMember", |ctx: Ctx, req: RemoveMemberRequest| async move {
        project_id(&req.project_id)?;
        ulid_id("userId", &req.user_id, "usr_")?;
        signed_in(&ctx)?;
        let members = state(&ctx.app).sync.remove_member(&req.project_id, &req.user_id).await.map_err(internal)?;
        Ok(MembersResponse { members })
    });

    r.add("collab:open", |ctx: Ctx, req: CollabOpenRequest| async move {
        project_id(&req.project_id)?;
        if req.path.is_empty() || js_len(&req.path) > 500 {
            return Err(IpcError::invalid("path must be 1-500 characters."));
        }
        signed_in(&ctx)?;
        let opened = state(&ctx.app).collab.open(&req.project_id, &req.path).await.map_err(internal)?;
        Ok(CollabOpenResponse { document_id: opened.document_id, created: opened.created, can_edit: opened.can_edit, live: opened.live, state: opened.state })
    });

    r.add("collab:update", |ctx: Ctx, req: CollabUpdateRequest| async move {
        document_id(&req.document_id)?;
        max_len("update", &req.update, 1_500_000)?;
        state(&ctx.app).collab.apply_local(&req.document_id, &req.update).map_err(internal)?;
        Ok(OK)
    });

    // "Use the file on disk for everyone": the person replaces a shared document's text with
    // the file in their linked folder (read here, inside the folder only), so every
    // collaborator converges on it. Sensitive files and text with secrets are never shared.
    r.add("collab:useDiskVersion", |ctx: Ctx, req: CollabUseDiskRequest| async move {
        document_id(&req.document_id)?;
        signed_in(&ctx)?;
        let collab = state(&ctx.app).collab.clone();
        let (project, path) = collab.document_file(&req.document_id).ok_or_else(|| IpcError::not_found("This shared document is not open."))?;
        let ws = crate::domains::workspace::require_active(&ctx, &req.workspace_id)?;
        match state(&ctx.app).sync.linked_project_for(&ws.workspace_id) {
            Ok(Some(p)) if p == project => {}
            _ => return Err(IpcError::invalid("This folder is not linked to that shared project.")),
        }
        let Some(rel) = crate::domains::team::changeset::safe_path(&path) else {
            return Err(IpcError::invalid("This file's path cannot be used."));
        };
        if crate::domains::context::authorizer::is_sensitive_file(&rel) {
            return Err(IpcError::invalid("This file looks sensitive (a credential or key file), so its content is not shared."));
        }
        let root = ws.root();
        let text = match tokio::task::spawn_blocking(move || crate::domains::team::changeset::read_local(&root, &rel)).await.map_err(|e| IpcError::internal(e.to_string()))? {
            crate::domains::team::changeset::Local::Text(text) => text,
            crate::domains::team::changeset::Local::Absent => return Err(IpcError::not_found("The file is not on disk.")),
            crate::domains::team::changeset::Local::Unreadable(_) => return Err(IpcError::invalid("The file on disk cannot be shared as text (binary, too large or unreadable).")),
        };
        if crate::services::redact::has_secrets(&text) {
            return Err(IpcError::invalid("The file on disk contains what looks like a secret, so it is not shared."));
        }
        let outcome = collab.replace_text(&req.document_id, &text).map_err(IpcError::invalid)?;
        crate::domains::security::audit_app_event(
            &ctx.core,
            "collab",
            "collab.useDiskVersion",
            "success",
            Some((&path, "file")),
            json!({ "project_id": project, "document_id": req.document_id, "edits": outcome.edits }),
        );
        Ok(CollabUseDiskResponse { replaced: outcome.edits > 0, edits: outcome.edits })
    });

    r.add("collab:close", |ctx: Ctx, req: CollabCloseRequest| async move {
        document_id(&req.document_id)?;
        state(&ctx.app).collab.close(&req.document_id);
        Ok(OK)
    });
}
