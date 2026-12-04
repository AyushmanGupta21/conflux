//! `resource:*` channels (port of `ipc/handlers/resourceHandlers.ts`, `resource/resourceTypes.ts`,
//! `resource/agentResourceManager.ts`, `resource/resourceMonitor.ts`, `resource/budgetEnforcer.ts`
//! and `resource/agentConcurrencyQueue.ts`).
//!
//! Budgets, violations and the concurrency queue persist in SQLite (`agent_resource_*`); the
//! per-run usage trackers live in memory. The agent runtime feeds the trackers (one tool call
//! per executed tool, disk bytes per `write_file`), so the recovery guard's tool-call and
//! process budgets apply to real runs (the Electron runtime never started a tracker).
//!
//! Errors keep the TS `INTERNAL_ERROR`; request refinements are `INVALID_PAYLOAD`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::checks::{int_in, one_of, required};
use crate::db::{now_ms, Db};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

pub const SCOPE_TYPES: [&str; 2] = ["workspace", "run"];
pub const DEFAULT_MAX_CONCURRENT: usize = 3;

// ------------------------------------------------------------------ types

/// Mirrors `agentResourceBudgetSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceBudget {
    pub id: String,
    pub scope_type: String,
    pub scope_id: String,
    pub max_cpu_percent: f64,
    pub max_memory_mb: f64,
    pub max_processes: i64,
    pub max_tool_calls: i64,
    pub runtime_timeout_ms: i64,
    pub max_network_requests: i64,
    pub max_disk_write_bytes: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `agentResourceUsageSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceUsage {
    pub run_id: String,
    pub cpu_percent: f64,
    pub memory_mb: f64,
    pub active_processes: i64,
    pub tool_calls: i64,
    pub elapsed_ms: i64,
    pub network_requests: i64,
    pub disk_write_bytes: i64,
    pub sampled_at: i64,
}

/// Mirrors `resourceBudgetViolationSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Violation {
    pub id: String,
    pub run_id: String,
    pub resource_type: String,
    pub limit: f64,
    pub actual: f64,
    pub action: String,
    pub message: String,
    pub timestamp: i64,
}

/// Mirrors `agentQueueItemSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: String,
    pub run_id: String,
    pub agent_id: String,
    pub workspace_id: String,
    pub priority: i64,
    pub status: String,
    pub queued_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueStatus {
    pub active_runs_count: i64,
    pub queued_runs_count: i64,
    pub max_concurrent: i64,
    pub items: Vec<QueueItem>,
}

#[derive(Debug, Clone, Default)]
pub struct BudgetPatch {
    pub max_cpu_percent: Option<f64>,
    pub max_memory_mb: Option<f64>,
    pub max_processes: Option<i64>,
    pub max_tool_calls: Option<i64>,
    pub runtime_timeout_ms: Option<i64>,
    pub max_network_requests: Option<i64>,
    pub max_disk_write_bytes: Option<i64>,
}

/// `BudgetExceededError` (a terminating violation).
#[derive(Debug, Clone, PartialEq)]
pub struct BudgetExceeded {
    pub resource_type: String,
    pub message: String,
}

fn default_budget(scope_type: &str, scope_id: &str) -> ResourceBudget {
    let now = now_ms();
    ResourceBudget {
        id: format!("default-{scope_type}-{scope_id}"),
        scope_type: scope_type.into(),
        scope_id: scope_id.into(),
        max_cpu_percent: 85.0,
        max_memory_mb: 4096.0,
        max_processes: 5,
        max_tool_calls: 100,
        runtime_timeout_ms: 300_000,
        max_network_requests: 200,
        max_disk_write_bytes: 1024 * 1024 * 1024,
        created_at: now,
        updated_at: now,
    }
}

/// JS number formatting for messages (`90`, not `90.0`).
pub fn js_num(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e15 { format!("{}", x as i64) } else { format!("{x}") }
}

// ------------------------------------------------------------------ budgets (DB)

