//! `mcp:*` channels (port of `ipc/handlers/mcpHandlers.ts`, `mcp/**` and
//! `security/mcpBoundary.ts`): MCP server registry, process/connection lifecycle, capability
//! manifests, the tool permission gate, sandboxed invocation, health checks, revocation and
//! the MCP audit log.
//!
//! Errors keep the TS `INTERNAL_ERROR` (service messages); request refinements and refused
//! server configurations (boundary validation, SSRF) are `INVALID_PAYLOAD`. `mcp:invokeTool`
//! may only sandbox against the open workspace: a different `workspaceRoot` is `UNAUTHORIZED`,
//! and without one the open workspace's root is used (the TS skipped the filesystem guard).
//!
//! Agent runtime API (the Rust replacement for the TS `toolRegistry` registration):
//! - [`agent_tools`] — enabled tools of connected servers as [`AgentToolSpec`]s
//!   (`mcp__<serverId>__<tool>`, risk `low | medium | high`),
//! - [`invoke_agent_tool`] — runs one under the full permission gate, sandbox, redaction and
//!   audit (`callerId = agent:<id>`, never auto-approved),
//! - [`registry`] — the full [`McpRegistry`] (e.g. `invoke_tool` with `auto_approved` once a
//!   human approved the call, `evaluate_permission` to decide whether to ask).

pub mod guards;
pub mod manifest;
pub mod service;
pub mod transport;
pub mod types;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use self::service::{EvaluateInput, InvokeOptions, McpRegistry, McpState, RegisterInput};
use self::types::*;
use super::checks::{int_in, one_of, opt_one_of, required};
use super::policy::{self, PolicyState};
use crate::error::{IpcError, IpcResult};
use crate::fs::pathsafe;
use crate::ipc::{Ctx, Registry};
use crate::services::ssrf;
use crate::state::Core;

pub fn init(app: &AppHandle) {
    let context = app.try_state::<Arc<super::context::ContextState>>().map(|s| s.inner().clone());
    app.manage(Arc::new(McpState::new(context, ssrf::Options::STRICT)));
}

pub fn state(app: &AppHandle) -> Arc<McpState> {
    app.state::<Arc<McpState>>().inner().clone()
}

/// Kills every MCP server process / connection (app exit). Runs on a fresh thread so it can
/// block on the async teardown regardless of the caller's context.
pub fn shutdown(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<McpState>>().map(|s| s.inner().clone()) else { return };
    let joined = std::thread::spawn(move || {
        tauri::async_runtime::block_on(async move {
            let _ = tokio::time::timeout(Duration::from_secs(8), state.shutdown_all()).await;
        })
    })
    .join();
    if joined.is_err() {
        log::error!("mcp shutdown panicked");
    }
}

/// The registry bound to the app's database and policy store.
pub fn registry<'a>(core: &'a Core, state: &'a McpState, policy: &'a PolicyState) -> McpRegistry<'a> {
    McpRegistry { state, db: &core.db, policy: &policy.store }
}

/// Tools agents may call right now.
pub fn agent_tools(app: &AppHandle) -> Vec<AgentToolSpec> {
    state(app).agent_tools()
}

/// Runs an agent-facing MCP tool under the permission gate (see [`McpRegistry::invoke_agent_tool`]).
pub async fn invoke_agent_tool(app: &AppHandle, system_name: &str, input: &Map<String, Value>, workspace_root: &Path, agent_id: &str) -> Result<Value, String> {
    let core = app.state::<Arc<Core>>().inner().clone();
    let st = state(app);
    let pol = policy::state(app);
    registry(&core, &st, &pol).invoke_agent_tool(system_name, input, workspace_root, agent_id).await
}

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

