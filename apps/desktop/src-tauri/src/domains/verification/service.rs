//! Verification service (port of `verification/verificationService.ts`, `verificationGraph.ts`,
//! `verificationRunner.ts`): runs the project's checks, persists jobs and evidence, caches
//! passed graph stages, records provenance and reports every status change to a listener
//! (wired to the `verification:statusChanged` event in `init`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::cache::{self, CacheEntry, CacheStats, VerificationCache};
use super::command::{self, RunOutcome, NOOP_COMMAND};
use super::diagnostics::{self, DiagnosticEntry};
use crate::db::{now_ms, Db};
use crate::domains::checks::{parse_object, project_id_for_workspace};
use crate::domains::provenance;
use crate::error::{IpcError, IpcResult};

pub const TASK_TYPES: [&str; 6] = ["lint", "typecheck", "test", "build", "custom", "human_review"];
/// Single runs (`verification:run`, agent runs). Generous: a project's typecheck or tests can
/// take minutes on a slow or busy laptop, and running out of time is not a failure.
pub const RUN_TIMEOUT: Duration = Duration::from_secs(180);
/// Graph stages.
pub const GRAPH_STAGE_TIMEOUT: Duration = Duration::from_secs(120);

/// Mirrors `verificationJobSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationJob {
    pub job_id: String,
    pub workspace_id: String,
    pub task_type: String,
    pub command: String,
    pub status: String,
    pub output: String,
    pub exit_code: Option<i64>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub diagnostics: Vec<DiagnosticEntry>,
}

/// Mirrors `verificationEvidenceSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationEvidence {
    pub evidence_id: String,
    pub workspace_id: String,
    pub task_type: String,
    pub reviewer_id: String,
    pub decision: String,
    pub notes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub metadata: Value,
    pub created_at: i64,
}

/// Mirrors `verificationGraphNodeSchema`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub node_id: String,
    pub task_type: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub affects_files: Option<Vec<String>>,
}

/// Mirrors `verificationRunGraphResponse`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphResult {
    pub jobs: Vec<VerificationJob>,
    pub all_passed: bool,
    pub cached_count: u64,
    pub blocked_count: u64,
}

pub type StatusListener = Arc<dyn Fn(&VerificationJob) + Send + Sync>;

/// Long-lived state: cache, running jobs (aborted on shutdown) and the status listener.
pub struct VerificationService {
    cache: Mutex<VerificationCache>,
    active: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    listener: Option<StatusListener>,
}

impl VerificationService {
    pub fn new(listener: Option<StatusListener>) -> Self {
        Self { cache: Mutex::new(VerificationCache::default()), active: Mutex::new(HashMap::new()), listener }
    }

    fn notify(&self, job: &VerificationJob) {
        if let Some(l) = &self.listener {
            l(job);
        }
    }

    /// Jobs currently executing (used to defer update restarts).
    pub fn active_job_count(&self) -> usize {
        self.active.lock().len()
    }

    pub fn cache_stats(&self) -> CacheStats {
        self.cache.lock().stats()
    }

    /// Kills every running verification process (app exit).
    pub fn shutdown(&self) {
        for (_, handle) in self.active.lock().drain() {
            handle.abort();
        }
    }

    /// Runs one command in its own task so `shutdown` can abort it (dropping the task kills
    /// the child process).
    async fn run_tracked(&self, job_id: &str, cmd: &str, root: &Path, timeout: Duration) -> RunOutcome {
        let (cmd, root) = (cmd.to_string(), root.to_path_buf());
        let handle = tokio::spawn(async move { command::run(&cmd, &root, timeout).await });
        self.active.lock().insert(job_id.to_string(), handle.abort_handle());
        let result = handle.await;
        self.active.lock().remove(job_id);
        result.unwrap_or_else(|_| RunOutcome { exit_code: None, output: "Verification was cancelled.".into(), duration_ms: 0, timed_out: false })
    }
}

