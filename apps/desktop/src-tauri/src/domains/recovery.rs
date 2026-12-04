//! `recovery:*` channels (port of `ipc/handlers/recoveryHandlers.ts` and `recovery/**`):
//! checkpoints, interrupted-run resumption, tracked/orphaned processes, the mid-flight
//! policy invalidation guard and the transient-failure retry policy.
//!
//! Startup recovery ([`recover_on_startup`], the TS `agentRuntime.recoverOnStartup`) marks runs
//! a previous session left live as failed (`PROCESS_TERMINATED`) and reaps orphaned processes.
//!
//! As in the TS, `resumeFromCheckpoint` / `resumeInterruptedRun` only reopen the run record
//! (status `running`); they do not restart an agent loop.
//!
//! Errors keep the TS `INTERNAL_ERROR`; request refinements are `INVALID_PAYLOAD`.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::agent::repo::{self as agent_repo, Agent};
use super::agent::tools::ToolRegistry;
use super::checks::{int_in, one_of, opt_one_of, required};
use super::policy::evaluator::PolicyStore;
use super::resource::{self, ResourceState};
use crate::db::{now_ms, Db};
use crate::error::IpcError;
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

pub const CHECKPOINT_TYPES: [&str; 7] = ["step_start", "tool_pre_exec", "tool_post_exec", "file_pre_modify", "verification", "policy_invalidated", "manual"];
pub const PROCESS_STATUSES: [&str; 3] = ["tracked", "reaped", "orphaned"];

// ------------------------------------------------------------------ checkpoints (TASK-RECOVERY-AGENT-001)

/// Mirrors `agentCheckpointSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub id: String,
    pub run_id: String,
    pub agent_id: String,
    pub workspace_id: String,
    pub step_index: i64,
    pub checkpoint_type: String,
    pub state_snapshot: String,
    pub created_at: i64,
}

fn row_to_checkpoint(r: &Row<'_>) -> rusqlite::Result<Checkpoint> {
    Ok(Checkpoint {
        id: r.get("id")?,
        run_id: r.get("run_id")?,
        agent_id: r.get("agent_id")?,
        workspace_id: r.get("workspace_id")?,
        step_index: r.get("step_index")?,
        checkpoint_type: r.get("checkpoint_type")?,
        state_snapshot: r.get("state_snapshot")?,
        created_at: r.get("created_at")?,
    })
}

pub struct NewCheckpoint<'a> {
    pub run_id: &'a str,
    pub agent_id: &'a str,
    pub workspace_id: &'a str,
    pub step_index: i64,
    pub checkpoint_type: &'a str,
    pub snapshot: &'a Value,
}

pub fn create_checkpoint(db: &Db, input: NewCheckpoint<'_>) -> rusqlite::Result<Checkpoint> {
    let cp = Checkpoint {
        id: uuid::Uuid::new_v4().to_string(),
        run_id: input.run_id.into(),
        agent_id: input.agent_id.into(),
        workspace_id: input.workspace_id.into(),
        step_index: input.step_index,
        checkpoint_type: input.checkpoint_type.into(),
        state_snapshot: input.snapshot.to_string(),
        created_at: now_ms(),
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_checkpoints (id, run_id, agent_id, workspace_id, step_index, checkpoint_type, state_snapshot, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![cp.id, cp.run_id, cp.agent_id, cp.workspace_id, cp.step_index, cp.checkpoint_type, cp.state_snapshot, cp.created_at],
        )
    })?;
    Ok(cp)
}

pub fn get_checkpoint(db: &Db, id: &str) -> rusqlite::Result<Option<Checkpoint>> {
    db.with(|c| c.query_row("SELECT * FROM agent_checkpoints WHERE id = ?1", [id], row_to_checkpoint).optional())
}

pub fn latest_checkpoint(db: &Db, run_id: &str) -> rusqlite::Result<Option<Checkpoint>> {
    db.with(|c| {
        c.query_row(
            "SELECT * FROM agent_checkpoints WHERE run_id = ?1 ORDER BY step_index DESC, created_at DESC, rowid DESC LIMIT 1",
            [run_id],
            row_to_checkpoint,
        )
        .optional()
    })
}

