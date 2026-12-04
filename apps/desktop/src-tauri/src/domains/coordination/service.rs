//! Local multi-agent coordination (port of `coordination/coordinationService.ts`): intents,
//! ownership claims, dependency edges and conflict detection between agent runs of one project.
//!
//! All functions are synchronous (SQLite + a bounded file scan); call them from
//! `spawn_blocking` on async paths.

use std::path::Path;

use regex::Regex;

use super::repo::{self, AgentIntent, IntentScope, NewConflict, SemanticConflict, TaskDependency};
use crate::db::Db;
use crate::domains::search::symbols;
use crate::fs::pathsafe;

const SKIP_DIRS: [&str; 5] = [".git", "node_modules", "dist", "out", ".turbo"];
const IMPORT_SCAN_MAX_FILES: usize = 300;
const IMPORT_SCAN_MAX_BYTES: u64 = 2 * 1024 * 1024;
const IMPORT_SCAN_EXTENSIONS: [&str; 7] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"];

/// TASK-INTENT-001/002: declares the goal and initial scope of a new run.
pub fn start_intent(db: &Db, project_id: &str, agent_id: &str, agent_run_id: &str, goal: &str, scope: IntentScope) -> rusqlite::Result<AgentIntent> {
    repo::create_intent(db, project_id, agent_id, agent_run_id, goal, scope, Vec::new(), None)
}

/// A successful `write_file` by an agent run.
pub struct FileWrite<'a> {
    pub project_id: &'a str,
    pub agent_id: &'a str,
    pub agent_run_id: &'a str,
    pub intent_id: Option<&'a str>,
    pub workspace_root: &'a Path,
    /// Workspace-relative, forward slashes.
    pub relative_path: &'a str,
    pub before_content: Option<&'a str>,
    pub after_content: &'a str,
}

/// After a successful write: expands the run's intent scope (TASK-INTENT-003), claims the file
/// (hard) and its top-level symbols (soft) (TASK-OWNERSHIP-002/003), and detects conflicts with
/// *other* runs' active claims:
/// - `ownership` — another run is editing the same file (TASK-OWNERSHIP-005),
/// - `semantic` — a symbol another run claimed was removed/renamed (TASK-CONFLICT-002; a
///   presence diff over the regex symbol extractor, not a signature comparison),
/// - `dependency` — a file another run holds imports the changed module (TASK-CONFLICT-003,
///   bounded scan over claimed files only).
///
/// Returns the conflicts so the caller can surface them live (open duplicates are reused).
pub fn record_file_write(db: &Db, w: &FileWrite<'_>) -> rusqlite::Result<Vec<SemanticConflict>> {
    let mut conflicts = Vec::new();
    let ext = symbols::extension(w.relative_path);
    let before_symbols = w.before_content.map(|c| symbols::extract(c, ext)).unwrap_or_default();
    let after_symbols = symbols::extract(w.after_content, ext);
    let after_names: Vec<String> = after_symbols.iter().map(|s| s.name.clone()).collect();

    if let Some(intent_id) = w.intent_id {
        repo::expand_intent_scope(db, intent_id, &[w.relative_path.to_string()], &after_names)?;
    }

    let others: Vec<String> =
        repo::active_claims_for(db, w.project_id, w.relative_path)?.into_iter().filter(|c| c.agent_run_id != w.agent_run_id).map(|c| c.agent_run_id).collect();
    if !others.is_empty() {
        conflicts.push(repo::create_conflict(
            db,
            NewConflict {
                project_id: w.project_id,
                conflict_type: "ownership",
                resource_key: w.relative_path,
                summary: format!("Multiple agent runs are actively editing \"{}\".", w.relative_path),
                suggestion: Some("Let one run finish (or its claim expire) before the other continues touching this file.".into()),
                involved_run_ids: std::iter::once(w.agent_run_id.to_string()).chain(others).collect(),
            },
        )?);
    }
    repo::create_claim(db, w.project_id, w.agent_id, w.agent_run_id, w.intent_id, "file", w.relative_path, "hard")?;

    for before in &before_symbols {
        if after_names.contains(&before.name) {
            continue;
        }
        let key = format!("{}#{}", w.relative_path, before.name);
        let others: Vec<String> =
            repo::active_claims_for(db, w.project_id, &key)?.into_iter().filter(|c| c.agent_run_id != w.agent_run_id).map(|c| c.agent_run_id).collect();
        if !others.is_empty() {
            conflicts.push(repo::create_conflict(
                db,
                NewConflict {
                    project_id: w.project_id,
                    conflict_type: "semantic",
                    resource_key: &key,
                    summary: format!("\"{}\" in \"{}\" was removed or renamed while another run depends on it.", before.name, w.relative_path),
                    suggestion: Some("Confirm the dependent run's plan still holds, or coordinate the rename with it.".into()),
                    involved_run_ids: std::iter::once(w.agent_run_id.to_string()).chain(others).collect(),
                },
            )?);
        }
    }
    for name in &after_names {
        repo::create_claim(db, w.project_id, w.agent_id, w.agent_run_id, w.intent_id, "symbol", &format!("{}#{name}", w.relative_path), "soft")?;
    }

    for (referencing_path, other_run) in importers_under_claim(db, w)? {
        conflicts.push(repo::create_conflict(
            db,
            NewConflict {
                project_id: w.project_id,
                conflict_type: "dependency",
                resource_key: &referencing_path,
                summary: format!("\"{referencing_path}\" imports \"{}\", which another run just changed.", w.relative_path),
                suggestion: Some("Re-run verification for the importing file once both runs finish.".into()),
                involved_run_ids: vec![w.agent_run_id.to_string(), other_run],
            },
        )?);
    }
    Ok(conflicts)
}