fn row_to_job(r: &Row<'_>, root: &Path) -> rusqlite::Result<VerificationJob> {
    let output: String = r.get("output")?;
    Ok(VerificationJob {
        job_id: r.get("job_id")?,
        workspace_id: r.get("workspace_id")?,
        task_type: r.get("task_type")?,
        command: r.get("command")?,
        status: r.get("status")?,
        diagnostics: diagnostics::parse(&output, root),
        output,
        exit_code: r.get("exit_code")?,
        started_at: r.get("started_at")?,
        ended_at: r.get("ended_at")?,
    })
}

fn insert_job(db: &Db, job: &VerificationJob) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO verification_runs (job_id, workspace_id, task_type, command, status, output, exit_code, started_at, ended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![job.job_id, job.workspace_id, job.task_type, job.command, job.status, job.output, job.exit_code, job.started_at, job.ended_at],
        )
    })?;
    Ok(())
}

/// A finished check's status: `passed`, `failed`, or `timed_out` (ran out of time: no verdict).
fn status_of(outcome: &RunOutcome) -> &'static str {
    if outcome.passed() {
        "passed"
    } else if outcome.timed_out {
        "timed_out"
    } else {
        "failed"
    }
}

fn record_provenance(db: &Db, job: &VerificationJob, metadata: Map<String, Value>) {
    if job.status != "passed" && job.status != "failed" {
        return;
    }
    provenance::record_verification_quiet(
        db,
        provenance::VerificationEvent {
            workspace_id: job.workspace_id.clone(),
            verification_run_id: job.job_id.clone(),
            task_type: job.task_type.clone(),
            command: Some(job.command.clone()),
            status: job.status.clone(),
            exit_code: job.exit_code,
            output_summary: Some(crate::domains::checks::truncate_chars(&job.output, 500).to_string()),
            metadata,
            ..Default::default()
        },
    );
}

/// The project's script for a task type from `package.json` (`npm test`, `npm run lint`,
/// `npm run typecheck`, `npm run build`), else a no-op check. The scripts themselves are
/// repository content: they run only because a human or agent asked for verification.
pub async fn resolve_default_command(root: &Path, task_type: &str) -> String {
    let script = match task_type {
        "test" => "test",
        "lint" => "lint",
        "typecheck" => "typecheck",
        "build" => "build",
        _ => return NOOP_COMMAND.into(),
    };
    let pkg: Option<Value> = tokio::fs::read_to_string(root.join("package.json")).await.ok().and_then(|raw| serde_json::from_str(&raw).ok());
    let has = pkg.as_ref().and_then(|p| p.get("scripts")).and_then(|s| s.get(script)).is_some_and(|v| !v.is_null() && v != "");
    match (has, script) {
        (true, "test") => "npm test".into(),
        (true, s) => format!("npm run {s}"),
        (false, _) => NOOP_COMMAND.into(),
    }
}

/// The checks an agent run verifies its work with (owner decision, G8): the project's
/// typecheck, then its tests, each only when the project defines it (`package.json` scripts).
/// Empty when it has neither.
pub const AGENT_CHECKS: [&str; 2] = ["typecheck", "test"];

pub async fn agent_checks(root: &Path) -> Vec<&'static str> {
    let mut checks = Vec::new();
    for task_type in AGENT_CHECKS {
        if resolve_default_command(root, task_type).await != NOOP_COMMAND {
            checks.push(task_type);
        }
    }
    checks
}

fn check_task_type(t: &str) -> IpcResult<()> {
    if TASK_TYPES.contains(&t) { Ok(()) } else { Err(IpcError::invalid(format!("taskType must be one of: {}.", TASK_TYPES.join(", ")))) }
}

pub struct RunRequest {
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub task_type: String,
    /// `None`/empty: the project's default for `task_type`.
    pub command: Option<String>,
}

