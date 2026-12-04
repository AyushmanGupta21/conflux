//! `execution:*` channels (port of `ipc/handlers/executionHandlers.ts` and `execution/**`):
//! local / remote / hybrid placement (TASK-EXEC-001..004).
//!
//! Five factors — privacy, resources, risk, latency, tool availability — decide where a run
//! executes; decisions and per-workspace policies persist in SQLite. Remote dispatch and
//! result reconciliation go through `remote_agent::service` (leases, runner state). As in the
//! TS, `executeWithPlacement` records the dispatch/fallback outcome; it does not itself run
//! an agent loop.
//!
//! Errors keep the TS `INTERNAL_ERROR` (with the `PLACEMENT_POLICY_VIOLATION:` /
//! `NO_VIABLE_PLACEMENT:` prefixes); request refinements are `INVALID_PAYLOAD`.

use once_cell::sync::Lazy;
use regex::Regex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::checks::{int_in, opt_one_of, required};
use super::remote_agent::service::{self as remote, AssignRun, Reconcile, Runner};
use crate::db::{now_ms, Db};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

pub const MODES: [&str; 3] = ["local", "remote", "hybrid"];

static SENSITIVE_FILES: Lazy<Vec<Regex>> = Lazy::new(|| {
    [r"(?i)^\.env(\..+)?$", r"(?i)\.git(/|\\)", r"(?i)\.ssh(/|\\)", r"(?i)id_rsa", r"(?i)id_ed25519", r"(?i)\.pem$", r"(?i)\.key$", r"(?i)credentials\.json$", r"(?i)secret"]
        .iter()
        .map(|p| Regex::new(p).expect("valid pattern"))
        .collect()
});
const REMOTE_EXCLUSIVE: [&str; 5] = ["gpu:compute", "cuda:runtime", "docker:isolated", "k8s:deploy", "sandbox:heavy"];
const LOCAL_EXCLUSIVE: [&str; 4] = ["editor:activeBuffer", "workspace:liveState", "ui:dialog", "os:credentialVault"];

// ------------------------------------------------------------------ types

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FactorScores {
    pub privacy: f64,
    pub resource: f64,
    pub risk: f64,
    pub latency: f64,
    pub tool_availability: f64,
}

/// Mirrors `executionFactorEvaluationSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FactorEvaluation {
    pub privacy_verdict: String,
    pub resource_verdict: String,
    pub risk_verdict: String,
    pub latency_verdict: String,
    pub tool_availability_verdict: String,
    pub scores: FactorScores,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HybridPlan {
    pub local_steps: Vec<String>,
    pub remote_steps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
}

/// Mirrors `executionPlacementDecisionSchema` (absent optionals are omitted like the TS).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlacementDecision {
    pub id: String,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub target_mode: String,
    pub actual_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_runner_id: Option<String>,
    pub fallback_occurred: bool,
    pub fallback_reason: Option<String>,
    pub explanation: String,
    pub evaluation: FactorEvaluation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hybrid_plan: Option<HybridPlan>,
    pub created_at: i64,
}

