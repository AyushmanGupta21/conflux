//! Service tests (port of `ci/ciService.test.ts`): scripted provider responses, in-memory DB.

use rusqlite::params;
use serde_json::json;

use super::service::*;
use crate::db::Db;
use crate::domains::checks::testing::seed;
use crate::domains::integrations::{Method, MockTransport, Target};
use crate::services::secrets::SecretStore;

const TOKEN: &str = "ghp_secretvalue0123456789abcdefghijklmnopq";

fn setup(link: bool) -> (Db, SecretStore) {
    let db = Db::memory().unwrap();
    seed(&db, "C:/ws");
    let secrets = SecretStore::ephemeral();
    secrets.set("git-token:conn-1", TOKEN).unwrap();
    db.with(|c| {
        c.execute(
            "INSERT INTO git_remote_connections (connection_id, provider, name, auth_type, status, username, display_name, avatar_url,
               instance_url, scopes, secret_key_ref, created_at, updated_at)
             VALUES ('conn-1', 'github', 'Work', 'pat', 'connected', 'octo', 'octo', NULL, '', '[]', 'git-token:conn-1', 1, 1)",
            [],
        )?;
        if link {
            c.execute(
                "INSERT INTO git_remote_repo_links (workspace_id, connection_id, repo_full_name, remote_url, default_branch, last_synced_at)
                 VALUES ('ws1', 'conn-1', 'acme/api', 'https://github.com/acme/api.git', 'main', NULL)",
                [],
            )?;
        }
        Ok(())
    })
    .unwrap();
    (db, secrets)
}

fn remote_run() -> serde_json::Value {
    json!({ "id": 9988, "name": "build-and-test.yml", "head_sha": "sha-abc-123", "head_branch": "main", "status": "completed",
            "conclusion": "success", "actor": { "login": "ci-bot" }, "created_at": "2026-09-08T10:00:00Z",
            "updated_at": "2026-09-08T10:05:00Z", "html_url": "https://github.com/acme/api/actions/runs/9988" })
}

fn remote_jobs() -> serde_json::Value {
    json!({ "jobs": [{ "id": "job-1", "name": "unit-tests", "status": "completed", "conclusion": "success" }] })
}

fn trigger_req() -> TriggerRequest<'static> {
    TriggerRequest { workspace_id: "ws1", provider: "github_actions", workflow_or_pipeline_id: "build-and-test.yml", branch: "main", commit_sha: Some("sha-abc-123"), inputs: None }
}

#[tokio::test]
async fn trigger_query_logs_and_map_to_verification() {
    let (db, secrets) = setup(true);
    let t = MockTransport::new()
        .reply_text(204, "")
        .reply(200, json!({ "workflow_runs": [{ "id": 9988, "html_url": "https://github.com/acme/api/actions/runs/9988" }] }))
        .reply(200, remote_run())
        .reply(200, remote_jobs());

    // 1. Trigger
    let run = trigger_pipeline(&db, &secrets, &t, trigger_req()).await.unwrap();
    assert!(run.run_id.starts_with("ci-run-"));
    assert_eq!((run.status.as_str(), run.pipeline_name.as_str(), run.commit_sha.as_str()), ("success", "build-and-test.yml", "sha-abc-123"));
    assert_eq!(run.trigger_actor.as_deref(), Some("human"));
    assert_eq!(run.jobs.len(), 1);
    let calls = t.requests();
    assert_eq!(calls[0].url, "https://api.github.com/repos/acme/api/actions/workflows/build-and-test.yml/dispatches");
    assert_eq!(calls[0].header_value("authorization"), Some(format!("Bearer {TOKEN}").as_str()));
    assert!(calls.iter().all(|c| !c.url.contains(TOKEN)));
    let json = serde_json::to_string(&run).unwrap();
    assert!(!json.contains(TOKEN) && !json.contains("git-token"), "{json}");

    // 2. Query run details (refreshed from the provider).
    let t = MockTransport::new().reply(200, remote_run()).reply(200, remote_jobs());
    let updated = get_run(&db, &secrets, &t, "ws1", &run.run_id).await.unwrap();
    assert_eq!(updated.run_id, run.run_id, "the local run id is kept");
    assert_eq!(updated.status, "success");
    assert_eq!(updated.jobs.len(), 1);
    assert_eq!(t.requests()[0].url, "https://api.github.com/repos/acme/api/actions/runs/9988");

    // 3. Fetch, then serve logs from the cache.
    let t = MockTransport::new().reply_text(200, "Test suite completed: 100% passed");
    let logs = get_job_logs(&db, &secrets, &t, "ws1", &run.run_id, "job-1").await.unwrap();
    assert!(logs.content.contains("Test suite completed"));
    let t = MockTransport::new();
    let cached = get_job_logs(&db, &secrets, &t, "ws1", &run.run_id, "job-1").await.unwrap();
    assert_eq!(cached.content, logs.content);
    assert!(t.requests().is_empty(), "cached logs need no request");

    // 4. Map to verification.
    let t = MockTransport::new().reply(200, remote_run()).reply(200, remote_jobs());
    let verif = map_to_verification(&db, &secrets, &t, "ws1", &run.run_id).await.unwrap();
    assert_eq!(verif, VerificationMapping { success: true, verification_job_id: format!("verif-ci-{}", run.run_id), status: "passed", diagnostic_count: 0 });
    let (status, exit_code, command): (String, i64, String) = db
        .with(|c| c.query_row("SELECT status, exit_code, command FROM verification_runs WHERE job_id = ?1", [&verif.verification_job_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))))
        .unwrap();
    assert_eq!((status.as_str(), exit_code, command.as_str()), ("passed", 0, "ci:github_actions:build-and-test.yml"));

    // The CI evidence is visible to the verification domain.
    let jobs = crate::domains::verification::service::list(&db, "ws1", std::path::Path::new("C:/ws")).unwrap();
    assert!(jobs.iter().any(|j| j.job_id == verif.verification_job_id && j.status == "passed"));
}

