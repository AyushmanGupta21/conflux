//! `agent:*` channels and the `agent:event` event (port of `ipc/handlers/agent.ts` and
//! `agent/**`).
//!
//! - [`runtime`] — the agent loop (async task per run; pause/resume/redirect/stop).
//! - [`provider`] — the `ModelProvider` trait, Anthropic over raw HTTP + SSE, the mock.
//! - [`tools`] / [`broker`] / [`supervisor`] — tools, capability + policy checks, commands.
//! - [`repo`] — agents, tasks, runs, tool-call records.
//! - [`events`] — the `agent:event` payload.
//!
//! `agent:startRun` returns as soon as the run exists; progress arrives as `agent:event`.
//! Errors keep the TS codes: `UNAUTHORIZED` (workspace not open), `NOT_FOUND` (run detail),
//! `INTERNAL_ERROR` (start failures); request refinements are `INVALID_PAYLOAD`.

pub mod broker;
pub mod edit_spans;
pub mod events;
pub mod provider;
pub mod repo;
pub mod runtime;
pub mod supervisor;
pub mod tools;

#[cfg(test)]
mod team_tests;
#[cfg(test)]
mod tests;

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};

use self::events::AgentEventPayload;
use self::provider::anthropic::AnthropicProvider;
use self::provider::{MockProvider, ProviderRegistry};
use self::repo::{Agent, AgentRun, AgentTask, AgentToolCall};
use self::runtime::{AgentRuntime, RuntimeDeps, StartRun};
use self::tools::{ExternalTools, ToolRegistry};
use super::checks::{one_of, required};
use super::mcp::service::InvokeOptions;
use super::mcp::types::AgentToolSpec;
use super::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

/// The TS `LOCAL_ORGANIZATION_ID`: enterprise policy applies to runs when this organisation
/// has settings (none by default).
pub const LOCAL_ORG_ID: &str = "local";

/// MCP tools of connected servers, through `domains::mcp`.
struct McpTools {
    app: AppHandle,
}

#[async_trait]
impl ExternalTools for McpTools {
    fn list(&self) -> Vec<AgentToolSpec> {
        if self.app.try_state::<Arc<super::mcp::service::McpState>>().is_none() {
            return Vec::new();
        }
        super::mcp::agent_tools(&self.app)
    }

    async fn invoke(&self, spec: &AgentToolSpec, input: &Map<String, Value>, workspace_root: &Path, agent_id: &str, approved: bool) -> Result<Value, String> {
        if !approved {
            return super::mcp::invoke_agent_tool(&self.app, &spec.name, input, workspace_root, agent_id).await;
        }
        // A human approved this call in the run: the MCP gate still applies (DENY wins), only
        // its own approval requirement is satisfied.
        let core = self.app.state::<Arc<Core>>().inner().clone();
        let st = super::mcp::state(&self.app);
        let pol = super::policy::state(&self.app);
        let opts = InvokeOptions { workspace_root: Some(workspace_root.to_path_buf()), caller_id: Some(format!("agent:{agent_id}")), auto_approved: true };
        let outcome = super::mcp::registry(&core, &st, &pol).invoke_tool(&spec.server_id, &spec.tool_name, input, &opts).await;
        if outcome.success {
            Ok(outcome.result.unwrap_or(Value::Null))
        } else {
            Err(outcome.error.unwrap_or_else(|| "MCP Tool execution failed.".into()))
        }
    }
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let mut providers = ProviderRegistry::default();
    providers.register(Arc::new(MockProvider::default()));
    providers.register(Arc::new(AnthropicProvider::new(super::model::key_resolver(core.clone()))));
    // Free open-model presets for testing (Groq, OpenRouter `:free`, local Ollama).
    for p in super::model::compat_providers(&core) {
        providers.register(p);
    }
    let emitter = app.clone();
    let org_app = app.clone();
    let deps = RuntimeDeps {
        core: core.clone(),
        policy: super::policy::state(app),
        verification: super::verification::service_of(app),
        context: super::context::state(app),
        models: super::model::service(app),
        providers,
        cost: super::cost::state(app),
        resources: super::resource::state(app),
        recovery: super::recovery::state(app),
        tools: ToolRegistry { external: Some(Arc::new(McpTools { app: app.clone() })), team: false, no_plan: false },
        sink: Arc::new(move |payload: &AgentEventPayload| {
            if let Err(e) = emitter.emit_to("main", "agent:event", payload) {
                log::warn!("emit agent:event failed: {e}");
            }
        }),
        org_policy: Arc::new(move || super::enterprise::org_settings(&org_app, LOCAL_ORG_ID)),
        notify: true,
        tool_retry: runtime::TOOL_RETRY,
        team: Some(super::team::service(app)),
    };
    app.manage(AgentRuntime::new(deps));
    // TASK-VS-005: before any run can start.
    super::recovery::recover_on_startup(&core);
}

pub fn runtime(app: &AppHandle) -> Arc<AgentRuntime> {
    app.state::<Arc<AgentRuntime>>().inner().clone()
}