fn row_to_budget(r: &Row<'_>) -> rusqlite::Result<ResourceBudget> {
    Ok(ResourceBudget {
        id: r.get("id")?,
        scope_type: r.get("scope_type")?,
        scope_id: r.get("scope_id")?,
        max_cpu_percent: r.get("max_cpu_percent")?,
        max_memory_mb: r.get("max_memory_mb")?,
        max_processes: r.get("max_processes")?,
        max_tool_calls: r.get("max_tool_calls")?,
        runtime_timeout_ms: r.get("runtime_timeout_ms")?,
        max_network_requests: r.get("max_network_requests")?,
        max_disk_write_bytes: r.get("max_disk_write_bytes")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

/// The stored budget for a scope, if any.
pub fn stored_budget(db: &Db, scope_type: &str, scope_id: &str) -> rusqlite::Result<Option<ResourceBudget>> {
    db.with(|c| {
        c.query_row(
            "SELECT * FROM agent_resource_budgets WHERE scope_type = ?1 AND scope_id = ?2 LIMIT 1",
            params![scope_type, scope_id],
            row_to_budget,
        )
        .optional()
    })
}

/// The scope's budget, or the defaults (`default-<scope>-<id>`) when none is stored.
pub fn get_budget(db: &Db, scope_type: &str, scope_id: &str) -> ResourceBudget {
    stored_budget(db, scope_type, scope_id).ok().flatten().unwrap_or_else(|| default_budget(scope_type, scope_id))
}

pub fn set_budget(db: &Db, scope_type: &str, scope_id: &str, patch: &BudgetPatch) -> rusqlite::Result<ResourceBudget> {
    let mut b = get_budget(db, scope_type, scope_id);
    if let Some(v) = patch.max_cpu_percent {
        b.max_cpu_percent = v;
    }
    if let Some(v) = patch.max_memory_mb {
        b.max_memory_mb = v;
    }
    if let Some(v) = patch.max_processes {
        b.max_processes = v;
    }
    if let Some(v) = patch.max_tool_calls {
        b.max_tool_calls = v;
    }
    if let Some(v) = patch.runtime_timeout_ms {
        b.runtime_timeout_ms = v;
    }
    if let Some(v) = patch.max_network_requests {
        b.max_network_requests = v;
    }
    if let Some(v) = patch.max_disk_write_bytes {
        b.max_disk_write_bytes = v;
    }
    b.updated_at = now_ms();
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_resource_budgets (id, scope_type, scope_id, max_cpu_percent, max_memory_mb, max_processes, max_tool_calls,
               runtime_timeout_ms, max_network_requests, max_disk_write_bytes, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET max_cpu_percent = excluded.max_cpu_percent, max_memory_mb = excluded.max_memory_mb,
               max_processes = excluded.max_processes, max_tool_calls = excluded.max_tool_calls,
               runtime_timeout_ms = excluded.runtime_timeout_ms, max_network_requests = excluded.max_network_requests,
               max_disk_write_bytes = excluded.max_disk_write_bytes, updated_at = excluded.updated_at",
            params![
                b.id,
                b.scope_type,
                b.scope_id,
                b.max_cpu_percent,
                b.max_memory_mb,
                b.max_processes,
                b.max_tool_calls,
                b.runtime_timeout_ms,
                b.max_network_requests,
                b.max_disk_write_bytes,
                b.created_at,
                b.updated_at
            ],
        )
    })?;
    Ok(b)
}

fn persist_violations(db: &Db, violations: &[Violation]) -> rusqlite::Result<()> {
    db.with(|c| {
        for v in violations {
            c.execute(
                "INSERT INTO agent_resource_violations (id, run_id, resource_type, limit_val, actual_val, action, message, timestamp)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![v.id, v.run_id, v.resource_type, v.limit, v.actual, v.action, v.message, v.timestamp],
            )?;
        }
        Ok(())
    })
}

pub fn list_violations(db: &Db, run_id: Option<&str>, limit: i64) -> Vec<Violation> {
    let map = |r: &Row<'_>| {
        Ok(Violation {
            id: r.get("id")?,
            run_id: r.get("run_id")?,
            resource_type: r.get("resource_type")?,
            limit: r.get("limit_val")?,
            actual: r.get("actual_val")?,
            action: r.get("action")?,
            message: r.get("message")?,
            timestamp: r.get("timestamp")?,
        })
    };
    let result = db.with(|c| match run_id.filter(|r| !r.is_empty()) {
        Some(run) => c
            .prepare("SELECT * FROM agent_resource_violations WHERE run_id = ?1 ORDER BY timestamp DESC LIMIT ?2")?
            .query_map(params![run, limit], map)?
            .collect(),
        None => c.prepare("SELECT * FROM agent_resource_violations ORDER BY timestamp DESC LIMIT ?1")?.query_map([limit], map)?.collect(),
    });
    result.unwrap_or_default()
}

// ------------------------------------------------------------------ enforcer

fn violation(run_id: &str, resource_type: &str, limit: f64, actual: f64, action: &str, message: String, now: i64) -> Violation {
    Violation {
        id: uuid::Uuid::new_v4().to_string(),
        run_id: run_id.into(),
        resource_type: resource_type.into(),
        limit,
        actual,
        action: action.into(),
        message,
        timestamp: now,
    }
}

