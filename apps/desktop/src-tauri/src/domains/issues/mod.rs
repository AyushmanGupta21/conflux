//! `issue:*` channels (port of `ipc/handlers/issueHandlers.ts` and `issues/**`): Jira / Linear
//! connections, issue search, task import and two-way status sync.
//!
//! Connection channels are global (connections are not workspace-scoped, as in the TS); task
//! channels only act on the open workspace. Tokens never leave the secret store.

pub mod providers;
pub mod service;

use serde::{Deserialize, Deserializer, Serialize};

use self::providers::{ExternalIssue, ExternalProject, SearchOptions, AUTH_TYPES, PRIORITIES, PROVIDERS, STATUSES};
use self::service::{ConfluxTask, ExternalIssueLink, IssueConnection, SyncResult};
use crate::domains::checks::{int_in, one_of, opt_one_of, required};
use crate::domains::integrations::LiveTransport;
use crate::domains::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::ssrf;

pub const SYNC_DIRECTIONS: [&str; 3] = ["inbound", "outbound", "bidirectional"];

/// `z.string().nullable().optional()`: absent → `None`, `null` → `Some(None)`.
fn nullable<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectReq {
    provider: String,
    name: String,
    auth_type: Option<String>,
    base_url: String,
    token: String,
    email_or_username: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionIdReq {
    connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchReq {
    connection_id: String,
    query: Option<String>,
    project_key: Option<String>,
    status: Option<String>,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportReq {
    workspace_id: String,
    connection_id: String,
    external_issue_id: String,
    sync_direction: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListTasksReq {
    workspace_id: String,
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateTaskReq {
    workspace_id: String,
    task_id: String,
    title: Option<String>,
    description: Option<String>,
    status: Option<String>,
    priority: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    assignee: Option<Option<String>>,
    labels: Option<Vec<String>>,
    sync_to_external: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncReq {
    workspace_id: String,
    task_id: Option<String>,
}

#[derive(Serialize)]
struct ConnectionsResponse {
    connections: Vec<IssueConnection>,
}

#[derive(Serialize)]
struct ConnectionResponse {
    connection: IssueConnection,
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
struct ProjectsResponse {
    projects: Vec<ExternalProject>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchResponse {
    issues: Vec<ExternalIssue>,
    total_count: u64,
}

#[derive(Serialize)]
struct ImportResponse {
    task: ConfluxTask,
    link: ExternalIssueLink,
}

#[derive(Serialize)]
struct TasksResponse {
    tasks: Vec<ConfluxTask>,
}

#[derive(Serialize)]
struct TaskResponse {
    task: ConfluxTask,
}

#[derive(Serialize)]
struct SyncResponse {
    result: SyncResult,
}

/// `issue:connect` validation (every zod refinement plus the SSRF check on `baseUrl`).
fn validate_connect(req: &ConnectReq) -> IpcResult<()> {
    one_of("provider", &req.provider, &PROVIDERS)?;
    required("name", &req.name)?;
    if req.name.chars().count() > 100 {
        return Err(IpcError::invalid("name must be at most 100 characters."));
    }
    opt_one_of("authType", &req.auth_type, &AUTH_TYPES)?;
    required("baseUrl", &req.base_url)?;
    required("token", &req.token)?;
    ssrf::validate_target(&req.base_url, ssrf::Options::STRICT).map_err(|reason| IpcError::invalid(format!("baseUrl is not allowed: {reason}")))?;
    Ok(())
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.is_empty())
}

pub fn register(r: &mut Registry) {
    r.add("issue:listConnections", |ctx: Ctx, _: NoArgs| async move {
        let connections = service::list_connections(&ctx.core.db).map_err(IpcError::internal)?;
        Ok(ConnectionsResponse { connections })
    });

    r.add("issue:connect", |ctx: Ctx, req: ConnectReq| async move {
        validate_connect(&req)?;
        let params = service::ConnectParams {
            provider: req.provider,
            name: req.name,
            auth_type: req.auth_type.unwrap_or_else(|| "api_token".into()),
            base_url: req.base_url,
            token: req.token,
            email_or_username: non_empty(req.email_or_username),
        };
        let connection = service::connect(&ctx.core.db, &ctx.core.secrets, &LiveTransport, params).await.map_err(IpcError::invalid)?;
        Ok(ConnectionResponse { connection })
    });

    r.add("issue:disconnect", |ctx: Ctx, req: ConnectionIdReq| async move {
        required("connectionId", &req.connection_id)?;
        let success = service::disconnect(&ctx.core.db, &ctx.core.secrets, &req.connection_id).map_err(IpcError::internal)?;
        Ok(SuccessResponse { success })
    });

    r.add("issue:testConnection", |ctx: Ctx, req: ConnectionIdReq| async move {
        required("connectionId", &req.connection_id)?;
        let (ok, message) =
            service::test_connection(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.connection_id).await.map_err(IpcError::internal)?;
        Ok(TestResponse { ok, message })
    });

    r.add("issue:listProjects", |ctx: Ctx, req: ConnectionIdReq| async move {
        required("connectionId", &req.connection_id)?;
        let projects = service::list_projects(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.connection_id).await.map_err(IpcError::internal)?;
        Ok(ProjectsResponse { projects })
    });

    r.add("issue:searchIssues", |ctx: Ctx, req: SearchReq| async move {
        required("connectionId", &req.connection_id)?;
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), Some(100.0))).transpose()?;
        let options = SearchOptions { query: non_empty(req.query), project_key: non_empty(req.project_key), status: non_empty(req.status), limit };
        let (issues, total_count) = service::search_issues(&ctx.core.db, &ctx.core.secrets, &LiveTransport, Some(&req.connection_id), &options)
            .await
            .map_err(IpcError::internal)?;
        Ok(SearchResponse { issues, total_count })
    });

    r.add("issue:importTask", |ctx: Ctx, req: ImportReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        required("externalIssueId", &req.external_issue_id)?;
        opt_one_of("syncDirection", &req.sync_direction, &SYNC_DIRECTIONS)?;
        require_active(&ctx, &req.workspace_id)?;
        let params = service::ImportParams {
            workspace_id: req.workspace_id,
            connection_id: req.connection_id,
            external_issue_id: req.external_issue_id,
            sync_direction: req.sync_direction,
        };
        let (task, link) = service::import_task(&ctx.core.db, &ctx.core.secrets, &LiveTransport, params).await.map_err(IpcError::internal)?;
        Ok(ImportResponse { task, link })
    });

    r.add("issue:listTasks", |ctx: Ctx, req: ListTasksReq| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("status", &req.status, &STATUSES)?;
        require_active(&ctx, &req.workspace_id)?;
        let tasks = service::list_tasks(&ctx.core.db, &req.workspace_id, req.status.as_deref()).map_err(IpcError::internal)?;
        Ok(TasksResponse { tasks })
    });

    r.add("issue:updateTask", |ctx: Ctx, req: UpdateTaskReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("taskId", &req.task_id)?;
        opt_one_of("status", &req.status, &STATUSES)?;
        opt_one_of("priority", &req.priority, &PRIORITIES)?;
        require_active(&ctx, &req.workspace_id)?;
        let params = service::UpdateParams {
            workspace_id: req.workspace_id,
            task_id: req.task_id,
            title: req.title,
            description: req.description,
            status: req.status,
            priority: req.priority,
            assignee: req.assignee,
            labels: req.labels,
            sync_to_external: req.sync_to_external,
        };
        let task = service::update_task(&ctx.core.db, &ctx.core.secrets, &LiveTransport, params).await.map_err(IpcError::internal)?;
        Ok(TaskResponse { task })
    });

    r.add("issue:syncStatus", |ctx: Ctx, req: SyncReq| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        let task_id = non_empty(req.task_id);
        let result = service::sync_status(&ctx.core.db, &ctx.core.secrets, &LiveTransport, &req.workspace_id, task_id.as_deref())
            .await
            .map_err(IpcError::internal)?;
        Ok(SyncResponse { result })
    });
}

#[cfg(test)]
mod tests;
