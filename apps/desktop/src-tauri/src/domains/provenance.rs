//! `provenance:*` channels (port of `ipc/handlers/provenance.ts`,
//! `provenance/provenanceService.ts`, `provenance/provenanceRepository.ts`).
//!
//! Service API used by the verification service and the agent runtime:
//! - [`record`] — generic `change_provenance` row,
//! - [`record_file_change`] (TASK-PROV-002), [`record_tool_call`] (TASK-PROV-003),
//!   [`record_verification`] (TASK-PROV-004). Git revisions are recorded by
//!   `git::provenance::record_git_revision`.
//! - [`query`], [`file_history`], [`by_commit`], [`stats`].
//!
//! Unlike the Electron handlers, every channel requires the workspace to be the open one.

use rusqlite::{params, Row};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::checks::{int_in, one_of, opt_one_of, parse_object, project_id_for_workspace, required};
use super::workspace::require_active;
use crate::db::{now_ms, Db};
use crate::error::IpcResult;
use crate::ipc::{Ctx, Registry};

pub const ACTOR_TYPES: [&str; 3] = ["user", "agent", "system"];
pub const TARGET_TYPES: [&str; 6] = ["file", "tool_call", "verification", "git_revision", "memory", "policy"];
pub const ACTIONS: [&str; 7] = ["create", "modify", "delete", "execute", "verify", "commit", "revert"];

/// Mirrors `changeProvenanceSchema`; empty optional columns are omitted like the TS mapper.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeProvenance {
    pub provenance_id: String,
    pub project_id: String,
    pub workspace_id: String,
    pub actor_type: String,
    pub actor_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    pub target_type: String,
    pub target_identifier: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_commit_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub metadata: Value,
    pub timestamp: i64,
}

/// Input for [`record`] (`RecordProvenanceInput`).
#[derive(Debug, Clone, Default)]
pub struct RecordInput {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub actor_type: String,
    pub actor_id: String,
    pub agent_name: Option<String>,
    pub agent_model: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub intent_id: Option<String>,
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
    pub target_type: String,
    pub target_identifier: String,
    pub action: String,
    pub before_state: Option<String>,
    pub after_state: Option<String>,
    pub verification_run_id: Option<String>,
    pub verification_status: Option<String>,
    pub git_commit_sha: Option<String>,
    pub git_branch: Option<String>,
    pub metadata: Map<String, Value>,
    pub timestamp: Option<i64>,
}

fn truthy(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.is_empty())
}

fn row_to_provenance(r: &Row<'_>) -> rusqlite::Result<ChangeProvenance> {
    let metadata: String = r.get("metadata_json")?;
    Ok(ChangeProvenance {
        provenance_id: r.get("provenance_id")?,
        project_id: r.get("project_id")?,
        workspace_id: r.get("workspace_id")?,
        actor_type: r.get("actor_type")?,
        actor_id: r.get("actor_id")?,
        agent_name: truthy(r.get("agent_name")?),
        agent_model: truthy(r.get("agent_model")?),
        run_id: truthy(r.get("run_id")?),
        task_id: truthy(r.get("task_id")?),
        intent_id: truthy(r.get("intent_id")?),
        tool_name: truthy(r.get("tool_name")?),
        tool_call_id: truthy(r.get("tool_call_id")?),
        target_type: r.get("target_type")?,
        target_identifier: r.get("target_identifier")?,
        action: r.get("action")?,
        before_state: r.get("before_state")?,
        after_state: r.get("after_state")?,
        verification_run_id: truthy(r.get("verification_run_id")?),
        verification_status: truthy(r.get("verification_status")?),
        git_commit_sha: truthy(r.get("git_commit_sha")?),
        git_branch: truthy(r.get("git_branch")?),
        metadata: parse_object(&metadata),
        timestamp: r.get("timestamp")?,
    })
}

