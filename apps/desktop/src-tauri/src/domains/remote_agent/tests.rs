//! Port of the `remote/*.test.ts` suites: identity, registry, leases (replay defense,
//! revocation, hashing at rest), heartbeat, dispatch, reconciliation, the reaper (including the
//! background task) and the isolation guard.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use super::service::*;
use super::RemoteAgentState;
use crate::db::Db;
use crate::domains::checks::testing::seed;

fn db() -> Db {
    let db = Db::memory().unwrap();
    seed(&db, "C:/Workspace/Remote");
    db
}

fn runner(db: &Db, name: &str, tags: &[&str], caps: Option<&[&str]>) -> (Runner, String) {
    register_runner(
        db,
        RegisterRunner {
            name: name.into(),
            tags: Some(tags.iter().map(|t| t.to_string()).collect()),
            capabilities: caps.map(|c| c.iter().map(|x| x.to_string()).collect()),
            environment: None,
        },
    )
    .unwrap()
}

fn stored_token_column(db: &Db, lease_id: &str) -> String {
    db.with(|c| c.query_row("SELECT token FROM remote_capability_leases WHERE id = ?1", [lease_id], |r| r.get(0))).unwrap()
}

#[test]
fn identity_tokens_hashes_and_signatures() {
    let token = identity::generate_runner_token();
    assert!(token.starts_with("conflux_rr_"));
    assert_eq!(token.len(), "conflux_rr_".len() + 48);
    let hash = identity::hash_token(&token);
    assert_eq!(hash, identity::hash_token(&token));
    assert_eq!(identity::hash_token("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert!(identity::verify_token(&token, &hash));
    assert!(!identity::verify_token("conflux_rr_wrong", &hash));
    assert!(!identity::verify_token("", &hash));
    let sig = identity::sign_payload("payload", &token);
    assert!(identity::verify_signature("payload", &sig, &token));
    assert!(!identity::verify_signature("payload2", &sig, &token));
    assert!(!identity::verify_signature("payload", "zz", &token));
    assert_eq!(identity::format_identity("r1", "Builder", &["gpu".into(), "linux".into()]), "remote-runner:r1 (Builder) [gpu, linux]");
    assert_eq!(identity::format_identity("r1", "Builder", &[]), "remote-runner:r1 (Builder)");
}

#[test]
fn registry_stores_only_token_hashes_and_filters() {
    let db = db();
    let (gpu, token) = runner(&db, "GPU", &["gpu", "linux"], None);
    runner(&db, "CPU", &["linux"], Some(&["files:read"]));
    assert_eq!(gpu.status, "online");
    assert_eq!(gpu.capabilities, vec!["mcp:invoke", "files:read", "terminal:exec"]);
    assert_eq!(gpu.environment.cpu_count, 4);
    let stored: String = db.with(|c| c.query_row("SELECT token_hash FROM remote_runners WHERE id = ?1", [&gpu.id], |r| r.get(0))).unwrap();
    assert_ne!(stored, token);
    assert!(identity::verify_token(&token, &stored));

    assert_eq!(get_runner(&db, &gpu.id).unwrap().unwrap().name, "GPU");
    assert_eq!(list_runners(&db, None, Some(&["gpu".into()])).unwrap().len(), 1);
    assert_eq!(list_runners(&db, None, Some(&["linux".into()])).unwrap().len(), 2);
    assert_eq!(list_runners(&db, Some("busy"), None).unwrap().len(), 0);

    let drained = drain_runner(&db, &gpu.id).unwrap();
    assert_eq!(drained.status, "draining");
    assert!(update_runner_status(&db, "missing", "busy", None).unwrap_err().contains("not found"));
    assert!(unregister_runner(&db, &gpu.id).unwrap());
    assert!(get_runner(&db, &gpu.id).unwrap().is_none());

    // Response shape: runnerVersion omitted, currentRunId null.
    let v = serde_json::to_value(list_runners(&db, None, None).unwrap()).unwrap();
    assert_eq!(v[0]["currentRunId"], serde_json::Value::Null);
    assert!(v[0]["environment"].get("runnerVersion").is_none());
}

#[test]
fn leases_validate_scope_replay_and_revocation_with_hashed_tokens() {
    let db = db();
    let lease = grant_lease(&db, GrantLease { runner_id: "r1".into(), run_id: "run-1".into(), capabilities: vec!["files:read".into()], duration_seconds: None }).unwrap();
    assert!(lease.token.starts_with("conflux_lease_"));
    assert_eq!(lease.expires_at - lease.issued_at, 300_000);
    let column = stored_token_column(&db, &lease.id);
    assert!(column.starts_with("sha256:") && !column.contains(&lease.token), "only the hash is stored");

    assert_eq!(validate_lease(&db, &lease.id, &lease.token, "files:read").unwrap(), Validation { valid: true, reason: None });
    let wrong = validate_lease(&db, &lease.id, "conflux_lease_nope", "files:read").unwrap();
    assert_eq!(wrong.reason.as_deref(), Some("Invalid capability lease token."));
    let scope = validate_lease(&db, &lease.id, &lease.token, "terminal:exec").unwrap();
    assert!(scope.reason.unwrap().contains("not granted"));
    assert!(validate_lease(&db, "lease-missing", &lease.token, "x").unwrap().reason.unwrap().contains("not found"));

    // Listings never return the token.
    let listed = list_leases(&db, Some("r1"), None).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].token, REDACTED_TOKEN);
    assert!(!serde_json::to_string(&listed).unwrap().contains(&lease.token));

    assert!(consume_lease(&db, &lease.id).unwrap());
    assert!(validate_lease(&db, &lease.id, &lease.token, "files:read").unwrap().reason.unwrap().contains("replay defense"));

    let a = grant_lease(&db, GrantLease { runner_id: "r2".into(), run_id: "run-2".into(), capabilities: vec!["*".into()], duration_seconds: Some(60) }).unwrap();
    let b = grant_lease(&db, GrantLease { runner_id: "r2".into(), run_id: "run-3".into(), capabilities: vec![], duration_seconds: None }).unwrap();
    assert!(validate_lease(&db, &a.id, &a.token, "anything").unwrap().valid, "wildcard capability");
    assert!(revoke_lease(&db, &a.id, Some("operator")).unwrap());
    assert!(!revoke_lease(&db, "lease-missing", None).unwrap());
    assert_eq!(validate_lease(&db, &a.id, &a.token, "x").unwrap().reason.as_deref(), Some("Capability lease was revoked by control plane."));
    assert_eq!(revoke_leases_for_runner(&db, "r2").unwrap(), 1);
    assert!(get_lease(&db, &b.id).unwrap().unwrap().revoked_at.is_some());

    // Expiry is detected and persisted.
    let c = grant_lease(&db, GrantLease { runner_id: "r3".into(), run_id: "run-4".into(), capabilities: vec!["x".into()], duration_seconds: Some(1) }).unwrap();
    db.with(|conn| conn.execute("UPDATE remote_capability_leases SET expires_at = 1 WHERE id = ?1", [&c.id])).unwrap();
    assert_eq!(validate_lease(&db, &c.id, &c.token, "x").unwrap().reason.as_deref(), Some("Capability lease has expired."));
    assert_eq!(get_lease(&db, &c.id).unwrap().unwrap().status, "expired");
}