/// Files another run holds an active file claim on that import/require the changed module.
/// Only claimed files can matter, so only they are read (at most 300, each through the
/// workspace boundary check, skipping generated/vendor folders).
fn importers_under_claim(db: &Db, w: &FileWrite<'_>) -> rusqlite::Result<Vec<(String, String)>> {
    let ext = symbols::extension(w.relative_path);
    let file_name = w.relative_path.rsplit('/').next().unwrap_or(w.relative_path);
    let module = file_name.strip_suffix(ext).unwrap_or(file_name);
    if module.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let Ok(pattern) = Regex::new(&format!(r#"(?:from\s+|require\(\s*|import\(\s*)['"]([^'"]*{})['"]"#, regex::escape(module))) else {
        return Ok(Vec::new());
    };

    let mut seen = std::collections::HashSet::new();
    let mut results = Vec::new();
    let mut scanned = 0;
    for claim in repo::list_claims(db, w.project_id, None)? {
        if claim.status != "active" || claim.resource_type != "file" || claim.agent_run_id == w.agent_run_id {
            continue;
        }
        let rel = claim.resource_key.replace('\\', "/");
        if rel == w.relative_path || !seen.insert(rel.clone()) {
            continue;
        }
        if rel.split('/').any(|seg| SKIP_DIRS.contains(&seg)) || !IMPORT_SCAN_EXTENSIONS.contains(&symbols::extension(&rel)) {
            continue;
        }
        if scanned >= IMPORT_SCAN_MAX_FILES {
            break;
        }
        let Ok(path) = pathsafe::resolve_within(w.workspace_root, &rel) else { continue };
        if !std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= IMPORT_SCAN_MAX_BYTES) {
            continue;
        }
        scanned += 1;
        if let Ok(content) = std::fs::read_to_string(&path) {
            if pattern.is_match(&content) {
                results.push((rel, claim.agent_run_id));
            }
        }
    }
    Ok(results)
}

/// TASK-INTENT-004 + TASK-OWNERSHIP-004: ends the run's intent (`completed` on success,
/// `expired` otherwise) and releases its claims. `outcome`: `completed | failed | cancelled`.
pub fn finish_run(db: &Db, agent_run_id: &str, outcome: &str) -> rusqlite::Result<()> {
    if let Some(intent) = repo::intent_by_run(db, agent_run_id)? {
        if intent.status == "active" {
            repo::complete_intent(db, &intent.intent_id, if outcome == "completed" { "completed" } else { "expired" })?;
        }
    }
    repo::release_claims_for_run(db, agent_run_id)?;
    Ok(())
}