/// Mirrors `workspacePlacementPolicySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePolicy {
    pub workspace_id: String,
    pub default_mode: String,
    pub strict_privacy: bool,
    pub max_local_cpu_percent: f64,
    pub max_local_memory_mb: f64,
    pub prefer_gpu_remote: bool,
    pub allow_fallbacks: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct PolicyPatch {
    pub default_mode: Option<String>,
    pub strict_privacy: Option<bool>,
    pub max_local_cpu_percent: Option<f64>,
    pub max_local_memory_mb: Option<f64>,
    pub prefer_gpu_remote: Option<bool>,
    pub allow_fallbacks: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct ExecutionIntent {
    pub run_id: String,
    pub agent_id: String,
    pub instruction: Option<String>,
    pub task_id: Option<String>,
    pub workspace_id: Option<String>,
    pub required_capabilities: Vec<String>,
    pub required_tools: Vec<String>,
    pub is_interactive: Option<bool>,
    pub files_to_access: Vec<String>,
    pub estimated_duration_sec: Option<f64>,
    pub force_mode: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HostTelemetry {
    pub cpu_usage_percent: f64,
    pub free_memory_mb: f64,
    pub total_memory_mb: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlacementResult {
    pub target_mode: String,
    pub explanation: String,
    pub evaluation: FactorEvaluation,
    pub target_runner_id: Option<String>,
    pub hybrid_plan: Option<HybridPlan>,
}

pub fn host_telemetry() -> HostTelemetry {
    let load = sysinfo::System::load_average().map(|l| l.one).unwrap_or(0.0);
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let (free, total) = match sysinfo::System::new() {
        Ok(mut sys) => {
            sys.refresh_memory();
            (sys.available_memory() as f64 / (1024.0 * 1024.0), sys.total_memory() as f64 / (1024.0 * 1024.0))
        }
        Err(_) => (0.0, 0.0),
    };
    HostTelemetry { cpu_usage_percent: ((load / cpus) * 100.0).round().min(100.0), free_memory_mb: free.round(), total_memory_mb: total.round() }
}

fn idle_online_runners(db: &Db) -> Vec<Runner> {
    remote::list_runners(db, Some("online"), None).unwrap_or_default().into_iter().filter(|r| r.current_run_id.is_none()).collect()
}

// ------------------------------------------------------------------ policy engine (TASK-EXEC-002)

/// `ExecutionPlacementPolicy.evaluatePlacement`.
pub fn evaluate(intent: &ExecutionIntent, policy: &WorkspacePolicy, telemetry: HostTelemetry, idle: &[Runner]) -> Result<PlacementResult, String> {
    let touches_sensitive = intent.files_to_access.iter().any(|f| SENSITIVE_FILES.iter().any(|p| p.is_match(f)));
    let (privacy_verdict, privacy_score) = if touches_sensitive {
        ("force_local", 100.0)
    } else if policy.strict_privacy {
        ("force_local", 85.0)
    } else {
        ("allow_remote", 20.0)
    };

    let overloaded = telemetry.cpu_usage_percent > policy.max_local_cpu_percent || telemetry.free_memory_mb < 512.0;
    let duration = intent.estimated_duration_sec.unwrap_or(0.0);
    let (resource_verdict, resource_score) = if overloaded || duration > 90.0 {
        if idle.is_empty() { ("insufficient_capacity", 65.0) } else { ("remote_preferred", 85.0) }
    } else {
        ("local_preferred", 20.0)
    };

    let caps = &intent.required_capabilities;
    let has = |c: &str| caps.iter().any(|x| x == c);
    let (risk_verdict, risk_score) = if has("system:destroy") || has("docker:root") || has("terminal:unrestricted") {
        ("high_isolate_remote", 90.0)
    } else if caps.iter().any(|c| c.starts_with("network:") || c.starts_with("fs:write")) {
        ("medium_review", 40.0)
    } else {
        ("low_local_safe", 10.0)
    };

    let (latency_verdict, latency_score) =
        if intent.is_interactive == Some(false) || duration > 60.0 { ("batch_remote_tolerant", 75.0) } else { ("interactive_local", 15.0) };

    let needs_remote = caps.iter().any(|c| REMOTE_EXCLUSIVE.contains(&c.as_str())) || (policy.prefer_gpu_remote && has("gpu"));
    let needs_local = caps.iter().any(|c| LOCAL_EXCLUSIVE.contains(&c.as_str()));
    let (tool_verdict, tool_score) = match (needs_remote, needs_local) {
        (true, true) => ("both_available", 95.0),
        (true, false) => ("remote_only", 90.0),
        (false, true) => ("local_only", 10.0),
        (false, false) => ("both_available", 50.0),
    };

    let evaluation = FactorEvaluation {
        privacy_verdict: privacy_verdict.into(),
        resource_verdict: resource_verdict.into(),
        risk_verdict: risk_verdict.into(),
        latency_verdict: latency_verdict.into(),
        tool_availability_verdict: tool_verdict.into(),
        scores: FactorScores { privacy: privacy_score, resource: resource_score, risk: risk_score, latency: latency_score, tool_availability: tool_score },
        summary: format!("Privacy: {privacy_verdict}, Resource: {resource_verdict}, Risk: {risk_verdict}, Latency: {latency_verdict}, Tools: {tool_verdict}"),
    };
    let first_idle = idle.first().map(|r| r.id.clone());
    let result = |mode: &str, explanation: String, runner: Option<String>, plan: Option<HybridPlan>| PlacementResult {
        target_mode: mode.into(),
        explanation,
        evaluation: evaluation.clone(),
        target_runner_id: runner,
        hybrid_plan: plan,
    };

    if let Some(forced) = &intent.force_mode {
        if forced == "remote" && privacy_verdict == "force_local" {
            return Err("PLACEMENT_POLICY_VIOLATION: Remote placement was forced, but task accesses sensitive local files protected under workspace privacy policy.".into());
        }
        return Ok(result(
            forced,
            format!("Execution target mode explicitly forced to '{forced}'."),
            if forced == "remote" { first_idle } else { None },
            None,
        ));
    }

    if (needs_remote && needs_local) || (touches_sensitive && needs_remote) {
        return Ok(result(
            "hybrid",
            "Hybrid execution topology: sensitive file preparation and local editor integration will run locally, while heavy computation executes on remote runner.".into(),
            first_idle.clone(),
            Some(HybridPlan {
                local_steps: vec!["Prepare workspace context".into(), "Access local files".into(), "Aggregate final results".into()],
                remote_steps: vec!["Execute compute-intensive steps".into(), "Run containerized sandbox execution".into()],
                runner_id: first_idle,
            }),
        ));
    }
    if privacy_verdict == "force_local" {
        return Ok(result("local", "Task confined to local environment due to privacy policy / sensitive files.".into(), None, None));
    }
    if tool_verdict == "local_only" {
        return Ok(result("local", "Required tools are exclusively available on the local host machine.".into(), None, None));
    }
    if tool_verdict == "remote_only" {
        let eligible = idle.iter().find(|r| caps.iter().all(|c| r.capabilities.contains(c) || !REMOTE_EXCLUSIVE.contains(&c.as_str())));
        if let Some(r) = eligible {
            return Ok(result("remote", format!("Task requires remote-exclusive capabilities. Dispatched to runner '{}'.", r.name), Some(r.id.clone()), None));
        }
    }
    if risk_verdict == "high_isolate_remote" && first_idle.is_some() {
        return Ok(result("remote", "High-risk execution quarantined remotely to protect local host security.".into(), first_idle, None));
    }
    if resource_verdict == "remote_preferred" && first_idle.is_some() {
        return Ok(result("remote", "Local host resource load exceeds threshold; offloading execution to available remote runner.".into(), first_idle, None));
    }
    let mode = policy.default_mode.clone();
    let runner = if mode == "remote" { first_idle } else { None };
    Ok(result(&mode, format!("Standard task routed via default workspace policy ({mode})."), runner, None))
}

// ------------------------------------------------------------------ fallback (TASK-EXEC-003/004)

#[derive(Debug, Clone, PartialEq)]
pub struct Fallback {
    pub actual_mode: String,
    pub target_runner_id: Option<String>,
    pub fallback_reason: String,
    pub explanation: String,
}

pub fn remote_to_local(evaluation: &FactorEvaluation, reason: &str) -> Result<Fallback, String> {
    if evaluation.risk_verdict == "high_isolate_remote" {
        return Err(format!(
            "PLACEMENT_POLICY_VIOLATION: Cannot safely fall back to local execution: task contains high-risk operations requiring remote isolation ({reason})."
        ));
    }
    Ok(Fallback {
        actual_mode: "local".into(),
        target_runner_id: None,
        fallback_reason: reason.into(),
        explanation: format!("Automated failover from remote to local host execution: {reason}."),
    })
}

pub fn local_to_remote(evaluation: &FactorEvaluation, reason: &str, idle: &[Runner]) -> Result<Fallback, String> {
    if evaluation.privacy_verdict == "force_local" {
        return Err(format!("PLACEMENT_POLICY_VIOLATION: Cannot fall back to remote execution: task accesses sensitive local files under privacy policy ({reason})."));
    }
    let runner = idle
        .first()
        .ok_or_else(|| format!("NO_VIABLE_PLACEMENT: Local execution failed ({reason}), and no remote runners are currently online to accept the fallback."))?;
    Ok(Fallback {
        actual_mode: "remote".into(),
        target_runner_id: Some(runner.id.clone()),
        fallback_reason: reason.into(),
        explanation: format!("Automated offload from local host to remote runner '{}': {reason}.", runner.name),
    })
}

// ------------------------------------------------------------------ manager (DB)

fn default_policy(workspace_id: &str) -> WorkspacePolicy {
    WorkspacePolicy {
        workspace_id: workspace_id.into(),
        default_mode: "local".into(),
        strict_privacy: true,
        max_local_cpu_percent: 85.0,
        max_local_memory_mb: 4096.0,
        prefer_gpu_remote: true,
        allow_fallbacks: true,
        updated_at: now_ms(),
    }
}

pub fn get_policy(db: &Db, workspace_id: &str) -> WorkspacePolicy {
    db.with(|c| {
        c.query_row("SELECT * FROM placement_policies WHERE workspace_id = ?1", [workspace_id], |r| {
            Ok(WorkspacePolicy {
                workspace_id: r.get("workspace_id")?,
                default_mode: r.get("default_mode")?,
                strict_privacy: r.get::<_, i64>("strict_privacy")? != 0,
                max_local_cpu_percent: r.get("max_local_cpu_percent")?,
                max_local_memory_mb: r.get("max_local_memory_mb")?,
                prefer_gpu_remote: r.get::<_, i64>("prefer_gpu_remote")? != 0,
                allow_fallbacks: r.get::<_, i64>("allow_fallbacks")? != 0,
                updated_at: r.get("updated_at")?,
            })
        })
        .optional()
    })
    .ok()
    .flatten()
    .unwrap_or_else(|| default_policy(workspace_id))
}

pub fn update_policy(db: &Db, workspace_id: &str, patch: &PolicyPatch) -> rusqlite::Result<WorkspacePolicy> {
    let mut p = get_policy(db, workspace_id);
    if let Some(v) = &patch.default_mode {
        p.default_mode = v.clone();
    }
    if let Some(v) = patch.strict_privacy {
        p.strict_privacy = v;
    }
    if let Some(v) = patch.max_local_cpu_percent {
        p.max_local_cpu_percent = v;
    }
    if let Some(v) = patch.max_local_memory_mb {
        p.max_local_memory_mb = v;
    }
    if let Some(v) = patch.prefer_gpu_remote {
        p.prefer_gpu_remote = v;
    }
    if let Some(v) = patch.allow_fallbacks {
        p.allow_fallbacks = v;
    }
    p.updated_at = now_ms();
    db.with(|c| {
        c.execute(
            "INSERT INTO placement_policies (workspace_id, default_mode, strict_privacy, max_local_cpu_percent, max_local_memory_mb, prefer_gpu_remote, allow_fallbacks, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(workspace_id) DO UPDATE SET default_mode = excluded.default_mode, strict_privacy = excluded.strict_privacy,
               max_local_cpu_percent = excluded.max_local_cpu_percent, max_local_memory_mb = excluded.max_local_memory_mb,
               prefer_gpu_remote = excluded.prefer_gpu_remote, allow_fallbacks = excluded.allow_fallbacks, updated_at = excluded.updated_at",
            params![p.workspace_id, p.default_mode, p.strict_privacy, p.max_local_cpu_percent, p.max_local_memory_mb, p.prefer_gpu_remote, p.allow_fallbacks, p.updated_at],
        )
    })?;
    Ok(p)
}

fn row_to_decision(r: &Row<'_>) -> rusqlite::Result<PlacementDecision> {
    let evaluation: String = r.get("evaluation_json")?;
    let plan: Option<String> = r.get("hybrid_plan_json")?;
    Ok(PlacementDecision {
        id: r.get("id")?,
        run_id: r.get("run_id")?,
        task_id: r.get("task_id")?,
        target_mode: r.get("target_mode")?,
        actual_mode: r.get("actual_mode")?,
        target_runner_id: r.get("target_runner_id")?,
        fallback_occurred: r.get::<_, i64>("fallback_occurred")? != 0,
        fallback_reason: r.get("fallback_reason")?,
        explanation: r.get("explanation")?,
        evaluation: serde_json::from_str(&evaluation)
            .map_err(|e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e)))?,
        hybrid_plan: plan.and_then(|p| serde_json::from_str(&p).ok()),
        created_at: r.get("created_at")?,
    })
}

fn insert_decision(db: &Db, d: &PlacementDecision) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO execution_placements (id, run_id, task_id, target_mode, actual_mode, target_runner_id, fallback_occurred, fallback_reason,
               explanation, evaluation_json, hybrid_plan_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                d.id,
                d.run_id,
                d.task_id,
                d.target_mode,
                d.actual_mode,
                d.target_runner_id,
                d.fallback_occurred,
                d.fallback_reason,
                d.explanation,
                serde_json::to_string(&d.evaluation).unwrap_or_default(),
                d.hybrid_plan.as_ref().map(|p| serde_json::to_string(p).unwrap_or_default()),
                d.created_at
            ],
        )
    })?;
    Ok(())
}

