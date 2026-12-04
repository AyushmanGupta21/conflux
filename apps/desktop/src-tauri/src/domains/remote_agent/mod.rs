//! `remoteAgent:*` channels (port of `ipc/handlers/remoteHandlers.ts` and `remote/**`) and the
//! stale-runner reaper the Electron main process ran every 30 s (`index.ts`).
//!
//! Service failures keep the TS `INTERNAL_ERROR` code and message; request refinements are
//! `INVALID_PAYLOAD`. Runner and lease tokens appear only in the creation responses
//! (`registerRunner`, `grantLease`, `assignRun`) — see [`service`] for how they are stored.
//!
//! Runtime API: [`service::list_runners`] (execution placement), [`service::dispatch_run`],
//! [`service::validate_lease`], [`service::validate_sandbox_path`] and
//! [`service::validate_network_egress`].

pub mod service;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::task::AbortHandle;

use self::service::{AssignRun, GrantLease, HeartbeatResult, Lease, Reconcile, RegisterRunner, RunResult, Runner, RunnerEnvironment, Validation};
use super::checks::{int_in, one_of, opt_one_of, required};
use crate::db::Db;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

pub const RUNNER_STATUSES: [&str; 4] = ["online", "offline", "busy", "draining"];
pub const RESULT_STATUSES: [&str; 3] = ["completed", "failed", "cancelled"];
pub const REAP_INTERVAL: Duration = Duration::from_secs(30);

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

// ------------------------------------------------------------------ reaper task

/// Owns the periodic reaper so `shutdown` can stop it.
#[derive(Default)]
pub struct RemoteAgentState {
    reaper: Mutex<Option<AbortHandle>>,
}

impl RemoteAgentState {
    /// Starts (or restarts) the reaper: every `interval`, stale runners are reaped.
    pub fn start_reaper(&self, db: impl Fn() -> Option<Arc<Core>> + Send + Sync + 'static, interval: Duration) {
        self.start_reaper_with(move |f| db().map(|core| f(&core.db)), interval)
    }

    /// Generic form used by tests (no `Core`): `with_db` runs the closure against a database.
    pub fn start_reaper_with<W>(&self, with_db: W, interval: Duration)
    where
        W: Fn(&dyn Fn(&Db)) -> Option<()> + Send + Sync + 'static,
    {
        let handle = crate::services::tasks::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await; // the first tick fires immediately; the TS waited one period
            loop {
                ticker.tick().await;
                let ran = with_db(&|db: &Db| match service::reap_stale_runners(db, service::HEARTBEAT_TIMEOUT_MS) {
                    Ok(r) if r.reaped_runners_count > 0 => log::info!(
                        "remote runner reaper: {} runner(s) offline, {} lease(s) revoked, {} run(s) failed",
                        r.reaped_runners_count,
                        r.revoked_leases_count,
                        r.orphaned_runs_cleaned
                    ),
                    Ok(_) => {}
                    Err(e) => log::error!("remote runner reaper failed: {e}"),
                });
                if ran.is_none() {
                    break;
                }
            }
        });
        if let Some(old) = self.reaper.lock().replace(handle) {
            old.abort();
        }
    }

    pub fn stop_reaper(&self) {
        if let Some(h) = self.reaper.lock().take() {
            h.abort();
        }
    }

    pub fn reaper_running(&self) -> bool {
        self.reaper.lock().as_ref().is_some_and(|h| !h.is_finished())
    }
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    match service::migrate_plaintext_lease_tokens(&core.db) {
        Ok(n) if n > 0 => log::info!("hashed {n} legacy plaintext capability lease token(s)"),
        Ok(_) => {}
        Err(e) => log::error!("lease token migration failed: {e}"),
    }
    let state = Arc::new(RemoteAgentState::default());
    let weak = Arc::downgrade(&core);
    state.start_reaper(move || weak.upgrade(), REAP_INTERVAL);
    app.manage(state);
}

