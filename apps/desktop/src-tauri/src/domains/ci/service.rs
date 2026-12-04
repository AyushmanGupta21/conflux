//! CI runs (port of `ci/ciService.ts`): trigger/cancel pipelines, cache run state and job logs
//! in `ci_runs` / `ci_job_logs`, and record a finished run as verification evidence.
//!
//! Credentials come from the workspace's remote Git link (the token lives only in the secret
//! store under the connection's `secret_key_ref`), falling back to the first connection of the
//! matching provider family, exactly like the TypeScript.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;

use super::providers::{CiCredentials, CiJob, CiPipelineRun, CiProvider, TriggerParams};
use crate::db::{now_ms, Db};
use crate::domains::integrations::Transport;
use crate::services::secrets::SecretStore;

/// Service errors carry a user-facing message; the handlers map them to `INTERNAL_ERROR`.
pub type Result<T> = std::result::Result<T, String>;

const NO_CREDENTIALS: &str = "No CI credentials are available: link this workspace to a GitHub or GitLab connection first.";

fn db_err(e: rusqlite::Error) -> String {
    log::error!("ci database error: {e}");
    "A local database operation failed.".into()
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.trim().is_empty())
}

/// `resolveCredentials`. `None` replaces the TypeScript's placeholder `mock-ci-token`
/// credentials (which could only ever fail against a real provider).
pub fn resolve_credentials(db: &Db, secrets: &SecretStore, workspace_id: &str, provider: &str) -> Result<Option<CiCredentials>> {
    // 1. The workspace's linked remote repository.
    let linked: Option<(String, String, Option<String>)> = db
        .with(|c| {
            c.query_row(
                "SELECT l.repo_full_name, k.secret_key_ref, k.instance_url
                   FROM git_remote_repo_links l JOIN git_remote_connections k ON k.connection_id = l.connection_id
                  WHERE l.workspace_id = ?1",
                [workspace_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
        })
        .map_err(db_err)?;
    if let Some((full_name, key_ref, instance_url)) = linked {
        if let Some(token) = secrets.get(&key_ref) {
            let mut parts = full_name.split('/');
            let owner = parts.next().filter(|s| !s.is_empty()).unwrap_or("unknown").to_string();
            let repo = parts.next().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| full_name.clone());
            return Ok(Some(CiCredentials { base_url: non_empty(instance_url), token, owner: Some(owner), repo: Some(repo), project_id: Some(full_name) }));
        }
    }
    // 2. Any connection of the matching provider family.
    let family = if provider == "github_actions" { "github" } else { "gitlab" };
    let fallback: Option<(String, Option<String>)> = db
        .with(|c| {
            c.query_row(
                "SELECT secret_key_ref, instance_url FROM git_remote_connections WHERE provider = ?1 ORDER BY rowid LIMIT 1",
                [family],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
        .map_err(db_err)?;
    if let Some((key_ref, instance_url)) = fallback {
        if let Some(token) = secrets.get(&key_ref) {
            return Ok(Some(CiCredentials {
                base_url: non_empty(instance_url),
                token,
                owner: Some("owner".into()),
                repo: Some("repo".into()),
                project_id: Some("1".into()),
            }));
        }
    }
    Ok(None)
}

struct RunRow {
    run: CiPipelineRun,
    external_run_id: String,
}

fn row_to_run(r: &Row<'_>) -> rusqlite::Result<RunRow> {
    let jobs_json: String = r.get("jobs_json")?;
    Ok(RunRow {
        run: CiPipelineRun {
            run_id: r.get("run_id")?,
            provider: r.get("provider")?,
            pipeline_name: r.get("pipeline_name")?,
            commit_sha: r.get("commit_sha")?,
            branch: r.get("branch")?,
            status: r.get("status")?,
            conclusion: r.get("conclusion")?,
            html_url: non_empty(r.get("html_url")?),
            trigger_actor: r.get("trigger_actor")?,
            started_at: r.get("started_at")?,
            completed_at: r.get("completed_at")?,
            jobs: serde_json::from_str::<Vec<CiJob>>(&jobs_json).unwrap_or_default(),
        },
        external_run_id: r.get("external_run_id")?,
    })
}

fn find_run(db: &Db, workspace_id: &str, run_id: &str) -> Result<RunRow> {
    db.with(|c| c.query_row("SELECT * FROM ci_runs WHERE workspace_id = ?1 AND run_id = ?2", [workspace_id, run_id], row_to_run).optional())
        .map_err(db_err)?
        .ok_or_else(|| format!("CI run not found: {run_id}"))
}

fn jobs_json(jobs: &[CiJob]) -> String {
    serde_json::to_string(jobs).unwrap_or_else(|_| "[]".into())
}

pub struct TriggerRequest<'a> {
    pub workspace_id: &'a str,
    pub provider: &'a str,
    pub workflow_or_pipeline_id: &'a str,
    pub branch: &'a str,
    pub commit_sha: Option<&'a str>,
    pub inputs: Option<&'a BTreeMap<String, String>>,
}

/// `triggerPipeline`: dispatches, then snapshots the remote run (best effort) into `ci_runs`.
pub async fn trigger_pipeline(db: &Db, secrets: &SecretStore, t: &dyn Transport, req: TriggerRequest<'_>) -> Result<CiPipelineRun> {
    let credentials = resolve_credentials(db, secrets, req.workspace_id, req.provider)?;
    let provider = CiProvider::get(req.provider)?;
    let credentials = credentials.ok_or_else(|| NO_CREDENTIALS.to_string())?;
    let params = TriggerParams { workflow_or_pipeline_id: req.workflow_or_pipeline_id, branch: req.branch, inputs: req.inputs };
    let result = provider.trigger_pipeline(t, &credentials, &params).await?;

    let now = now_ms();
    let run_id = format!("ci-run-{now}-{}", &uuid::Uuid::new_v4().to_string()[..8]);
    let (mut jobs, mut status, mut conclusion, mut completed_at, mut html_url) = (Vec::new(), "queued".to_string(), None, None, result.html_url.clone());
    if let Ok(remote) = provider.get_run(t, &credentials, &result.external_run_id).await {
        jobs = remote.jobs;
        status = remote.status;
        conclusion = remote.conclusion;
        completed_at = remote.completed_at;
        if remote.html_url.is_some() {
            html_url = remote.html_url;
        }
    }
    let commit_sha = req.commit_sha.filter(|s| !s.is_empty()).unwrap_or("HEAD").to_string();
    db.with(|c| {
        c.execute(
            "INSERT INTO ci_runs (run_id, workspace_id, provider, connection_id, external_run_id, pipeline_name, commit_sha, branch, status,
               conclusion, html_url, trigger_actor, jobs_json, started_at, completed_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'human', ?11, ?12, ?13, ?12, ?12)",
            params![
                run_id,
                req.workspace_id,
                req.provider,
                result.external_run_id,
                req.workflow_or_pipeline_id,
                commit_sha,
                req.branch,
                status,
                conclusion,
                html_url,
                jobs_json(&jobs),
                now,
                completed_at
            ],
        )
    })
    .map_err(db_err)?;
    Ok(CiPipelineRun {
        run_id,
        provider: req.provider.into(),
        pipeline_name: req.workflow_or_pipeline_id.into(),
        commit_sha,
        branch: req.branch.into(),
        status,
        conclusion,
        html_url,
        trigger_actor: Some("human".into()),
        started_at: now,
        completed_at,
        jobs,
    })
}

/// `getRun`: refreshes from the provider; falls back to the cached row when that fails.
pub async fn get_run(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, run_id: &str) -> Result<CiPipelineRun> {
    let row = find_run(db, workspace_id, run_id)?;
    let credentials = resolve_credentials(db, secrets, workspace_id, &row.run.provider)?;
    let provider = CiProvider::get(&row.run.provider)?;
    let remote = match credentials {
        Some(c) => provider.get_run(t, &c, &row.external_run_id).await,
        None => Err(NO_CREDENTIALS.to_string()),
    };
    match remote {
        Ok(remote) => {
            let html_url = remote.html_url.clone().or(row.run.html_url.clone());
            let completed_at = remote.completed_at.or(row.run.completed_at);
            db.with(|c| {
                c.execute(
                    "UPDATE ci_runs SET status = ?1, conclusion = ?2, html_url = ?3, jobs_json = ?4, completed_at = ?5, updated_at = ?6 WHERE run_id = ?7",
                    params![remote.status, remote.conclusion, html_url, jobs_json(&remote.jobs), completed_at, now_ms(), run_id],
                )
            })
            .map_err(db_err)?;
            Ok(CiPipelineRun { run_id: row.run.run_id, ..remote })
        }
        Err(e) => {
            log::debug!("ci run refresh failed, returning the cached run: {e}");
            Ok(row.run)
        }
    }
}

/// `cancelRun`: `true` when the provider accepted the cancellation.
pub async fn cancel_run(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, run_id: &str) -> Result<bool> {
    let row = find_run(db, workspace_id, run_id)?;
    let credentials = resolve_credentials(db, secrets, workspace_id, &row.run.provider)?;
    let provider = CiProvider::get(&row.run.provider)?;
    let Some(credentials) = credentials else { return Ok(false) };
    let ok = provider.cancel_run(t, &credentials, &row.external_run_id).await?;
    if ok {
        db.with(|c| c.execute("UPDATE ci_runs SET status = 'cancelled', conclusion = 'cancelled', updated_at = ?1 WHERE run_id = ?2", params![now_ms(), run_id]))
            .map_err(db_err)?;
    }
    Ok(ok)
}

/// Mirrors `ciGetJobLogsResponse`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JobLogsResult {
    pub job_id: String,
    pub content: String,
    pub is_truncated: bool,
}

/// `getJobLogs`: cached logs first, else fetched and cached.
pub async fn get_job_logs(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, run_id: &str, job_id: &str) -> Result<JobLogsResult> {
    let cached: Option<String> = db
        .with(|c| {
            c.query_row(
                "SELECT l.log_content FROM ci_job_logs l JOIN ci_runs r ON r.run_id = l.run_id
                  WHERE l.run_id = ?1 AND l.job_id = ?2 AND r.workspace_id = ?3 ORDER BY l.captured_at DESC LIMIT 1",
                [run_id, job_id, workspace_id],
                |r| r.get(0),
            )
            .optional()
        })
        .map_err(db_err)?;
    if let Some(content) = cached {
        return Ok(JobLogsResult { job_id: job_id.into(), content, is_truncated: false });
    }

    let row = find_run(db, workspace_id, run_id)?;
    let credentials = resolve_credentials(db, secrets, workspace_id, &row.run.provider)?;
    let provider = CiProvider::get(&row.run.provider)?;
    let Some(credentials) = credentials else {
        return Ok(JobLogsResult { job_id: job_id.into(), content: format!("Could not fetch job logs: {NO_CREDENTIALS}"), is_truncated: false });
    };
    let logs = provider.get_job_logs(t, &credentials, job_id).await?;
    // Only real log content is cached; a refusal message is not, so a later retry can succeed.
    if logs.fetched {
        db.with(|c| {
            c.execute(
                "INSERT INTO ci_job_logs (log_id, run_id, job_id, log_content, size_bytes, captured_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![format!("ci-log-{}", &uuid::Uuid::new_v4().to_string()[..12]), run_id, job_id, logs.content, logs.content.len() as i64, now_ms()],
            )
        })
        .map_err(db_err)?;
    }
    Ok(JobLogsResult { job_id: job_id.into(), content: logs.content, is_truncated: logs.is_truncated })
}

/// `listRuns`: cached runs, newest first, filtered and limited (default 20).
pub fn list_runs(db: &Db, workspace_id: &str, commit_sha: Option<&str>, branch: Option<&str>, limit: Option<usize>) -> Result<Vec<CiPipelineRun>> {
    let rows: Vec<RunRow> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM ci_runs WHERE workspace_id = ?1 ORDER BY started_at DESC, rowid DESC")?;
            let rows = stmt.query_map([workspace_id], row_to_run)?.collect();
            rows
        })
        .map_err(db_err)?;
    let commit_sha = commit_sha.filter(|s| !s.is_empty());
    let branch = branch.filter(|s| !s.is_empty());
    Ok(rows
        .into_iter()
        .map(|r| r.run)
        .filter(|r| commit_sha.is_none_or(|s| r.commit_sha == s) && branch.is_none_or(|b| r.branch == b))
        .take(limit.filter(|l| *l > 0).unwrap_or(20))
        .collect())
}

