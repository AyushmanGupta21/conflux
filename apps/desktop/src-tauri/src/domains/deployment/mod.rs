//! `deployment:*` channels (port of `ipc/handlers/deploymentHandlers.ts` and
//! `deployment/**`): Vercel / Netlify / AWS Amplify / GCP / Azure connections, deployments with
//! a production approval gate, rollbacks and the deployment audit trail.
//!
//! Like the TS handlers, service failures surface as `INTERNAL_ERROR` with the service message;
//! request refinements return `INVALID_PAYLOAD`, and every channel requires the workspace to be
//! the open one (`UNAUTHORIZED` otherwise).

pub mod adapters;
pub mod service;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

use self::adapters::{ProviderKind, ENVIRONMENTS, PROVIDERS};
use self::service::{ConnectParams, CreateParams, DeploymentAuditLog, DeploymentConnection, DeploymentRecord, Service};
use super::checks::{int_in, one_of, opt_one_of, required};
use super::integrations::LiveTransport;
use super::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

fn opt_limit(limit: Option<f64>) -> IpcResult<Option<i64>> {
    limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()
}

fn user_id(ctx: &Ctx) -> String {
    ctx.core.policy_session.read().user_id.clone()
}

/// A service bound to the live network, acting as the signed-in user.
fn service<'a>(ctx: &'a Ctx, user_id: &'a str) -> Service<'a> {
    Service { db: &ctx.core.db, secrets: &ctx.core.secrets, transport: &LiveTransport, user_id }
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectAccountRequest {
    workspace_id: String,
    provider: String,
    name: String,
    token: String,
    project_id_or_site_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionRequest {
    workspace_id: String,
    connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDeploymentsRequest {
    workspace_id: String,
    environment: Option<String>,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeploymentRequest {
    workspace_id: String,
    deployment_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateDeploymentRequest {
    workspace_id: String,
    connection_id: String,
    environment: String,
    branch: String,
    commit_sha: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApproveRequest {
    workspace_id: String,
    deployment_id: String,
    decision: String,
    approver: String,
    notes: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListAuditLogsRequest {
    workspace_id: String,
    deployment_id: Option<String>,
    limit: Option<f64>,
}

#[derive(Serialize)]
struct ConnectionsResponse {
    connections: Vec<DeploymentConnection>,
}

#[derive(Serialize)]
struct ConnectionResponse {
    connection: DeploymentConnection,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct TestResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Serialize)]
struct DeploymentsResponse {
    deployments: Vec<DeploymentRecord>,
}

#[derive(Serialize)]
struct DeploymentResponse {
    deployment: DeploymentRecord,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateResponse {
    deployment: DeploymentRecord,
    requires_approval: bool,
}

#[derive(Serialize)]
struct DecisionResponse {
    deployment: DeploymentRecord,
    success: bool,
}

#[derive(Serialize)]
struct AuditsResponse {
    audits: Vec<DeploymentAuditLog>,
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("deployment:listConnections", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let connections = service(&ctx, &user_id(&ctx)).list_connections(&req.workspace_id).map_err(internal)?;
        Ok(ConnectionsResponse { connections })
    });

    r.add("deployment:connectAccount", |ctx: Ctx, req: ConnectAccountRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("provider", &req.provider, &PROVIDERS)?;
        required("name", &req.name)?;
        required("token", &req.token)?;
        required("projectIdOrSiteId", &req.project_id_or_site_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let provider = ProviderKind::parse(&req.provider).ok_or_else(|| IpcError::invalid("provider is not supported."))?;
        let params = ConnectParams { provider, name: req.name, token: req.token, project_id_or_site_id: req.project_id_or_site_id };
        let connection = service(&ctx, &user_id(&ctx)).connect_account(&req.workspace_id, params).map_err(internal)?;
        Ok(ConnectionResponse { connection })
    });

    r.add("deployment:disconnectAccount", |ctx: Ctx, req: ConnectionRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let success = service(&ctx, &user_id(&ctx)).disconnect_account(&req.workspace_id, &req.connection_id).map_err(internal)?;
        Ok(SuccessResponse { success })
    });

    r.add("deployment:testConnection", |ctx: Ctx, req: ConnectionRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let user = user_id(&ctx);
        let svc = service(&ctx, &user);
        let outcome = svc.test_connection(&req.workspace_id, &req.connection_id).await.map_err(internal)?;
        Ok(TestResponse { ok: outcome.ok, message: outcome.message })
    });

    r.add("deployment:listDeployments", |ctx: Ctx, req: ListDeploymentsRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("environment", &req.environment, &ENVIRONMENTS)?;
        let limit = opt_limit(req.limit)?;
        require_active(&ctx, &req.workspace_id)?;
        let deployments = service(&ctx, &user_id(&ctx)).list_deployments(&req.workspace_id, req.environment.as_deref(), limit).map_err(internal)?;
        Ok(DeploymentsResponse { deployments })
    });

    r.add("deployment:getDeployment", |ctx: Ctx, req: DeploymentRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("deploymentId", &req.deployment_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let deployment = service(&ctx, &user_id(&ctx)).get_deployment(&req.workspace_id, &req.deployment_id).map_err(internal)?;
        Ok(DeploymentResponse { deployment })
    });

    r.add("deployment:createDeployment", |ctx: Ctx, req: CreateDeploymentRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        one_of("environment", &req.environment, &ENVIRONMENTS)?;
        required("branch", &req.branch)?;
        require_active(&ctx, &req.workspace_id)?;
        let user = user_id(&ctx);
        let svc = service(&ctx, &user);
        let params = CreateParams { connection_id: req.connection_id, environment: req.environment, branch: req.branch, commit_sha: req.commit_sha };
        let (deployment, requires_approval) = svc.create_deployment(&req.workspace_id, params).await.map_err(internal)?;
        Ok(CreateResponse { deployment, requires_approval })
    });

    r.add("deployment:approveProductionDeployment", |ctx: Ctx, req: ApproveRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("deploymentId", &req.deployment_id)?;
        one_of("decision", &req.decision, &["approved", "rejected"])?;
        required("approver", &req.approver)?;
        require_active(&ctx, &req.workspace_id)?;
        let user = user_id(&ctx);
        let svc = service(&ctx, &user);
        let deployment = svc
            .approve_production_deployment(&req.workspace_id, &req.deployment_id, &req.decision, &req.approver, req.notes.as_deref())
            .await
            .map_err(internal)?;
        Ok(DecisionResponse { deployment, success: true })
    });

    r.add("deployment:rollback", |ctx: Ctx, req: DeploymentRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("deploymentId", &req.deployment_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let user = user_id(&ctx);
        let svc = service(&ctx, &user);
        let deployment = svc.rollback(&req.workspace_id, &req.deployment_id).await.map_err(internal)?;
        Ok(DecisionResponse { deployment, success: true })
    });

    r.add("deployment:listAuditLogs", |ctx: Ctx, req: ListAuditLogsRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let limit = opt_limit(req.limit)?;
        require_active(&ctx, &req.workspace_id)?;
        let audits = service(&ctx, &user_id(&ctx)).list_audit_logs(&req.workspace_id, req.deployment_id.as_deref(), limit).map_err(internal)?;
        Ok(AuditsResponse { audits })
    });
}