pub fn record(db: &Db, input: RecordInput) -> rusqlite::Result<ChangeProvenance> {
    let provenance_id = format!("prov-{}", uuid::Uuid::new_v4());
    let timestamp = input.timestamp.unwrap_or_else(now_ms);
    let project_id = match input.project_id.clone().filter(|p| !p.is_empty()) {
        Some(p) => p,
        None => project_id_for_workspace(db, &input.workspace_id)?,
    };
    let metadata_json = Value::Object(input.metadata.clone()).to_string();
    db.with(|c| {
        c.execute(
            "INSERT INTO change_provenance (provenance_id, project_id, workspace_id, actor_type, actor_id, agent_name, agent_model,
               run_id, task_id, intent_id, tool_name, tool_call_id, target_type, target_identifier, action, before_state,
               after_state, verification_run_id, verification_status, git_commit_sha, git_branch, metadata_json, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
            params![
                provenance_id,
                project_id,
                input.workspace_id,
                input.actor_type,
                input.actor_id,
                input.agent_name,
                input.agent_model,
                input.run_id,
                input.task_id,
                input.intent_id,
                input.tool_name,
                input.tool_call_id,
                input.target_type,
                input.target_identifier,
                input.action,
                input.before_state,
                input.after_state,
                input.verification_run_id,
                input.verification_status,
                input.git_commit_sha,
                input.git_branch,
                metadata_json,
                timestamp
            ],
        )?;
        c.query_row("SELECT * FROM change_provenance WHERE provenance_id = ?1", [&provenance_id], row_to_provenance)
    })
}

/// TASK-PROV-002: a file modification with its actor, run and before/after state.
#[derive(Debug, Clone, Default)]
pub struct FileChange {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub file_path: String,
    /// `create | modify | delete`
    pub action: String,
    pub actor_type: String,
    pub actor_id: String,
    pub agent_name: Option<String>,
    pub agent_model: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub intent_id: Option<String>,
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
    pub before_content: Option<String>,
    pub after_content: Option<String>,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub metadata: Map<String, Value>,
}

pub fn record_file_change(db: &Db, o: FileChange) -> rusqlite::Result<ChangeProvenance> {
    let mut metadata = o.metadata;
    if let Some(h) = truthy(o.before_hash) {
        metadata.insert("beforeHash".into(), Value::String(h));
    }
    if let Some(h) = truthy(o.after_hash) {
        metadata.insert("afterHash".into(), Value::String(h));
    }
    record(
        db,
        RecordInput {
            workspace_id: o.workspace_id,
            project_id: o.project_id,
            actor_type: o.actor_type,
            actor_id: o.actor_id,
            agent_name: truthy(o.agent_name),
            agent_model: truthy(o.agent_model),
            run_id: truthy(o.run_id),
            task_id: truthy(o.task_id),
            intent_id: truthy(o.intent_id),
            tool_name: truthy(o.tool_name),
            tool_call_id: truthy(o.tool_call_id),
            target_type: "file".into(),
            target_identifier: o.file_path,
            action: o.action,
            before_state: o.before_content,
            after_state: o.after_content,
            metadata,
            ..Default::default()
        },
    )
}

/// TASK-PROV-003: a tool execution (arguments, result, duration).
#[derive(Debug, Clone, Default)]
pub struct ToolCall {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub tool_name: String,
    pub tool_call_id: String,
    /// Defaults to `execute`.
    pub action: Option<String>,
    /// Defaults to `agent`.
    pub actor_type: Option<String>,
    pub actor_id: String,
    pub agent_name: Option<String>,
    pub agent_model: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub intent_id: Option<String>,
    pub input_args: Option<Map<String, Value>>,
    pub output_result: Option<Value>,
    pub duration_ms: Option<i64>,
    pub metadata: Map<String, Value>,
}

pub fn record_tool_call(db: &Db, o: ToolCall) -> rusqlite::Result<ChangeProvenance> {
    let mut metadata = o.metadata;
    if let Some(args) = o.input_args {
        metadata.insert("inputArgs".into(), Value::Object(args));
    }
    if let Some(out) = &o.output_result {
        metadata.insert("outputResult".into(), out.clone());
    }
    if let Some(d) = o.duration_ms {
        metadata.insert("durationMs".into(), Value::from(d));
    }
    record(
        db,
        RecordInput {
            workspace_id: o.workspace_id,
            project_id: o.project_id,
            actor_type: o.actor_type.unwrap_or_else(|| "agent".into()),
            actor_id: o.actor_id,
            agent_name: truthy(o.agent_name),
            agent_model: truthy(o.agent_model),
            run_id: truthy(o.run_id),
            task_id: truthy(o.task_id),
            intent_id: truthy(o.intent_id),
            tool_name: Some(o.tool_name),
            tool_call_id: Some(o.tool_call_id.clone()),
            target_type: "tool_call".into(),
            target_identifier: o.tool_call_id,
            action: o.action.unwrap_or_else(|| "execute".into()),
            after_state: o.output_result.map(|v| v.to_string()),
            metadata,
            ..Default::default()
        },
    )
}