/// TASK-VERIFY-001..004: runs one check, persists it (`running` → `passed`/`failed`/`timed_out`),
/// records provenance and emits both states. Invalid command lines are rejected with
/// `INVALID_PAYLOAD`; a command that cannot start yields a `failed` job, one that runs out of
/// time a `timed_out` job (not a verdict on the code, and never counted as passed).
pub async fn run_verification(db: &Db, svc: &VerificationService, req: RunRequest) -> IpcResult<VerificationJob> {
    check_task_type(&req.task_type)?;
    let command = match req.command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) => c.to_string(),
        None => resolve_default_command(&req.workspace_root, &req.task_type).await,
    };
    command::split_command_line(&command).map_err(IpcError::invalid)?;

    let mut job = VerificationJob {
        job_id: format!("verify-{}", uuid::Uuid::new_v4()),
        workspace_id: req.workspace_id,
        task_type: req.task_type,
        command,
        status: "running".into(),
        output: String::new(),
        exit_code: None,
        started_at: now_ms(),
        ended_at: None,
        diagnostics: Vec::new(),
    };
    insert_job(db, &job)?;
    svc.notify(&job);

    let outcome = svc.run_tracked(&job.job_id, &job.command, &req.workspace_root, RUN_TIMEOUT).await;
    job.status = status_of(&outcome).into();
    job.exit_code = outcome.exit_code;
    job.ended_at = Some(now_ms());
    job.diagnostics = diagnostics::parse(&outcome.output, &req.workspace_root);
    job.output = outcome.output;
    db.with(|c| {
        c.execute(
            "UPDATE verification_runs SET status = ?1, output = ?2, exit_code = ?3, ended_at = ?4 WHERE job_id = ?5",
            params![job.status, job.output, job.exit_code, job.ended_at, job.job_id],
        )
    })?;
    record_provenance(db, &job, Map::new());
    svc.notify(&job);
    Ok(job)
}

pub struct GraphRequest {
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    /// `None`/empty: typecheck → (lint, test) → build.
    pub nodes: Option<Vec<GraphNode>>,
    pub target_files: Vec<String>,
    pub run_parallel: bool,
}

struct NodeOutcome {
    node_id: String,
    status: String,
    job: VerificationJob,
    cached: bool,
}