/// `BudgetEnforcer.evaluate`: warnings near a limit, throttling/termination over it.
pub fn evaluate(usage: &ResourceUsage, b: &ResourceBudget) -> Vec<Violation> {
    let now = now_ms();
    let run = usage.run_id.as_str();
    let mut out = Vec::new();
    let (cpu, max_cpu) = (usage.cpu_percent, b.max_cpu_percent);
    if cpu > max_cpu {
        out.push(violation(run, "cpu", max_cpu, cpu, "throttled", format!("CPU usage ({}%) exceeded budget limit ({}%). Process will be throttled.", js_num(cpu), js_num(max_cpu)), now));
    } else if cpu >= max_cpu * 0.8 {
        out.push(violation(run, "cpu", max_cpu, cpu, "warned", format!("CPU usage ({}%) approaching budget threshold ({}%).", js_num(cpu), js_num(max_cpu)), now));
    }
    let (mem, max_mem) = (usage.memory_mb, b.max_memory_mb);
    if mem > max_mem {
        out.push(violation(
            run,
            "memory",
            max_mem,
            mem,
            "terminated",
            format!("Memory consumption ({}MB) exceeded budget ceiling ({}MB). Terminating to prevent host OOM.", js_num(mem), js_num(max_mem)),
            now,
        ));
    } else if mem >= max_mem * 0.8 {
        out.push(violation(run, "memory", max_mem, mem, "warned", format!("Memory consumption ({}MB) approaching limit ({}MB).", js_num(mem), js_num(max_mem)), now));
    }
    if usage.active_processes > b.max_processes {
        out.push(violation(
            run,
            "processes",
            b.max_processes as f64,
            usage.active_processes as f64,
            "terminated",
            format!("Active child process count ({}) exceeded budget ({}). Potential fork-bomb detected.", usage.active_processes, b.max_processes),
            now,
        ));
    }
    if usage.tool_calls > b.max_tool_calls {
        out.push(violation(
            run,
            "tool_calls",
            b.max_tool_calls as f64,
            usage.tool_calls as f64,
            "terminated",
            format!("Total tool invocations ({}) exceeded limit ({}). Aborting runaway loop.", usage.tool_calls, b.max_tool_calls),
            now,
        ));
    } else if usage.tool_calls as f64 >= (b.max_tool_calls as f64 * 0.8).floor() {
        out.push(violation(
            run,
            "tool_calls",
            b.max_tool_calls as f64,
            usage.tool_calls as f64,
            "warned",
            format!("Tool invocations ({}/{}) nearing budget limit.", usage.tool_calls, b.max_tool_calls),
            now,
        ));
    }
    if usage.elapsed_ms > b.runtime_timeout_ms {
        out.push(violation(
            run,
            "timeout",
            b.runtime_timeout_ms as f64,
            usage.elapsed_ms as f64,
            "terminated",
            format!(
                "Run execution duration ({}s) exceeded timeout ({}s).",
                (usage.elapsed_ms as f64 / 1000.0).round(),
                (b.runtime_timeout_ms as f64 / 1000.0).round()
            ),
            now,
        ));
    }
    if usage.network_requests > b.max_network_requests {
        out.push(violation(
            run,
            "network",
            b.max_network_requests as f64,
            usage.network_requests as f64,
            "throttled",
            format!("Outbound network requests ({}) exceeded quota ({}).", usage.network_requests, b.max_network_requests),
            now,
        ));
    }
    if usage.disk_write_bytes > b.max_disk_write_bytes {
        let mb = |x: i64| (x as f64 / (1024.0 * 1024.0)).round();
        out.push(violation(
            run,
            "disk",
            b.max_disk_write_bytes as f64,
            usage.disk_write_bytes as f64,
            "terminated",
            format!(
                "Total disk write volume ({}MB) exceeded ceiling ({}MB). Terminating to prevent disk saturation.",
                mb(usage.disk_write_bytes),
                mb(b.max_disk_write_bytes)
            ),
            now,
        ));
    }
    out
}

/// `BudgetEnforcer.assertCompliance`: the first terminating violation, if any.
pub fn assert_compliance(usage: &ResourceUsage, b: &ResourceBudget) -> Result<(), BudgetExceeded> {
    match evaluate(usage, b).into_iter().find(|v| v.action == "terminated") {
        Some(v) => Err(BudgetExceeded { resource_type: v.resource_type, message: v.message }),
        None => Ok(()),
    }
}

// ------------------------------------------------------------------ monitor

#[derive(Debug, Clone)]
struct Tracker {
    started_at: i64,
    active_processes: i64,
    tool_calls: i64,
    network_requests: i64,
    disk_write_bytes: i64,
    last_cpu_percent: f64,
    last_memory_mb: f64,
    last_sampled_at: i64,
}

