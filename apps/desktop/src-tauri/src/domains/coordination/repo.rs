//! Intents, claims, dependency edges and conflicts (port of `coordination/intentRepository.ts`,
//! `claimRepository.ts`, `dependencyRepository.ts`, `conflictRepository.ts`).

use std::collections::{HashSet, VecDeque};

use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::db::{now_ms, Db};
use crate::domains::checks::{parse_object, parse_string_list};

pub const ACTOR_TYPES: [&str; 4] = ["task", "agent", "file", "symbol"];
pub const DEPENDENCY_STATUSES: [&str; 4] = ["pending", "satisfied", "blocked", "broken"];
pub const SEVERITIES: [&str; 3] = ["low", "normal", "high"];
pub const CONFLICT_TYPES: [&str; 5] = ["text", "ownership", "dependency", "semantic", "verification"];
pub const CONFLICT_STATUSES: [&str; 2] = ["open", "resolved"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct IntentScope {
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub symbols: Vec<String>,
}

/// Mirrors `agentIntentSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentIntent {
    pub intent_id: String,
    pub project_id: String,
    pub agent_id: String,
    pub agent_run_id: String,
    pub goal: String,
    pub scope: IntentScope,
    pub expected_outputs: Vec<String>,
    pub status: String,
    pub priority: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
}

/// Mirrors `agentClaimSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentClaim {
    pub claim_id: String,
    pub project_id: String,
    pub agent_id: String,
    pub agent_run_id: String,
    pub intent_id: Option<String>,
    pub resource_type: String,
    pub resource_key: String,
    pub status: String,
    pub strength: String,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `taskDependencySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskDependency {
    pub dependency_id: String,
    pub project_id: String,
    pub source_type: String,
    pub source_id: String,
    pub target_type: String,
    pub target_id: String,
    pub dependency_type: String,
    pub status: String,
    pub severity: String,
    pub evidence: Value,
    pub detected_at: i64,
    pub resolved_at: Option<i64>,
}

/// Mirrors `semanticConflictSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticConflict {
    pub conflict_id: String,
    pub project_id: String,
    pub conflict_type: String,
    pub resource_key: String,
    pub summary: String,
    pub suggestion: Option<String>,
    pub involved_run_ids: Vec<String>,
    pub status: String,
    pub detected_at: i64,
    pub resolved_at: Option<i64>,
}

fn row_to_intent(r: &Row<'_>) -> rusqlite::Result<AgentIntent> {
    Ok(AgentIntent {
        intent_id: r.get("intent_id")?,
        project_id: r.get("project_id")?,
        agent_id: r.get("agent_id")?,
        agent_run_id: r.get("agent_run_id")?,
        goal: r.get("goal")?,
        scope: serde_json::from_str(&r.get::<_, String>("scope_json")?).unwrap_or_default(),
        expected_outputs: parse_string_list(&r.get::<_, String>("expected_outputs_json")?),
        status: r.get("status")?,
        priority: r.get("priority")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        completed_at: r.get("completed_at")?,
    })
}