/// TASK-PROV-004: a verification check correlated with its run.
#[derive(Debug, Clone, Default)]
pub struct VerificationEvent {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub verification_run_id: String,
    pub task_type: String,
    pub command: Option<String>,
    /// `passed | failed | running | stale`
    pub status: String,
    pub exit_code: Option<i64>,
    pub output_summary: Option<String>,
    pub actor_type: Option<String>,
    pub actor_id: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub metadata: Map<String, Value>,
}

pub fn record_verification(db: &Db, o: VerificationEvent) -> rusqlite::Result<ChangeProvenance> {
    let mut metadata = o.metadata;
    metadata.insert("taskType".into(), Value::String(o.task_type));
    if let Some(cmd) = truthy(o.command) {
        metadata.insert("command".into(), Value::String(cmd));
    }
    if let Some(code) = o.exit_code {
        metadata.insert("exitCode".into(), Value::from(code));
    }
    record(
        db,
        RecordInput {
            workspace_id: o.workspace_id,
            project_id: o.project_id,
            actor_type: o.actor_type.unwrap_or_else(|| "system".into()),
            actor_id: o.actor_id.unwrap_or_else(|| "verification-engine".into()),
            run_id: truthy(o.run_id),
            task_id: truthy(o.task_id),
            target_type: "verification".into(),
            target_identifier: o.verification_run_id.clone(),
            action: "verify".into(),
            verification_run_id: Some(o.verification_run_id),
            verification_status: Some(o.status),
            after_state: truthy(o.output_summary),
            metadata,
            ..Default::default()
        },
    )
}

/// Best-effort wrapper: provenance must never fail the operation it describes.
pub fn record_verification_quiet(db: &Db, o: VerificationEvent) {
    if let Err(e) = record_verification(db, o) {
        log::warn!("verification provenance was not recorded: {e}");
    }
}

