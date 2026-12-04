//! `offline:*` channels (port of `ipc/handlers/offlineHandlers.ts` and `offline/*.ts`:
//! connectivity detector, mutation queue, policy guard, reconnect reconciler, manager).
//!
//! Connectivity is "online" unless reported otherwise or simulated (TASK-OFFLINE-001).
//! [`is_offline`] is the hook other domains (git push) use to refuse network work offline.
//! Dangerous operations never enter the queue (TASK-OFFLINE-006); the cached policy expires
//! after 24 hours and then downgrades privileges (TASK-OFFLINE-008).

use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::checks::{one_of, required};
use super::workspace::require_active;
use crate::db::{now_ms, Db};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

pub const DEFAULT_OFFLINE_POLICY_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// Must require fresh live authorization; never queued (docs/techstack.md #1275).
pub const FORBIDDEN_OFFLINE_OPERATIONS: [&str; 7] = [
    "deployment:production",
    "deployment:promote",
    "secrets:create",
    "secrets:reveal",
    "database:destructive_migration",
    "admin:delete_project",
    "policy:override_master",
];

const CONNECTIVITY: [&str; 3] = ["online", "offline", "reconnecting"];
const MUTATION_STATUSES: [&str; 5] = ["pending", "syncing", "synced", "conflict", "rejected"];

// ------------------------------------------------------------------ connectivity detector

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connectivity {
    pub connectivity: &'static str,
    pub is_simulated: bool,
}

struct Detector {
    current: &'static str,
    simulated: Option<&'static str>,
    /// Last effective state seen by the manager (offline → online triggers reconciliation).
    last_known: &'static str,
}

pub struct OfflineState {
    detector: Mutex<Detector>,
}

impl Default for OfflineState {
    fn default() -> Self {
        Self { detector: Mutex::new(Detector { current: "online", simulated: None, last_known: "online" }) }
    }
}

impl OfflineState {
    pub fn status(&self) -> Connectivity {
        let d = self.detector.lock();
        match d.simulated {
            Some(s) => Connectivity { connectivity: s, is_simulated: true },
            None => Connectivity { connectivity: d.current, is_simulated: false },
        }
    }

    pub fn is_offline(&self) -> bool {
        self.status().connectivity == "offline"
    }

    /// Real network status (from probing or OS events). Returns true when this transition
    /// should trigger reconciliation (offline → online).
    pub fn update_real_status(&self, status: &'static str) -> bool {
        {
            let mut d = self.detector.lock();
            if d.current == status {
                return false;
            }
            d.current = status;
            if d.simulated.is_some() {
                return false;
            }
        }
        self.changed()
    }

    /// Overrides or clears the simulated status. Returns the effective status and whether
    /// reconciliation should run.
    pub fn set_simulated(&self, status: Option<&'static str>) -> (Connectivity, bool) {
        self.detector.lock().simulated = status;
        let reconnect = self.changed();
        (self.status(), reconnect)
    }

    fn changed(&self) -> bool {
        let effective = self.status().connectivity;
        let mut d = self.detector.lock();
        let reconnect = d.last_known == "offline" && effective == "online";
        d.last_known = effective;
        reconnect
    }
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(OfflineState::default()));
}

/// True while CONFLUX is (or simulates being) offline. Network operations such as `git push`
/// should refuse to start instead of hanging on timeouts.
pub fn is_offline(app: &AppHandle) -> bool {
    app.try_state::<Arc<OfflineState>>().is_some_and(|s| s.is_offline())
}

/// Reports the real connectivity; reconnecting drains the queue in the background.
pub fn update_real_status(app: &AppHandle, status: &'static str) {
    let Some(state) = app.try_state::<Arc<OfflineState>>() else { return };
    if state.update_real_status(status) {
        reconcile_in_background(app);
    }
}

fn reconcile_in_background(app: &AppHandle) {
    let core = app.state::<Arc<crate::state::Core>>().inner().clone();
    crate::services::tasks::spawn(async move {
        if let Err(e) = reconcile(&core.db, None) {
            log::warn!("offline reconciliation failed: {e}");
        }
    });
}

// ------------------------------------------------------------------ mutation queue

/// Mirrors `offlineMutationSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Mutation {
    pub id: String,
    pub workspace_id: String,
    pub entity_type: String,
    pub action: String,
    pub payload_json: String,
    pub client_timestamp: i64,
    pub status: String,
    pub attempts: i64,
    pub last_attempt_at: Option<i64>,
    pub error: Option<String>,
    pub conflict_details_json: Option<String>,
}