pub fn list_checkpoints(db: &Db, run_id: &str, limit: i64) -> rusqlite::Result<Vec<Checkpoint>> {
    db.with(|c| {
        c.prepare("SELECT * FROM agent_checkpoints WHERE run_id = ?1 ORDER BY step_index DESC, created_at DESC, rowid DESC LIMIT ?2")?
            .query_map(params![run_id, limit], row_to_checkpoint)?
            .collect()
    })
}

fn reopen_run(db: &Db, run_id: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE agent_runs SET status = 'running', ended_at = NULL, failure_code = NULL, failure_message = NULL WHERE run_id = ?1", [run_id]))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeFromCheckpoint {
    pub success: bool,
    pub resumed_run_id: String,
    pub resumed_step_index: i64,
    pub message: String,
}

/// TASK-RECOVERY-AGENT-006.
pub fn resume_from_checkpoint(db: &Db, run_id: &str, checkpoint_id: &str) -> Result<ResumeFromCheckpoint, String> {
    let cp = get_checkpoint(db, checkpoint_id).map_err(|e| e.to_string())?.ok_or_else(|| format!("Checkpoint not found: {checkpoint_id}"))?;
    reopen_run(db, run_id).map_err(|e| e.to_string())?;
    Ok(ResumeFromCheckpoint {
        success: true,
        resumed_run_id: run_id.into(),
        resumed_step_index: cp.step_index,
        message: format!("Resumed agent run '{run_id}' from step {} ({}).", cp.step_index, cp.checkpoint_type),
    })
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeInterrupted {
    pub success: bool,
    pub resumed_run_id: String,
    pub resumed_from_checkpoint_id: Option<String>,
    pub message: String,
}

/// TASK-RECOVERY-AGENT-002.
pub fn resume_interrupted_run(db: &Db, run_id: &str) -> Result<ResumeInterrupted, String> {
    let latest = latest_checkpoint(db, run_id).map_err(|e| e.to_string())?;
    reopen_run(db, run_id).map_err(|e| e.to_string())?;
    Ok(match latest {
        Some(cp) => ResumeInterrupted {
            success: true,
            resumed_run_id: run_id.into(),
            message: format!("Agent run '{run_id}' reconnected and resumed from checkpoint {} at step {}.", cp.id, cp.step_index),
            resumed_from_checkpoint_id: Some(cp.id),
        },
        None => ResumeInterrupted {
            success: true,
            resumed_run_id: run_id.into(),
            resumed_from_checkpoint_id: None,
            message: format!("Agent run '{run_id}' reconnected and resumed from beginning."),
        },
    })
}

// ------------------------------------------------------------------ processes (TASK-RECOVERY-AGENT-005)

/// Mirrors `agentTrackedProcessSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackedProcess {
    pub pid: i64,
    pub run_id: String,
    pub command: String,
    pub spawned_at: i64,
    pub status: String,
    pub reaped_at: Option<i64>,
}

fn row_to_process(r: &Row<'_>) -> rusqlite::Result<TrackedProcess> {
    Ok(TrackedProcess {
        pid: r.get("pid")?,
        run_id: r.get("run_id")?,
        command: r.get("command")?,
        spawned_at: r.get("spawned_at")?,
        status: r.get("status")?,
        reaped_at: r.get("reaped_at")?,
    })
}

pub fn track_process(db: &Db, pid: u32, run_id: &str, command: &str) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_tracked_processes (pid, run_id, command, spawned_at, status) VALUES (?1, ?2, ?3, ?4, 'tracked')
             ON CONFLICT(pid) DO UPDATE SET run_id = excluded.run_id, command = excluded.command, status = 'tracked'",
            params![pid, run_id, crate::services::redact::redact(command), now_ms()],
        )
    })?;
    Ok(())
}

pub fn untrack_process(db: &Db, pid: u32) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE agent_tracked_processes SET status = 'reaped', reaped_at = ?1 WHERE pid = ?2", params![now_ms(), pid]))?;
    Ok(())
}