/// TASK-VERIFY-021/022: runs a DAG of checks. Ready nodes run up to 4 at a time (1 when not
/// parallel); a node whose dependency failed or was blocked is `blocked`; cycles/unknown
/// dependencies end as `blocked`; passed results are cached (TASK-VERIFY-025).
pub async fn run_graph(db: &Db, svc: &VerificationService, req: GraphRequest) -> IpcResult<GraphResult> {
    let root = req.workspace_root.clone();
    let mut nodes = req.nodes.unwrap_or_default();
    if nodes.is_empty() {
        let mk = |id: &str, deps: &[&str]| GraphNode {
            node_id: id.into(),
            task_type: id.into(),
            command: None,
            depends_on: deps.iter().map(|d| d.to_string()).collect(),
            affects_files: None,
        };
        nodes = vec![mk("typecheck", &[]), mk("lint", &["typecheck"]), mk("test", &["typecheck"]), mk("build", &["lint", "test"])];
    }
    // Resolve and validate every command before anything runs.
    let mut commands: HashMap<String, String> = HashMap::new();
    for n in &nodes {
        if n.node_id.is_empty() {
            return Err(IpcError::invalid("nodeId must not be empty."));
        }
        check_task_type(&n.task_type)?;
        let cmd = match n.command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => c.to_string(),
            None => resolve_default_command(&root, &n.task_type).await,
        };
        command::split_command_line(&cmd).map_err(|e| IpcError::invalid(format!("Node \"{}\": {e}", n.node_id)))?;
        commands.insert(n.node_id.clone(), cmd);
    }

    let order: Vec<String> = nodes.iter().map(|n| n.node_id.clone()).collect();
    let by_id: HashMap<String, GraphNode> = nodes.iter().map(|n| (n.node_id.clone(), n.clone())).collect();
    let mut status: HashMap<String, String> = order.iter().map(|id| (id.clone(), "unknown".to_string())).collect();
    let mut completed: HashSet<String> = HashSet::new();
    let mut jobs: Vec<VerificationJob> = Vec::new();
    let (mut cached_count, mut blocked_count) = (0u64, 0u64);
    let max_concurrency = if req.run_parallel { 4 } else { 1 };
    let total = by_id.len();

    while completed.len() < total {
        let mut seen = HashSet::new();
        let ready: Vec<&GraphNode> = order
            .iter()
            .filter(|id| seen.insert((*id).clone()) && status[*id] == "unknown")
            .map(|id| &by_id[id])
            .filter(|n| n.depends_on.iter().all(|d| completed.contains(d)))
            .collect();
        if ready.is_empty() {
            // Cycle or unknown dependency: everything left is blocked.
            for id in &order {
                if completed.insert(id.clone()) {
                    status.insert(id.clone(), "blocked".into());
                    blocked_count += 1;
                }
            }
            break;
        }

        let mut to_run = Vec::new();
        for node in ready {
            let upstream_failed = node.depends_on.iter().any(|d| matches!(status.get(d).map(String::as_str), Some("failed") | Some("timed_out") | Some("blocked")));
            if !upstream_failed {
                to_run.push(node);
                continue;
            }
            status.insert(node.node_id.clone(), "blocked".into());
            blocked_count += 1;
            completed.insert(node.node_id.clone());
            let now = now_ms();
            let job = VerificationJob {
                job_id: format!("job-{}", uuid::Uuid::new_v4()),
                workspace_id: req.workspace_id.clone(),
                task_type: node.task_type.clone(),
                command: commands[&node.node_id].clone(),
                status: "blocked".into(),
                output: format!("Blocked by upstream dependency failure: {}", node.depends_on.join(", ")),
                exit_code: Some(1),
                started_at: now,
                ended_at: Some(now),
                diagnostics: Vec::new(),
            };
            finish_graph_job(db, svc, &job);
            jobs.push(job);
        }
        if to_run.is_empty() {
            continue;
        }

        let batch: Vec<&GraphNode> = to_run.into_iter().take(max_concurrency).collect();
        for n in &batch {
            status.insert(n.node_id.clone(), "running".into());
        }
        let runs = batch.iter().map(|n| run_node(db, svc, &req.workspace_id, &root, n, &commands[&n.node_id], &req.target_files));
        for outcome in futures_util::future::join_all(runs).await {
            if outcome.cached {
                cached_count += 1;
            }
            status.insert(outcome.node_id.clone(), outcome.status);
            completed.insert(outcome.node_id);
            jobs.push(outcome.job);
        }
    }

    let all_passed = status.values().all(|s| s == "passed" || s == "cached");
    Ok(GraphResult { jobs, all_passed, cached_count, blocked_count })
}