#[test]
fn legacy_plaintext_lease_tokens_are_hashed_and_still_verify() {
    let db = db();
    db.with(|c| {
        c.execute(
            "INSERT INTO remote_capability_leases (id, runner_id, run_id, token, allowed_capabilities_json, status, issued_at, expires_at)
             VALUES ('lease-old', 'r1', 'run-1', 'conflux_lease_legacy', '[\"x\"]', 'active', 0, 9999999999999)",
            [],
        )
    })
    .unwrap();
    assert!(validate_lease(&db, "lease-old", "conflux_lease_legacy", "x").unwrap().valid);
    assert_eq!(migrate_plaintext_lease_tokens(&db).unwrap(), 1);
    assert!(stored_token_column(&db, "lease-old").starts_with("sha256:"));
    assert!(validate_lease(&db, "lease-old", "conflux_lease_legacy", "x").unwrap().valid);
    assert_eq!(migrate_plaintext_lease_tokens(&db).unwrap(), 0);
}

#[test]
fn heartbeat_authenticates_and_extends_only_own_leases() {
    let db = db();
    let (r, token) = runner(&db, "Worker", &[], None);
    let (other, _) = runner(&db, "Other", &[], None);
    let (_, lease) =
        dispatch_run(&db, AssignRun { run_id: "run-1".into(), required_capabilities: vec!["files:read".into()], required_tags: None, lease_duration_seconds: Some(30) })
            .unwrap();
    assert_eq!(lease.runner_id, r.id);

    let res = process_heartbeat(&db, &r.id, &token, None).unwrap();
    assert_eq!(res.status, "busy");
    assert_eq!(res.active_lease_expires_at, Some(lease.expires_at + 60_000));

    let err = process_heartbeat(&db, &r.id, "conflux_rr_forged", None).unwrap_err();
    assert_eq!(err, format!("Invalid authentication token for runner '{}'.", r.id));
    assert!(process_heartbeat(&db, "missing", &token, None).unwrap_err().contains("not found"));

    // Another runner cannot extend this run's lease by naming it.
    db.with(|c| c.execute("UPDATE remote_runners SET token_hash = ?2 WHERE id = ?1", rusqlite::params![other.id, identity::hash_token("t2")])).unwrap();
    let res = process_heartbeat(&db, &other.id, "t2", Some("run-1")).unwrap();
    assert_eq!(res.active_lease_expires_at, None);
    assert!(serde_json::to_value(&res).unwrap().get("activeLeaseExpiresAt").is_none());

    // An offline runner comes back online; extension is capped at issuedAt + 1h.
    db.with(|c| c.execute("UPDATE remote_runners SET status = 'offline' WHERE id = ?1", [&other.id])).unwrap();
    assert_eq!(process_heartbeat(&db, &other.id, "t2", None).unwrap().status, "online");
    let capped = extend_lease(&db, &lease.id, 10_000, LEASE_MAX_TOTAL_MS).unwrap();
    assert_eq!(capped.expires_at, lease.issued_at + LEASE_MAX_TOTAL_MS);
}