/// Evaluates (with live host telemetry unless given) and persists a decision.
pub fn evaluate_placement(db: &Db, intent: &ExecutionIntent, telemetry: Option<HostTelemetry>) -> Result<PlacementDecision, String> {
    let workspace = intent.workspace_id.as_deref().filter(|w| !w.is_empty()).unwrap_or("default");
    let policy = get_policy(db, workspace);
    let idle = idle_online_runners(db);
    let r = evaluate(intent, &policy, telemetry.unwrap_or_else(host_telemetry), &idle)?;
    let decision = PlacementDecision {
        id: uuid::Uuid::new_v4().to_string(),
        run_id: intent.run_id.clone(),
        task_id: intent.task_id.clone(),
        target_mode: r.target_mode.clone(),
        actual_mode: r.target_mode,
        target_runner_id: r.target_runner_id,
        fallback_occurred: false,
        fallback_reason: None,
        explanation: r.explanation,
        evaluation: r.evaluation,
        hybrid_plan: r.hybrid_plan,
        created_at: now_ms(),
    };
    if let Err(e) = insert_decision(db, &decision) {
        log::warn!("failed to persist placement decision: {e}");
    }
    Ok(decision)
}

pub fn placement_for_run(db: &Db, run_id: &str) -> Option<PlacementDecision> {
    db.with(|c| c.query_row("SELECT * FROM execution_placements WHERE run_id = ?1 ORDER BY rowid LIMIT 1", [run_id], row_to_decision).optional()).ok().flatten()
}