/// App exit: every run is cancelled (HTTP streams aborted, commands killed). Runs of a
/// shared project are handed off on the server (bounded wait, on a fresh thread so it can
/// block regardless of the caller's context).
pub fn shutdown(app: &AppHandle) {
    let Some(rt) = app.try_state::<Arc<AgentRuntime>>().map(|s| s.inner().clone()) else { return };
    rt.shutdown();
    if rt.pending_team_handoffs() == 0 {
        return;
    }
    let joined = std::thread::spawn(move || tauri::async_runtime::block_on(rt.drain_team_handoffs(std::time::Duration::from_secs(3)))).join();
    if joined.is_err() {
        log::error!("team handoff at shutdown panicked");
    }
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Serialize)]
struct AgentsResponse {
    agents: Vec<Agent>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAgentRequest {
    workspace_id: String,
    /// Omitted (with `role`): a new general agent session, "Agent N".
    name: Option<String>,
    role: Option<String>,
    capabilities: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameAgentRequest {
    workspace_id: String,
    agent_id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentIdRequest {
    workspace_id: String,
    agent_id: String,
}

#[derive(Serialize)]
struct AgentsAfterClose {
    /// The open sessions after closing (a new one when the last was closed).
    agents: Vec<Agent>,
}

#[derive(Serialize)]
struct AgentResponse {
    agent: Agent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRunRequest {
    workspace_id: String,
    agent_id: String,
    task_title: String,
    task_description: Option<String>,
    model_provider: Option<String>,
    shared_task_id: Option<String>,
    /// "When done, take the next ready task" (shared projects only).
    keep_working: Option<bool>,
    /// At most this many tasks taken automatically (default 5).
    keep_working_max_tasks: Option<u32>,
}

#[derive(Serialize)]
struct StartRunResponse {
    run: AgentRun,
    task: AgentTask,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    workspace_id: String,
    run_id: String,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApproveRequest {
    workspace_id: String,
    run_id: String,
    tool_call_id: String,
    approved: bool,
    #[allow(dead_code)] // accepted for contract parity (the TS did not use it either)
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryRequest {
    workspace_id: String,
    agent_id: Option<String>,
}

#[derive(Serialize)]
struct HistoryResponse {
    runs: Vec<AgentRun>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedirectRequest {
    workspace_id: String,
    run_id: String,
    instruction: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunDetailResponse {
    run: AgentRun,
    task: Option<AgentTask>,
    agent: Option<Agent>,
    tool_calls: Vec<AgentToolCall>,
}

fn internal(e: impl std::fmt::Display) -> IpcError {
    IpcError::internal(e.to_string())
}

/// A live run of another workspace is invisible to this one.
fn owns_run(rt: &AgentRuntime, run_id: &str, workspace_id: &str) -> bool {
    rt.run_workspace(run_id).is_some_and(|w| w == workspace_id)
}

fn run_request(req: &RunRequest) -> IpcResult<()> {
    required("workspaceId", &req.workspace_id)?;
    required("runId", &req.run_id)
}

/// An open session of this workspace's project (rename and close act on nothing else).
fn own_open_agent(ctx: &Ctx, project_id: &str, agent_id: &str) -> IpcResult<Agent> {
    let agent = repo::get_agent(&ctx.core.db, agent_id)
        .map_err(internal)?
        .filter(|a| a.project_id == project_id)
        .ok_or_else(|| IpcError::not_found("This agent session does not exist."))?;
    if repo::is_archived(&ctx.core.db, agent_id).map_err(internal)? {
        return Err(IpcError::invalid("This agent session was closed."));
    }
    Ok(agent)
}

pub fn register(r: &mut Registry) {
    r.add("agent:listAgents", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(AgentsResponse { agents: repo::list_agents(&ctx.core.db, &ws.project_id).map_err(internal)? })
    });

    r.add("agent:createAgent", |ctx: Ctx, req: CreateAgentRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let agent = match (req.name, req.role) {
            // "New agent": a general session, like a new chat.
            (None, None) => repo::create_session(&ctx.core.db, &ws.project_id).map_err(internal)?,
            (Some(name), role) => {
                let name = repo::clean_session_name(&name).ok_or_else(|| IpcError::invalid(format!("name must be 1-{} characters.", repo::SESSION_NAME_MAX)))?;
                let role = role.unwrap_or_else(|| repo::SESSION_ROLE.to_string());
                one_of("role", &role, &repo::ROLES)?;
                repo::create_agent(&ctx.core.db, &ws.project_id, &name, &role, req.capabilities).map_err(internal)?
            }
            (None, Some(_)) => return Err(IpcError::invalid("name is required when role is given.")),
        };
        Ok(AgentResponse { agent })
    });

    r.add("agent:renameAgent", |ctx: Ctx, req: RenameAgentRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("agentId", &req.agent_id)?;
        let name = repo::clean_session_name(&req.name).ok_or_else(|| IpcError::invalid(format!("name must be 1-{} characters.", repo::SESSION_NAME_MAX)))?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        own_open_agent(&ctx, &ws.project_id, &req.agent_id)?;
        repo::rename_agent(&ctx.core.db, &req.agent_id, &name).map_err(internal)?;
        let agent = repo::get_agent(&ctx.core.db, &req.agent_id).map_err(internal)?.ok_or_else(|| IpcError::not_found("This agent session does not exist."))?;
        Ok(AgentResponse { agent })
    });

    // Closing a session keeps its runs and history; a session at work is stopped first.
    r.add("agent:closeAgent", |ctx: Ctx, req: AgentIdRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("agentId", &req.agent_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let agent = own_open_agent(&ctx, &ws.project_id, &req.agent_id)?;
        if agent.status != "idle" || runtime(&ctx.app).agent_has_live_run(&agent.agent_id) {
            return Err(IpcError::invalid("This agent is working. Stop its run before closing the session."));
        }
        repo::archive_agent(&ctx.core.db, &agent.agent_id).map_err(internal)?;
        Ok(AgentsAfterClose { agents: repo::list_agents(&ctx.core.db, &ws.project_id).map_err(internal)? })
    });

    r.add("agent:startRun", |ctx: Ctx, req: StartRunRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("agentId", &req.agent_id)?;
        required("taskTitle", &req.task_title)?;
        if let Some(p) = &req.model_provider {
            required("modelProvider", p)?;
        }
        if let Some(t) = &req.shared_task_id {
            super::auth::ulid_id("sharedTaskId", t, "task_")?;
        }
        if let Some(max) = req.keep_working_max_tasks {
            if max == 0 || max > repo::KeepWorking::MAX_TASKS_LIMIT {
                return Err(IpcError::invalid(format!("keepWorkingMaxTasks must be between 1 and {}.", repo::KeepWorking::MAX_TASKS_LIMIT)));
            }
        }
        let keep_working = req
            .keep_working
            .unwrap_or(false)
            .then(|| repo::KeepWorking { max_tasks: req.keep_working_max_tasks.unwrap_or(repo::KeepWorking::DEFAULT_MAX_TASKS), step: 0 });
        let ws = require_active(&ctx, &req.workspace_id)?;
        let (run, task) = runtime(&ctx.app)
            .start_run(StartRun {
                workspace_id: ws.workspace_id.clone(),
                workspace_root: ws.root(),
                project_id: ws.project_id.clone(),
                agent_id: req.agent_id,
                task_title: req.task_title,
                task_description: req.task_description.unwrap_or_default(),
                model_provider: req.model_provider,
                shared_task_id: req.shared_task_id,
                keep_working,
            })
            .map_err(IpcError::internal)?;
        Ok(StartRunResponse { run, task })
    });

    r.add("agent:pauseRun", |ctx: Ctx, req: RunRequest| async move {
        run_request(&req)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let rt = runtime(&ctx.app);
        Ok(Success { success: owns_run(&rt, &req.run_id, &ws.workspace_id) && rt.pause_run(&req.run_id) })
    });

    r.add("agent:resumeRun", |ctx: Ctx, req: RunRequest| async move {
        run_request(&req)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let rt = runtime(&ctx.app);
        Ok(Success { success: owns_run(&rt, &req.run_id, &ws.workspace_id) && rt.resume_run(&req.run_id) })
    });

    r.add("agent:stopRun", |ctx: Ctx, req: RunRequest| async move {
        run_request(&req)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let rt = runtime(&ctx.app);
        Ok(Success { success: owns_run(&rt, &req.run_id, &ws.workspace_id) && rt.stop_run(&req.run_id) })
    });

    r.add("agent:approveToolCall", |ctx: Ctx, req: ApproveRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("runId", &req.run_id)?;
        required("toolCallId", &req.tool_call_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let rt = runtime(&ctx.app);
        let success = owns_run(&rt, &req.run_id, &ws.workspace_id) && rt.approve_tool_call(&req.run_id, &req.tool_call_id, req.approved).map_err(internal)?;
        Ok(Success { success })
    });

    r.add("agent:getRunHistory", |ctx: Ctx, req: HistoryRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(HistoryResponse { runs: repo::runs_for_project(&ctx.core.db, &ws.project_id, req.agent_id.as_deref()).map_err(internal)? })
    });

    r.add("agent:redirectRun", |ctx: Ctx, req: RedirectRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("runId", &req.run_id)?;
        required("instruction", &req.instruction)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let rt = runtime(&ctx.app);
        Ok(Success { success: owns_run(&rt, &req.run_id, &ws.workspace_id) && rt.redirect_run(&req.run_id, &req.instruction, "human") })
    });

    r.add("agent:getRunDetail", |ctx: Ctx, req: RunRequest| async move {
        run_request(&req)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let db = &ctx.core.db;
        let run = repo::get_run(db, &req.run_id).map_err(internal)?.filter(|r| r.project_id == ws.project_id).ok_or_else(|| IpcError::not_found("Agent run not found."))?;
        let task = repo::get_task(db, &run.task_id).map_err(internal)?;
        let agent = repo::get_agent(db, &run.agent_id).map_err(internal)?;
        let tool_calls = repo::tool_calls_for_run(db, &run.run_id).map_err(internal)?;
        Ok(RunDetailResponse { run, task, agent, tool_calls })
    });
}