#[test]
fn dispatch_matches_capabilities_and_tags() {
    let db = db();
    assert!(dispatch_run(&db, AssignRun { run_id: "run-1".into(), required_capabilities: vec![], required_tags: None, lease_duration_seconds: None })
        .unwrap_err()
        .contains("No remote runners are currently online"));
    let (linux, _) = runner(&db, "Linux", &["linux"], Some(&["files:read"]));
    let (gpu, _) = runner(&db, "Gpu", &["gpu"], Some(&["*"]));

    let err = dispatch_run(&db, AssignRun { run_id: "r".into(), required_capabilities: vec!["files:read".into()], required_tags: Some(vec!["arm".into()]), lease_duration_seconds: None })
        .unwrap_err();
    assert_eq!(err, "No available remote runners match the required tags: [arm].");

    let (picked, lease) =
        dispatch_run(&db, AssignRun { run_id: "run-1".into(), required_capabilities: vec!["terminal:exec".into()], required_tags: None, lease_duration_seconds: None })
            .unwrap();
    assert_eq!(picked.id, gpu.id, "only the wildcard runner has terminal:exec");
    assert_eq!((picked.status.as_str(), picked.current_run_id.as_deref()), ("busy", Some("run-1")));
    assert_eq!(lease.allowed_capabilities, vec!["terminal:exec"]);

    let err = dispatch_run(&db, AssignRun { run_id: "run-2".into(), required_capabilities: vec!["gpu:cuda".into()], required_tags: None, lease_duration_seconds: None })
        .unwrap_err();
    assert_eq!(err, "No available remote runners possess the required capabilities: [gpu:cuda].");

    let released = release_runner(&db, &gpu.id, "run-1").unwrap();
    assert_eq!((released.status.as_str(), released.current_run_id), ("online", None));
    drain_runner(&db, &linux.id).unwrap();
    update_runner_status(&db, &linux.id, "draining", Some(Some("run-9"))).unwrap();
    assert_eq!(release_runner(&db, &linux.id, "run-9").unwrap().status, "offline", "a draining runner retires");
}

#[test]
fn reconciliation_consumes_the_lease_and_updates_run_and_task() {
    let db = db();
    let (r, _) = runner(&db, "Worker", &[], None);
    let (_, lease) =
        dispatch_run(&db, AssignRun { run_id: "run-1".into(), required_capabilities: vec!["files:read".into()], required_tags: None, lease_duration_seconds: None })
            .unwrap();
    let input = |token: &str, runner: &str| Reconcile {
        run_id: "run-1".into(),
        runner_id: runner.into(),
        lease_token: token.into(),
        status: "completed".into(),
        output_summary: "done".into(),
        artifacts: vec![json!({ "path": "out.txt" })],
        tool_calls_count: 3,
        duration_ms: 1200,
    };
    assert_eq!(reconcile_result(&db, input("conflux_lease_bad", &r.id)).unwrap_err(), "Invalid capability lease token provided for result reconciliation.");
    assert!(reconcile_result(&db, input(&lease.token, "someone-else")).unwrap_err().starts_with("Runner mismatch"));

    let result = reconcile_result(&db, input(&lease.token, &r.id)).unwrap();
    assert_eq!((result.lease_id.as_str(), result.tool_calls_count), (lease.id.as_str(), 3));
    assert_eq!(get_lease(&db, &lease.id).unwrap().unwrap().status, "consumed");
    let after = get_runner(&db, &r.id).unwrap().unwrap();
    assert_eq!((after.status.as_str(), after.current_run_id), ("online", None));
    let (run_status, task_status): (String, String) = db
        .with(|c| c.query_row("SELECT r.status, t.status FROM agent_runs r JOIN tasks t ON t.task_id = r.task_id WHERE r.run_id = 'run-1'", [], |x| Ok((x.get(0)?, x.get(1)?))))
        .unwrap();
    assert_eq!((run_status.as_str(), task_status.as_str()), ("completed", "completed"));

    // Replay: the same token cannot reconcile twice.
    assert!(reconcile_result(&db, input(&lease.token, &r.id)).unwrap_err().contains("No active capability lease"));
    let listed = list_execution_results(&db, Some(&r.id), None, Some(5)).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].artifacts, vec![json!({ "path": "out.txt" })]);
    assert!(list_execution_results(&db, None, Some("run-x"), None).unwrap().is_empty());
}