#[test]
fn failed_runs_map_to_failed_verification_and_update_in_place() {
    let (db, _) = setup(true);
    let mut run = super::providers::CiPipelineRun {
        run_id: "ci-run-1".into(),
        provider: "gitlab_ci".into(),
        pipeline_name: "Pipeline #5".into(),
        commit_sha: "0123456789abcdef".into(),
        branch: "main".into(),
        status: "failure".into(),
        conclusion: Some("failed".into()),
        html_url: None,
        trigger_actor: None,
        started_at: 10,
        completed_at: Some(20),
        jobs: vec![],
    };
    let first = record_verification(&db, "ws1", &run).unwrap();
    assert_eq!((first.status, first.diagnostic_count), ("failed", 1));
    let output: String = db.with(|c| c.query_row("SELECT output FROM verification_runs WHERE job_id = 'verif-ci-ci-run-1'", [], |r| r.get(0))).unwrap();
    assert_eq!(output, "Cloud CI Pipeline Pipeline #5 (gitlab_ci)\nRun: ci-run-1 (main@0123456)\nStatus: failure\nConclusion: failed");

    run.status = "success".into();
    let second = record_verification(&db, "ws1", &run).unwrap();
    assert_eq!(second.status, "passed");
    let count: i64 = db.with(|c| c.query_row("SELECT COUNT(*) FROM verification_runs WHERE job_id = 'verif-ci-ci-run-1'", [], |r| r.get(0))).unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn cached_run_is_returned_when_the_provider_fails() {
    let (db, secrets) = setup(true);
    db.with(|c| {
        c.execute(
            "INSERT INTO ci_runs (run_id, workspace_id, provider, external_run_id, pipeline_name, commit_sha, branch, status, jobs_json, started_at, created_at, updated_at, trigger_actor, html_url)
             VALUES ('ci-run-x', 'ws1', 'github_actions', '42', 'ci.yml', 'abc', 'main', 'in_progress', ?1, 5, 5, 5, 'human', '')",
            params![r#"[{"jobId":"j1","name":"build","status":"in_progress"}]"#],
        )
    })
    .unwrap();
    let t = MockTransport::new().reply_text(500, "boom");
    let run = get_run(&db, &secrets, &t, "ws1", "ci-run-x").await.unwrap();
    assert_eq!((run.status.as_str(), run.jobs.len(), run.html_url.clone()), ("in_progress", 1, None));
    let v = serde_json::to_value(&run).unwrap();
    assert!(v["conclusion"].is_null() && v["completedAt"].is_null() && v.get("htmlUrl").is_none());
    assert!(v["jobs"][0]["startedAt"].is_null());

    let err = get_run(&db, &secrets, &t, "ws1", "missing").await.unwrap_err();
    assert_eq!(err, "CI run not found: missing");
    assert!(get_run(&db, &secrets, &t, "other-ws", "ci-run-x").await.is_err(), "runs are scoped to their workspace");

    // Cancel: accepted → stored as cancelled.
    let t = MockTransport::new().reply_text(202, "");
    assert!(cancel_run(&db, &secrets, &t, "ws1", "ci-run-x").await.unwrap());
    assert_eq!(t.requests()[0].method, Method::Post);
    assert_eq!(t.requests()[0].url, "https://api.github.com/repos/acme/api/actions/runs/42/cancel");
    let listed = list_runs(&db, "ws1", None, None, None).unwrap();
    assert_eq!((listed[0].status.as_str(), listed[0].conclusion.as_deref()), ("cancelled", Some("cancelled")));
}

#[tokio::test]
async fn credentials_fallback_and_absence() {
    // No link: the first connection of the provider family is used.
    let (db, secrets) = setup(false);
    let creds = resolve_credentials(&db, &secrets, "ws1", "github_actions").unwrap().unwrap();
    assert_eq!((creds.owner.as_deref(), creds.repo.as_deref(), creds.base_url.as_deref()), (Some("owner"), Some("repo"), None));
    assert!(resolve_credentials(&db, &secrets, "ws1", "gitlab_ci").unwrap().is_none());

    // No token at all: trigger fails without any request; cancel reports false.
    secrets.delete("git-token:conn-1").unwrap();
    let t = MockTransport::new();
    let err = trigger_pipeline(&db, &secrets, &t, trigger_req()).await.unwrap_err();
    assert!(err.contains("No CI credentials"), "{err}");
    assert!(t.requests().is_empty());

    let unsupported = TriggerRequest { provider: "generic", ..trigger_req() };
    assert_eq!(trigger_pipeline(&db, &secrets, &t, unsupported).await.unwrap_err(), "Unsupported CI provider type: generic");
}

#[tokio::test]
async fn custom_instance_urls_are_user_targets() {
    let (db, secrets) = setup(true);
    db.with(|c| c.execute("UPDATE git_remote_connections SET instance_url = 'http://10.0.0.5/api/v3'", [])).unwrap();
    let t = MockTransport::new();
    let err = trigger_pipeline(&db, &secrets, &t, trigger_req()).await.unwrap_err();
    assert!(err.contains("blocked"), "{err}");

    db.with(|c| c.execute("UPDATE git_remote_connections SET instance_url = 'https://ghe.example.com/api/v3/'", [])).unwrap();
    let t = MockTransport::new().reply_text(204, "").reply(200, json!({ "workflow_runs": [] })).reply_text(404, "");
    let run = trigger_pipeline(&db, &secrets, &t, trigger_req()).await.unwrap();
    assert_eq!(run.status, "queued", "remote snapshot failure keeps the queued defaults");
    assert_eq!(t.requests()[0].target, Target::User(crate::services::ssrf::Options::STRICT));
    assert!(t.requests()[0].url.starts_with("https://ghe.example.com/api/v3/repos/acme/api/"));
}

#[test]
fn list_runs_filters_and_limits() {
    let (db, _) = setup(true);
    db.with(|c| {
        for (i, (sha, branch)) in [("a", "main"), ("b", "main"), ("a", "dev")].iter().enumerate() {
            c.execute(
                "INSERT INTO ci_runs (run_id, workspace_id, provider, external_run_id, pipeline_name, commit_sha, branch, status, started_at, created_at, updated_at)
                 VALUES (?1, 'ws1', 'gitlab_ci', '1', 'p', ?2, ?3, 'success', ?4, 0, 0)",
                params![format!("r{i}"), sha, branch, i as i64],
            )?;
        }
        Ok(())
    })
    .unwrap();
    let ids = |runs: Vec<super::providers::CiPipelineRun>| runs.into_iter().map(|r| r.run_id).collect::<Vec<_>>();
    assert_eq!(ids(list_runs(&db, "ws1", None, None, None).unwrap()), ["r2", "r1", "r0"]);
    assert_eq!(ids(list_runs(&db, "ws1", Some("a"), None, None).unwrap()), ["r2", "r0"]);
    assert_eq!(ids(list_runs(&db, "ws1", Some(""), Some("main"), Some(1)).unwrap()), ["r1"]);
}