/// TASK-DEPENDENCY-005: marks pending/blocked edges targeting the completed task as satisfied
/// and returns them, so the runtime can nudge runs waiting on it (TASK-COORD-003..005).
pub fn on_task_completed(db: &Db, project_id: &str, task_id: &str) -> rusqlite::Result<Vec<TaskDependency>> {
    let mut satisfied = Vec::new();
    for mut edge in repo::dependencies_by_target(db, project_id, "task", task_id)? {
        if edge.status == "pending" || edge.status == "blocked" {
            repo::update_dependency_status(db, &edge.dependency_id, "satisfied")?;
            edge.status = "satisfied".into();
            satisfied.push(edge);
        }
    }
    Ok(satisfied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::{seed, temp_dir};
    use crate::domains::coordination::repo::NewDependency;

    #[test]
    fn claims_and_conflicts_between_runs() {
        let db = Db::memory().unwrap();
        let root = temp_dir("conflux-coord");
        seed(&db, &root.to_string_lossy());
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/app.ts"), "import { login } from './auth';\n").unwrap();

        let i1 = start_intent(&db, "p1", "agent-1", "run-1", "Refactor auth", IntentScope::default()).unwrap();
        let i2 = start_intent(&db, "p1", "agent-2", "run-2", "Build app", IntentScope::default()).unwrap();

        // run-2 claims src/app.ts and the `login` symbol in src/auth.ts.
        let w2 = FileWrite {
            project_id: "p1",
            agent_id: "agent-2",
            agent_run_id: "run-2",
            intent_id: Some(&i2.intent_id),
            workspace_root: &root,
            relative_path: "src/app.ts",
            before_content: None,
            after_content: "import { login } from './auth';\n",
        };
        assert!(record_file_write(&db, &w2).unwrap().is_empty());
        repo::create_claim(&db, "p1", "agent-2", "run-2", None, "symbol", "src/auth.ts#login", "soft").unwrap();
        repo::create_claim(&db, "p1", "agent-2", "run-2", None, "file", "src/auth.ts", "hard").unwrap();

        // run-1 renames `login` in src/auth.ts → ownership + semantic + dependency conflicts.
        let w1 = FileWrite {
            project_id: "p1",
            agent_id: "agent-1",
            agent_run_id: "run-1",
            intent_id: Some(&i1.intent_id),
            workspace_root: &root,
            relative_path: "src/auth.ts",
            before_content: Some("export function login() {}\n"),
            after_content: "export function signIn() {}\n",
        };
        let conflicts = record_file_write(&db, &w1).unwrap();
        let kinds: Vec<&str> = conflicts.iter().map(|c| c.conflict_type.as_str()).collect();
        assert_eq!(kinds, vec!["ownership", "semantic", "dependency"]);
        assert_eq!(conflicts[2].resource_key, "src/app.ts");
        assert_eq!(conflicts[0].involved_run_ids, vec!["run-1".to_string(), "run-2".to_string()]);

        // Repeating the write reuses the open conflicts.
        let again = record_file_write(&db, &w1).unwrap();
        assert_eq!(again[0].conflict_id, conflicts[0].conflict_id);
        assert_eq!(repo::list_conflicts(&db, "p1", Some("open")).unwrap().len(), 3);

        let intent = repo::intent_by_run(&db, "run-1").unwrap().unwrap();
        assert_eq!(intent.scope.files, vec!["src/auth.ts".to_string()]);
        assert_eq!(intent.scope.symbols, vec!["signIn".to_string()]);

        finish_run(&db, "run-1", "failed").unwrap();
        assert_eq!(repo::intent_by_run(&db, "run-1").unwrap().unwrap().status, "expired");
        assert!(repo::active_claims_for(&db, "p1", "src/auth.ts").unwrap().iter().all(|c| c.agent_run_id != "run-1"));
        assert!(repo::resolve_conflict(&db, "p1", &conflicts[0].conflict_id).unwrap());
        assert!(!repo::resolve_conflict(&db, "other", &conflicts[1].conflict_id).unwrap());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn dependencies_and_impact() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let dep = |source: &'static str, target: &'static str| NewDependency {
            project_id: "p1",
            source_type: "task",
            source_id: source,
            target_type: "task",
            target_id: target,
            dependency_type: "blocks",
            severity: None,
            evidence: None,
        };
        let a = repo::create_dependency(&db, dep("task-b", "task-a")).unwrap();
        repo::create_dependency(&db, dep("task-c", "task-b")).unwrap();
        repo::create_dependency(&db, dep("task-a", "task-c")).unwrap(); // cycle
        assert_eq!(a.severity, "normal");
        assert_eq!(serde_json::to_value(&a).unwrap()["evidence"], serde_json::json!({}));
        assert_eq!(repo::traverse_impact(&db, "p1", "task", "task-a").unwrap().len(), 3);

        let satisfied = on_task_completed(&db, "p1", "task-a").unwrap();
        assert_eq!(satisfied.len(), 1);
        assert_eq!(satisfied[0].source_id, "task-b");
        let stored = repo::list_dependencies(&db, "p1").unwrap();
        assert_eq!(stored[0].status, "satisfied");
        assert!(stored[0].resolved_at.is_some());
        assert!(on_task_completed(&db, "p1", "task-a").unwrap().is_empty());
    }
}
