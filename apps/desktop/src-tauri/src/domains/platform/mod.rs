//! `platform:*` channels (port of `ipc/handlers/platformHandlers.ts` and
//! `platform/platformService.ts`): the public platform API — projects, tasks, agents, runs,
//! events, verifications, API keys and signed webhooks (see [`service`] for the differences).
//!
//! Service failures keep the TS `INTERNAL_ERROR`; request refinements and refused webhook
//! destinations are `INVALID_PAYLOAD`.
//!
//! Runtime API: [`state`] → [`PlatformService::publish_event`] (the SDK runtime's
//! `tool.executed` / `sdk.*` events), [`PlatformService::register_agent`],
//! [`PlatformService::validate_api_key`] and [`PlatformService::subscribe`].

pub mod service;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use self::service::{Agent, ApiKey, Delivery, Event, PlatformService, Project, Run, Task, Verification, Webhook};
use super::checks::{int_in, opt_one_of, required};
use super::integrations::LiveTransport;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::ssrf;

pub const TASK_STATUSES: [&str; 5] = ["todo", "in_progress", "completed", "failed", "blocked"];

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(PlatformService::new(Arc::new(LiveTransport), ssrf::Options::STRICT)));
}

pub fn state(app: &AppHandle) -> Arc<PlatformService> {
    app.state::<Arc<PlatformService>>().inner().clone()
}

fn internal(message: String) -> IpcError {
    IpcError::internal(message)
}

fn record(field: &str, v: &Value) -> IpcResult<()> {
    if v.is_object() { Ok(()) } else { Err(IpcError::invalid(format!("{field} must be an object."))) }
}

/// `z.string().url()` (WHATWG URL parse).
fn url(field: &str, v: &str) -> IpcResult<()> {
    url::Url::parse(v).map(|_| ()).map_err(|_| IpcError::invalid(format!("{field} must be a valid URL.")))
}

