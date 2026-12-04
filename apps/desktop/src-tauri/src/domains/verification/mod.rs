//! `verification:*` channels and the `verification:statusChanged` event (port of
//! `ipc/handlers/verification.ts` and `verification/**`).
//!
//! Service API for the agent runtime (`&Db` + the managed [`VerificationService`], see [`service_of`]):
//! - [`service::run_verification`] — detect (`package.json` scripts) and run one check through
//!   `services::process::run` (argv, agent env, 60 s timeout), persist, emit, record provenance,
//! - [`service::run_graph`], [`service::record_human_review`], [`service::get_latest`],
//! - [`service::invalidate_on_workspace_change`] — wired to `core.file_changes` in [`init`],
//! - [`affected::select`] — affected-test selection.

pub mod affected;
pub mod cache;
pub mod command;
pub mod diagnostics;
pub mod service;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::broadcast::error::RecvError;

pub use self::service::{GraphNode, VerificationEvidence, VerificationJob, VerificationService};
use self::service::{GraphRequest, GraphResult, HumanReview, RunRequest, TASK_TYPES};
use super::checks::{one_of, opt_one_of, required};
use super::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

pub fn service_of(app: &AppHandle) -> Arc<VerificationService> {
    app.state::<Arc<VerificationService>>().inner().clone()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StatusChanged {
    workspace_id: String,
    job: VerificationJob,
}

pub fn init(app: &AppHandle) {
    let emitter = app.clone();
    let listener: service::StatusListener = Arc::new(move |job: &VerificationJob| {
        let payload = StatusChanged { workspace_id: job.workspace_id.clone(), job: job.clone() };
        if let Err(e) = emitter.emit_to("main", "verification:statusChanged", payload) {
            log::warn!("emit verification:statusChanged failed: {e}");
        }
    });
    let svc = Arc::new(VerificationService::new(Some(listener)));
    app.manage(svc.clone());

    // TASK-VERIFY-005: a change in the open workspace makes the last pass stale.
    let core = app.state::<Arc<Core>>().inner().clone();
    let mut changes = core.file_changes.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let changed = match changes.recv().await {
                Ok(change) => Some(change.relative_path),
                Err(RecvError::Lagged(_)) => None,
                Err(RecvError::Closed) => break,
            };
            let Some(ws) = core.workspace.active() else { continue };
            let (core, svc) = (core.clone(), svc.clone());
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if let Err(e) = service::invalidate_on_workspace_change(&core.db, &svc, &ws.workspace_id, &ws.root(), changed.as_deref()) {
                    log::warn!("verification invalidation failed: {e}");
                }
            })
            .await;
        }
    });
}

/// Kills running verification processes (app exit).
pub fn shutdown(app: &AppHandle) {
    if let Some(svc) = app.try_state::<Arc<VerificationService>>() {
        svc.shutdown();
    }
}

// ------------------------------------------------------------------ requests

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunReq {
    workspace_id: String,
    task_type: String,
    command: Option<String>,
}

