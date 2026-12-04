//! `ci:*` channels (port of `ipc/handlers/ciHandlers.ts` and `ci/**`): GitHub Actions and
//! GitLab CI pipelines for the open workspace, cached locally, with a bridge into
//! verification (`ci:mapToVerification` → [`service::record_verification`]).

pub mod providers;
pub mod service;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use self::providers::{CiPipelineRun, PROVIDER_TYPES};
use self::service::{JobLogsResult, TriggerRequest, VerificationMapping};
use crate::domains::checks::{int_in, one_of, required};
use crate::domains::integrations::LiveTransport;
use crate::domains::workspace;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

pub use self::service::{map_to_verification, record_verification};

/// Ids that end up as URL path segments may not be `.`/`..`.
fn path_id(field: &str, value: &str) -> IpcResult<()> {
    required(field, value)?;
    if value.chars().all(|c| c == '.') {
        return Err(IpcError::invalid(format!("{field} is not a valid identifier.")));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRunsReq {
    workspace_id: String,
    commit_sha: Option<String>,
    branch: Option<String>,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunReq {
    workspace_id: String,
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerReq {
    workspace_id: String,
    provider: Option<String>,
    workflow_or_pipeline_id: String,
    branch: String,
    inputs: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobLogsReq {
    workspace_id: String,
    run_id: String,
    job_id: String,
}

#[derive(Serialize)]
struct RunsResponse {
    runs: Vec<CiPipelineRun>,
}

#[derive(Serialize)]
struct RunResponse {
    run: CiPipelineRun,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

fn run_req(ctx: &Ctx, req: &RunReq) -> IpcResult<()> {
    required("workspaceId", &req.workspace_id)?;
    required("runId", &req.run_id)?;
    workspace::require_active(ctx, &req.workspace_id)?;
    Ok(())
}

pub fn register(r: &mut Registry) {
    r.add("ci:listRuns", |ctx: Ctx, req: ListRunsReq| async move {
        required("workspaceId", &req.workspace_id)?;
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), Some(100.0))).transpose()?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let runs = service::list_runs(&ctx.core.db, &req.workspace_id, req.commit_sha.as_deref(), req.branch.as_deref(), limit.map(|l| l as usize))
            .map_err(IpcError::internal)?;
        Ok(RunsResponse { runs })
    });

    r.add("ci:getRun", |ctx: Ctx, req: RunReq| async move {
        run_req(&ctx, &req)?;
        let run = service::get_run(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.run_id).await.map_err(IpcError::internal)?;
        Ok(RunResponse { run })
    });

    r.add("ci:trigger", |ctx: Ctx, req: TriggerReq| async move {
        required("workspaceId", &req.workspace_id)?;
        let provider = req.provider.unwrap_or_else(|| "github_actions".into());
        one_of("provider", &provider, &PROVIDER_TYPES)?;
        path_id("workflowOrPipelineId", &req.workflow_or_pipeline_id)?;
        required("branch", &req.branch)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let run = service::trigger_pipeline(
            &ctx.core.db,
            &ctx.core.secrets,
            &LiveTransport,
            TriggerRequest {
                workspace_id: &req.workspace_id,
                provider: &provider,
                workflow_or_pipeline_id: &req.workflow_or_pipeline_id,
                branch: &req.branch,
                commit_sha: None,
                inputs: req.inputs.as_ref(),
            },
        )
        .await
        .map_err(IpcError::internal)?;
        Ok(RunResponse { run })
    });

    r.add("ci:cancel", |ctx: Ctx, req: RunReq| async move {
        run_req(&ctx, &req)?;
        let success = service::cancel_run(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.run_id).await.map_err(IpcError::internal)?;
        Ok(SuccessResponse { success })
    });

    r.add("ci:getJobLogs", |ctx: Ctx, req: JobLogsReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("runId", &req.run_id)?;
        path_id("jobId", &req.job_id)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let logs: JobLogsResult = service::get_job_logs(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.run_id, &req.job_id)
            .await
            .map_err(IpcError::internal)?;
        Ok(logs)
    });

    r.add("ci:mapToVerification", |ctx: Ctx, req: RunReq| async move {
        run_req(&ctx, &req)?;
        let result: VerificationMapping = service::map_to_verification(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.run_id)
            .await
            .map_err(IpcError::internal)?;
        Ok(result)
    });
}