async fn run_node(db: &Db, svc: &VerificationService, workspace_id: &str, root: &Path, node: &GraphNode, cmd: &str, target_files: &[String]) -> NodeOutcome {
    let key = cache::key(workspace_id, &node.task_type, cmd, target_files, None);
    let hit = svc.cache.lock().get(&key);
    if let Some(entry) = hit {
        let now = now_ms();
        let job = VerificationJob {
            job_id: format!("job-{}", uuid::Uuid::new_v4()),
            workspace_id: workspace_id.into(),
            task_type: node.task_type.clone(),
            command: cmd.into(),
            status: "cached".into(),
            output: format!("[Cache Hit] {}", entry.output),
            exit_code: entry.exit_code,
            started_at: now,
            ended_at: Some(now),
            diagnostics: Vec::new(),
        };
        finish_graph_job(db, svc, &job);
        return NodeOutcome { node_id: node.node_id.clone(), status: "passed".into(), job, cached: true };
    }

    let mut job = VerificationJob {
        job_id: format!("job-{}", uuid::Uuid::new_v4()),
        workspace_id: workspace_id.into(),
        task_type: node.task_type.clone(),
        command: cmd.into(),
        status: "running".into(),
        output: String::new(),
        exit_code: None,
        started_at: now_ms(),
        ended_at: None,
        diagnostics: Vec::new(),
    };
    svc.notify(&job);
    let outcome = if node.task_type == "human_review" {
        // Human review is evidence recorded separately; as a stage it never runs a command.
        RunOutcome { exit_code: Some(0), output: format!("Human review required for workspace: {workspace_id}"), duration_ms: 0, timed_out: false }
    } else {
        svc.run_tracked(&job.job_id, cmd, root, GRAPH_STAGE_TIMEOUT).await
    };
    job.status = status_of(&outcome).into();
    job.exit_code = outcome.exit_code;
    job.ended_at = Some(now_ms());
    job.diagnostics = diagnostics::parse(&outcome.output, root);
    job.output = outcome.output.clone();
    if outcome.passed() {
        svc.cache.lock().set(
            CacheEntry {
                cache_key: key,
                task_type: node.task_type.clone(),
                command: cmd.into(),
                exit_code: outcome.exit_code,
                output: outcome.output,
                status: "passed".into(),
                duration_ms: outcome.duration_ms,
                timestamp: 0,
            },
            node.affects_files.as_deref().unwrap_or(&[]),
        );
    }
    finish_graph_job(db, svc, &job);
    NodeOutcome { node_id: node.node_id.clone(), status: job.status.clone(), job, cached: false }
}

fn finish_graph_job(db: &Db, svc: &VerificationService, job: &VerificationJob) {
    if let Err(e) = insert_job(db, job) {
        log::warn!("verification job was not persisted: {e}");
    }
    record_provenance(db, job, Map::new());
    svc.notify(job);
}

pub struct HumanReview {
    pub workspace_id: String,
    /// Defaults to `human_review`.
    pub task_type: Option<String>,
    pub reviewer_id: String,
    /// `approved | rejected`
    pub decision: String,
    pub notes: String,
    pub commit_sha: Option<String>,
    pub metadata: Option<Map<String, Value>>,
}

/// TASK-VERIFY-026: human review as verification evidence (+ a matching job).
pub fn record_human_review(db: &Db, svc: &VerificationService, input: HumanReview) -> IpcResult<(VerificationEvidence, VerificationJob)> {
    let task_type = input.task_type.filter(|t| !t.is_empty()).unwrap_or_else(|| "human_review".into());
    check_task_type(&task_type)?;
    let now = now_ms();
    let approved = input.decision == "approved";
    let project_id = project_id_for_workspace(db, &input.workspace_id)?;
    let metadata = Value::Object(input.metadata.unwrap_or_default());
    let commit_sha = input.commit_sha.filter(|c| !c.is_empty());
    let evidence = VerificationEvidence {
        evidence_id: format!("evid-{}", uuid::Uuid::new_v4()),
        workspace_id: input.workspace_id.clone(),
        task_type: task_type.clone(),
        reviewer_id: input.reviewer_id.clone(),
        decision: input.decision.clone(),
        notes: input.notes.clone(),
        commit_sha,
        metadata,
        created_at: now,
    };
    let output = format!("Human Review by {}: {}\nNotes: {}", input.reviewer_id, input.decision.to_uppercase(), input.notes);
    let job = VerificationJob {
        job_id: format!("verify-{}", uuid::Uuid::new_v4()),
        workspace_id: input.workspace_id,
        task_type,
        command: format!("human_review:{}", input.reviewer_id),
        status: if approved { "passed" } else { "failed" }.into(),
        output: output.clone(),
        exit_code: Some(if approved { 0 } else { 1 }),
        started_at: now,
        ended_at: Some(now),
        diagnostics: Vec::new(),
    };
    db.tx(|tx| {
        tx.execute(
            "INSERT INTO verification_evidence (evidence_id, project_id, workspace_id, task_type, reviewer_id, decision, notes,
               commit_sha, metadata_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                evidence.evidence_id,
                project_id,
                evidence.workspace_id,
                evidence.task_type,
                evidence.reviewer_id,
                evidence.decision,
                evidence.notes,
                evidence.commit_sha,
                evidence.metadata.to_string(),
                evidence.created_at
            ],
        )?;
        tx.execute(
            "INSERT INTO verification_runs (job_id, workspace_id, task_type, command, status, output, exit_code, started_at, ended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![job.job_id, job.workspace_id, job.task_type, job.command, job.status, job.output, job.exit_code, job.started_at, job.ended_at],
        )
    })?;
    let mut meta = Map::new();
    meta.insert("evidenceId".into(), Value::String(evidence.evidence_id.clone()));
    meta.insert("reviewerId".into(), Value::String(evidence.reviewer_id.clone()));
    provenance::record_verification_quiet(
        db,
        provenance::VerificationEvent {
            workspace_id: job.workspace_id.clone(),
            verification_run_id: job.job_id.clone(),
            task_type: job.task_type.clone(),
            status: job.status.clone(),
            exit_code: job.exit_code,
            output_summary: Some(output),
            metadata: meta,
            ..Default::default()
        },
    );
    svc.notify(&job);
    Ok((evidence, job))
}