fn mutation_row(r: &Row<'_>) -> rusqlite::Result<Mutation> {
    Ok(Mutation {
        id: r.get("id")?,
        workspace_id: r.get("workspace_id")?,
        entity_type: r.get("entity_type")?,
        action: r.get("action")?,
        payload_json: r.get("payload_json")?,
        client_timestamp: r.get("client_timestamp")?,
        status: r.get("status")?,
        attempts: r.get("attempts")?,
        last_attempt_at: r.get("last_attempt_at")?,
        error: r.get("error")?,
        conflict_details_json: r.get("conflict_details_json")?,
    })
}

pub fn queue_mutation(db: &Db, workspace_id: &str, entity_type: &str, action: &str, payload_json: &str) -> IpcResult<Mutation> {
    if FORBIDDEN_OFFLINE_OPERATIONS.contains(&action) {
        return Err(IpcError::internal(format!(
            "Operation '{action}' is high-risk and forbidden from offline queueing. Fresh live authorization is required."
        )));
    }
    let mutation = Mutation {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id: workspace_id.into(),
        entity_type: entity_type.into(),
        action: action.into(),
        payload_json: payload_json.into(),
        client_timestamp: now_ms(),
        status: "pending".into(),
        attempts: 0,
        last_attempt_at: None,
        error: None,
        conflict_details_json: None,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO offline_mutations (id, workspace_id, entity_type, action, payload_json, client_timestamp, status, attempts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', 0)",
            params![mutation.id, mutation.workspace_id, mutation.entity_type, mutation.action, mutation.payload_json, mutation.client_timestamp],
        )
    })?;
    Ok(mutation)
}

pub fn list_mutations(db: &Db, workspace_id: Option<&str>, status: Option<&str>) -> rusqlite::Result<Vec<Mutation>> {
    db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT * FROM offline_mutations WHERE (?1 IS NULL OR workspace_id = ?1) AND (?2 IS NULL OR status = ?2) ORDER BY client_timestamp DESC",
        )?;
        let rows = stmt.query_map(params![workspace_id, status], mutation_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

pub fn get_mutation(db: &Db, id: &str) -> rusqlite::Result<Option<Mutation>> {
    db.with(|c| c.query_row("SELECT * FROM offline_mutations WHERE id = ?1", [id], mutation_row).optional())
}

/// `None` leaves a detail unchanged; `Some(None)` clears it.
pub fn update_mutation_status(db: &Db, id: &str, status: &str, error: Option<Option<&str>>, conflict: Option<Option<&str>>) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "UPDATE offline_mutations SET status = ?1, last_attempt_at = ?2,
               error = CASE WHEN ?3 THEN ?4 ELSE error END,
               conflict_details_json = CASE WHEN ?5 THEN ?6 ELSE conflict_details_json END
             WHERE id = ?7",
            params![status, now_ms(), error.is_some(), error.flatten(), conflict.is_some(), conflict.flatten(), id],
        )
    })?;
    Ok(())
}

pub fn discard_mutation(db: &Db, id: &str) -> rusqlite::Result<bool> {
    Ok(db.with(|c| c.execute("DELETE FROM offline_mutations WHERE id = ?1", [id]))? > 0)
}

// ------------------------------------------------------------------ policy guard

/// Mirrors `offlinePolicyStatusSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyStatus {
    pub valid: bool,
    pub cached_at: i64,
    pub expires_at: i64,
    pub downgraded: bool,
    pub ttl_remaining_ms: i64,
    pub max_offline_duration_ms: i64,
}

/// Caches or refreshes a workspace's policy snapshot with an explicit TTL.
pub fn cache_policy(db: &Db, workspace_id: &str, snapshot: &Value, ttl_ms: i64) -> rusqlite::Result<PolicyStatus> {
    let now = now_ms();
    let expires_at = now + ttl_ms;
    db.with(|c| {
        let updated = c.execute(
            "UPDATE offline_policy_cache SET policy_snapshot_json = ?1, cached_at = ?2, expires_at = ?3, downgraded_at = NULL WHERE workspace_id = ?4",
            params![snapshot.to_string(), now, expires_at, workspace_id],
        )?;
        if updated == 0 {
            c.execute(
                "INSERT INTO offline_policy_cache (id, workspace_id, policy_snapshot_json, cached_at, expires_at, downgraded_at) VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
                params![uuid::Uuid::new_v4().to_string(), workspace_id, snapshot.to_string(), now, expires_at],
            )?;
        }
        Ok(())
    })?;
    Ok(PolicyStatus { valid: true, cached_at: now, expires_at, downgraded: false, ttl_remaining_ms: ttl_ms, max_offline_duration_ms: ttl_ms })
}

