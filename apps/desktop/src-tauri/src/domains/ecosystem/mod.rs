//! `ecosystem:*` channels (port of `ipc/handlers/ecosystemHandlers.ts` and
//! `ecosystem/ecosystemService.ts`): agent/tool registries, publisher signature verification,
//! revocation and the extension review pipeline.
//!
//! Errors: request refinements and manifest schema violations are `INVALID_PAYLOAD` (the TS
//! surfaced a zod error as `INTERNAL_ERROR`); publishing a revoked version or an agent whose
//! signature does not verify is `UNAUTHORIZED`.
//!
//! Runtime API: [`state`] gives the managed [`EcosystemService`]; the agent runtime calls
//! [`EcosystemService::ensure_agent_allowed`] / [`EcosystemService::ensure_tool_allowed`]
//! before loading an extension, and [`service::verify_result_provenance`] for tool provenance.

pub mod service;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use self::service::{AgentManifest, EcosystemService, PublishError, ReviewReport, RevocationStatus, RevokedVersions, ToolManifest};
use super::checks::{one_of, required};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(EcosystemService::default()));
}

pub fn state(app: &AppHandle) -> Arc<EcosystemService> {
    app.state::<Arc<EcosystemService>>().inner().clone()
}

fn publish_error(e: PublishError) -> IpcError {
    match e {
        PublishError::Invalid(_) => IpcError::invalid(e.message()),
        PublishError::Revoked(_) | PublishError::BadSignature(_) => IpcError::unauthorized(e.message()),
    }
}

/// `z.record(z.any())`.
fn record(field: &str, v: &Value) -> IpcResult<()> {
    if v.is_object() { Ok(()) } else { Err(IpcError::invalid(format!("{field} must be an object."))) }
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
struct ManifestRequest {
    manifest: Value,
}

#[derive(Deserialize)]
struct GetAgentRequest {
    id: String,
    version: Option<String>,
}

#[derive(Deserialize)]
struct ListAgentsRequest {
    tag: Option<String>,
    author: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeAgentRequest {
    agent_id: String,
    revoked_versions: Value,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IsRevokedRequest {
    agent_id: String,
    version: String,
}

#[derive(Deserialize)]
struct GetToolRequest {
    name: String,
    version: Option<String>,
}

#[derive(Deserialize)]
struct ReviewRequest {
    manifest: Value,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Serialize)]
struct AgentResponse {
    agent: AgentManifest,
}

#[derive(Serialize)]
struct OptAgentResponse {
    agent: Option<AgentManifest>,
}

#[derive(Serialize)]
struct AgentsResponse {
    agents: Vec<AgentManifest>,
}

#[derive(Serialize)]
struct ValidResponse {
    valid: bool,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct ToolResponse {
    tool: ToolManifest,
}

#[derive(Serialize)]
struct OptToolResponse {
    tool: Option<ToolManifest>,
}

#[derive(Serialize)]
struct ToolsResponse {
    tools: Vec<ToolManifest>,
}

#[derive(Serialize)]
struct ReviewResponse {
    report: ReviewReport,
}

/// `z.union([z.array(z.string()), z.literal("all")])`.
pub fn parse_revoked_versions(v: &Value) -> IpcResult<RevokedVersions> {
    match v {
        Value::String(s) if s == "all" => Ok(RevokedVersions::All),
        Value::Array(items) => items
            .iter()
            .map(|i| i.as_str().map(str::to_string).ok_or_else(|| IpcError::invalid("revokedVersions must contain strings.")))
            .collect::<IpcResult<Vec<_>>>()
            .map(RevokedVersions::Some),
        _ => Err(IpcError::invalid("revokedVersions must be an array of versions or \"all\".")),
    }
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("ecosystem:agent:publish", |ctx: Ctx, req: ManifestRequest| async move {
        record("manifest", &req.manifest)?;
        let agent = state(&ctx.app).publish_agent(&req.manifest).map_err(publish_error)?;
        Ok(AgentResponse { agent })
    });

    r.add("ecosystem:agent:get", |ctx: Ctx, req: GetAgentRequest| async move {
        required("id", &req.id)?;
        Ok(OptAgentResponse { agent: state(&ctx.app).get_agent(&req.id, req.version.as_deref()) })
    });

    r.add("ecosystem:agent:list", |ctx: Ctx, req: ListAgentsRequest| async move {
        Ok(AgentsResponse { agents: state(&ctx.app).list_agents(req.tag.as_deref(), req.author.as_deref()) })
    });

    r.add("ecosystem:agent:verify", |ctx: Ctx, req: ManifestRequest| async move {
        record("manifest", &req.manifest)?;
        Ok(ValidResponse { valid: state(&ctx.app).verify_value(&req.manifest) })
    });

    r.add("ecosystem:agent:revoke", |ctx: Ctx, req: RevokeAgentRequest| async move {
        required("agentId", &req.agent_id)?;
        required("reason", &req.reason)?;
        let versions = parse_revoked_versions(&req.revoked_versions)?;
        state(&ctx.app).revoke_agent(&req.agent_id, versions, &req.reason);
        log::info!("ecosystem agent revoked: {}", req.agent_id);
        Ok(SuccessResponse { success: true })
    });

    r.add("ecosystem:agent:isRevoked", |ctx: Ctx, req: IsRevokedRequest| async move {
        required("agentId", &req.agent_id)?;
        required("version", &req.version)?;
        let status: RevocationStatus = state(&ctx.app).is_agent_revoked(&req.agent_id, &req.version);
        Ok(status)
    });

    r.add("ecosystem:tool:publish", |ctx: Ctx, req: ManifestRequest| async move {
        record("manifest", &req.manifest)?;
        let tool = state(&ctx.app).publish_tool(&req.manifest).map_err(publish_error)?;
        Ok(ToolResponse { tool })
    });

    r.add("ecosystem:tool:get", |ctx: Ctx, req: GetToolRequest| async move {
        required("name", &req.name)?;
        Ok(OptToolResponse { tool: state(&ctx.app).get_tool(&req.name, req.version.as_deref()) })
    });

    r.add("ecosystem:tool:list", |ctx: Ctx, _req: NoArgs| async move { Ok(ToolsResponse { tools: state(&ctx.app).list_tools() }) });

    r.add("ecosystem:extension:review", |ctx: Ctx, req: ReviewRequest| async move {
        record("manifest", &req.manifest)?;
        one_of("type", &req.kind, &["agent", "tool"])?;
        Ok(ReviewResponse { report: state(&ctx.app).review_extension(&req.manifest, &req.kind) })
    });
}