pub fn shutdown(app: &AppHandle) {
    if let Some(s) = app.try_state::<Arc<RemoteAgentState>>() {
        s.stop_reaper();
    }
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
struct ListRunnersRequest {
    tags: Option<Vec<String>>,
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunnerRequest {
    runner_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvironmentInput {
    os: String,
    arch: String,
    cpu_count: f64,
    total_memory_mb: f64,
    runner_version: Option<String>,
}

#[derive(Deserialize)]
struct RegisterRunnerRequest {
    name: String,
    tags: Option<Vec<String>>,
    capabilities: Option<Vec<String>>,
    environment: Option<EnvironmentInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatRequest {
    runner_id: String,
    token: String,
    #[allow(dead_code)] // telemetry accepted for contract parity (the TS did not store it either)
    cpu_usage_percent: Option<f64>,
    #[allow(dead_code)]
    memory_usage_mb: Option<f64>,
    current_run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssignRunRequest {
    run_id: String,
    agent_id: String,
    required_capabilities: Vec<String>,
    required_tags: Option<Vec<String>>,
    lease_duration_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantLeaseRequest {
    runner_id: String,
    run_id: String,
    capabilities: Vec<String>,
    duration_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateLeaseRequest {
    lease_id: String,
    token: String,
    required_capability: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReconcileRequest {
    run_id: String,
    runner_id: String,
    lease_token: String,
    status: String,
    output_summary: String,
    artifacts: Option<Vec<Value>>,
    tool_calls_count: Option<f64>,
    duration_ms: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListLeasesRequest {
    runner_id: Option<String>,
    run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeLeaseRequest {
    lease_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListResultsRequest {
    runner_id: Option<String>,
    run_id: Option<String>,
    limit: Option<f64>,
}

#[derive(Serialize)]
struct RunnersResponse {
    runners: Vec<Runner>,
}

#[derive(Serialize)]
struct OptRunnerResponse {
    runner: Option<Runner>,
}

#[derive(Serialize)]
struct RunnerResponse {
    runner: Runner,
}

#[derive(Serialize)]
struct RegisterResponse {
    runner: Runner,
    token: String,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct AssignResponse {
    runner: Runner,
    lease: Lease,
}

#[derive(Serialize)]
struct LeaseResponse {
    lease: Lease,
}

#[derive(Serialize)]
struct ReconcileResponse {
    result: RunResult,
    success: bool,
}

#[derive(Serialize)]
struct LeasesResponse {
    leases: Vec<Lease>,
}

#[derive(Serialize)]
struct ResultsResponse {
    results: Vec<RunResult>,
}

fn environment(input: Option<EnvironmentInput>) -> IpcResult<Option<RunnerEnvironment>> {
    input
        .map(|e| {
            Ok(RunnerEnvironment {
                os: e.os,
                arch: e.arch,
                cpu_count: int_in("environment.cpuCount", e.cpu_count, Some(1.0), None)?,
                total_memory_mb: int_in("environment.totalMemoryMb", e.total_memory_mb, Some(1.0), None)?,
                runner_version: e.runner_version,
            })
        })
        .transpose()
}

fn positive(field: &str, v: Option<f64>) -> IpcResult<Option<i64>> {
    v.map(|x| int_in(field, x, Some(1.0), None)).transpose()
}

fn non_negative(field: &str, v: Option<f64>) -> IpcResult<Option<i64>> {
    v.map(|x| int_in(field, x, Some(0.0), None)).transpose()
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("remoteAgent:listRunners", |ctx: Ctx, req: ListRunnersRequest| async move {
        opt_one_of("status", &req.status, &RUNNER_STATUSES)?;
        let runners = service::list_runners(&ctx.core.db, req.status.as_deref(), req.tags.as_deref()).map_err(internal)?;
        Ok(RunnersResponse { runners })
    });

    r.add("remoteAgent:getRunner", |ctx: Ctx, req: RunnerRequest| async move {
        required("runnerId", &req.runner_id)?;
        Ok(OptRunnerResponse { runner: service::get_runner(&ctx.core.db, &req.runner_id).map_err(internal)? })
    });

    r.add("remoteAgent:registerRunner", |ctx: Ctx, req: RegisterRunnerRequest| async move {
        required("name", &req.name)?;
        let input = RegisterRunner { name: req.name, tags: req.tags, capabilities: req.capabilities, environment: environment(req.environment)? };
        let (runner, token) = service::register_runner(&ctx.core.db, input).map_err(internal)?;
        Ok(RegisterResponse { runner, token })
    });

    r.add("remoteAgent:unregisterRunner", |ctx: Ctx, req: RunnerRequest| async move {
        required("runnerId", &req.runner_id)?;
        Ok(SuccessResponse { success: service::unregister_runner(&ctx.core.db, &req.runner_id).map_err(internal)? })
    });

    r.add("remoteAgent:heartbeat", |ctx: Ctx, req: HeartbeatRequest| async move {
        required("runnerId", &req.runner_id)?;
        required("token", &req.token)?;
        let res: HeartbeatResult =
            service::process_heartbeat(&ctx.core.db, &req.runner_id, &req.token, req.current_run_id.as_deref()).map_err(internal)?;
        Ok(res)
    });

    r.add("remoteAgent:assignRun", |ctx: Ctx, req: AssignRunRequest| async move {
        required("runId", &req.run_id)?;
        required("agentId", &req.agent_id)?;
        let lease_duration_seconds = positive("leaseDurationSeconds", req.lease_duration_seconds)?;
        let input = AssignRun { run_id: req.run_id, required_capabilities: req.required_capabilities, required_tags: req.required_tags, lease_duration_seconds };
        let (runner, lease) = service::dispatch_run(&ctx.core.db, input).map_err(internal)?;
        Ok(AssignResponse { runner, lease })
    });

    r.add("remoteAgent:grantLease", |ctx: Ctx, req: GrantLeaseRequest| async move {
        required("runnerId", &req.runner_id)?;
        required("runId", &req.run_id)?;
        let duration_seconds = positive("durationSeconds", req.duration_seconds)?;
        let input = GrantLease { runner_id: req.runner_id, run_id: req.run_id, capabilities: req.capabilities, duration_seconds };
        Ok(LeaseResponse { lease: service::grant_lease(&ctx.core.db, input).map_err(internal)? })
    });

    r.add("remoteAgent:validateLease", |ctx: Ctx, req: ValidateLeaseRequest| async move {
        required("leaseId", &req.lease_id)?;
        required("token", &req.token)?;
        required("requiredCapability", &req.required_capability)?;
        let res: Validation = service::validate_lease(&ctx.core.db, &req.lease_id, &req.token, &req.required_capability).map_err(internal)?;
        Ok(res)
    });

    r.add("remoteAgent:reconcileResult", |ctx: Ctx, req: ReconcileRequest| async move {
        required("runId", &req.run_id)?;
        required("runnerId", &req.runner_id)?;
        required("leaseToken", &req.lease_token)?;
        one_of("status", &req.status, &RESULT_STATUSES)?;
        let artifacts = req.artifacts.unwrap_or_default();
        if artifacts.iter().any(|a| !a.is_object()) {
            return Err(IpcError::invalid("artifacts must be objects."));
        }
        let input = Reconcile {
            run_id: req.run_id,
            runner_id: req.runner_id,
            lease_token: req.lease_token,
            status: req.status,
            output_summary: req.output_summary,
            artifacts,
            tool_calls_count: non_negative("toolCallsCount", req.tool_calls_count)?.unwrap_or(0),
            duration_ms: non_negative("durationMs", req.duration_ms)?.unwrap_or(0),
        };
        let result = service::reconcile_result(&ctx.core.db, input).map_err(internal)?;
        Ok(ReconcileResponse { result, success: true })
    });

    r.add("remoteAgent:drainRunner", |ctx: Ctx, req: RunnerRequest| async move {
        required("runnerId", &req.runner_id)?;
        Ok(RunnerResponse { runner: service::drain_runner(&ctx.core.db, &req.runner_id).map_err(internal)? })
    });

    r.add("remoteAgent:listLeases", |ctx: Ctx, req: ListLeasesRequest| async move {
        let leases = service::list_leases(&ctx.core.db, req.runner_id.as_deref(), req.run_id.as_deref()).map_err(internal)?;
        Ok(LeasesResponse { leases })
    });

    r.add("remoteAgent:revokeLease", |ctx: Ctx, req: RevokeLeaseRequest| async move {
        required("leaseId", &req.lease_id)?;
        Ok(SuccessResponse { success: service::revoke_lease(&ctx.core.db, &req.lease_id, req.reason.as_deref()).map_err(internal)? })
    });

    r.add("remoteAgent:listExecutionResults", |ctx: Ctx, req: ListResultsRequest| async move {
        let limit = positive("limit", req.limit)?.map(|n| n as usize);
        let results = service::list_execution_results(&ctx.core.db, req.runner_id.as_deref(), req.run_id.as_deref(), limit).map_err(internal)?;
        Ok(ResultsResponse { results })
    });
}
