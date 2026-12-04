//! Commit provenance (port of `git/gitProvenanceService.ts` and the `recordGitRevision` path of
//! `provenance/provenanceService.ts`): commit trailers + `change_provenance` rows + check runs.

use std::collections::BTreeMap;
use std::path::Path;

use once_cell::sync::Lazy;
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};

use super::cli;
use super::review::{list_checks, CheckRun};
use crate::db::{now_ms, Db};

static TRAILER: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z0-9_-]+):\s*(.+)$").expect("valid regex"));

/// Every `Key: value` line (Conflux-* and standard git trailers such as Signed-off-by).
pub fn parse_trailers(raw: &str) -> BTreeMap<String, String> {
    raw.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter_map(|line| TRAILER.captures(line))
        .map(|c| (c[1].trim().to_string(), c[2].trim().to_string()))
        .collect()
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitProvenance {
    pub commit_sha: String,
    pub message: String,
    pub summary: String,
    pub author: String,
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance_id: Option<String>,
    pub trailers: BTreeMap<String, String>,
    pub checks: Vec<CheckRun>,
}

struct ProvenanceRow {
    task_id: Option<String>,
    agent_name: Option<String>,
    run_id: Option<String>,
    intent_id: Option<String>,
    verification_run_id: Option<String>,
    provenance_id: String,
}

/// Combines `git log`, the commit's trailers, the newest `change_provenance` row for the commit
/// and its recorded check runs. `None` when git cannot resolve the revision.
pub async fn get_commit_provenance(db: &Db, git_root: &Path, commit_sha: &str, workspace_id: &str) -> Option<CommitProvenance> {
    // A revision starting with "-" would be parsed as a `git log` option.
    if cli::is_option_like(commit_sha) {
        return None;
    }
    let stdout = cli::run(&["log", "-1", "--format=%H%x1f%an%x1f%at%x1f%B", commit_sha], git_root).await.ok()?;
    let parts: Vec<&str> = stdout.split('\x1f').collect();
    if parts.len() < 4 {
        return None;
    }
    let full_sha = parts[0].trim().to_string();
    let author = parts[1].trim().to_string();
    let timestamp = parts[2].trim().parse::<i64>().map(|s| s * 1000).unwrap_or_else(|_| now_ms());
    let raw_body = parts[3].trim().to_string();
    let summary = raw_body.split('\n').next().unwrap_or("").trim_end_matches('\r').to_string();
    let trailers = parse_trailers(&raw_body);
    let trailer = |k: &str| trailers.get(k).cloned();

    let row = db
        .with(|c| {
            c.query_row(
                "SELECT task_id, agent_name, run_id, intent_id, verification_run_id, provenance_id FROM change_provenance
                 WHERE git_commit_sha = ?1 ORDER BY timestamp DESC LIMIT 1",
                [&full_sha],
                |r| {
                    Ok(ProvenanceRow {
                        task_id: r.get(0)?,
                        agent_name: r.get(1)?,
                        run_id: r.get(2)?,
                        intent_id: r.get(3)?,
                        verification_run_id: r.get(4)?,
                        provenance_id: r.get(5)?,
                    })
                },
            )
            .optional()
        })
        .ok()
        .flatten();

    let (mut task_id, mut agent_id, mut run_id) = (trailer("Conflux-Task"), trailer("Conflux-Agent"), trailer("Conflux-Run"));
    let (mut intent_id, mut verification_id, mut provenance_id) = (trailer("Conflux-Intent"), trailer("Conflux-Verification"), trailer("Conflux-Provenance"));
    if let Some(r) = row {
        task_id = task_id.or(r.task_id);
        agent_id = agent_id.or(r.agent_name.filter(|n| !n.is_empty()));
        run_id = run_id.or(r.run_id);
        intent_id = intent_id.or(r.intent_id);
        verification_id = verification_id.or(r.verification_run_id);
        provenance_id = provenance_id.or(Some(r.provenance_id));
    }
    let checks = list_checks(db, workspace_id, &full_sha).unwrap_or_default();

    Some(CommitProvenance {
        commit_sha: full_sha,
        message: raw_body,
        summary,
        author,
        timestamp,
        task_id,
        agent_id,
        run_id,
        intent_id,
        verification_id,
        provenance_id,
        trailers,
        checks,
    })
}

pub struct GitRevision<'a> {
    pub workspace_id: &'a str,
    pub project_id: &'a str,
    pub commit_sha: &'a str,
    pub commit_message: &'a str,
    pub git_branch: &'a str,
    pub actor_type: &'a str,
    pub actor_id: &'a str,
    pub task_id: Option<&'a str>,
    pub run_id: Option<&'a str>,
    /// The commit trailers; `commitMessage` is added.
    pub metadata: Value,
}