fn host_cpu_percent() -> f64 {
    // `os.loadavg()[0] / cpus` (always 0 on Windows, where load averages do not exist).
    let load = sysinfo::System::load_average().map(|l| l.one).unwrap_or(0.0);
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    ((load / cpus) * 100.0).round().min(100.0)
}

fn app_memory_mb() -> f64 {
    super::telemetry::process_memory_mb().round()
}

// ------------------------------------------------------------------ state

/// Per-run trackers and the queue's in-memory slot set.
pub struct ResourceState {
    trackers: Mutex<HashMap<String, Tracker>>,
    active: Mutex<HashSet<String>>,
    max_concurrent: Mutex<usize>,
}

impl Default for ResourceState {
    fn default() -> Self {
        Self { trackers: Mutex::default(), active: Mutex::default(), max_concurrent: Mutex::new(DEFAULT_MAX_CONCURRENT) }
    }
}

fn row_to_item(r: &Row<'_>) -> rusqlite::Result<QueueItem> {
    Ok(QueueItem {
        id: r.get("id")?,
        run_id: r.get("run_id")?,
        agent_id: r.get("agent_id")?,
        workspace_id: r.get("workspace_id")?,
        priority: r.get("priority")?,
        status: r.get("status")?,
        queued_at: r.get("queued_at")?,
        started_at: r.get("started_at")?,
        completed_at: r.get("completed_at")?,
        error: r.get("error")?,
    })
}

impl ResourceState {
    fn new_tracker(initial_processes: i64) -> Tracker {
        let now = now_ms();
        Tracker {
            started_at: now,
            active_processes: initial_processes,
            tool_calls: 0,
            network_requests: 0,
            disk_write_bytes: 0,
            last_cpu_percent: 0.0,
            last_memory_mb: 0.0,
            last_sampled_at: now,
        }
    }

    fn with_tracker<T>(&self, run_id: &str, f: impl FnOnce(&mut Tracker) -> T) -> T {
        let mut trackers = self.trackers.lock();
        let t = trackers.entry(run_id.to_string()).or_insert_with(|| Self::new_tracker(1));
        f(t)
    }

    pub fn start_tracking(&self, run_id: &str) {
        self.trackers.lock().entry(run_id.to_string()).or_insert_with(|| {
            let mut t = Self::new_tracker(1);
            t.last_memory_mb = app_memory_mb();
            t
        });
    }

    pub fn stop_tracking(&self, run_id: &str) {
        self.trackers.lock().remove(run_id);
    }

    pub fn record_tool_call(&self, run_id: &str) {
        self.with_tracker(run_id, |t| t.tool_calls += 1);
    }

    pub fn record_network_request(&self, run_id: &str) {
        self.with_tracker(run_id, |t| t.network_requests += 1);
    }

    pub fn record_disk_write(&self, run_id: &str, bytes: i64) {
        self.with_tracker(run_id, |t| t.disk_write_bytes += bytes.max(0));
    }

    pub fn record_process_count(&self, run_id: &str, count: i64) {
        self.with_tracker(run_id, |t| t.active_processes = count.max(0));
    }

    fn usage_of(run_id: &str, t: &Tracker, now: i64) -> ResourceUsage {
        ResourceUsage {
            run_id: run_id.into(),
            cpu_percent: t.last_cpu_percent,
            memory_mb: t.last_memory_mb,
            active_processes: t.active_processes,
            tool_calls: t.tool_calls,
            elapsed_ms: now - t.started_at,
            network_requests: t.network_requests,
            disk_write_bytes: t.disk_write_bytes,
            sampled_at: t.last_sampled_at,
        }
    }

    /// Samples CPU and memory now (or uses the overrides) and returns the usage.
    pub fn sample_usage(&self, run_id: &str, cpu: Option<f64>, memory_mb: Option<f64>) -> ResourceUsage {
        let cpu = cpu.unwrap_or_else(host_cpu_percent);
        let memory = memory_mb.unwrap_or_else(app_memory_mb);
        let now = now_ms();
        self.with_tracker(run_id, |t| {
            t.last_cpu_percent = cpu;
            t.last_memory_mb = memory;
            t.last_sampled_at = now;
            let mut u = Self::usage_of(run_id, t, now);
            u.sampled_at = now;
            u
        })
    }

    /// The last sample for a tracked run (`None` when the run is not tracked).
    pub fn usage(&self, run_id: &str) -> Option<ResourceUsage> {
        self.trackers.lock().get(run_id).map(|t| Self::usage_of(run_id, t, now_ms()))
    }