fn row_to_claim(r: &Row<'_>) -> rusqlite::Result<AgentClaim> {
    Ok(AgentClaim {
        claim_id: r.get("claim_id")?,
        project_id: r.get("project_id")?,
        agent_id: r.get("agent_id")?,
        agent_run_id: r.get("agent_run_id")?,
        intent_id: r.get("intent_id")?,
        resource_type: r.get("resource_type")?,
        resource_key: r.get("resource_key")?,
        status: r.get("status")?,
        strength: r.get("strength")?,
        expires_at: r.get("expires_at")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn row_to_dependency(r: &Row<'_>) -> rusqlite::Result<TaskDependency> {
    Ok(TaskDependency {
        dependency_id: r.get("dependency_id")?,
        project_id: r.get("project_id")?,
        source_type: r.get("source_type")?,
        source_id: r.get("source_id")?,
        target_type: r.get("target_type")?,
        target_id: r.get("target_id")?,
        dependency_type: r.get("dependency_type")?,
        status: r.get("status")?,
        severity: r.get("severity")?,
        evidence: parse_object(&r.get::<_, String>("evidence_json")?),
        detected_at: r.get("detected_at")?,
        resolved_at: r.get("resolved_at")?,
    })
}

fn row_to_conflict(r: &Row<'_>) -> rusqlite::Result<SemanticConflict> {
    Ok(SemanticConflict {
        conflict_id: r.get("conflict_id")?,
        project_id: r.get("project_id")?,
        conflict_type: r.get("conflict_type")?,
        resource_key: r.get("resource_key")?,
        summary: r.get("summary")?,
        suggestion: r.get("suggestion")?,
        involved_run_ids: parse_string_list(&r.get::<_, String>("involved_run_ids_json")?),
        status: r.get("status")?,
        detected_at: r.get("detected_at")?,
        resolved_at: r.get("resolved_at")?,
    })
}

fn query_list<T>(db: &Db, sql: &str, args: &[&dyn rusqlite::ToSql], map: fn(&Row<'_>) -> rusqlite::Result<T>) -> rusqlite::Result<Vec<T>> {
    db.with(|c| {
        let mut stmt = c.prepare(sql)?;
        let rows = stmt.query_map(args, map)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

// ------------------------------------------------------------------ intents

pub fn create_intent(
    db: &Db,
    project_id: &str,
    agent_id: &str,
    agent_run_id: &str,
    goal: &str,
    scope: IntentScope,
    expected_outputs: Vec<String>,
    priority: Option<&str>,
) -> rusqlite::Result<AgentIntent> {
    let now = now_ms();
    let intent = AgentIntent {
        intent_id: format!("intent-{}", uuid::Uuid::new_v4()),
        project_id: project_id.into(),
        agent_id: agent_id.into(),
        agent_run_id: agent_run_id.into(),
        goal: goal.into(),
        scope,
        expected_outputs,
        status: "active".into(),
        priority: priority.unwrap_or("normal").into(),
        created_at: now,
        updated_at: now,
        completed_at: None,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_intents (intent_id, project_id, agent_id, agent_run_id, goal, scope_json, expected_outputs_json,
               status, priority, created_at, updated_at, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?9, ?9, NULL)",
            params![
                intent.intent_id,
                intent.project_id,
                intent.agent_id,
                intent.agent_run_id,
                intent.goal,
                serde_json::to_string(&intent.scope).unwrap_or_else(|_| "{}".into()),
                serde_json::to_string(&intent.expected_outputs).unwrap_or_else(|_| "[]".into()),
                intent.priority,
                now
            ],
        )
    })?;
    Ok(intent)
}

/// The most recent intent of a run (one intent per run).
pub fn intent_by_run(db: &Db, agent_run_id: &str) -> rusqlite::Result<Option<AgentIntent>> {
    db.with(|c| {
        c.query_row(
            "SELECT * FROM agent_intents WHERE agent_run_id = ?1 ORDER BY created_at DESC LIMIT 1",
            [agent_run_id],
            row_to_intent,
        )
        .optional()
    })
}

/// TASK-INTENT-003: merges newly-touched files/symbols into the declared scope.
pub fn expand_intent_scope(db: &Db, intent_id: &str, files: &[String], symbols: &[String]) -> rusqlite::Result<Option<AgentIntent>> {
    let Some(mut intent) = db.with(|c| c.query_row("SELECT * FROM agent_intents WHERE intent_id = ?1", [intent_id], row_to_intent).optional())? else {
        return Ok(None);
    };
    let mut changed = false;
    for (list, additions) in [(&mut intent.scope.files, files), (&mut intent.scope.symbols, symbols)] {
        for a in additions {
            if !list.contains(a) {
                list.push(a.clone());
                changed = true;
            }
        }
    }
    if !changed {
        return Ok(Some(intent));
    }
    intent.updated_at = now_ms();
    db.with(|c| {
        c.execute(
            "UPDATE agent_intents SET scope_json = ?1, updated_at = ?2 WHERE intent_id = ?3",
            params![serde_json::to_string(&intent.scope).unwrap_or_else(|_| "{}".into()), intent.updated_at, intent_id],
        )
    })?;
    Ok(Some(intent))
}

/// TASK-INTENT-004: `completed` or `expired`, tied to the run finishing.
pub fn complete_intent(db: &Db, intent_id: &str, status: &str) -> rusqlite::Result<()> {
    let now = now_ms();
    db.with(|c| {
        c.execute(
            "UPDATE agent_intents SET status = ?1, updated_at = ?2, completed_at = ?2 WHERE intent_id = ?3",
            params![status, now, intent_id],
        )
    })?;
    Ok(())
}

pub fn list_intents(db: &Db, project_id: &str, agent_run_id: Option<&str>) -> rusqlite::Result<Vec<AgentIntent>> {
    match agent_run_id.filter(|r| !r.is_empty()) {
        Some(run) => query_list(
            db,
            "SELECT * FROM agent_intents WHERE project_id = ?1 AND agent_run_id = ?2 ORDER BY created_at DESC",
            &[&project_id, &run],
            row_to_intent,
        ),
        None => query_list(db, "SELECT * FROM agent_intents WHERE project_id = ?1 ORDER BY created_at DESC", &[&project_id], row_to_intent),
    }
}

// ------------------------------------------------------------------ claims

/// Every active claim on a resource, whichever run holds it (TASK-OWNERSHIP-005).
pub fn active_claims_for(db: &Db, project_id: &str, resource_key: &str) -> rusqlite::Result<Vec<AgentClaim>> {
    query_list(
        db,
        "SELECT * FROM agent_claims WHERE project_id = ?1 AND resource_key = ?2 AND status = 'active'",
        &[&project_id, &resource_key],
        row_to_claim,
    )
}

/// Claims are coordination signals, not locks: creating one never blocks (TASK-OWNERSHIP-002/003).
pub fn create_claim(
    db: &Db,
    project_id: &str,
    agent_id: &str,
    agent_run_id: &str,
    intent_id: Option<&str>,
    resource_type: &str,
    resource_key: &str,
    strength: &str,
) -> rusqlite::Result<AgentClaim> {
    let now = now_ms();
    let claim = AgentClaim {
        claim_id: format!("claim-{}", uuid::Uuid::new_v4()),
        project_id: project_id.into(),
        agent_id: agent_id.into(),
        agent_run_id: agent_run_id.into(),
        intent_id: intent_id.map(Into::into),
        resource_type: resource_type.into(),
        resource_key: resource_key.into(),
        status: "active".into(),
        strength: strength.into(),
        expires_at: None,
        created_at: now,
        updated_at: now,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_claims (claim_id, project_id, agent_id, agent_run_id, intent_id, resource_type, resource_key,
               status, strength, expires_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, NULL, ?9, ?9)",
            params![claim.claim_id, project_id, agent_id, agent_run_id, intent_id, resource_type, resource_key, strength, now],
        )
    })?;
    Ok(claim)
}

/// TASK-OWNERSHIP-004: releases (expires) every active claim of a run.
pub fn release_claims_for_run(db: &Db, agent_run_id: &str) -> rusqlite::Result<usize> {
    db.with(|c| {
        c.execute(
            "UPDATE agent_claims SET status = 'expired', updated_at = ?1 WHERE agent_run_id = ?2 AND status = 'active'",
            params![now_ms(), agent_run_id],
        )
    })
}

pub fn list_claims(db: &Db, project_id: &str, resource_key: Option<&str>) -> rusqlite::Result<Vec<AgentClaim>> {
    match resource_key.filter(|r| !r.is_empty()) {
        Some(key) => query_list(
            db,
            "SELECT * FROM agent_claims WHERE project_id = ?1 AND resource_key = ?2 ORDER BY created_at DESC",
            &[&project_id, &key],
            row_to_claim,
        ),
        None => query_list(db, "SELECT * FROM agent_claims WHERE project_id = ?1 ORDER BY created_at DESC", &[&project_id], row_to_claim),
    }
}

// ------------------------------------------------------------------ dependencies

pub struct NewDependency<'a> {
    pub project_id: &'a str,
    pub source_type: &'a str,
    pub source_id: &'a str,
    pub target_type: &'a str,
    pub target_id: &'a str,
    pub dependency_type: &'a str,
    pub severity: Option<&'a str>,
    pub evidence: Option<Map<String, Value>>,
}

/// `source` depends on `target` (TASK-DEPENDENCY-001..004).
pub fn create_dependency(db: &Db, d: NewDependency<'_>) -> rusqlite::Result<TaskDependency> {
    let dep = TaskDependency {
        dependency_id: format!("dep-{}", uuid::Uuid::new_v4()),
        project_id: d.project_id.into(),
        source_type: d.source_type.into(),
        source_id: d.source_id.into(),
        target_type: d.target_type.into(),
        target_id: d.target_id.into(),
        dependency_type: d.dependency_type.into(),
        status: "pending".into(),
        severity: d.severity.unwrap_or("normal").into(),
        evidence: Value::Object(d.evidence.unwrap_or_default()),
        detected_at: now_ms(),
        resolved_at: None,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO task_dependencies (dependency_id, project_id, source_type, source_id, target_type, target_id,
               dependency_type, status, severity, evidence_json, detected_at, resolved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, ?10, NULL)",
            params![
                dep.dependency_id,
                dep.project_id,
                dep.source_type,
                dep.source_id,
                dep.target_type,
                dep.target_id,
                dep.dependency_type,
                dep.severity,
                dep.evidence.to_string(),
                dep.detected_at
            ],
        )
    })?;
    Ok(dep)
}