/// Records a `git_revision` provenance row for a commit made through CONFLUX.
pub fn record_git_revision(db: &Db, rev: &GitRevision<'_>) -> rusqlite::Result<String> {
    let mut meta = match &rev.metadata {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    };
    if !rev.commit_message.is_empty() {
        meta.insert("commitMessage".into(), Value::String(rev.commit_message.to_string()));
    }
    let id = format!("prov-{}", uuid::Uuid::new_v4());
    db.with(|c| {
        c.execute(
            "INSERT INTO change_provenance (provenance_id, project_id, workspace_id, actor_type, actor_id, run_id, task_id,
               target_type, target_identifier, action, after_state, git_commit_sha, git_branch, metadata_json, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'git_revision', ?8, 'commit', ?9, ?8, ?10, ?11, ?12)",
            params![
                id,
                rev.project_id,
                rev.workspace_id,
                rev.actor_type,
                rev.actor_id,
                rev.run_id,
                rev.task_id,
                rev.commit_sha,
                (!rev.commit_message.is_empty()).then_some(rev.commit_message),
                rev.git_branch,
                Value::Object(meta).to_string(),
                now_ms()
            ],
        )
    })?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::super::cli::tests::{git, repo_with_commit};
    use super::super::review::{record_check, tests::seeded_db, RecordCheck};
    use super::*;

    #[test]
    fn parses_trailers() {
        let raw = "feat: enhance git maturity\n\nSome detail.\n\nConflux-Task: TASK-GIT-020\nConflux-Agent: backend-agent\nSigned-off-by: Engineer <eng@conflux.dev>";
        let t = parse_trailers(raw);
        assert_eq!(t.get("Conflux-Task").map(String::as_str), Some("TASK-GIT-020"));
        assert_eq!(t.get("Conflux-Agent").map(String::as_str), Some("backend-agent"));
        assert_eq!(t.get("Signed-off-by").map(String::as_str), Some("Engineer <eng@conflux.dev>"));
    }

    #[tokio::test]
    async fn combines_trailers_database_rows_and_checks() {
        let (db, ws, proj) = seeded_db();
        let repo = repo_with_commit("conflux-git-prov").await;
        std::fs::write(repo.0.join("p.txt"), "p").unwrap();
        git(&["add", "p.txt"], &repo.0).await;
        git(&["commit", "-m", "feat: provenance\n\nConflux-Task: TASK-7"], &repo.0).await;
        let sha = cli::rev_parse_head(&repo.0).await;

        record_git_revision(
            &db,
            &GitRevision {
                workspace_id: &ws,
                project_id: &proj,
                commit_sha: &sha,
                commit_message: "feat: provenance",
                git_branch: "main",
                actor_type: "agent",
                actor_id: "agent-1",
                task_id: Some("TASK-7"),
                run_id: Some("run-1"),
                metadata: serde_json::json!({ "taskId": "TASK-7" }),
            },
        )
        .unwrap();
        record_check(&db, &ws, &RecordCheck { commit_sha: sha.clone(), name: "test".into(), status: "success".into(), ..Default::default() }).unwrap();

        let p = get_commit_provenance(&db, &repo.0, "HEAD", &ws).await.unwrap();
        assert_eq!(p.commit_sha, sha);
        assert_eq!(p.summary, "feat: provenance");
        assert_eq!(p.author, "Conflux Tester");
        assert_eq!(p.task_id.as_deref(), Some("TASK-7"));
        assert_eq!(p.run_id.as_deref(), Some("run-1"), "falls back to the database row");
        assert!(p.provenance_id.as_deref().is_some_and(|id| id.starts_with("prov-")));
        assert_eq!(p.checks.len(), 1);

        assert!(get_commit_provenance(&db, &repo.0, "--output=pwned", &ws).await.is_none());
        assert!(get_commit_provenance(&db, &repo.0, "deadbeefdeadbeef", &ws).await.is_none());
    }
}