#[derive(Serialize)]
struct JobResponse {
    job: VerificationJob,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphReq {
    workspace_id: String,
    nodes: Option<Vec<GraphNode>>,
    target_files: Option<Vec<String>>,
    run_parallel: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewReq {
    workspace_id: String,
    task_type: Option<String>,
    reviewer_id: String,
    decision: String,
    notes: String,
    commit_sha: Option<String>,
    metadata: Option<Map<String, Value>>,
}

#[derive(Serialize)]
struct ReviewResponse {
    evidence: VerificationEvidence,
    job: VerificationJob,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceReq {
    workspace_id: String,
}

#[derive(Serialize)]
struct EvidenceResponse {
    evidence: Vec<VerificationEvidence>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LatestResponse {
    latest_job: Option<VerificationJob>,
}

#[derive(Serialize)]
struct ListResponse {
    jobs: Vec<VerificationJob>,
}

fn validate_graph(req: &GraphReq) -> IpcResult<()> {
    required("workspaceId", &req.workspace_id)?;
    for n in req.nodes.iter().flatten() {
        required("nodeId", &n.node_id)?;
        one_of("taskType", &n.task_type, &TASK_TYPES)?;
    }
    Ok(())
}

pub fn register(r: &mut Registry) {
    r.add("verification:run", |ctx: Ctx, req: RunReq| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("taskType", &req.task_type, &TASK_TYPES)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let svc = service_of(&ctx.app);
        let job = service::run_verification(
            &ctx.core.db,
            &svc,
            RunRequest { workspace_id: ws.workspace_id.clone(), workspace_root: ws.root(), task_type: req.task_type, command: req.command },
        )
        .await?;
        Ok(JobResponse { job })
    });

    r.add("verification:runGraph", |ctx: Ctx, req: GraphReq| async move {
        validate_graph(&req)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let svc = service_of(&ctx.app);
        let result: GraphResult = service::run_graph(
            &ctx.core.db,
            &svc,
            GraphRequest {
                workspace_id: ws.workspace_id.clone(),
                workspace_root: ws.root(),
                nodes: req.nodes,
                target_files: req.target_files.unwrap_or_default(),
                run_parallel: req.run_parallel.unwrap_or(true),
            },
        )
        .await?;
        Ok(result)
    });

    r.add("verification:recordHumanReview", |ctx: Ctx, req: ReviewReq| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("taskType", &req.task_type, &TASK_TYPES)?;
        required("reviewerId", &req.reviewer_id)?;
        one_of("decision", &req.decision, &["approved", "rejected"])?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let svc = service_of(&ctx.app);
        let (evidence, job) = service::record_human_review(
            &ctx.core.db,
            &svc,
            HumanReview {
                workspace_id: ws.workspace_id,
                task_type: req.task_type,
                reviewer_id: req.reviewer_id,
                decision: req.decision,
                notes: req.notes,
                commit_sha: req.commit_sha,
                metadata: req.metadata,
            },
        )?;
        Ok(ReviewResponse { evidence, job })
    });

    r.add("verification:getEvidence", |ctx: Ctx, req: WorkspaceReq| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(EvidenceResponse { evidence: service::get_evidence(&ctx.core.db, &req.workspace_id)? })
    });

    r.add("verification:getCacheStats", |ctx: Ctx, req: WorkspaceReq| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok::<_, IpcError>(service_of(&ctx.app).cache_stats())
    });

    r.add("verification:getLatest", |ctx: Ctx, req: WorkspaceReq| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(LatestResponse { latest_job: service::get_latest(&ctx.core.db, &ws.workspace_id, &ws.root())? })
    });

    r.add("verification:list", |ctx: Ctx, req: WorkspaceReq| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(ListResponse { jobs: service::list(&ctx.core.db, &ws.workspace_id, &ws.root())? })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_request_parses_defaults_and_validates() {
        let req: GraphReq = serde_json::from_value(serde_json::json!({
            "workspaceId": "w", "nodes": [{ "nodeId": "a", "taskType": "lint" }]
        }))
        .unwrap();
        assert!(validate_graph(&req).is_ok());
        assert!(req.nodes.as_ref().unwrap()[0].depends_on.is_empty());
        let bad: GraphReq = serde_json::from_value(serde_json::json!({
            "workspaceId": "w", "nodes": [{ "nodeId": "a", "taskType": "deploy" }]
        }))
        .unwrap();
        assert_eq!(validate_graph(&bad).unwrap_err().code, "INVALID_PAYLOAD");
    }

    #[test]
    fn status_payload_shape() {
        let job = VerificationJob {
            job_id: "j".into(),
            workspace_id: "w".into(),
            task_type: "test".into(),
            command: "npm test".into(),
            status: "running".into(),
            output: String::new(),
            exit_code: None,
            started_at: 1,
            ended_at: None,
            diagnostics: vec![],
        };
        let v = serde_json::to_value(StatusChanged { workspace_id: "w".into(), job }).unwrap();
        assert_eq!(v["workspaceId"], "w");
        assert_eq!(v["job"]["exitCode"], serde_json::Value::Null);
        assert_eq!(v["job"]["endedAt"], serde_json::Value::Null);
        assert!(v["job"]["diagnostics"].is_array());
    }
}