#[derive(Debug, Clone, Default)]
pub struct QueryFilter {
    pub workspace_id: String,
    pub target_type: Option<String>,
    pub target_identifier: Option<String>,
    pub actor_type: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub fn query(db: &Db, f: &QueryFilter) -> rusqlite::Result<(Vec<ChangeProvenance>, i64)> {
    let mut clauses = vec!["workspace_id = ?".to_string()];
    let mut args: Vec<rusqlite::types::Value> = vec![f.workspace_id.clone().into()];
    for (col, val) in [
        ("target_type", &f.target_type),
        ("target_identifier", &f.target_identifier),
        ("actor_type", &f.actor_type),
        ("run_id", &f.run_id),
        ("task_id", &f.task_id),
    ] {
        if let Some(v) = val.as_ref().filter(|v| !v.is_empty()) {
            clauses.push(format!("{col} = ?"));
            args.push(v.clone().into());
        }
    }
    let where_sql = clauses.join(" AND ");
    db.with(|c| {
        let total: i64 =
            c.query_row(&format!("SELECT count(*) FROM change_provenance WHERE {where_sql}"), rusqlite::params_from_iter(args.iter()), |r| r.get(0))?;
        let mut page = args.clone();
        page.push(f.limit.unwrap_or(50).into());
        page.push(f.offset.unwrap_or(0).into());
        let mut stmt = c.prepare(&format!("SELECT * FROM change_provenance WHERE {where_sql} ORDER BY timestamp DESC LIMIT ? OFFSET ?"))?;
        let items = stmt.query_map(rusqlite::params_from_iter(page.iter()), row_to_provenance)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((items, total))
    })
}

pub fn file_history(db: &Db, workspace_id: &str, file_path: &str, limit: Option<i64>) -> rusqlite::Result<Vec<ChangeProvenance>> {
    let filter = QueryFilter {
        workspace_id: workspace_id.into(),
        target_type: Some("file".into()),
        target_identifier: Some(file_path.into()),
        limit: Some(limit.unwrap_or(50)),
        ..Default::default()
    };
    Ok(query(db, &filter)?.0)
}

pub fn by_commit(db: &Db, workspace_id: &str, commit_sha: &str) -> rusqlite::Result<Vec<ChangeProvenance>> {
    db.with(|c| {
        let mut stmt =
            c.prepare("SELECT * FROM change_provenance WHERE workspace_id = ?1 AND git_commit_sha = ?2 ORDER BY timestamp DESC")?;
        let rows = stmt.query_map(params![workspace_id, commit_sha], row_to_provenance)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub total_events: i64,
    pub user_events: i64,
    pub agent_events: i64,
    pub file_changes: i64,
    pub tool_executions: i64,
    pub verification_events: i64,
    pub git_events: i64,
}

pub fn stats(db: &Db, workspace_id: &str) -> rusqlite::Result<Stats> {
    db.with(|c| {
        c.query_row(
            "SELECT count(*),
                    coalesce(sum(actor_type = 'user'), 0), coalesce(sum(actor_type = 'agent'), 0),
                    coalesce(sum(target_type = 'file'), 0), coalesce(sum(target_type = 'tool_call'), 0),
                    coalesce(sum(target_type = 'verification'), 0), coalesce(sum(target_type = 'git_revision'), 0)
             FROM change_provenance WHERE workspace_id = ?1",
            [workspace_id],
            |r| {
                Ok(Stats {
                    total_events: r.get(0)?,
                    user_events: r.get(1)?,
                    agent_events: r.get(2)?,
                    file_changes: r.get(3)?,
                    tool_executions: r.get(4)?,
                    verification_events: r.get(5)?,
                    git_events: r.get(6)?,
                })
            },
        )
    })
}

// ------------------------------------------------------------------ requests

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordRequest {
    workspace_id: String,
    actor_type: String,
    actor_id: String,
    agent_name: Option<String>,
    agent_model: Option<String>,
    run_id: Option<String>,
    task_id: Option<String>,
    intent_id: Option<String>,
    tool_name: Option<String>,
    tool_call_id: Option<String>,
    target_type: String,
    target_identifier: String,
    action: String,
    before_state: Option<String>,
    after_state: Option<String>,
    verification_run_id: Option<String>,
    verification_status: Option<String>,
    git_commit_sha: Option<String>,
    git_branch: Option<String>,
    metadata: Option<Map<String, Value>>,
}

impl RecordRequest {
    fn validate(&self) -> IpcResult<()> {
        required("workspaceId", &self.workspace_id)?;
        one_of("actorType", &self.actor_type, &ACTOR_TYPES)?;
        required("actorId", &self.actor_id)?;
        one_of("targetType", &self.target_type, &TARGET_TYPES)?;
        required("targetIdentifier", &self.target_identifier)?;
        one_of("action", &self.action, &ACTIONS)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryRequest {
    workspace_id: String,
    target_type: Option<String>,
    target_identifier: Option<String>,
    actor_type: Option<String>,
    run_id: Option<String>,
    task_id: Option<String>,
    limit: Option<f64>,
    offset: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileHistoryRequest {
    workspace_id: String,
    file_path: String,
    limit: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ByCommitRequest {
    workspace_id: String,
    commit_sha: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Serialize)]
struct RecordResponse {
    provenance: ChangeProvenance,
}

#[derive(Serialize)]
struct QueryResponse {
    items: Vec<ChangeProvenance>,
    total: i64,
}

#[derive(Serialize)]
struct HistoryResponse {
    history: Vec<ChangeProvenance>,
}

#[derive(Serialize)]
struct ItemsResponse {
    items: Vec<ChangeProvenance>,
}

fn opt_positive(field: &str, v: Option<f64>) -> IpcResult<Option<i64>> {
    v.map(|n| int_in(field, n, Some(1.0), None)).transpose()
}

pub fn register(r: &mut Registry) {
    r.add("provenance:record", |ctx: Ctx, req: RecordRequest| async move {
        req.validate()?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let provenance = record(
            &ctx.core.db,
            RecordInput {
                workspace_id: ws.workspace_id,
                project_id: Some(ws.project_id),
                actor_type: req.actor_type,
                actor_id: req.actor_id,
                agent_name: truthy(req.agent_name),
                agent_model: truthy(req.agent_model),
                run_id: truthy(req.run_id),
                task_id: truthy(req.task_id),
                intent_id: truthy(req.intent_id),
                tool_name: truthy(req.tool_name),
                tool_call_id: truthy(req.tool_call_id),
                target_type: req.target_type,
                target_identifier: req.target_identifier,
                action: req.action,
                before_state: req.before_state,
                after_state: req.after_state,
                verification_run_id: truthy(req.verification_run_id),
                verification_status: truthy(req.verification_status),
                git_commit_sha: truthy(req.git_commit_sha),
                git_branch: truthy(req.git_branch),
                metadata: req.metadata.unwrap_or_default(),
                timestamp: None,
            },
        )?;
        Ok(RecordResponse { provenance })
    });

    r.add("provenance:query", |ctx: Ctx, req: QueryRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("targetType", &req.target_type, &TARGET_TYPES)?;
        opt_one_of("actorType", &req.actor_type, &ACTOR_TYPES)?;
        let limit = opt_positive("limit", req.limit)?;
        let offset = req.offset.map(|n| int_in("offset", n, Some(0.0), None)).transpose()?;
        require_active(&ctx, &req.workspace_id)?;
        let filter = QueryFilter {
            workspace_id: req.workspace_id,
            target_type: req.target_type,
            target_identifier: req.target_identifier,
            actor_type: req.actor_type,
            run_id: req.run_id,
            task_id: req.task_id,
            limit,
            offset,
        };
        let (items, total) = query(&ctx.core.db, &filter)?;
        Ok(QueryResponse { items, total })
    });

    r.add("provenance:getFileHistory", |ctx: Ctx, req: FileHistoryRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("filePath", &req.file_path)?;
        let limit = opt_positive("limit", req.limit)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(HistoryResponse { history: file_history(&ctx.core.db, &req.workspace_id, &req.file_path, limit)? })
    });

    r.add("provenance:getByCommit", |ctx: Ctx, req: ByCommitRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("commitSha", &req.commit_sha)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(ItemsResponse { items: by_commit(&ctx.core.db, &req.workspace_id, &req.commit_sha)? })
    });

    r.add("provenance:getStats", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(stats(&ctx.core.db, &req.workspace_id)?)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;

    #[test]
    fn records_queries_and_counts() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let file = record_file_change(
            &db,
            FileChange {
                workspace_id: "ws1".into(),
                file_path: "src/a.ts".into(),
                action: "modify".into(),
                actor_type: "agent".into(),
                actor_id: "agent-1".into(),
                run_id: Some("run-1".into()),
                agent_name: Some(String::new()),
                before_content: Some(String::new()),
                after_content: Some("x".into()),
                after_hash: Some("abc".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(file.project_id, "p1");
        assert_eq!(file.agent_name, None);
        assert_eq!(file.before_state.as_deref(), Some(""));
        assert_eq!(file.metadata["afterHash"], "abc");
        let json = serde_json::to_value(&file).unwrap();
        assert!(json.get("agentName").is_none());
        assert_eq!(json["targetType"], "file");

        record_verification(
            &db,
            VerificationEvent {
                workspace_id: "ws1".into(),
                verification_run_id: "verify-1".into(),
                task_type: "test".into(),
                status: "passed".into(),
                exit_code: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        record_tool_call(
            &db,
            ToolCall {
                workspace_id: "ws1".into(),
                tool_name: "write_file".into(),
                tool_call_id: "tc-1".into(),
                actor_id: "agent-1".into(),
                output_result: Some(serde_json::json!({ "ok": true })),
                ..Default::default()
            },
        )
        .unwrap();

        let s = stats(&db, "ws1").unwrap();
        assert_eq!(
            s,
            Stats { total_events: 3, user_events: 0, agent_events: 2, file_changes: 1, tool_executions: 1, verification_events: 1, git_events: 0 }
        );
        let (items, total) = query(&db, &QueryFilter { workspace_id: "ws1".into(), actor_type: Some("agent".into()), limit: Some(1), ..Default::default() }).unwrap();
        assert_eq!((items.len(), total), (1, 2));
        assert_eq!(file_history(&db, "ws1", "src/a.ts", None).unwrap().len(), 1);
        assert!(by_commit(&db, "ws1", "deadbeef").unwrap().is_empty());
        assert_eq!(serde_json::to_value(&s).unwrap()["verificationEvents"], 1);
    }
}