pub fn list_dependencies(db: &Db, project_id: &str) -> rusqlite::Result<Vec<TaskDependency>> {
    query_list(db, "SELECT * FROM task_dependencies WHERE project_id = ?1 ORDER BY rowid", &[&project_id], row_to_dependency)
}

/// Edges targeting a node — everything that depends on it.
pub fn dependencies_by_target(db: &Db, project_id: &str, target_type: &str, target_id: &str) -> rusqlite::Result<Vec<TaskDependency>> {
    query_list(
        db,
        "SELECT * FROM task_dependencies WHERE project_id = ?1 AND target_type = ?2 AND target_id = ?3 ORDER BY rowid",
        &[&project_id, &target_type, &target_id],
        row_to_dependency,
    )
}

/// Edges sourced from a node — everything it depends on.
pub fn dependencies_by_source(db: &Db, project_id: &str, source_type: &str, source_id: &str) -> rusqlite::Result<Vec<TaskDependency>> {
    query_list(
        db,
        "SELECT * FROM task_dependencies WHERE project_id = ?1 AND source_type = ?2 AND source_id = ?3 ORDER BY rowid",
        &[&project_id, &source_type, &source_id],
        row_to_dependency,
    )
}

/// TASK-DEPENDENCY-005: `satisfied`/`broken` also stamp `resolved_at`.
pub fn update_dependency_status(db: &Db, dependency_id: &str, status: &str) -> rusqlite::Result<()> {
    let resolved = if status == "satisfied" || status == "broken" { Some(now_ms()) } else { None };
    db.with(|c| c.execute("UPDATE task_dependencies SET status = ?1, resolved_at = ?2 WHERE dependency_id = ?3", params![status, resolved, dependency_id]))?;
    Ok(())
}