#[test]
fn reaper_marks_stale_runners_offline_revokes_leases_and_fails_runs() {
    let db = db();
    let (stale, _) = runner(&db, "Stale", &[], None);
    let (fresh, _) = runner(&db, "Fresh", &[], None);
    let (_, lease) =
        dispatch_run(&db, AssignRun { run_id: "run-1".into(), required_capabilities: vec![], required_tags: None, lease_duration_seconds: None }).unwrap();
    assert_eq!(lease.runner_id, stale.id);
    db.with(|c| c.execute("UPDATE remote_runners SET last_heartbeat_at = last_heartbeat_at - 120000 WHERE id = ?1", [&stale.id])).unwrap();

    let report = reap_stale_runners(&db, HEARTBEAT_TIMEOUT_MS).unwrap();
    assert_eq!(report, ReapReport { reaped_runners_count: 1, revoked_leases_count: 1, orphaned_runs_cleaned: 1 });
    let s = get_runner(&db, &stale.id).unwrap().unwrap();
    assert_eq!((s.status.as_str(), s.current_run_id), ("offline", None));
    assert_eq!(get_runner(&db, &fresh.id).unwrap().unwrap().status, "online");
    assert_eq!(get_lease(&db, &lease.id).unwrap().unwrap().status, "revoked");
    let (status, code, message): (String, String, String) = db
        .with(|c| c.query_row("SELECT status, failure_code, failure_message FROM agent_runs WHERE run_id = 'run-1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))))
        .unwrap();
    assert_eq!((status.as_str(), code.as_str()), ("failed", "RUNNER_TIMEOUT_STALE"));
    assert_eq!(message, "Remote runner 'Stale' missed heartbeat for 120s. Leases revoked.");

    // Offline runners are skipped on the next pass.
    assert_eq!(reap_stale_runners(&db, HEARTBEAT_TIMEOUT_MS).unwrap(), ReapReport::default());
}

#[tokio::test]
async fn background_reaper_runs_periodically_and_stops() {
    let db = Arc::new(db());
    let (stale, _) = runner(&db, "Stale", &[], None);
    db.with(|c| c.execute("UPDATE remote_runners SET last_heartbeat_at = 0 WHERE id = ?1", [&stale.id])).unwrap();

    let state = RemoteAgentState::default();
    let task_db = db.clone();
    state.start_reaper_with(
        move |f| {
            f(&task_db);
            Some(())
        },
        Duration::from_millis(40),
    );
    assert!(state.reaper_running());
    let mut offline = false;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if get_runner(&db, &stale.id).unwrap().unwrap().status == "offline" {
            offline = true;
            break;
        }
    }
    assert!(offline, "the periodic reaper took the stale runner offline");
    state.stop_reaper();
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert!(!state.reaper_running());
}

#[test]
fn isolation_guard_confines_paths_and_egress() {
    let root = if cfg!(windows) { "C:\\work\\repo" } else { "/work/repo" };
    assert!(validate_sandbox_path("src/main.rs", root).unwrap().ends_with("main.rs"));
    assert!(validate_sandbox_path("../../etc/passwd", root).unwrap_err().contains("Path traversal escape blocked"));
    for bad in [".env", "config/.env.local", ".git/config", ".ssh/id_rsa", "credentials.json"] {
        assert!(validate_sandbox_path(bad, root).unwrap_err().contains("restricted for remote runners"), "{bad}");
    }
    assert!(validate_sandbox_path("a\0b", root).is_err());
    assert!(validate_sandbox_path("", root).is_err());

    for bad in ["http://127.0.0.1/x", "http://localhost:8080", "http://10.0.0.1", "http://169.254.169.254/latest", "http://192.168.1.4"] {
        assert!(validate_network_egress(bad, &[]).unwrap_err().contains("SSRF blocked"), "{bad}");
    }
    assert!(validate_network_egress("ftp://example.com", &[]).unwrap_err().contains("Restricted protocol"));
    assert!(validate_network_egress("not a url", &[]).unwrap_err().contains("Invalid URL"));
    let allow = vec!["*.npmjs.org".to_string(), "github.com".to_string()];
    assert!(validate_network_egress("https://registry.npmjs.org/pkg", &allow).is_ok());
    assert!(validate_network_egress("https://api.github.com", &allow).is_ok());
    assert!(validate_network_egress("https://evil.example", &allow).unwrap_err().contains("not in the allowed sandbox"));
    assert!(validate_network_egress("https://evil.example", &["*".into()]).is_ok());
}