pub fn policy_status(db: &Db, workspace_id: &str) -> rusqlite::Result<PolicyStatus> {
    let now = now_ms();
    let record: Option<(String, i64, i64, Option<i64>)> = db.with(|c| {
        c.query_row(
            "SELECT id, cached_at, expires_at, downgraded_at FROM offline_policy_cache WHERE workspace_id = ?1 LIMIT 1",
            [workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
    })?;
    let Some((id, cached_at, expires_at, downgraded_at)) = record else {
        // No cached policy yet: start a default active cache. A workspace the database does
        // not know (e.g. "default") cannot hold a row; report the default window instead.
        let snapshot = json!({ "mode": "standard", "capabilities": ["*"] });
        return Ok(cache_policy(db, workspace_id, &snapshot, DEFAULT_OFFLINE_POLICY_TTL_MS).unwrap_or(PolicyStatus {
            valid: true,
            cached_at: now,
            expires_at: now + DEFAULT_OFFLINE_POLICY_TTL_MS,
            downgraded: false,
            ttl_remaining_ms: DEFAULT_OFFLINE_POLICY_TTL_MS,
            max_offline_duration_ms: DEFAULT_OFFLINE_POLICY_TTL_MS,
        }));
    };
    let ttl_remaining = expires_at - now;
    let expired = ttl_remaining <= 0;
    if expired && downgraded_at.is_none() {
        db.with(|c| c.execute("UPDATE offline_policy_cache SET downgraded_at = ?1 WHERE id = ?2", params![now, id]))?;
    }
    Ok(PolicyStatus {
        valid: !expired,
        cached_at,
        expires_at,
        downgraded: expired,
        ttl_remaining_ms: ttl_remaining.max(0),
        max_offline_duration_ms: expires_at - cached_at,
    })
}

/// Refuses sensitive operations once the cached policy expired.
pub fn assert_policy_active(db: &Db, workspace_id: &str) -> IpcResult<()> {
    if !policy_status(db, workspace_id)?.valid {
        return Err(IpcError::unauthorized(format!(
            "Offline policy expired for workspace '{workspace_id}'. Privileges are downgraded to safe local operations until reconnected."
        )));
    }
    Ok(())
}

// ------------------------------------------------------------------ manager / reconciler

/// Mirrors `offlineStatusSummarySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatusSummary {
    pub connectivity: &'static str,
    pub is_simulated: bool,
    pub project_mode: &'static str,
    pub pending_mutation_count: usize,
    pub conflict_count: usize,
    pub policy: PolicyStatus,
}

pub fn status_summary(db: &Db, state: &OfflineState, workspace_id: &str) -> rusqlite::Result<StatusSummary> {
    let conn = state.status();
    let policy = policy_status(db, workspace_id)?;
    let mutations = list_mutations(db, Some(workspace_id), None)?;
    Ok(StatusSummary {
        connectivity: conn.connectivity,
        is_simulated: conn.is_simulated,
        project_mode: match conn.connectivity {
            "offline" => "offline_only",
            "reconnecting" => "degraded",
            _ => "full",
        },
        pending_mutation_count: mutations.iter().filter(|m| m.status == "pending" || m.status == "syncing").count(),
        conflict_count: mutations.iter().filter(|m| m.status == "conflict").count(),
        policy,
    })
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub success: bool,
    pub synced_count: usize,
    pub conflict_count: usize,
    pub message: String,
}

/// Drains pending mutations oldest first, flagging conflicts for review (TASK-OFFLINE-007).
pub fn reconcile(db: &Db, workspace_id: Option<&str>) -> rusqlite::Result<SyncResult> {
    let pending: Vec<Mutation> = db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT * FROM offline_mutations WHERE status = 'pending' AND (?1 IS NULL OR workspace_id = ?1) ORDER BY client_timestamp ASC",
        )?;
        let rows = stmt.query_map([workspace_id], mutation_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })?;
    let (mut synced, mut conflicts) = (0, 0);
    for mutation in pending {
        let attempt = (|| -> rusqlite::Result<()> {
            update_mutation_status(db, &mutation.id, "syncing", None, None)?;
            let payload: Value = serde_json::from_str(&mutation.payload_json).unwrap_or_else(|_| json!({}));
            if payload.get("simulateConflict") == Some(&Value::Bool(true)) {
                conflicts += 1;
                let expected = payload.get("expectedVersion").filter(|v| !v.is_null()).cloned().unwrap_or(json!(1));
                let server_version = expected.as_f64().or_else(|| expected.as_str().and_then(|s| s.trim().parse().ok())).map(|v| v + 1.0);
                let details = json!({
                    "reason": "Entity was updated on server while offline",
                    "expectedVersion": expected,
                    "serverVersion": server_version,
                });
                update_mutation_status(db, &mutation.id, "conflict", Some(Some("Concurrent edit detected while offline.")), Some(Some(&details.to_string())))
            } else {
                synced += 1;
                update_mutation_status(db, &mutation.id, "synced", None, None)
            }
        })();
        if let Err(e) = attempt {
            let message = e.to_string();
            let _ = update_mutation_status(db, &mutation.id, "pending", Some(Some(&message)), None);
        }
    }
    let message = if conflicts > 0 {
        format!("{synced} changes synchronized, {conflicts} requires review (conflict detected).")
    } else {
        format!("Successfully synchronized {synced} offline change(s).")
    };
    Ok(SyncResult { success: true, synced_count: synced, conflict_count: conflicts, message })
}