pub fn placement_history(db: &Db, limit: Option<i64>, target_mode: Option<&str>, fallback_only: bool) -> Vec<PlacementDecision> {
    let rows: Vec<PlacementDecision> = db
        .with(|c| c.prepare("SELECT * FROM execution_placements ORDER BY created_at DESC, rowid DESC")?.query_map([], row_to_decision)?.collect())
        .unwrap_or_default();
    rows.into_iter()
        .filter(|d| target_mode.is_none_or(|m| d.target_mode == m))
        .filter(|d| !fallback_only || d.fallback_occurred)
        .take(limit.map(|l| l as usize).unwrap_or(usize::MAX))
        .collect()
}

fn record_fallback(db: &Db, d: &PlacementDecision) {
    let _ = db.with(|c| {
        c.execute(
            "UPDATE execution_placements SET actual_mode = ?1, fallback_occurred = ?2, fallback_reason = ?3, explanation = ?4 WHERE id = ?5",
            params![d.actual_mode, d.fallback_occurred, d.fallback_reason, d.explanation, d.id],
        )
    });
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionOutcome {
    pub decision: PlacementDecision,
    pub executed_mode: String,
    pub success: bool,
    pub output: String,
}

fn dispatch_and_reconcile(db: &Db, intent: &ExecutionIntent, summary: impl FnOnce(&Runner) -> String, tool_calls: i64) -> Result<(Runner, String), String> {
    let caps = if intent.required_capabilities.is_empty() { vec!["terminal:exec".to_string()] } else { intent.required_capabilities.clone() };
    let started = now_ms();
    let (runner, lease) = remote::dispatch_run(db, AssignRun { run_id: intent.run_id.clone(), required_capabilities: caps, required_tags: None, lease_duration_seconds: None })?;
    let output = summary(&runner);
    remote::reconcile_result(
        db,
        Reconcile {
            run_id: intent.run_id.clone(),
            runner_id: runner.id.clone(),
            lease_token: lease.token,
            status: "completed".into(),
            output_summary: output.clone(),
            artifacts: vec![],
            tool_calls_count: tool_calls,
            duration_ms: (now_ms() - started).max(0),
        },
    )?;
    Ok((runner, output))
}

/// `executeWithPlacement`: decide, dispatch remotely when chosen (falling back to local when
/// the policy allows), or coordinate a hybrid plan.
pub fn execute_with_placement(db: &Db, intent: &ExecutionIntent, telemetry: Option<HostTelemetry>) -> Result<ExecutionOutcome, String> {
    let mut decision = evaluate_placement(db, intent, telemetry)?;
    let workspace = intent.workspace_id.as_deref().filter(|w| !w.is_empty()).unwrap_or("default");
    let policy = get_policy(db, workspace);
    let mut executed_mode = decision.target_mode.clone();
    let label = intent.instruction.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| intent.run_id.clone());
    let attempt: Result<String, String> = match executed_mode.as_str() {
        "local" => Ok(format!("Executed task '{label}' locally.")),
        "remote" => match dispatch_and_reconcile(db, intent, |r| format!("Dispatched task to remote runner '{}'.", r.name), 1) {
            Ok((_, output)) => Ok(output),
            Err(remote_err) if policy.allow_fallbacks => remote_to_local(&decision.evaluation, &remote_err).map(|fb| {
                executed_mode = fb.actual_mode.clone();
                decision.actual_mode = fb.actual_mode;
                decision.fallback_occurred = true;
                decision.fallback_reason = Some(fb.fallback_reason);
                decision.explanation.push_str(&format!(" [FALLBACK: {}]", fb.explanation));
                record_fallback(db, &decision);
                format!("Executed locally after remote runner failover: {remote_err}.")
            }),
            Err(remote_err) => Err(remote_err),
        },
        "hybrid" => {
            let plan = decision
                .hybrid_plan
                .get_or_insert_with(|| HybridPlan { local_steps: vec!["Prepare workspace".into(), "Read files".into()], remote_steps: vec!["Execute compute".into()], runner_id: None })
                .clone();
            execute_hybrid(db, intent, &plan).map(|h| h.combined_output)
        }
        _ => Ok(String::new()),
    };
    let (success, output) = match attempt {
        Ok(o) => (true, o),
        Err(e) => (false, e),
    };
    Ok(ExecutionOutcome { decision, executed_mode, success, output })
}