pub fn list_processes(db: &Db, run_id: Option<&str>, status: Option<&str>) -> rusqlite::Result<Vec<TrackedProcess>> {
    let run_id = run_id.filter(|s| !s.is_empty());
    let status = status.filter(|s| !s.is_empty());
    db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT * FROM agent_tracked_processes WHERE (?1 IS NULL OR run_id = ?1) AND (?2 IS NULL OR status = ?2) ORDER BY spawned_at, pid",
        )?;
        let rows = stmt.query_map(params![run_id, status], row_to_process)?;
        rows.collect()
    })
}

pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let Ok(mut sys) = sysinfo::System::new() else { return false };
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), true);
    sys.process(target).is_some()
}

/// Kills a process and its children (`taskkill /F /T` on Windows).
pub async fn kill_process_tree(pid: u32) -> bool {
    if !is_process_alive(pid) {
        return true;
    }
    if cfg!(windows) {
        let args = vec!["/F".to_string(), "/T".to_string(), "/PID".to_string(), pid.to_string()];
        let spec = crate::services::process::Spec::new("taskkill", &args).timeout(Duration::from_secs(10));
        if crate::services::process::run(spec).await.map(|o| o.success()).unwrap_or(false) {
            return true;
        }
    }
    let Ok(mut sys) = sysinfo::System::new() else { return false };
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), true);
    sys.process(target).map(|p| p.kill()).unwrap_or(true)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReapResult {
    pub reaped_pids: Vec<i64>,
    pub reaped_count: i64,
}

/// Dead tracked processes are marked reaped; live ones whose run is no longer live (or the
/// explicitly targeted one) are killed.
pub async fn reap_orphans(db: &Db, target_pid: Option<u32>, active_run_ids: &HashSet<String>) -> rusqlite::Result<ReapResult> {
    let tracked = list_processes(db, None, Some("tracked"))?;
    // Live = a loop that can own processes: `running` (the TS check) plus `paused` and
    // `waiting_approval`. `pending` is only a column default; the runtime never creates it.
    let live_runs: HashSet<String> = db.with(|c| {
        c.prepare("SELECT run_id FROM agent_runs WHERE status IN ('running', 'paused', 'waiting_approval')")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect()
    })?;
    let mut reaped = Vec::new();
    for p in tracked {
        let pid = p.pid as u32;
        if target_pid.is_some_and(|t| t != pid) {
            continue;
        }
        let parent_live = active_run_ids.contains(&p.run_id) || live_runs.contains(&p.run_id);
        if !is_process_alive(pid) {
            untrack_process(db, pid)?;
        } else if !parent_live || target_pid.is_some() {
            kill_process_tree(pid).await;
            reaped.push(p.pid);
            untrack_process(db, pid)?;
        }
    }
    Ok(ReapResult { reaped_count: reaped.len() as i64, reaped_pids: reaped })
}

// ------------------------------------------------------------------ status

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStatus {
    pub interrupted_runs_count: i64,
    pub orphan_processes_count: i64,
    pub total_checkpoints_count: i64,
}

pub fn recovery_status(db: &Db) -> rusqlite::Result<RecoveryStatus> {
    db.with(|c| {
        let count = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0));
        Ok(RecoveryStatus {
            interrupted_runs_count: count("SELECT COUNT(*) FROM agent_runs WHERE failure_code = 'PROCESS_TERMINATED'")?,
            orphan_processes_count: count("SELECT COUNT(*) FROM agent_tracked_processes WHERE status = 'tracked'")?,
            total_checkpoints_count: count("SELECT COUNT(*) FROM agent_checkpoints")?,
        })
    })
}

// ------------------------------------------------------------------ policy invalidation guard (TASK-RECOVERY-AGENT-004)

#[derive(Debug, Clone, PartialEq)]
pub struct PolicyInvalidation {
    /// `placement | capability | resource | security`
    pub dimension: String,
    pub reason: String,
}

impl std::fmt::Display for PolicyInvalidation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Agent execution stopped due to policy invalidation ({}): {}", self.dimension, self.reason)
    }
}

pub struct GuardCheck<'a> {
    pub run_id: &'a str,
    pub workspace_id: &'a str,
    pub agent: Option<&'a Agent>,
    pub tool_name: Option<&'a str>,
    pub target_path: Option<&'a str>,
}