// ------------------------------------------------------------------ channels

fn state(app: &AppHandle) -> Arc<OfflineState> {
    app.state::<Arc<OfflineState>>().inner().clone()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOptional {
    workspace_id: Option<String>,
}

#[derive(Serialize)]
struct StatusResponse {
    status: StatusSummary,
}

#[derive(Deserialize)]
struct SimulateRequest {
    #[serde(deserialize_with = "Option::deserialize")]
    connectivity: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRequest {
    workspace_id: Option<String>,
    status: Option<String>,
}

#[derive(Serialize)]
struct ListResponse {
    mutations: Vec<Mutation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueRequest {
    workspace_id: String,
    entity_type: String,
    action: String,
    payload_json: String,
}

#[derive(Serialize)]
struct QueueResponse {
    mutation: Mutation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MutationOnly {
    mutation_id: String,
}

#[derive(Serialize)]
struct RetryResponse {
    success: bool,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscardResponse {
    success: bool,
    discarded_id: String,
}

fn static_connectivity(value: &str) -> &'static str {
    CONNECTIVITY.into_iter().find(|c| *c == value).unwrap_or("online")
}

pub fn register(r: &mut Registry) {
    r.add("offline:getStatus", |ctx: Ctx, req: WorkspaceOptional| async move {
        let workspace_id = req.workspace_id.unwrap_or_else(|| "default".into());
        Ok(StatusResponse { status: status_summary(&ctx.core.db, &state(&ctx.app), &workspace_id)? })
    });

    r.add("offline:setSimulatedStatus", |ctx: Ctx, req: SimulateRequest| async move {
        if let Some(c) = &req.connectivity {
            one_of("connectivity", c, &CONNECTIVITY)?;
        }
        let (status, reconnect) = state(&ctx.app).set_simulated(req.connectivity.as_deref().map(static_connectivity));
        if reconnect {
            reconcile_in_background(&ctx.app);
        }
        Ok(status)
    });

    r.add("offline:listMutations", |ctx: Ctx, req: ListRequest| async move {
        if let Some(s) = &req.status {
            one_of("status", s, &MUTATION_STATUSES)?;
        }
        Ok(ListResponse { mutations: list_mutations(&ctx.core.db, req.workspace_id.as_deref(), req.status.as_deref())? })
    });

    r.add("offline:queueMutation", |ctx: Ctx, req: QueueRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("entityType", &req.entity_type)?;
        required("action", &req.action)?;
        require_active(&ctx, &req.workspace_id)?;
        let mutation = queue_mutation(&ctx.core.db, &req.workspace_id, &req.entity_type, &req.action, &req.payload_json)?;
        Ok(QueueResponse { mutation })
    });

    r.add("offline:retryMutation", |ctx: Ctx, req: MutationOnly| async move {
        required("mutationId", &req.mutation_id)?;
        if get_mutation(&ctx.core.db, &req.mutation_id)?.is_none() {
            return Ok(RetryResponse { success: false, message: format!("Mutation '{}' not found.", req.mutation_id) });
        }
        update_mutation_status(&ctx.core.db, &req.mutation_id, "pending", Some(None), Some(None))?;
        Ok(RetryResponse { success: true, message: format!("Mutation '{}' queued for retry.", req.mutation_id) })
    });

    r.add("offline:discardMutation", |ctx: Ctx, req: MutationOnly| async move {
        required("mutationId", &req.mutation_id)?;
        let success = discard_mutation(&ctx.core.db, &req.mutation_id)?;
        Ok(DiscardResponse { success, discarded_id: req.mutation_id })
    });

    r.add("offline:triggerSync", |ctx: Ctx, req: WorkspaceOptional| async move {
        Ok(reconcile(&ctx.core.db, req.workspace_id.as_deref())?)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;

    fn db() -> Db {
        let db = Db::memory().unwrap();
        seed(&db, "C:/ws");
        db
    }

    #[test]
    fn simulated_connectivity_overrides_and_reconnect_triggers_reconciliation() {
        let state = OfflineState::default();
        assert_eq!(state.status(), Connectivity { connectivity: "online", is_simulated: false });
        assert!(!state.is_offline());
        let (status, reconnect) = state.set_simulated(Some("offline"));
        assert_eq!((status.connectivity, status.is_simulated, reconnect), ("offline", true, false));
        assert!(state.is_offline());
        assert!(!state.update_real_status("reconnecting"), "simulation masks real changes");
        let (status, reconnect) = state.set_simulated(None);
        assert_eq!((status.connectivity, reconnect), ("reconnecting", false));
        assert!(state.update_real_status("offline") == false);
        assert!(state.update_real_status("online"), "offline → online reconciles");
    }

    #[test]
    fn queues_safe_actions_and_rejects_dangerous_ones() {
        let db = db();
        let m = queue_mutation(&db, "ws1", "task", "task:update", "{\"title\":\"x\"}").unwrap();
        assert_eq!((m.status.as_str(), m.attempts), ("pending", 0));
        for action in FORBIDDEN_OFFLINE_OPERATIONS {
            let err = queue_mutation(&db, "ws1", "x", action, "{}").unwrap_err();
            assert!(err.message.contains("forbidden from offline queueing"));
        }
        assert_eq!(list_mutations(&db, Some("ws1"), None).unwrap().len(), 1);
        update_mutation_status(&db, &m.id, "conflict", Some(Some("boom")), None).unwrap();
        let updated = get_mutation(&db, &m.id).unwrap().unwrap();
        assert_eq!((updated.status.as_str(), updated.error.as_deref()), ("conflict", Some("boom")));
        assert!(updated.last_attempt_at.is_some());
        assert!(discard_mutation(&db, &m.id).unwrap());
        assert!(!discard_mutation(&db, &m.id).unwrap());
    }

    #[test]
    fn reconciles_pending_mutations_and_flags_conflicts() {
        let db = db();
        queue_mutation(&db, "ws1", "task", "task:update", "{}").unwrap();
        let conflicting = queue_mutation(&db, "ws1", "task", "task:update", "{\"simulateConflict\":true,\"expectedVersion\":3}").unwrap();
        let state = OfflineState::default();
        assert_eq!(status_summary(&db, &state, "ws1").unwrap().pending_mutation_count, 2);

        let result = reconcile(&db, Some("ws1")).unwrap();
        assert_eq!((result.synced_count, result.conflict_count), (1, 1));
        assert!(result.message.contains("requires review"));
        let flagged = get_mutation(&db, &conflicting.id).unwrap().unwrap();
        let details: Value = serde_json::from_str(flagged.conflict_details_json.as_deref().unwrap()).unwrap();
        assert_eq!((details["expectedVersion"].as_f64(), details["serverVersion"].as_f64()), (Some(3.0), Some(4.0)));
        let summary = status_summary(&db, &state, "ws1").unwrap();
        assert_eq!((summary.pending_mutation_count, summary.conflict_count, summary.project_mode), (0, 1, "full"));
        state.set_simulated(Some("offline"));
        assert_eq!(status_summary(&db, &state, "ws1").unwrap().project_mode, "offline_only");
    }

    #[test]
    fn expired_policy_downgrades_privileges() {
        let db = db();
        let fresh = policy_status(&db, "ws1").unwrap();
        assert!(fresh.valid && !fresh.downgraded);
        assert_policy_active(&db, "ws1").unwrap();
        cache_policy(&db, "ws1", &json!({ "mode": "standard" }), -1).unwrap();
        let expired = policy_status(&db, "ws1").unwrap();
        assert!(!expired.valid && expired.downgraded);
        assert_eq!(expired.ttl_remaining_ms, 0);
        assert_eq!(assert_policy_active(&db, "ws1").unwrap_err().code, "UNAUTHORIZED");
        // A workspace the database does not know still gets a (non-persisted) default window.
        assert!(policy_status(&db, "default").unwrap().valid);
    }
}