/// Mirrors `ciMapToVerificationResponse`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationMapping {
    pub success: bool,
    pub verification_job_id: String,
    pub status: &'static str,
    pub diagnostic_count: u32,
}

/// Records a CI run as a verification run (`verification_runs`, job id `verif-ci-<runId>`,
/// task type `test`, command `ci:<provider>:<pipeline>`): inserted the first time, updated
/// afterwards. The row then shows up in `verification:list` / `getLatest` like local runs.
pub fn record_verification(db: &Db, workspace_id: &str, run: &CiPipelineRun) -> Result<VerificationMapping> {
    let passed = run.status == "success" || run.conclusion.as_deref() == Some("success");
    let status = if passed { "passed" } else { "failed" };
    let job_id = format!("verif-ci-{}", run.run_id);
    let now = now_ms();
    let short_sha: String = run.commit_sha.chars().take(7).collect();
    let output = format!(
        "Cloud CI Pipeline {} ({})\nRun: {} ({}@{})\nStatus: {}\nConclusion: {}",
        run.pipeline_name,
        run.provider,
        run.run_id,
        run.branch,
        short_sha,
        run.status,
        run.conclusion.as_deref().filter(|c| !c.is_empty()).unwrap_or("unknown")
    );
    let exit_code = if passed { 0 } else { 1 };
    let ended_at = run.completed_at.unwrap_or(now);
    db.tx(|tx| {
        let updated = tx.execute(
            "UPDATE verification_runs SET status = ?1, output = ?2, exit_code = ?3, ended_at = ?4 WHERE job_id = ?5",
            params![status, output, exit_code, ended_at, job_id],
        )?;
        if updated == 0 {
            tx.execute(
                "INSERT INTO verification_runs (job_id, workspace_id, task_type, command, status, output, exit_code, started_at, ended_at)
                 VALUES (?1, ?2, 'test', ?3, ?4, ?5, ?6, ?7, ?8)",
                params![job_id, workspace_id, format!("ci:{}:{}", run.provider, run.pipeline_name), status, output, exit_code, run.started_at, ended_at],
            )?;
        }
        Ok(())
    })
    .map_err(db_err)?;
    Ok(VerificationMapping { success: true, verification_job_id: job_id, status, diagnostic_count: if passed { 0 } else { 1 } })
}

/// `mapToVerification`: refreshes the run, then [`record_verification`].
pub async fn map_to_verification(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, run_id: &str) -> Result<VerificationMapping> {
    let run = get_run(db, secrets, t, workspace_id, run_id).await?;
    record_verification(db, workspace_id, &run)
}