/// TASK-DEPENDENCY-008: breadth-first walk over everything transitively depending on a node.
pub fn traverse_impact(db: &Db, project_id: &str, changed_type: &str, changed_id: &str) -> rusqlite::Result<Vec<TaskDependency>> {
    let mut visited = HashSet::new();
    let mut result = Vec::new();
    let mut queue = VecDeque::from([(changed_type.to_string(), changed_id.to_string())]);
    while let Some((t, id)) = queue.pop_front() {
        for edge in dependencies_by_target(db, project_id, &t, &id)? {
            if !visited.insert(edge.dependency_id.clone()) {
                continue;
            }
            queue.push_back((edge.source_type.clone(), edge.source_id.clone()));
            result.push(edge);
        }
    }
    Ok(result)
}

// ------------------------------------------------------------------ conflicts

pub struct NewConflict<'a> {
    pub project_id: &'a str,
    pub conflict_type: &'a str,
    pub resource_key: &'a str,
    pub summary: String,
    pub suggestion: Option<String>,
    pub involved_run_ids: Vec<String>,
}

/// Records a conflict, deduplicated against an open one with the same type and resource
/// (TASK-CONFLICT-001/006).
pub fn create_conflict(db: &Db, n: NewConflict<'_>) -> rusqlite::Result<SemanticConflict> {
    let existing = db.with(|c| {
        c.query_row(
            "SELECT * FROM semantic_conflicts WHERE project_id = ?1 AND conflict_type = ?2 AND resource_key = ?3 AND status = 'open' LIMIT 1",
            params![n.project_id, n.conflict_type, n.resource_key],
            row_to_conflict,
        )
        .optional()
    })?;
    if let Some(found) = existing {
        return Ok(found);
    }
    let conflict = SemanticConflict {
        conflict_id: format!("conflict-{}", uuid::Uuid::new_v4()),
        project_id: n.project_id.into(),
        conflict_type: n.conflict_type.into(),
        resource_key: n.resource_key.into(),
        summary: n.summary,
        suggestion: n.suggestion,
        involved_run_ids: n.involved_run_ids,
        status: "open".into(),
        detected_at: now_ms(),
        resolved_at: None,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO semantic_conflicts (conflict_id, project_id, conflict_type, resource_key, summary, suggestion,
               involved_run_ids_json, status, detected_at, resolved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, NULL)",
            params![
                conflict.conflict_id,
                conflict.project_id,
                conflict.conflict_type,
                conflict.resource_key,
                conflict.summary,
                conflict.suggestion,
                serde_json::to_string(&conflict.involved_run_ids).unwrap_or_else(|_| "[]".into()),
                conflict.detected_at
            ],
        )
    })?;
    Ok(conflict)
}

pub fn list_conflicts(db: &Db, project_id: &str, status: Option<&str>) -> rusqlite::Result<Vec<SemanticConflict>> {
    match status.filter(|s| !s.is_empty()) {
        Some(s) => query_list(
            db,
            "SELECT * FROM semantic_conflicts WHERE project_id = ?1 AND status = ?2 ORDER BY detected_at DESC",
            &[&project_id, &s],
            row_to_conflict,
        ),
        None => query_list(db, "SELECT * FROM semantic_conflicts WHERE project_id = ?1 ORDER BY detected_at DESC", &[&project_id], row_to_conflict),
    }
}

/// Resolves a conflict of `project_id`; `false` when there is no such conflict.
pub fn resolve_conflict(db: &Db, project_id: &str, conflict_id: &str) -> rusqlite::Result<bool> {
    Ok(db.with(|c| {
        c.execute(
            "UPDATE semantic_conflicts SET status = 'resolved', resolved_at = ?1 WHERE conflict_id = ?2 AND project_id = ?3",
            params![now_ms(), conflict_id, project_id],
        )
    })? > 0)
}