    /// `checkCompliance`: samples, evaluates against the run's budget (else the workspace's)
    /// and persists any violations.
    pub fn check_compliance(&self, db: &Db, run_id: &str, workspace_id: &str, cpu: Option<f64>, memory_mb: Option<f64>) -> Vec<Violation> {
        let usage = self.sample_usage(run_id, cpu, memory_mb);
        // The TS tested for the `default-run-` id prefix, which a budget saved through
        // `resource:setBudget` also keeps; "is a run budget stored" is what it meant.
        let budget = match stored_budget(db, "run", run_id).ok().flatten() {
            Some(b) => b,
            None => get_budget(db, "workspace", workspace_id),
        };
        let violations = evaluate(&usage, &budget);
        if !violations.is_empty() {
            if let Err(e) = persist_violations(db, &violations) {
                log::error!("failed to persist resource violations: {e}");
            }
        }
        violations
    }

    pub fn max_concurrent(&self) -> usize {
        *self.max_concurrent.lock()
    }

    pub fn set_max_concurrent(&self, max: usize) {
        if max > 0 {
            *self.max_concurrent.lock() = max;
        }
    }

    /// Queues a run; it starts at once when a slot is free.
    pub fn enqueue_run(&self, db: &Db, run_id: &str, agent_id: &str, workspace_id: &str, priority: i64) -> (QueueItem, bool) {
        let now = now_ms();
        let can_start = {
            let mut active = self.active.lock();
            let free = active.len() < self.max_concurrent();
            if free {
                active.insert(run_id.to_string());
            }
            free
        };
        let item = QueueItem {
            id: uuid::Uuid::new_v4().to_string(),
            run_id: run_id.into(),
            agent_id: agent_id.into(),
            workspace_id: workspace_id.into(),
            priority,
            status: if can_start { "running" } else { "queued" }.into(),
            queued_at: now,
            started_at: can_start.then_some(now),
            completed_at: None,
            error: None,
        };
        if let Err(e) = db.with(|c| {
            c.execute(
                "INSERT INTO agent_concurrency_queue (id, run_id, agent_id, workspace_id, priority, status, queued_at, started_at, completed_at, error)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
                params![item.id, item.run_id, item.agent_id, item.workspace_id, item.priority, item.status, item.queued_at, item.started_at],
            )
        }) {
            log::error!("failed to persist queue item: {e}");
        }
        (item, can_start)
    }

    /// Releases a run's slot (`completed`, or `failed` with an error) and promotes the next.
    pub fn complete_run(&self, db: &Db, run_id: &str, error: Option<&str>) -> Option<QueueItem> {
        self.active.lock().remove(run_id);
        self.stop_tracking(run_id);
        let now = now_ms();
        let existing = db
            .with(|c| c.query_row("SELECT * FROM agent_concurrency_queue WHERE run_id = ?1 LIMIT 1", [run_id], row_to_item).optional())
            .ok()
            .flatten();
        let updated = existing.map(|mut item| {
            let status = if error.is_some() { "failed" } else { "completed" };
            let _ = db.with(|c| {
                c.execute(
                    "UPDATE agent_concurrency_queue SET status = ?1, completed_at = ?2, error = ?3 WHERE id = ?4",
                    params![status, now, error, item.id],
                )
            });
            item.status = status.into();
            item.completed_at = Some(now);
            item.error = error.map(String::from);
            item
        });
        self.promote_next(db);
        updated
    }

    /// Promotes the highest-priority, oldest queued run when a slot is free.
    pub fn promote_next(&self, db: &Db) -> Option<QueueItem> {
        if self.active.lock().len() >= self.max_concurrent() {
            return None;
        }
        let next = db
            .with(|c| {
                c.query_row("SELECT * FROM agent_concurrency_queue WHERE status = 'queued' ORDER BY priority DESC, queued_at ASC LIMIT 1", [], row_to_item)
                    .optional()
            })
            .ok()
            .flatten()?;
        let now = now_ms();
        db.with(|c| c.execute("UPDATE agent_concurrency_queue SET status = 'running', started_at = ?1 WHERE id = ?2", params![now, next.id]))
            .ok()?;
        self.active.lock().insert(next.run_id.clone());
        Some(QueueItem { status: "running".into(), started_at: Some(now), completed_at: None, error: None, ..next })
    }