pub fn get_evidence(db: &Db, workspace_id: &str) -> rusqlite::Result<Vec<VerificationEvidence>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM verification_evidence WHERE workspace_id = ?1 ORDER BY created_at DESC")?;
        let rows = stmt
            .query_map([workspace_id], |r| {
                Ok(VerificationEvidence {
                    evidence_id: r.get("evidence_id")?,
                    workspace_id: r.get("workspace_id")?,
                    task_type: r.get("task_type")?,
                    reviewer_id: r.get("reviewer_id")?,
                    decision: r.get("decision")?,
                    notes: r.get("notes")?,
                    commit_sha: r.get::<_, Option<String>>("commit_sha")?.filter(|c| !c.is_empty()),
                    metadata: parse_object(&r.get::<_, String>("metadata_json")?),
                    created_at: r.get("created_at")?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

pub fn get_latest(db: &Db, workspace_id: &str, root: &Path) -> rusqlite::Result<Option<VerificationJob>> {
    db.with(|c| {
        c.query_row(
            "SELECT * FROM verification_runs WHERE workspace_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1",
            [workspace_id],
            |r| row_to_job(r, root),
        )
        .optional()
    })
}

/// The 20 most recent jobs.
pub fn list(db: &Db, workspace_id: &str, root: &Path) -> rusqlite::Result<Vec<VerificationJob>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM verification_runs WHERE workspace_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 20")?;
        let rows = stmt.query_map([workspace_id], |r| row_to_job(r, root))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

/// TASK-VERIFY-005/024: a workspace change makes the latest passed/cached result `stale`
/// (emitted) and drops cache entries tied to the changed file.
pub fn invalidate_on_workspace_change(db: &Db, svc: &VerificationService, workspace_id: &str, root: &Path, changed_file: Option<&str>) -> rusqlite::Result<()> {
    if let Some(mut latest) = get_latest(db, workspace_id, root)? {
        if latest.status == "passed" || latest.status == "cached" {
            db.with(|c| c.execute("UPDATE verification_runs SET status = 'stale' WHERE job_id = ?1", [&latest.job_id]))?;
            latest.status = "stale".into();
            svc.notify(&latest);
        }
    }
    if let Some(f) = changed_file {
        svc.cache.lock().invalidate_for_file(f);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::{seed, temp_dir};

    fn setup() -> (Db, PathBuf, Arc<Mutex<Vec<String>>>, VerificationService) {
        let root = temp_dir("conflux-verify");
        let db = Db::memory().unwrap();
        seed(&db, &root.to_string_lossy());
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let svc = VerificationService::new(Some(Arc::new(move |job: &VerificationJob| sink.lock().push(job.status.clone()))));
        (db, root, events, svc)
    }

    fn run_req(root: &Path, task: &str, cmd: Option<&str>) -> RunRequest {
        RunRequest { workspace_id: "ws1".into(), workspace_root: root.to_path_buf(), task_type: task.into(), command: cmd.map(Into::into) }
    }

    #[cfg(windows)]
    const TSC_FAIL: &str = "powershell -NoProfile -NonInteractive -Command \"Write-Output 'src/index.ts(3,10): error TS2322: Bad type.'; exit 1\"";
    #[cfg(not(windows))]
    const TSC_FAIL: &str = "sh -c \"echo 'src/index.ts(3,10): error TS2322: Bad type.'; exit 1\"";

    /// A check that ran out of time is `timed_out`: neither passed nor a failure of the code.
    #[test]
    fn a_timed_out_check_is_its_own_status() {
        let outcome = |exit_code, timed_out| RunOutcome { exit_code, output: String::new(), duration_ms: 0, timed_out };
        assert_eq!(status_of(&outcome(Some(0), false)), "passed");
        assert_eq!(status_of(&outcome(Some(1), false)), "failed");
        assert_eq!(status_of(&outcome(None, false)), "failed");
        assert_eq!(status_of(&outcome(None, true)), "timed_out");
        assert!(RUN_TIMEOUT >= Duration::from_secs(180));
    }

    #[tokio::test]
    async fn runs_persists_and_goes_stale() {
        let (db, root, events, svc) = setup();
        let job = run_verification(&db, &svc, run_req(&root, "custom", Some("git --version"))).await.unwrap();
        assert_eq!((job.status.as_str(), job.exit_code), ("passed", Some(0)));
        assert!(job.output.contains("git version"));
        assert_eq!(*events.lock(), vec!["running".to_string(), "passed".to_string()]);
        assert_eq!(get_latest(&db, "ws1", &root).unwrap().unwrap().job_id, job.job_id);
        assert_eq!(provenance::stats(&db, "ws1").unwrap().verification_events, 1);

        invalidate_on_workspace_change(&db, &svc, "ws1", &root, Some("src/a.ts")).unwrap();
        assert_eq!(get_latest(&db, "ws1", &root).unwrap().unwrap().status, "stale");
        assert_eq!(events.lock().last().unwrap(), "stale");

        let failed = run_verification(&db, &svc, run_req(&root, "typecheck", Some(TSC_FAIL))).await.unwrap();
        assert_eq!(failed.status, "failed");
        assert_eq!(failed.diagnostics.len(), 1, "{}", failed.output);
        assert_eq!(failed.diagnostics[0].relative_path, "src/index.ts");
        assert_eq!(get_latest(&db, "ws1", &root).unwrap().unwrap().diagnostics, failed.diagnostics);
        assert_eq!(list(&db, "ws1", &root).unwrap().len(), 2);

        let rejected = run_verification(&db, &svc, run_req(&root, "custom", Some("git status && rm -rf ."))).await.unwrap_err();
        assert_eq!(rejected.code, "INVALID_PAYLOAD");
        assert_eq!(svc.active_job_count(), 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn default_commands_come_from_package_json() {
        let root = temp_dir("conflux-verify-pkg");
        assert_eq!(resolve_default_command(&root, "test").await, NOOP_COMMAND);
        std::fs::write(root.join("package.json"), r#"{ "scripts": { "test": "vitest", "lint": "eslint ." } }"#).unwrap();
        assert_eq!(resolve_default_command(&root, "test").await, "npm test");
        assert_eq!(resolve_default_command(&root, "lint").await, "npm run lint");
        assert_eq!(resolve_default_command(&root, "build").await, NOOP_COMMAND);
        assert_eq!(resolve_default_command(&root, "custom").await, NOOP_COMMAND);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn an_agent_run_checks_only_what_the_project_defines_typecheck_first() {
        let root = temp_dir("conflux-verify-agent-checks");
        assert!(agent_checks(&root).await.is_empty(), "no package.json: nothing to check");
        std::fs::write(root.join("package.json"), r#"{ "scripts": { "test": "vitest" } }"#).unwrap();
        assert_eq!(agent_checks(&root).await, vec!["test"]);
        std::fs::write(root.join("package.json"), r#"{ "scripts": { "test": "vitest", "typecheck": "tsc --noEmit", "lint": "eslint ." } }"#).unwrap();
        assert_eq!(agent_checks(&root).await, vec!["typecheck", "test"]);
        std::fs::write(root.join("package.json"), r#"{ "scripts": { "typecheck": "", "test": null } }"#).unwrap();
        assert!(agent_checks(&root).await.is_empty(), "empty scripts are not checks");
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn graph_blocks_downstream_and_caches_passes() {
        let (db, root, _events, svc) = setup();
        let node = |id: &str, cmd: &str, deps: &[&str]| GraphNode {
            node_id: id.into(),
            task_type: "custom".into(),
            command: Some(cmd.into()),
            depends_on: deps.iter().map(|d| d.to_string()).collect(),
            affects_files: Some(vec!["src/a.ts".into()]),
        };
        let nodes = vec![
            node("ok", "git --version", &[]),
            node("bad", "git definitely-not-a-subcommand", &["ok"]),
            node("after", "git --version", &["bad"]),
            node("loop-a", "git --version", &["loop-b"]),
            node("loop-b", "git --version", &["loop-a"]),
        ];
        let req = |nodes: Vec<GraphNode>| GraphRequest {
            workspace_id: "ws1".into(),
            workspace_root: root.clone(),
            nodes: Some(nodes),
            target_files: vec![],
            run_parallel: true,
        };
        let result = run_graph(&db, &svc, req(nodes.clone())).await.unwrap();
        assert!(!result.all_passed);
        assert_eq!(result.blocked_count, 3);
        assert_eq!(result.cached_count, 0);
        let statuses: Vec<&str> = result.jobs.iter().map(|j| j.status.as_str()).collect();
        assert_eq!(statuses, vec!["passed", "failed", "blocked"]);

        let again = run_graph(&db, &svc, req(vec![nodes[0].clone()])).await.unwrap();
        assert!(again.all_passed);
        assert_eq!(again.cached_count, 1);
        assert_eq!(again.jobs[0].status, "cached");
        assert!(again.jobs[0].output.starts_with("[Cache Hit]"));
        assert_eq!(svc.cache_stats().hit_count, 1);

        invalidate_on_workspace_change(&db, &svc, "ws1", &root, Some("src/a.ts")).unwrap();
        assert_eq!(svc.cache_stats().total_entries, 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn human_review_is_evidence_and_a_job() {
        let (db, root, events, svc) = setup();
        let (evidence, job) = record_human_review(
            &db,
            &svc,
            HumanReview {
                workspace_id: "ws1".into(),
                task_type: None,
                reviewer_id: "alice".into(),
                decision: "rejected".into(),
                notes: "Needs tests".into(),
                commit_sha: None,
                metadata: None,
            },
        )
        .unwrap();
        assert_eq!((job.status.as_str(), job.exit_code, job.task_type.as_str()), ("failed", Some(1), "human_review"));
        assert_eq!(job.command, "human_review:alice");
        assert!(serde_json::to_value(&evidence).unwrap().get("commitSha").is_none());
        assert_eq!(get_evidence(&db, "ws1").unwrap(), vec![evidence]);
        assert_eq!(*events.lock(), vec!["failed".to_string()]);
        let _ = std::fs::remove_dir_all(root);
    }
}