/// The sandbox root for `mcp:invokeTool`: the open workspace (a different root is refused).
fn sandbox_root(ctx: &Ctx, requested: Option<&str>) -> IpcResult<Option<PathBuf>> {
    let active = ctx.core.workspace.active().map(|w| w.root());
    let Some(requested) = requested.filter(|r| !r.is_empty()) else { return Ok(active) };
    let canon = |p: &Path| pathsafe::canonical(p).ok();
    match active {
        Some(root) if canon(Path::new(requested)).is_some() && canon(Path::new(requested)) == canon(&root) => Ok(Some(root)),
        _ => Err(IpcError::unauthorized("workspaceRoot must be the open workspace.")),
    }
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListServersRequest {
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerRequest {
    server_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterServerRequest {
    id: Option<String>,
    name: String,
    description: Option<String>,
    transport: Option<String>,
    command: String,
    args: Option<Vec<String>>,
    env: Option<BTreeMap<String, String>>,
    url: Option<String>,
    allowed_capabilities: Option<Vec<String>>,
    disabled_tools: Option<Vec<String>>,
    auto_start: Option<bool>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateToolStatusRequest {
    server_id: String,
    tool_name: String,
    enabled: Option<bool>,
    auto_approve: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvaluatePermissionRequest {
    server_id: String,
    tool_name: String,
    caller_id: Option<String>,
    workspace_id: Option<String>,
    parameters: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvokeToolRequest {
    server_id: String,
    tool_name: String,
    parameters: Value,
    workspace_root: Option<String>,
    caller_id: Option<String>,
    auto_approved: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListAuditLogsRequest {
    server_id: Option<String>,
    tool_name: Option<String>,
    action: Option<String>,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeServerRequest {
    server_id: String,
    reason: Option<String>,
}

#[derive(Serialize)]
struct ServersResponse {
    servers: Vec<ServerConfig>,
}

#[derive(Serialize)]
struct OptServerResponse {
    server: Option<ServerConfig>,
}

#[derive(Serialize)]
struct ServerResponse {
    server: ServerConfig,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct ManifestResponse {
    manifest: Option<Manifest>,
}

#[derive(Serialize)]
struct ToolResponse {
    tool: ToolDefinition,
}

#[derive(Serialize)]
struct LogsResponse {
    logs: Vec<AuditLog>,
}

fn object(field: &str, v: Value) -> IpcResult<Map<String, Value>> {
    match v {
        Value::Object(m) => Ok(m),
        _ => Err(IpcError::invalid(format!("{field} must be an object."))),
    }
}

/// Owned handles for one call (the registry borrows them).
struct Handles {
    core: Arc<Core>,
    mcp: Arc<McpState>,
    policy: Arc<PolicyState>,
}

impl Handles {
    fn of(ctx: &Ctx) -> Self {
        Self { core: ctx.core.clone(), mcp: state(&ctx.app), policy: policy::state(&ctx.app) }
    }
    fn registry(&self) -> McpRegistry<'_> {
        registry(&self.core, &self.mcp, &self.policy)
    }
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("mcp:listServers", |ctx: Ctx, req: ListServersRequest| async move {
        let h = Handles::of(&ctx);
        Ok(ServersResponse { servers: h.registry().list_servers(req.workspace_id.as_deref()) })
    });

    r.add("mcp:getServer", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(OptServerResponse { server: h.registry().get_server(&req.server_id) })
    });

    r.add("mcp:registerServer", |ctx: Ctx, req: RegisterServerRequest| async move {
        if let Some(id) = &req.id {
            required("id", id)?;
        }
        required("name", &req.name)?;
        required("command", &req.command)?;
        opt_one_of("transport", &req.transport, &TRANSPORTS)?;
        let h = Handles::of(&ctx);
        let input = RegisterInput {
            id: req.id,
            name: req.name,
            description: req.description,
            transport: req.transport,
            command: req.command,
            args: req.args,
            env: req.env,
            url: req.url,
            allowed_capabilities: req.allowed_capabilities,
            disabled_tools: req.disabled_tools,
            auto_start: req.auto_start,
            workspace_id: req.workspace_id,
        };
        let server = h.registry().register_server(input).await.map_err(|e| IpcError::invalid(e.0))?;
        if server.auto_start && server.status != "revoked" {
            let id = server.id.clone();
            crate::services::tasks::spawn(async move {
                if let Err(e) = h.registry().start_server(&id).await {
                    log::warn!("mcp auto-start of {id} failed: {e}");
                }
            });
        }
        Ok(ServerResponse { server })
    });

    r.add("mcp:unregisterServer", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(SuccessResponse { success: h.registry().unregister_server(&req.server_id).await.map_err(internal)? })
    });

    r.add("mcp:startServer", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(ServerResponse { server: h.registry().start_server(&req.server_id).await.map_err(internal)? })
    });

    r.add("mcp:stopServer", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(ServerResponse { server: h.registry().stop_server(&req.server_id).await.map_err(internal)? })
    });

    r.add("mcp:getManifest", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(ManifestResponse { manifest: h.registry().get_manifest(&req.server_id) })
    });

    r.add("mcp:updateToolStatus", |ctx: Ctx, req: UpdateToolStatusRequest| async move {
        required("serverId", &req.server_id)?;
        required("toolName", &req.tool_name)?;
        let h = Handles::of(&ctx);
        let tool = h.registry().update_tool_status(&req.server_id, &req.tool_name, req.enabled, req.auto_approve).map_err(internal)?;
        Ok(ToolResponse { tool })
    });

    r.add("mcp:evaluatePermission", |ctx: Ctx, req: EvaluatePermissionRequest| async move {
        required("serverId", &req.server_id)?;
        required("toolName", &req.tool_name)?;
        let parameters = req.parameters.map(|p| object("parameters", p).map(Value::Object)).transpose()?;
        let h = Handles::of(&ctx);
        let decision = h.registry().evaluate_permission(&EvaluateInput {
            server_id: &req.server_id,
            tool_name: &req.tool_name,
            caller_id: req.caller_id.as_deref(),
            workspace_id: req.workspace_id.as_deref(),
            parameters: parameters.as_ref(),
            auto_approved: false,
        });
        Ok(decision)
    });

    r.add("mcp:invokeTool", |ctx: Ctx, req: InvokeToolRequest| async move {
        required("serverId", &req.server_id)?;
        required("toolName", &req.tool_name)?;
        let parameters = object("parameters", req.parameters)?;
        let workspace_root = sandbox_root(&ctx, req.workspace_root.as_deref())?;
        let h = Handles::of(&ctx);
        let opts = InvokeOptions { workspace_root, caller_id: req.caller_id, auto_approved: req.auto_approved.unwrap_or(false) };
        let outcome: InvokeOutcome = h.registry().invoke_tool(&req.server_id, &req.tool_name, &parameters, &opts).await;
        Ok(outcome)
    });

    r.add("mcp:listAuditLogs", |ctx: Ctx, req: ListAuditLogsRequest| async move {
        if let Some(a) = &req.action {
            one_of("action", a, &AUDIT_ACTIONS)?;
        }
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()?;
        let logs = service::list_audit_logs(&ctx.core.db, req.server_id.as_deref(), req.tool_name.as_deref(), req.action.as_deref(), limit);
        Ok(LogsResponse { logs })
    });

    r.add("mcp:checkHealth", |ctx: Ctx, req: ServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        let report: HealthReport = h.registry().check_health(&req.server_id).await;
        Ok(report)
    });

    r.add("mcp:revokeServer", |ctx: Ctx, req: RevokeServerRequest| async move {
        required("serverId", &req.server_id)?;
        let h = Handles::of(&ctx);
        Ok(SuccessResponse { success: h.registry().revoke_server(&req.server_id, req.reason.as_deref()).await })
    });
}