    pub fn cancel_queued_run(&self, db: &Db, queue_item_id: &str, reason: Option<&str>) -> Option<QueueItem> {
        let item = db
            .with(|c| c.query_row("SELECT * FROM agent_concurrency_queue WHERE id = ?1", [queue_item_id], row_to_item).optional())
            .ok()
            .flatten()?;
        let now = now_ms();
        let reason = reason.filter(|r| !r.is_empty()).unwrap_or("Cancelled by user").to_string();
        db.with(|c| {
            c.execute(
                "UPDATE agent_concurrency_queue SET status = 'cancelled', completed_at = ?1, error = ?2 WHERE id = ?3",
                params![now, reason, queue_item_id],
            )
        })
        .ok()?;
        self.active.lock().remove(&item.run_id);
        Some(QueueItem { status: "cancelled".into(), completed_at: Some(now), error: Some(reason), ..item })
    }

    pub fn queue_status(&self, db: &Db, workspace_id: Option<&str>) -> QueueStatus {
        let items: rusqlite::Result<Vec<QueueItem>> = db.with(|c| match workspace_id.filter(|w| !w.is_empty()) {
            Some(ws) => c.prepare("SELECT * FROM agent_concurrency_queue WHERE workspace_id = ?1")?.query_map([ws], row_to_item)?.collect(),
            None => c.prepare("SELECT * FROM agent_concurrency_queue")?.query_map([], row_to_item)?.collect(),
        });
        match items {
            Ok(items) => QueueStatus {
                active_runs_count: items.iter().filter(|i| i.status == "running").count() as i64,
                queued_runs_count: items.iter().filter(|i| i.status == "queued").count() as i64,
                max_concurrent: self.max_concurrent() as i64,
                items,
            },
            Err(_) => QueueStatus {
                active_runs_count: self.active.lock().len() as i64,
                queued_runs_count: 0,
                max_concurrent: self.max_concurrent() as i64,
                items: Vec::new(),
            },
        }
    }
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(ResourceState::default()));
}

pub fn state(app: &AppHandle) -> Arc<ResourceState> {
    app.state::<Arc<ResourceState>>().inner().clone()
}

// ------------------------------------------------------------------ channels

fn internal(e: impl std::fmt::Display) -> IpcError {
    IpcError::internal(e.to_string())
}

fn number_in(field: &str, v: f64, min: f64, max: f64) -> IpcResult<f64> {
    if !v.is_finite() || v < min || v > max {
        return Err(IpcError::invalid(format!("{field} must be between {min} and {max}.")));
    }
    Ok(v)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    run_id: String,
}