#[derive(Debug, Clone, PartialEq)]
pub struct HybridResult {
    pub executed_steps: Vec<String>,
    pub local_output: String,
    pub remote_output: String,
    pub combined_output: String,
}

/// `HybridExecutionCoordinator.executeHybrid` (TASK-EXEC-001).
pub fn execute_hybrid(db: &Db, intent: &ExecutionIntent, plan: &HybridPlan) -> Result<HybridResult, String> {
    let mut steps: Vec<String> = plan.local_steps.iter().map(|s| format!("[LOCAL] {s}")).collect();
    let local_output = format!("Completed {} local preparation steps.", plan.local_steps.len());
    let mut remote_output = String::new();
    if !plan.remote_steps.is_empty() {
        let n = plan.remote_steps.len();
        let (runner, output) = dispatch_and_reconcile(db, intent, |r| format!("Remote runner '{}' processed {n} compute steps.", r.name), n as i64)?;
        steps.extend(plan.remote_steps.iter().map(|s| format!("[REMOTE on {}] {s}", runner.name)));
        remote_output = output;
    }
    Ok(HybridResult { executed_steps: steps, combined_output: format!("{local_output} | {remote_output}"), local_output, remote_output })
}

// ------------------------------------------------------------------ channels

fn internal(e: impl std::fmt::Display) -> IpcError {
    IpcError::internal(e.to_string())
}

