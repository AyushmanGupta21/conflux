//! `observability:*` channels (port of `ipc/handlers/observabilityHandlers.ts` and
//! `observability/**`, TASK-OBS-001..005): Sentry / Datadog / Grafana / PagerDuty accounts,
//! incident ingestion, remote acknowledge/resolve and incident → task import.
//!
//! Like the TS handler, service failures surface as `INTERNAL_ERROR`; request refinements are
//! `INVALID_PAYLOAD`; every channel is scoped to the open workspace.

pub mod providers;
pub mod service;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::json;

use self::providers::{Incident, Provider, TestResult, PROVIDERS, STATUSES};
use self::service::{Connection, ConnectParams, ImportResult, IncidentFilter};
use crate::domains::checks::{one_of, opt_one_of, required};
use crate::domains::integrations::LiveTransport;
use crate::domains::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::services::{audit, ssrf};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceReq {
    workspace_id: String,
}

/// Deliberately not `Debug`: carries the token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectReq {
    workspace_id: String,
    provider: String,
    name: String,
    token: String,
    instance_url: Option<String>,
    organization: Option<String>,
    project: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionReq {
    workspace_id: String,
    connection_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListIncidentsReq {
    workspace_id: String,
    provider: Option<String>,
    status: Option<String>,
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IncidentReq {
    workspace_id: String,
    incident_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateStatusReq {
    workspace_id: String,
    incident_id: String,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportReq {
    workspace_id: String,
    incident_id: String,
    task_title: Option<String>,
}

#[derive(Serialize)]
struct ConnectionsResponse {
    connections: Vec<Connection>,
}

#[derive(Serialize)]
struct ConnectionResponse {
    connection: Connection,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct IncidentsResponse {
    incidents: Vec<Incident>,
}

#[derive(Serialize)]
struct IncidentResponse {
    incident: Incident,
}

#[derive(Serialize)]
struct UpdateStatusResponse {
    success: bool,
    incident: Incident,
}

fn workspace(ctx: &Ctx, workspace_id: &str) -> IpcResult<()> {
    required("workspaceId", workspace_id)?;
    require_active(ctx, workspace_id).map(|_| ())
}

/// Optional strings: the TS handler forwards only truthy values.
fn opt(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.is_empty())
}

/// User-supplied instance URLs must pass the SSRF checks (Grafana may target loopback).
pub fn validate_instance_url(provider: Provider, url: &str) -> IpcResult<()> {
    ssrf::validate_target(url, provider.ssrf_options()).map(|_| ()).map_err(|reason| IpcError::invalid(format!("instanceUrl is not allowed: {reason}")))
}

fn audit_connection(ctx: &Ctx, workspace_id: &str, action: &str, connection_id: &str, metadata: serde_json::Value) {
    let actor = audit::Actor::user(&ctx.core.policy_session.read().user_id);
    audit::record_quiet(
        &ctx.core.db,
        audit::Record {
            workspace_id,
            category: "integration",
            action,
            actor,
            status: "success",
            resource_id: Some(connection_id),
            resource_type: Some("observability_connection"),
            metadata,
        },
    );
}

pub fn register(r: &mut Registry) {
    r.add("observability:listConnections", |ctx: Ctx, req: WorkspaceReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        let connections = service::list_connections(&ctx.core.db, &req.workspace_id).map_err(IpcError::internal)?;
        Ok(ConnectionsResponse { connections })
    });

    r.add("observability:connectAccount", |ctx: Ctx, req: ConnectReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        one_of("provider", &req.provider, &PROVIDERS)?;
        let provider = Provider::get(&req.provider).map_err(IpcError::invalid)?;
        required("name", &req.name)?;
        required("token", &req.token)?;
        let instance_url = opt(req.instance_url);
        if let Some(url) = &instance_url {
            validate_instance_url(provider, url)?;
        }
        let params = ConnectParams {
            workspace_id: req.workspace_id,
            provider,
            name: req.name,
            token: req.token,
            instance_url,
            organization: opt(req.organization),
            project: opt(req.project),
        };
        let connection = service::connect_account(&ctx.core.db, &ctx.core.secrets, params).map_err(IpcError::internal)?;
        audit_connection(&ctx, &connection.workspace_id, "observability.connect", &connection.connection_id, json!({ "provider": connection.provider }));
        Ok(ConnectionResponse { connection })
    });

    r.add("observability:disconnectAccount", |ctx: Ctx, req: ConnectionReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        let success = service::disconnect_account(&ctx.core.db, &ctx.core.secrets, &req.workspace_id, &req.connection_id).map_err(IpcError::internal)?;
        if success {
            audit_connection(&ctx, &req.workspace_id, "observability.disconnect", &req.connection_id, json!({}));
        }
        Ok(SuccessResponse { success })
    });

    r.add("observability:testConnection", |ctx: Ctx, req: ConnectionReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        let result: TestResult = service::test_connection(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.connection_id)
            .await
            .map_err(IpcError::internal)?;
        Ok(result)
    });

    r.add("observability:listIncidents", |ctx: Ctx, req: ListIncidentsReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        opt_one_of("provider", &req.provider, &PROVIDERS)?;
        opt_one_of("status", &req.status, &STATUSES)?;
        let (provider, status, query) = (opt(req.provider), opt(req.status), opt(req.query));
        let filter = IncidentFilter { workspace_id: &req.workspace_id, provider: provider.as_deref(), status: status.as_deref(), query: query.as_deref() };
        let incidents = service::list_incidents(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &filter).await.map_err(IpcError::internal)?;
        Ok(IncidentsResponse { incidents })
    });

    r.add("observability:getIncident", |ctx: Ctx, req: IncidentReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        required("incidentId", &req.incident_id)?;
        let incident = service::get_incident(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.incident_id)
            .await
            .map_err(IpcError::internal)?;
        Ok(IncidentResponse { incident })
    });

    r.add("observability:updateIncidentStatus", |ctx: Ctx, req: UpdateStatusReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        required("incidentId", &req.incident_id)?;
        one_of("status", &req.status, &STATUSES)?;
        let incident = service::update_incident_status(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, &req.incident_id, &req.status)
            .await
            .map_err(IpcError::internal)?;
        Ok(UpdateStatusResponse { success: true, incident })
    });

    r.add("observability:importIncidentToTask", |ctx: Ctx, req: ImportReq| async move {
        workspace(&ctx, &req.workspace_id)?;
        required("incidentId", &req.incident_id)?;
        let title = opt(req.task_title);
        let result: ImportResult =
            service::import_incident_to_task(&ctx.core.db, &req.workspace_id, &req.incident_id, title.as_deref()).map_err(IpcError::internal)?;
        Ok(result)
    });
}
