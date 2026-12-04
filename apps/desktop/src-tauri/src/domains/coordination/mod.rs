//! `intent:list`, `claim:list`, `dependency:*`, `conflict:*` channels (port of
//! `ipc/handlers/coordination.ts` and `coordination/**`).
//!
//! Service API for the agent runtime (synchronous, `&Db`):
//! - [`service::start_intent`] — declare a run's goal/scope before its first tool call,
//! - [`service::record_file_write`] — scope expansion, file/symbol claims, ownership/semantic/
//!   dependency conflict detection; returns the conflicts to surface as `conflict.detected`,
//! - [`service::finish_run`] — complete/expire the intent and release the run's claims,
//! - [`service::on_task_completed`] — satisfy edges targeting a finished task; returns them.

pub mod repo;
pub mod service;

use serde::{Deserialize, Serialize};

use self::repo::{AgentClaim, AgentIntent, NewDependency, SemanticConflict, TaskDependency, ACTOR_TYPES, CONFLICT_STATUSES, SEVERITIES};
pub use self::service::{finish_run, on_task_completed, record_file_write, start_intent, FileWrite};
use super::checks::{one_of, opt_one_of, required};
use super::workspace::require_active;
use crate::error::IpcResult;
use crate::ipc::{Ctx, Registry};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntentListRequest {
    workspace_id: String,
    agent_run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimListRequest {
    workspace_id: String,
    resource_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DependencyCreateRequest {
    workspace_id: String,
    source_type: String,
    source_id: String,
    target_type: String,
    target_id: String,
    dependency_type: String,
    severity: Option<String>,
}

impl DependencyCreateRequest {
    fn validate(&self) -> IpcResult<()> {
        required("workspaceId", &self.workspace_id)?;
        one_of("sourceType", &self.source_type, &ACTOR_TYPES)?;
        required("sourceId", &self.source_id)?;
        one_of("targetType", &self.target_type, &ACTOR_TYPES)?;
        required("targetId", &self.target_id)?;
        required("dependencyType", &self.dependency_type)?;
        opt_one_of("severity", &self.severity, &SEVERITIES)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraverseRequest {
    workspace_id: String,
    source_type: String,
    source_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConflictListRequest {
    workspace_id: String,
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConflictResolveRequest {
    workspace_id: String,
    conflict_id: String,
}

#[derive(Serialize)]
struct Intents {
    intents: Vec<AgentIntent>,
}

#[derive(Serialize)]
struct Claims {
    claims: Vec<AgentClaim>,
}

#[derive(Serialize)]
struct OneDependency {
    dependency: TaskDependency,
}

#[derive(Serialize)]
struct Dependencies {
    dependencies: Vec<TaskDependency>,
}

#[derive(Serialize)]
struct Impacted {
    impacted: Vec<TaskDependency>,
}

#[derive(Serialize)]
struct Conflicts {
    conflicts: Vec<SemanticConflict>,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

pub fn register(r: &mut Registry) {
    r.add("intent:list", |ctx: Ctx, req: IntentListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Intents { intents: repo::list_intents(&ctx.core.db, &ws.project_id, req.agent_run_id.as_deref())? })
    });

    r.add("claim:list", |ctx: Ctx, req: ClaimListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Claims { claims: repo::list_claims(&ctx.core.db, &ws.project_id, req.resource_key.as_deref())? })
    });

    r.add("dependency:create", |ctx: Ctx, req: DependencyCreateRequest| async move {
        req.validate()?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let dependency = repo::create_dependency(
            &ctx.core.db,
            NewDependency {
                project_id: &ws.project_id,
                source_type: &req.source_type,
                source_id: &req.source_id,
                target_type: &req.target_type,
                target_id: &req.target_id,
                dependency_type: &req.dependency_type,
                severity: req.severity.as_deref(),
                evidence: None,
            },
        )?;
        Ok(OneDependency { dependency })
    });

    r.add("dependency:list", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Dependencies { dependencies: repo::list_dependencies(&ctx.core.db, &ws.project_id)? })
    });

    r.add("dependency:traverseImpact", |ctx: Ctx, req: TraverseRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("sourceType", &req.source_type, &ACTOR_TYPES)?;
        required("sourceId", &req.source_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Impacted { impacted: repo::traverse_impact(&ctx.core.db, &ws.project_id, &req.source_type, &req.source_id)? })
    });

    r.add("conflict:list", |ctx: Ctx, req: ConflictListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("status", &req.status, &CONFLICT_STATUSES)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Conflicts { conflicts: repo::list_conflicts(&ctx.core.db, &ws.project_id, req.status.as_deref())? })
    });

    r.add("conflict:resolve", |ctx: Ctx, req: ConflictResolveRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("conflictId", &req.conflict_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(Success { success: repo::resolve_conflict(&ctx.core.db, &ws.project_id, &req.conflict_id)? })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dependency_request_validation() {
        let parse = |v: serde_json::Value| serde_json::from_value::<DependencyCreateRequest>(v).unwrap().validate();
        let ok = serde_json::json!({ "workspaceId": "w", "sourceType": "task", "sourceId": "a", "targetType": "file", "targetId": "b", "dependencyType": "blocks" });
        assert!(parse(ok.clone()).is_ok());
        let mut bad = ok.clone();
        bad["sourceType"] = "planet".into();
        assert_eq!(parse(bad).unwrap_err().code, "INVALID_PAYLOAD");
        let mut bad = ok.clone();
        bad["severity"] = "urgent".into();
        assert!(parse(bad).is_err());
        let mut bad = ok;
        bad["dependencyType"] = "".into();
        assert!(parse(bad).is_err());
    }
}