#[derive(Serialize)]
struct RunUsageResponse {
    usage: Option<ResourceUsage>,
    budget: Option<ResourceBudget>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetBudgetRequest {
    scope_type: String,
    scope_id: String,
    max_cpu_percent: Option<f64>,
    max_memory_mb: Option<f64>,
    max_processes: Option<f64>,
    max_tool_calls: Option<f64>,
    runtime_timeout_ms: Option<f64>,
    max_network_requests: Option<f64>,
    max_disk_write_bytes: Option<f64>,
}

impl SetBudgetRequest {
    fn patch(&self) -> IpcResult<BudgetPatch> {
        one_of("scopeType", &self.scope_type, &SCOPE_TYPES)?;
        required("scopeId", &self.scope_id)?;
        let int = |field: &str, v: Option<f64>, min: f64, max: f64| v.map(|v| int_in(field, v, Some(min), Some(max))).transpose();
        Ok(BudgetPatch {
            max_cpu_percent: self.max_cpu_percent.map(|v| number_in("maxCpuPercent", v, 5.0, 100.0)).transpose()?,
            max_memory_mb: self.max_memory_mb.map(|v| number_in("maxMemoryMb", v, 128.0, 131072.0)).transpose()?,
            max_processes: int("maxProcesses", self.max_processes, 1.0, 100.0)?,
            max_tool_calls: int("maxToolCalls", self.max_tool_calls, 1.0, 10000.0)?,
            runtime_timeout_ms: int("runtimeTimeoutMs", self.runtime_timeout_ms, 1000.0, 86_400_000.0)?,
            max_network_requests: int("maxNetworkRequests", self.max_network_requests, 0.0, 10000.0)?,
            max_disk_write_bytes: int("maxDiskWriteBytes", self.max_disk_write_bytes, 1024.0, 107_374_182_400.0)?,
        })
    }
}

#[derive(Serialize)]
struct BudgetResponse {
    budget: ResourceBudget,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetBudgetRequest {
    scope_type: String,
    scope_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueStatusRequest {
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueRequest {
    run_id: String,
    agent_id: String,
    workspace_id: String,
    priority: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueResponse {
    item: QueueItem,
    can_start_immediately: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelRequest {
    queue_item_id: String,
    reason: Option<String>,
}

#[derive(Serialize)]
struct CancelResponse {
    success: bool,
    item: Option<QueueItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViolationsRequest {
    run_id: Option<String>,
    limit: Option<f64>,
}

#[derive(Serialize)]
struct ViolationsResponse {
    violations: Vec<Violation>,
}

pub fn register(r: &mut Registry) {
    r.add("resource:getRunUsage", |ctx: Ctx, req: RunRequest| async move {
        required("runId", &req.run_id)?;
        let usage = state(&ctx.app).usage(&req.run_id);
        Ok(RunUsageResponse { usage, budget: Some(get_budget(&ctx.core.db, "run", &req.run_id)) })
    });

    r.add("resource:setBudget", |ctx: Ctx, req: SetBudgetRequest| async move {
        let patch = req.patch()?;
        let budget = set_budget(&ctx.core.db, &req.scope_type, &req.scope_id, &patch).map_err(internal)?;
        Ok(BudgetResponse { budget })
    });

    r.add("resource:getBudget", |ctx: Ctx, req: GetBudgetRequest| async move {
        one_of("scopeType", &req.scope_type, &SCOPE_TYPES)?;
        required("scopeId", &req.scope_id)?;
        Ok(BudgetResponse { budget: get_budget(&ctx.core.db, &req.scope_type, &req.scope_id) })
    });

    r.add("resource:getQueueStatus", |ctx: Ctx, req: QueueStatusRequest| async move {
        Ok(state(&ctx.app).queue_status(&ctx.core.db, req.workspace_id.as_deref()))
    });

    r.add("resource:enqueueRun", |ctx: Ctx, req: EnqueueRequest| async move {
        required("runId", &req.run_id)?;
        required("agentId", &req.agent_id)?;
        required("workspaceId", &req.workspace_id)?;
        let priority = req.priority.map(|p| int_in("priority", p, None, None)).transpose()?.unwrap_or(0);
        let (item, can_start_immediately) = state(&ctx.app).enqueue_run(&ctx.core.db, &req.run_id, &req.agent_id, &req.workspace_id, priority);
        Ok(EnqueueResponse { item, can_start_immediately })
    });

    r.add("resource:cancelQueuedRun", |ctx: Ctx, req: CancelRequest| async move {
        required("queueItemId", &req.queue_item_id)?;
        let item = state(&ctx.app).cancel_queued_run(&ctx.core.db, &req.queue_item_id, req.reason.as_deref());
        Ok(CancelResponse { success: item.is_some(), item })
    });

    r.add("resource:listViolations", |ctx: Ctx, req: ViolationsRequest| async move {
        let limit = req.limit.map(|l| int_in("limit", l, Some(1.0), None)).transpose()?.unwrap_or(50);
        Ok(ViolationsResponse { violations: list_violations(&ctx.core.db, req.run_id.as_deref(), limit) })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(tool_calls: i64) -> ResourceUsage {
        ResourceUsage {
            run_id: "run-1".into(),
            cpu_percent: 10.0,
            memory_mb: 512.0,
            active_processes: 1,
            tool_calls,
            elapsed_ms: 1000,
            network_requests: 0,
            disk_write_bytes: 0,
            sampled_at: 0,
        }
    }

    #[test]
    fn enforcer_levels() {
        let b = default_budget("run", "run-1");
        assert!(evaluate(&usage(0), &b).is_empty());
        let mut u = usage(0);
        u.cpu_percent = 70.0;
        let v = evaluate(&u, &b);
        assert_eq!((v[0].resource_type.as_str(), v[0].action.as_str()), ("cpu", "warned"));
        assert_eq!(v[0].message, "CPU usage (70%) approaching budget threshold (85%).");
        u.cpu_percent = 95.0;
        assert_eq!(evaluate(&u, &b)[0].action, "throttled");
        let mut u = usage(0);
        u.memory_mb = 5000.0;
        assert!(assert_compliance(&u, &b).unwrap_err().message.contains("Terminating to prevent host OOM"));
        let mut u = usage(0);
        u.active_processes = 6;
        assert_eq!(assert_compliance(&u, &b).unwrap_err().resource_type, "processes");
        assert_eq!(assert_compliance(&usage(101), &b).unwrap_err().resource_type, "tool_calls");
        assert_eq!(evaluate(&usage(80), &b)[0].action, "warned");
        let mut u = usage(0);
        u.elapsed_ms = 400_000;
        assert_eq!(assert_compliance(&u, &b).unwrap_err().message, "Run execution duration (400s) exceeded timeout (300s).");
        let mut u = usage(0);
        u.network_requests = 201;
        u.disk_write_bytes = 2 * 1024 * 1024 * 1024;
        let v = evaluate(&u, &b);
        assert!(v.iter().any(|x| x.resource_type == "network" && x.action == "throttled"));
        assert!(v.iter().any(|x| x.resource_type == "disk" && x.action == "terminated"));
    }

    #[test]
    fn monitor_tracks_runs() {
        let s = ResourceState::default();
        assert!(s.usage("run-x").is_none());
        s.start_tracking("run-x");
        s.record_tool_call("run-x");
        s.record_tool_call("run-x");
        s.record_disk_write("run-x", 100);
        s.record_network_request("run-x");
        let u = s.sample_usage("run-x", Some(42.0), Some(256.0));
        assert_eq!((u.tool_calls, u.disk_write_bytes, u.network_requests, u.active_processes), (2, 100, 1, 1));
        assert_eq!((u.cpu_percent, u.memory_mb), (42.0, 256.0));
        assert_eq!(s.usage("run-x").unwrap().cpu_percent, 42.0);
        s.stop_tracking("run-x");
        assert!(s.usage("run-x").is_none());
    }

    #[test]
    fn budgets_default_persist_and_violations_log() {
        let db = Db::memory().unwrap();
        let b = get_budget(&db, "workspace", "ws1");
        assert_eq!((b.id.as_str(), b.max_tool_calls), ("default-workspace-ws1", 100));
        let saved = set_budget(&db, "workspace", "ws1", &BudgetPatch { max_tool_calls: Some(2), max_cpu_percent: Some(50.5), ..Default::default() }).unwrap();
        assert_eq!(get_budget(&db, "workspace", "ws1"), saved);
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["maxToolCalls"], 2);
        assert_eq!(json["maxCpuPercent"], 50.5);

        let s = ResourceState::default();
        s.record_tool_call("run-9");
        s.record_tool_call("run-9");
        s.record_tool_call("run-9");
        let v = s.check_compliance(&db, "run-9", "ws1", Some(0.0), Some(1.0));
        assert!(v.iter().any(|x| x.resource_type == "tool_calls" && x.action == "terminated"));
        assert_eq!(list_violations(&db, Some("run-9"), 50).len(), v.len());
        // A stored run budget takes precedence over the workspace budget.
        set_budget(&db, "run", "run-9", &BudgetPatch { max_tool_calls: Some(10), ..Default::default() }).unwrap();
        assert!(s.check_compliance(&db, "run-9", "ws1", Some(0.0), Some(1.0)).is_empty());
    }

    #[test]
    fn queue_limits_and_promotes() {
        let db = Db::memory().unwrap();
        let s = ResourceState::default();
        s.set_max_concurrent(2);
        assert!(s.enqueue_run(&db, "r1", "a", "ws1", 0).1);
        assert!(s.enqueue_run(&db, "r2", "a", "ws1", 0).1);
        let (low, can) = s.enqueue_run(&db, "r3", "a", "ws1", 0);
        assert!(!can && low.status == "queued");
        let (high, _) = s.enqueue_run(&db, "r4", "a", "ws1", 5);
        let st = s.queue_status(&db, Some("ws1"));
        assert_eq!((st.active_runs_count, st.queued_runs_count, st.max_concurrent), (2, 2, 2));
        let done = s.complete_run(&db, "r1", None).unwrap();
        assert_eq!(done.status, "completed");
        // The higher priority run got the slot.
        let st = s.queue_status(&db, None);
        assert_eq!(st.items.iter().find(|i| i.id == high.id).unwrap().status, "running");
        let cancelled = s.cancel_queued_run(&db, &low.id, None).unwrap();
        assert_eq!((cancelled.status.as_str(), cancelled.error.as_deref()), ("cancelled", Some("Cancelled by user")));
        assert!(s.cancel_queued_run(&db, "missing", None).is_none());
        assert_eq!(s.complete_run(&db, "r2", Some("boom")).unwrap().status, "failed");
    }

    #[test]
    fn set_budget_refinements() {
        let parse = |v: serde_json::Value| serde_json::from_value::<SetBudgetRequest>(v).unwrap().patch();
        assert!(parse(serde_json::json!({ "scopeType": "run", "scopeId": "r", "maxCpuPercent": 50.5 })).is_ok());
        assert!(parse(serde_json::json!({ "scopeType": "run", "scopeId": "r", "maxCpuPercent": 4 })).is_err());
        assert!(parse(serde_json::json!({ "scopeType": "team", "scopeId": "r" })).is_err());
        assert!(parse(serde_json::json!({ "scopeType": "run", "scopeId": "r", "maxProcesses": 1.5 })).is_err());
        assert!(parse(serde_json::json!({ "scopeType": "run", "scopeId": "r", "maxDiskWriteBytes": 1000 })).is_err());
        assert!(parse(serde_json::json!({ "scopeType": "run", "scopeId": "", "maxToolCalls": 5 })).is_err());
    }
}