/// In-flight runs explicitly invalidated (e.g. a policy revoked while running).
#[derive(Default)]
pub struct RecoveryState {
    invalidated: Mutex<HashMap<String, PolicyInvalidation>>,
}

impl RecoveryState {
    pub fn invalidate_run(&self, run_id: &str, dimension: &str, reason: &str) {
        self.invalidated.lock().insert(run_id.into(), PolicyInvalidation { dimension: dimension.into(), reason: reason.into() });
    }

    pub fn clear_invalidation(&self, run_id: &str) {
        self.invalidated.lock().remove(run_id);
    }

    /// `checkPolicy`: explicit invalidation → capability → resource budget.
    pub fn check_policy(&self, db: &Db, store: &PolicyStore, resources: &ResourceState, tools: &ToolRegistry, input: &GuardCheck<'_>) -> Result<(), PolicyInvalidation> {
        if let Some(v) = self.invalidated.lock().get(input.run_id) {
            return Err(v.clone());
        }
        if let (Some(agent), Some(tool_name)) = (input.agent, input.tool_name) {
            let Some(tool) = tools.get(tool_name) else {
                return Err(PolicyInvalidation { dimension: "capability".into(), reason: format!("Tool '{tool_name}' is not registered or was removed from toolchain.") });
            };
            let empty = Value::Object(Default::default());
            let e = super::agent::broker::evaluate(db, store, agent, &tool, Some((input.workspace_id, None)), &empty, input.target_path);
            if !e.allowed {
                return Err(PolicyInvalidation {
                    dimension: "capability".into(),
                    reason: e.reason.unwrap_or_else(|| format!("Agent '{}' lacking capability for '{tool_name}'.", agent.agent_id)),
                });
            }
        }
        if let Some(usage) = resources.usage(input.run_id) {
            let budget = resource::get_budget(db, "run", input.run_id);
            if usage.tool_calls >= budget.max_tool_calls {
                return Err(PolicyInvalidation { dimension: "resource".into(), reason: format!("Tool call budget exceeded ({} / {}).", usage.tool_calls, budget.max_tool_calls) });
            }
            if usage.active_processes >= budget.max_processes {
                return Err(PolicyInvalidation { dimension: "resource".into(), reason: format!("Process limit exceeded ({} / {}).", usage.active_processes, budget.max_processes) });
            }
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ transient retry (TASK-RECOVERY-AGENT-003)

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RetryConfig {
    pub max_retries: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
    pub jitter: bool,
}

pub const DEFAULT_RETRY: RetryConfig = RetryConfig { max_retries: 3, base_delay_ms: 300, max_delay_ms: 4000, jitter: true };

/// `isTransientError` over an error message (codes and statuses appear in the text).
pub fn is_transient(message: &str) -> bool {
    const CODES: [&str; 9] = ["ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "EHOSTUNREACH", "EBUSY", "EAGAIN"];
    let upper = message.to_uppercase();
    if CODES.iter().any(|c| upper.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_').any(|w| w == *c)) {
        return true;
    }
    let lower = message.to_lowercase();
    [
        "rate limit",
        "too many requests",
        "temporarily unavailable",
        "timeout",
        "timed out",
        "socket hang up",
        "connection reset",
        "ebusy: resource busy or locked",
        "http 429",
        "http 502",
        "http 503",
        "http 504",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

/// `executeWithTransientRetry`: exponential backoff (+ jitter) for transient failures; a
/// terminal failure returns at once. Returns the result and the attempts used.
pub async fn with_transient_retry<T, F, Fut>(config: RetryConfig, mut f: F) -> (Result<T, String>, u32)
where
    F: FnMut(u32) -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    let mut attempt = 1;
    loop {
        match f(attempt).await {
            Ok(v) => return (Ok(v), attempt),
            Err(e) if !is_transient(&e) || attempt >= config.max_retries.max(1) => return (Err(e), attempt),
            Err(_) => {
                let mut delay = (config.base_delay_ms as f64 * 2f64.powi(attempt as i32 - 1)).min(config.max_delay_ms as f64);
                if config.jitter {
                    delay = (delay * (0.75 + rand::random::<f64>() * 0.5)).round();
                }
                tokio::time::sleep(Duration::from_millis(delay as u64)).await;
                attempt += 1;
            }
        }
    }
}

// ------------------------------------------------------------------ app wiring

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(RecoveryState::default()));
}

pub fn state(app: &AppHandle) -> Arc<RecoveryState> {
    app.state::<Arc<RecoveryState>>().inner().clone()
}

/// TASK-VS-005: marks runs a previous session left live as failed, then reaps orphans in the
/// background. Called once at startup, before any run can start.
pub fn recover_on_startup(core: &Arc<Core>) {
    match agent_repo::recover_orphaned_runs(&core.db) {
        Ok(n) if n > 0 => log::info!("recovered {n} interrupted agent run(s) from the previous session"),
        Ok(_) => {}
        Err(e) => log::error!("agent run recovery failed: {e}"),
    }
    let core = core.clone();
    crate::services::tasks::spawn(async move {
        match reap_orphans(&core.db, None, &HashSet::new()).await {
            Ok(r) if r.reaped_count > 0 => log::info!("reaped {} orphaned child process(es) on startup", r.reaped_count),
            Ok(_) => {}
            Err(e) => log::warn!("orphan reaping failed: {e}"),
        }
    });
}

// ------------------------------------------------------------------ channels

fn internal(e: impl std::fmt::Display) -> IpcError {
    IpcError::internal(e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListCheckpointsRequest {
    run_id: String,
    limit: Option<f64>,
}

#[derive(Serialize)]
struct CheckpointsResponse {
    checkpoints: Vec<Checkpoint>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCheckpointRequest {
    run_id: String,
    agent_id: String,
    workspace_id: String,
    step_index: f64,
    checkpoint_type: String,
    state_snapshot: String,
}

#[derive(Serialize)]
struct CheckpointResponse {
    checkpoint: Checkpoint,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeFromCheckpointRequest {
    run_id: String,
    checkpoint_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListProcessesRequest {
    run_id: Option<String>,
    status: Option<String>,
}

#[derive(Serialize)]
struct ProcessesResponse {
    processes: Vec<TrackedProcess>,
}

#[derive(Deserialize)]
struct ReapRequest {
    pid: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusRequest {
    #[allow(dead_code)] // accepted for contract parity; the TS counted host-wide too
    workspace_id: Option<String>,
}

#[derive(Serialize)]
struct StatusResponse {
    status: RecoveryStatus,
}

fn active_run_ids(ctx: &Ctx) -> HashSet<String> {
    ctx.app.try_state::<Arc<super::agent::runtime::AgentRuntime>>().map(|r| r.active_run_ids().into_iter().collect()).unwrap_or_default()
}

pub fn register(r: &mut Registry) {
    r.add("recovery:listCheckpoints", |ctx: Ctx, req: ListCheckpointsRequest| async move {
        required("runId", &req.run_id)?;
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()?.unwrap_or(50);
        Ok(CheckpointsResponse { checkpoints: list_checkpoints(&ctx.core.db, &req.run_id, limit).map_err(internal)? })
    });

    r.add("recovery:createCheckpoint", |ctx: Ctx, req: CreateCheckpointRequest| async move {
        required("runId", &req.run_id)?;
        required("agentId", &req.agent_id)?;
        required("workspaceId", &req.workspace_id)?;
        let step_index = int_in("stepIndex", req.step_index, Some(0.0), None)?;
        one_of("checkpointType", &req.checkpoint_type, &CHECKPOINT_TYPES)?;
        let snapshot: Value = serde_json::from_str(&req.state_snapshot).map_err(|e| IpcError::internal(format!("stateSnapshot is not valid JSON: {e}")))?;
        let checkpoint = create_checkpoint(
            &ctx.core.db,
            NewCheckpoint {
                run_id: &req.run_id,
                agent_id: &req.agent_id,
                workspace_id: &req.workspace_id,
                step_index,
                checkpoint_type: &req.checkpoint_type,
                snapshot: &snapshot,
            },
        )
        .map_err(internal)?;
        Ok(CheckpointResponse { checkpoint })
    });

    r.add("recovery:resumeFromCheckpoint", |ctx: Ctx, req: ResumeFromCheckpointRequest| async move {
        required("runId", &req.run_id)?;
        required("checkpointId", &req.checkpoint_id)?;
        resume_from_checkpoint(&ctx.core.db, &req.run_id, &req.checkpoint_id).map_err(IpcError::internal)
    });

    r.add("recovery:resumeInterruptedRun", |ctx: Ctx, req: RunRequest| async move {
        required("runId", &req.run_id)?;
        resume_interrupted_run(&ctx.core.db, &req.run_id).map_err(IpcError::internal)
    });

    r.add("recovery:listOrphanProcesses", |ctx: Ctx, req: ListProcessesRequest| async move {
        opt_one_of("status", &req.status, &PROCESS_STATUSES)?;
        Ok(ProcessesResponse { processes: list_processes(&ctx.core.db, req.run_id.as_deref(), req.status.as_deref()).map_err(internal)? })
    });

    r.add("recovery:reapOrphans", |ctx: Ctx, req: ReapRequest| async move {
        let pid = req.pid.map(|p| int_in("pid", p, Some(1.0), Some(u32::MAX as f64))).transpose()?.map(|p| p as u32);
        let active = active_run_ids(&ctx);
        reap_orphans(&ctx.core.db, pid, &active).await.map_err(internal)
    });

    r.add("recovery:getStatus", |ctx: Ctx, _req: StatusRequest| async move { Ok(StatusResponse { status: recovery_status(&ctx.core.db).map_err(internal)? }) });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;
    use serde_json::json;

    fn db() -> Db {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        db
    }

    fn cp(db: &Db, step: i64, kind: &str) -> Checkpoint {
        let snap = json!({ "stepIndex": step, "taskId": "task-1", "intentId": null, "workingMemory": {}, "variables": {}, "modifiedFiles": [], "gitHeadSha": null, "timestamp": 1 });
        create_checkpoint(db, NewCheckpoint { run_id: "run-1", agent_id: "agent-1", workspace_id: "ws1", step_index: step, checkpoint_type: kind, snapshot: &snap }).unwrap()
    }

    #[test]
    fn checkpoints_persist_and_order() {
        let db = db();
        let a = cp(&db, 1, "tool_pre_exec");
        let b = cp(&db, 3, "tool_post_exec");
        let c = cp(&db, 2, "manual");
        assert_eq!(get_checkpoint(&db, &a.id).unwrap().unwrap(), a);
        let ids: Vec<String> = list_checkpoints(&db, "run-1", 50).unwrap().into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![b.id.clone(), c.id.clone(), a.id.clone()]);
        assert_eq!(list_checkpoints(&db, "run-1", 1).unwrap().len(), 1);
        assert_eq!(latest_checkpoint(&db, "run-1").unwrap().unwrap().id, b.id);
        let snap: Value = serde_json::from_str(&a.state_snapshot).unwrap();
        assert_eq!(snap["stepIndex"], 1);
    }

    #[test]
    fn resumes_reopen_the_run() {
        let db = db();
        assert_eq!(resume_interrupted_run(&db, "run-1").unwrap().message, "Agent run 'run-1' reconnected and resumed from beginning.");
        agent_repo::mark_terminated(&db, "run-1", "agent-1").unwrap();
        let c = cp(&db, 4, "tool_post_exec");
        let r = resume_interrupted_run(&db, "run-1").unwrap();
        assert_eq!(r.resumed_from_checkpoint_id.as_deref(), Some(c.id.as_str()));
        let run = agent_repo::get_run(&db, "run-1").unwrap().unwrap();
        assert_eq!((run.status.as_str(), run.failure_code), ("running", None));
        let r = resume_from_checkpoint(&db, "run-1", &c.id).unwrap();
        assert_eq!(r.message, "Resumed agent run 'run-1' from step 4 (tool_post_exec).");
        assert_eq!(resume_from_checkpoint(&db, "run-1", "nope").unwrap_err(), "Checkpoint not found: nope");
        let json = serde_json::to_value(&r).unwrap();
        assert!(json.get("resumedStepIndex").is_some());
    }

    #[test]
    fn status_counts() {
        let db = db();
        cp(&db, 1, "manual");
        agent_repo::mark_terminated(&db, "run-2", "agent-2").unwrap();
        track_process(&db, 4_000_000_000, "run-1", "node x").unwrap();
        let s = recovery_status(&db).unwrap();
        assert_eq!((s.interrupted_runs_count, s.orphan_processes_count, s.total_checkpoints_count), (1, 1, 1));
    }

    #[tokio::test]
    async fn reaps_orphans_whose_run_is_gone() {
        let db = db();
        // A pid that cannot exist: marked reaped without killing anything.
        track_process(&db, 4_000_000_001, "run-1", "node ghost").unwrap();
        // A real child of this test whose run is not live: killed.
        let (prog, args) = if cfg!(windows) {
            ("powershell", vec!["-NoProfile", "-Command", "Start-Sleep 30"])
        } else {
            ("sleep", vec!["30"])
        };
        let mut child = tokio::process::Command::new(prog).args(&args).kill_on_drop(true).spawn().unwrap();
        let pid = child.id().unwrap();
        track_process(&db, pid, "run-1", "sleep 30").unwrap();
        // A tracked process of a live run is left alone.
        track_process(&db, std::process::id(), "run-live", "self").unwrap();
        assert!(is_process_alive(pid));
        let mut live = HashSet::new();
        live.insert("run-live".to_string());
        let r = reap_orphans(&db, None, &live).await.unwrap();
        assert_eq!(r.reaped_pids, vec![pid as i64]);
        let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
        assert!(!is_process_alive(pid));
        let processes = list_processes(&db, None, None).unwrap();
        assert_eq!(processes.iter().filter(|p| p.status == "reaped").count(), 2);
        assert_eq!(list_processes(&db, Some("run-live"), Some("tracked")).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn transient_retry() {
        assert!(is_transient("connect ECONNRESET 1.2.3.4"));
        assert!(is_transient("Rate limit reached"));
        assert!(is_transient("The operation timed out"));
        assert!(!is_transient("Path escapes the workspace root"));
        assert!(!is_transient("ENOENT: no such file"));
        let fast = RetryConfig { max_retries: 3, base_delay_ms: 1, max_delay_ms: 2, jitter: true };
        let calls = std::sync::atomic::AtomicU32::new(0);
        let (r, attempts) = with_transient_retry(fast, |n| {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move { if n < 3 { Err("socket hang up".to_string()) } else { Ok(n) } }
        })
        .await;
        assert_eq!((r, attempts), (Ok(3), 3));
        let (r, attempts) = with_transient_retry(fast, |_| async { Err::<(), _>("denied".to_string()) }).await;
        assert_eq!((r, attempts), (Err("denied".to_string()), 1));
    }

    #[test]
    fn guard_checks_invalidation_capability_and_budget() {
        let db = db();
        let store = PolicyStore::new(None);
        let resources = ResourceState::default();
        let tools = ToolRegistry::default();
        let state = RecoveryState::default();
        let agent = agent_repo::create_agent(&db, "p1", "A", "general", None).unwrap();
        let check = |tool: &'static str| GuardCheck { run_id: "run-1", workspace_id: "ws1", agent: Some(&agent), tool_name: Some(tool), target_path: None };
        assert!(state.check_policy(&db, &store, &resources, &tools, &check("read_file")).is_ok());
        assert_eq!(state.check_policy(&db, &store, &resources, &tools, &check("nope")).unwrap_err().dimension, "capability");
        state.invalidate_run("run-1", "security", "Policy revoked");
        let err = state.check_policy(&db, &store, &resources, &tools, &check("read_file")).unwrap_err();
        assert_eq!(err.to_string(), "Agent execution stopped due to policy invalidation (security): Policy revoked");
        state.clear_invalidation("run-1");
        resource::set_budget(&db, "run", "run-1", &resource::BudgetPatch { max_tool_calls: Some(1), ..Default::default() }).unwrap();
        resources.start_tracking("run-1");
        assert!(state.check_policy(&db, &store, &resources, &tools, &check("read_file")).is_ok());
        resources.record_tool_call("run-1");
        let err = state.check_policy(&db, &store, &resources, &tools, &check("read_file")).unwrap_err();
        assert_eq!((err.dimension.as_str(), err.reason.as_str()), ("resource", "Tool call budget exceeded (1 / 1)."));
    }
}