fn non_empty_opt(field: &str, v: &Option<String>) -> IpcResult<()> {
    v.as_deref().map_or(Ok(()), |s| required(field, s))
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
struct IdRequest {
    id: String,
}

#[derive(Deserialize)]
struct CreateProjectRequest {
    name: String,
    path: String,
    description: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListTasksRequest {
    project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTaskRequest {
    project_id: String,
    title: String,
    description: Option<String>,
    assigned_agent_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateTaskRequest {
    id: String,
    status: Option<String>,
    assigned_agent_id: Option<String>,
}

#[derive(Deserialize)]
struct RegisterAgentRequest {
    id: Option<String>,
    name: String,
    role: String,
    model: String,
    capabilities: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerRunRequest {
    task_id: String,
    agent_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRunsRequest {
    task_id: Option<String>,
    agent_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishEventRequest {
    event_type: String,
    payload: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetEventsRequest {
    event_type: Option<String>,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectIdRequest {
    project_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerificationIdRequest {
    verification_id: String,
}

#[derive(Deserialize)]
struct CreateApiKeyRequest {
    name: String,
    scopes: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyIdRequest {
    key_id: String,
}

#[derive(Deserialize)]
struct RegisterWebhookRequest {
    url: String,
    events: Vec<String>,
    secret: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerWebhookRequest {
    webhook_id: String,
    event_type: String,
    payload: Value,
}

#[derive(Serialize)]
struct ProjectsResponse {
    projects: Vec<Project>,
}
#[derive(Serialize)]
struct OptProjectResponse {
    project: Option<Project>,
}
#[derive(Serialize)]
struct ProjectResponse {
    project: Project,
}
#[derive(Serialize)]
struct TasksResponse {
    tasks: Vec<Task>,
}
#[derive(Serialize)]
struct OptTaskResponse {
    task: Option<Task>,
}
#[derive(Serialize)]
struct TaskResponse {
    task: Task,
}
#[derive(Serialize)]
struct AgentsResponse {
    agents: Vec<Agent>,
}
#[derive(Serialize)]
struct OptAgentResponse {
    agent: Option<Agent>,
}
#[derive(Serialize)]
struct AgentResponse {
    agent: Agent,
}
#[derive(Serialize)]
struct RunResponse {
    run: Run,
}
#[derive(Serialize)]
struct OptRunResponse {
    run: Option<Run>,
}
#[derive(Serialize)]
struct RunsResponse {
    runs: Vec<Run>,
}
#[derive(Serialize)]
struct EventResponse {
    event: Event,
}
#[derive(Serialize)]
struct EventsResponse {
    events: Vec<Event>,
}
#[derive(Serialize)]
struct VerificationResponse {
    verification: Verification,
}
#[derive(Serialize)]
struct OptVerificationResponse {
    verification: Option<Verification>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateApiKeyResponse {
    api_key: ApiKey,
    raw_token: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiKeysResponse {
    api_keys: Vec<ApiKey>,
}
#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}
#[derive(Serialize)]
struct WebhookResponse {
    webhook: Webhook,
}
#[derive(Serialize)]
struct WebhooksResponse {
    webhooks: Vec<Webhook>,
}

// ------------------------------------------------------------------ channels

pub fn register(r: &mut Registry) {
    r.add("platform:listProjects", |ctx: Ctx, _req: NoArgs| async move { Ok(ProjectsResponse { projects: state(&ctx.app).list_projects() }) });

    r.add("platform:getProject", |ctx: Ctx, req: IdRequest| async move {
        required("id", &req.id)?;
        Ok(OptProjectResponse { project: state(&ctx.app).get_project(&req.id) })
    });

    r.add("platform:createProject", |ctx: Ctx, req: CreateProjectRequest| async move {
        required("name", &req.name)?;
        required("path", &req.path)?;
        Ok(ProjectResponse { project: state(&ctx.app).create_project(&req.name, &req.path, req.description) })
    });

    r.add("platform:listTasks", |ctx: Ctx, req: ListTasksRequest| async move {
        Ok(TasksResponse { tasks: state(&ctx.app).list_tasks(req.project_id.as_deref()) })
    });

    r.add("platform:getTask", |ctx: Ctx, req: IdRequest| async move {
        required("id", &req.id)?;
        Ok(OptTaskResponse { task: state(&ctx.app).get_task(&req.id) })
    });

    r.add("platform:createTask", |ctx: Ctx, req: CreateTaskRequest| async move {
        required("projectId", &req.project_id)?;
        required("title", &req.title)?;
        Ok(TaskResponse { task: state(&ctx.app).create_task(&req.project_id, &req.title, req.description, req.assigned_agent_id) })
    });

    r.add("platform:updateTask", |ctx: Ctx, req: UpdateTaskRequest| async move {
        required("id", &req.id)?;
        opt_one_of("status", &req.status, &TASK_STATUSES)?;
        let task = state(&ctx.app).update_task(&req.id, req.status.as_deref(), req.assigned_agent_id).map_err(internal)?;
        Ok(TaskResponse { task })
    });

    r.add("platform:listAgents", |ctx: Ctx, _req: NoArgs| async move { Ok(AgentsResponse { agents: state(&ctx.app).list_agents() }) });

    r.add("platform:getAgent", |ctx: Ctx, req: IdRequest| async move {
        required("id", &req.id)?;
        Ok(OptAgentResponse { agent: state(&ctx.app).get_agent(&req.id) })
    });

    r.add("platform:registerAgent", |ctx: Ctx, req: RegisterAgentRequest| async move {
        non_empty_opt("id", &req.id)?;
        required("name", &req.name)?;
        required("role", &req.role)?;
        required("model", &req.model)?;
        Ok(AgentResponse { agent: state(&ctx.app).register_agent(req.id, &req.name, &req.role, &req.model, req.capabilities) })
    });

    r.add("platform:triggerRun", |ctx: Ctx, req: TriggerRunRequest| async move {
        required("taskId", &req.task_id)?;
        required("agentId", &req.agent_id)?;
        Ok(RunResponse { run: state(&ctx.app).trigger_run(&req.task_id, &req.agent_id).map_err(internal)? })
    });

    r.add("platform:getRun", |ctx: Ctx, req: IdRequest| async move {
        required("id", &req.id)?;
        Ok(OptRunResponse { run: state(&ctx.app).get_run(&req.id) })
    });

    r.add("platform:listRuns", |ctx: Ctx, req: ListRunsRequest| async move {
        Ok(RunsResponse { runs: state(&ctx.app).list_runs(req.task_id.as_deref(), req.agent_id.as_deref()) })
    });

    r.add("platform:cancelRun", |ctx: Ctx, req: IdRequest| async move {
        required("id", &req.id)?;
        Ok(RunResponse { run: state(&ctx.app).cancel_run(&req.id).map_err(internal)? })
    });

    r.add("platform:publishEvent", |ctx: Ctx, req: PublishEventRequest| async move {
        required("eventType", &req.event_type)?;
        record("payload", &req.payload)?;
        Ok(EventResponse { event: state(&ctx.app).publish_event(&req.event_type, req.payload) })
    });

    r.add("platform:getEvents", |ctx: Ctx, req: GetEventsRequest| async move {
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()?.map(|n| n as usize);
        Ok(EventsResponse { events: state(&ctx.app).get_events(req.event_type.as_deref(), limit) })
    });

    r.add("platform:triggerVerification", |ctx: Ctx, req: ProjectIdRequest| async move {
        required("projectId", &req.project_id)?;
        Ok(VerificationResponse { verification: state(&ctx.app).trigger_verification(&req.project_id) })
    });

    r.add("platform:getVerification", |ctx: Ctx, req: VerificationIdRequest| async move {
        required("verificationId", &req.verification_id)?;
        Ok(OptVerificationResponse { verification: state(&ctx.app).get_verification(&req.verification_id) })
    });

    r.add("platform:createApiKey", |ctx: Ctx, req: CreateApiKeyRequest| async move {
        required("name", &req.name)?;
        let (api_key, raw_token) = state(&ctx.app).create_api_key(&req.name, req.scopes);
        Ok(CreateApiKeyResponse { api_key, raw_token })
    });

    r.add("platform:listApiKeys", |ctx: Ctx, _req: NoArgs| async move { Ok(ApiKeysResponse { api_keys: state(&ctx.app).list_api_keys() }) });

    r.add("platform:revokeApiKey", |ctx: Ctx, req: KeyIdRequest| async move {
        required("keyId", &req.key_id)?;
        Ok(SuccessResponse { success: state(&ctx.app).revoke_api_key(&req.key_id) })
    });

    r.add("platform:registerWebhook", |ctx: Ctx, req: RegisterWebhookRequest| async move {
        url("url", &req.url)?;
        if req.events.is_empty() {
            return Err(IpcError::invalid("events must contain at least 1 element."));
        }
        let webhook = state(&ctx.app).register_webhook(&req.url, req.events, req.secret).map_err(IpcError::invalid)?;
        Ok(WebhookResponse { webhook })
    });

    r.add("platform:listWebhooks", |ctx: Ctx, _req: NoArgs| async move { Ok(WebhooksResponse { webhooks: state(&ctx.app).list_webhooks() }) });

    r.add("platform:triggerWebhook", |ctx: Ctx, req: TriggerWebhookRequest| async move {
        required("webhookId", &req.webhook_id)?;
        required("eventType", &req.event_type)?;
        record("payload", &req.payload)?;
        let delivery: Delivery = state(&ctx.app).trigger_webhook(&req.webhook_id, &req.event_type, req.payload).await;
        Ok(delivery)
    });
}