fn mode(field: &str, v: &Option<String>) -> IpcResult<()> {
    opt_one_of(field, v, &MODES)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntentRequest {
    run_id: String,
    agent_id: String,
    instruction: Option<String>,
    task_id: Option<String>,
    workspace_id: Option<String>,
    required_capabilities: Option<Vec<String>>,
    required_tools: Option<Vec<String>>,
    is_interactive: Option<bool>,
    files_to_access: Option<Vec<String>>,
    estimated_duration_sec: Option<f64>,
    force_mode: Option<String>,
}

impl IntentRequest {
    fn into_intent(self, require_instruction: bool) -> IpcResult<ExecutionIntent> {
        required("runId", &self.run_id)?;
        required("agentId", &self.agent_id)?;
        if require_instruction {
            required("instruction", self.instruction.as_deref().ok_or_else(|| IpcError::invalid("instruction is required."))?)?;
        }
        mode("forceMode", &self.force_mode)?;
        if self.estimated_duration_sec.is_some_and(|d| !d.is_finite()) {
            return Err(IpcError::invalid("estimatedDurationSec must be a number."));
        }
        Ok(ExecutionIntent {
            run_id: self.run_id,
            agent_id: self.agent_id,
            instruction: self.instruction,
            task_id: self.task_id,
            workspace_id: self.workspace_id,
            required_capabilities: self.required_capabilities.unwrap_or_default(),
            required_tools: self.required_tools.unwrap_or_default(),
            is_interactive: self.is_interactive,
            files_to_access: self.files_to_access.unwrap_or_default(),
            estimated_duration_sec: self.estimated_duration_sec,
            force_mode: self.force_mode,
        })
    }
}

#[derive(Serialize)]
struct DecisionResponse {
    decision: PlacementDecision,
}

#[derive(Serialize)]
struct OptionalDecisionResponse {
    decision: Option<PlacementDecision>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryRequest {
    limit: Option<f64>,
    target_mode: Option<String>,
    fallback_only: Option<bool>,
}

#[derive(Serialize)]
struct HistoryResponse {
    decisions: Vec<PlacementDecision>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Serialize)]
struct PolicyResponse {
    policy: WorkspacePolicy,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePolicyRequest {
    workspace_id: String,
    default_mode: Option<String>,
    strict_privacy: Option<bool>,
    max_local_cpu_percent: Option<f64>,
    max_local_memory_mb: Option<f64>,
    prefer_gpu_remote: Option<bool>,
    allow_fallbacks: Option<bool>,
}

impl UpdatePolicyRequest {
    fn patch(&self) -> IpcResult<PolicyPatch> {
        required("workspaceId", &self.workspace_id)?;
        mode("defaultMode", &self.default_mode)?;
        if self.max_local_cpu_percent.is_some_and(|v| !v.is_finite() || !(0.0..=100.0).contains(&v)) {
            return Err(IpcError::invalid("maxLocalCpuPercent must be between 0 and 100."));
        }
        if self.max_local_memory_mb.is_some_and(|v| !v.is_finite() || v <= 0.0) {
            return Err(IpcError::invalid("maxLocalMemoryMb must be a positive number."));
        }
        Ok(PolicyPatch {
            default_mode: self.default_mode.clone(),
            strict_privacy: self.strict_privacy,
            max_local_cpu_percent: self.max_local_cpu_percent,
            max_local_memory_mb: self.max_local_memory_mb,
            prefer_gpu_remote: self.prefer_gpu_remote,
            allow_fallbacks: self.allow_fallbacks,
        })
    }
}

pub fn register(r: &mut Registry) {
    r.add("execution:evaluatePlacement", |ctx: Ctx, req: IntentRequest| async move {
        let intent = req.into_intent(false)?;
        let core = ctx.core.clone();
        let decision = tokio::task::spawn_blocking(move || evaluate_placement(&core.db, &intent, None)).await.map_err(internal)?.map_err(IpcError::internal)?;
        Ok(DecisionResponse { decision })
    });

    r.add("execution:getPlacementDecision", |ctx: Ctx, req: RunRequest| async move {
        required("runId", &req.run_id)?;
        Ok(OptionalDecisionResponse { decision: placement_for_run(&ctx.core.db, &req.run_id) })
    });

    r.add("execution:listPlacementHistory", |ctx: Ctx, req: HistoryRequest| async move {
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()?;
        mode("targetMode", &req.target_mode)?;
        Ok(HistoryResponse { decisions: placement_history(&ctx.core.db, limit, req.target_mode.as_deref(), req.fallback_only.unwrap_or(false)) })
    });

    r.add("execution:getPolicy", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        Ok(PolicyResponse { policy: get_policy(&ctx.core.db, &req.workspace_id) })
    });

    r.add("execution:updatePolicy", |ctx: Ctx, req: UpdatePolicyRequest| async move {
        let patch = req.patch()?;
        Ok(PolicyResponse { policy: update_policy(&ctx.core.db, &req.workspace_id, &patch).map_err(internal)? })
    });

    r.add("execution:executeWithPlacement", |ctx: Ctx, req: IntentRequest| async move {
        let intent = req.into_intent(true)?;
        let core = ctx.core.clone();
        tokio::task::spawn_blocking(move || execute_with_placement(&core.db, &intent, None)).await.map_err(internal)?.map_err(IpcError::internal)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::remote_agent::service::{register_runner, RegisterRunner};
    use serde_json::Value;

    const CALM: HostTelemetry = HostTelemetry { cpu_usage_percent: 10.0, free_memory_mb: 8000.0, total_memory_mb: 16000.0 };
    const BUSY: HostTelemetry = HostTelemetry { cpu_usage_percent: 99.0, free_memory_mb: 100.0, total_memory_mb: 16000.0 };

    fn intent(caps: &[&str], files: &[&str]) -> ExecutionIntent {
        ExecutionIntent {
            run_id: "run-x".into(),
            agent_id: "agent-1".into(),
            required_capabilities: caps.iter().map(|s| s.to_string()).collect(),
            files_to_access: files.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    fn relaxed(db: &Db) -> WorkspacePolicy {
        update_policy(db, "default", &PolicyPatch { strict_privacy: Some(false), ..Default::default() }).unwrap()
    }

    fn runner(db: &Db, caps: &[&str]) -> Runner {
        register_runner(db, RegisterRunner { name: "gpu-box".into(), tags: None, capabilities: Some(caps.iter().map(|s| s.to_string()).collect()), environment: None }).unwrap().0
    }

    #[test]
    fn privacy_forces_local_and_blocks_forced_remote() {
        let db = Db::memory().unwrap();
        let policy = relaxed(&db);
        let r = evaluate(&intent(&[], &[".env"]), &policy, CALM, &[]).unwrap();
        assert_eq!((r.target_mode.as_str(), r.evaluation.privacy_verdict.as_str(), r.evaluation.scores.privacy), ("local", "force_local", 100.0));
        let mut forced = intent(&[], &["config/secret.yaml"]);
        forced.force_mode = Some("remote".into());
        assert!(evaluate(&forced, &policy, CALM, &[]).unwrap_err().starts_with("PLACEMENT_POLICY_VIOLATION:"));
    }

    #[test]
    fn resources_risk_and_hybrid() {
        let db = Db::memory().unwrap();
        let policy = relaxed(&db);
        let r = runner(&db, &["gpu:compute", "terminal:exec"]);
        let idle = idle_online_runners(&db);
        let busy = evaluate(&intent(&[], &[]), &policy, BUSY, &idle).unwrap();
        assert_eq!((busy.target_mode.as_str(), busy.target_runner_id.as_deref()), ("remote", Some(r.id.as_str())));
        let none = evaluate(&intent(&[], &[]), &policy, BUSY, &[]).unwrap();
        assert_eq!((none.target_mode.as_str(), none.evaluation.resource_verdict.as_str()), ("local", "insufficient_capacity"));
        let risky = evaluate(&intent(&["system:destroy"], &[]), &policy, CALM, &idle).unwrap();
        assert_eq!((risky.target_mode.as_str(), risky.evaluation.risk_verdict.as_str()), ("remote", "high_isolate_remote"));
        let hybrid = evaluate(&intent(&["gpu:compute", "editor:activeBuffer"], &[]), &policy, CALM, &idle).unwrap();
        assert_eq!(hybrid.target_mode, "hybrid");
        assert_eq!(hybrid.hybrid_plan.unwrap().runner_id.as_deref(), Some(r.id.as_str()));
        let gpu = evaluate(&intent(&["gpu:compute"], &[]), &policy, CALM, &idle).unwrap();
        assert!(gpu.explanation.contains("Dispatched to runner 'gpu-box'"));
    }

    #[test]
    fn fallbacks() {
        let db = Db::memory().unwrap();
        let policy = relaxed(&db);
        let safe = evaluate(&intent(&[], &[]), &policy, CALM, &[]).unwrap().evaluation;
        assert_eq!(remote_to_local(&safe, "runner disconnected").unwrap().actual_mode, "local");
        let risky = evaluate(&intent(&["docker:root"], &[]), &policy, CALM, &[]).unwrap().evaluation;
        assert!(remote_to_local(&risky, "x").is_err());
        assert!(local_to_remote(&safe, "oom", &[]).unwrap_err().starts_with("NO_VIABLE_PLACEMENT:"));
        let r = runner(&db, &["terminal:exec"]);
        assert_eq!(local_to_remote(&safe, "oom", &idle_online_runners(&db)).unwrap().target_runner_id, Some(r.id));
        let private = evaluate(&intent(&[], &["id_rsa"]), &policy, CALM, &[]).unwrap().evaluation;
        assert!(local_to_remote(&private, "oom", &[]).unwrap_err().starts_with("PLACEMENT_POLICY_VIOLATION:"));
    }

    #[test]
    fn manager_persists_policies_decisions_and_fails_over() {
        let db = Db::memory().unwrap();
        assert!(get_policy(&db, "ws1").strict_privacy);
        let p = update_policy(&db, "ws1", &PolicyPatch { default_mode: Some("remote".into()), max_local_cpu_percent: Some(70.5), ..Default::default() }).unwrap();
        assert_eq!(get_policy(&db, "ws1"), p);
        update_policy(&db, "default", &PolicyPatch { strict_privacy: Some(false), default_mode: Some("remote".into()), ..Default::default() }).unwrap();

        let mut i = intent(&[], &[]);
        i.instruction = Some("build".into());
        i.task_id = Some("task-1".into());
        let d = evaluate_placement(&db, &i, Some(CALM)).unwrap();
        assert_eq!(placement_for_run(&db, "run-x").unwrap(), d);
        let json = serde_json::to_value(&d).unwrap();
        assert!(json.get("targetRunnerId").is_none() && json.get("hybridPlan").is_none());
        assert_eq!(json["fallbackReason"], Value::Null);

        // No runner online: remote dispatch fails and falls back to local.
        let out = execute_with_placement(&db, &i, Some(CALM)).unwrap();
        assert!(out.success);
        assert_eq!((out.executed_mode.as_str(), out.decision.fallback_occurred), ("local", true));
        assert!(out.output.starts_with("Executed locally after remote runner failover:"));
        assert_eq!(placement_history(&db, None, None, true).len(), 1);
        assert_eq!(placement_history(&db, Some(1), Some("remote"), false).len(), 1);

        // With a runner, the dispatch is reconciled.
        runner(&db, &["terminal:exec"]);
        let mut j = i.clone();
        j.run_id = "run-y".into();
        let out = execute_with_placement(&db, &j, Some(CALM)).unwrap();
        assert_eq!((out.executed_mode.as_str(), out.output.as_str()), ("remote", "Dispatched task to remote runner 'gpu-box'."));
    }

    #[test]
    fn hybrid_coordinator_dispatches_remote_steps() {
        let db = Db::memory().unwrap();
        runner(&db, &["terminal:exec"]);
        let plan = HybridPlan { local_steps: vec!["Read files".into()], remote_steps: vec!["Compile".into(), "Test".into()], runner_id: None };
        let h = execute_hybrid(&db, &intent(&[], &[]), &plan).unwrap();
        assert_eq!(h.executed_steps, vec!["[LOCAL] Read files", "[REMOTE on gpu-box] Compile", "[REMOTE on gpu-box] Test"]);
        assert_eq!(h.combined_output, "Completed 1 local preparation steps. | Remote runner 'gpu-box' processed 2 compute steps.");
    }

    #[test]
    fn request_refinements() {
        let parse = |v: serde_json::Value| serde_json::from_value::<UpdatePolicyRequest>(v).unwrap().patch();
        assert!(parse(serde_json::json!({ "workspaceId": "w", "maxLocalCpuPercent": 50 })).is_ok());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "maxLocalCpuPercent": 101 })).is_err());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "maxLocalMemoryMb": 0 })).is_err());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "defaultMode": "cloud" })).is_err());
        let intent = |v: serde_json::Value| serde_json::from_value::<IntentRequest>(v).unwrap().into_intent(true);
        assert!(intent(serde_json::json!({ "runId": "r", "agentId": "a", "instruction": "x" })).is_ok());
        assert!(intent(serde_json::json!({ "runId": "r", "agentId": "a" })).is_err());
        assert!(intent(serde_json::json!({ "runId": "r", "agentId": "a", "instruction": "x", "forceMode": "cloud" })).is_err());
    }
}
