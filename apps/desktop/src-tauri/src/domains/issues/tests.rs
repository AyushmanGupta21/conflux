//! Service + handler-validation tests (port of `issueTrackingService.test.ts`). No network: the
//! Jira REST calls are answered by a scripted [`MockTransport`].

use serde_json::{json, Value};

use super::service::{self, ConnectParams, ImportParams, UpdateParams};
use super::*;
use crate::db::Db;
use crate::domains::checks::testing::seed;
use crate::domains::integrations::{Method, MockTransport};
use crate::services::secrets::SecretStore;

fn setup() -> (Db, SecretStore) {
    let db = Db::memory().unwrap();
    seed(&db, "C:/issue-path");
    (db, SecretStore::ephemeral())
}

fn jira_issue(status: &str, updated: &str) -> Value {
    json!({
        "id": "jira-99", "key": "ENG-99",
        "fields": {
            "summary": "Build bidirectional issue sync", "description": "Section 51 requirement",
            "status": { "name": status }, "priority": { "name": "High" }, "assignee": { "displayName": "Alice" },
            "project": { "key": "ENG" }, "created": "2026-09-08T10:00:00Z", "updated": updated
        }
    })
}

fn connect_params(token: &str) -> ConnectParams {
    ConnectParams {
        provider: "jira".into(),
        name: "Corporate Jira".into(),
        auth_type: "api_token".into(),
        base_url: " https://jira.example.com ".into(),
        token: token.into(),
        email_or_username: Some("admin@company.com".into()),
    }
}

#[tokio::test]
async fn connect_import_update_sync_and_disconnect() {
    let (db, secrets) = setup();

    // 1. Connect: the token goes to the secret store only.
    let t = MockTransport::new().reply(200, json!({ "displayName": "jira-admin" }));
    let conn = service::connect(&db, &secrets, &t, connect_params("secret-jira-token")).await.unwrap();
    assert!(conn.id.starts_with("issue-conn-"));
    assert_eq!((conn.status.as_str(), conn.base_url.as_str()), ("connected", "https://jira.example.com"));
    assert_eq!(conn.scopes, vec!["jira:read".to_string(), "jira:write".to_string()]);
    assert_eq!(secrets.get(&format!("issue-token:{}", conn.id)).as_deref(), Some("secret-jira-token"));
    let listed = service::list_connections(&db).unwrap();
    let json = serde_json::to_string(&listed).unwrap();
    assert!(!json.contains("secret-jira-token") && !json.contains("issue-token:"), "{json}");
    assert_eq!(serde_json::to_value(&listed[0]).unwrap()["emailOrUsername"], "admin@company.com");

    // 2. Search.
    let t = MockTransport::new().reply(200, json!({ "total": 1, "issues": [jira_issue("To Do", "2026-09-08T10:00:00Z")] }));
    let (issues, total) = service::search_issues(&db, &secrets, &t, Some(&conn.id), &Default::default()).await.unwrap();
    assert_eq!((total, issues[0].key.as_str()), (1, "ENG-99"));
    assert!(!t.requests()[0].url.contains("secret-jira-token"));

    // 3. Import.
    let t = MockTransport::new().reply(200, jira_issue("In Progress", "2026-09-08T11:00:00Z"));
    let params = ImportParams { workspace_id: "ws1".into(), connection_id: conn.id.clone(), external_issue_id: "jira-99".into(), sync_direction: None };
    let (task, link) = service::import_task(&db, &secrets, &t, params).await.unwrap();
    assert_eq!(t.requests()[0].url, "https://jira.example.com/rest/api/3/issue/jira-99");
    assert_eq!((task.title.as_str(), task.status.as_str(), task.project_id.as_str()), ("Build bidirectional issue sync", "in_progress", "p1"));
    assert!(task.task_id.starts_with("tsk-eng-99-"));
    assert_eq!(task.labels, vec!["ENG".to_string()]);
    assert_eq!((link.external_issue_key.as_str(), link.sync_status.as_str(), link.sync_direction.as_str()), ("ENG-99", "synced", "bidirectional"));
    let task_json = serde_json::to_value(&task).unwrap();
    assert_eq!(task_json["externalLink"]["provider"], "jira");
    assert_eq!(task_json["assignee"], "Alice");

    // Re-importing refreshes the same task and link.
    let t = MockTransport::new().reply(200, jira_issue("In Progress", "2026-09-08T11:00:00Z"));
    let again = ImportParams { workspace_id: "ws1".into(), connection_id: conn.id.clone(), external_issue_id: "jira-99".into(), sync_direction: Some("outbound".into()) };
    let (task2, link2) = service::import_task(&db, &secrets, &t, again).await.unwrap();
    assert_eq!((task2.task_id.as_str(), link2.link_id.as_str()), (task.task_id.as_str(), link.link_id.as_str()));
    assert_eq!(service::list_tasks(&db, "ws1", None).unwrap().len(), 1);

    // 4. Local status change is pushed to Jira (transition lookup + POST).
    let t = MockTransport::new().reply(200, json!({ "transitions": [{ "id": "31", "name": "Done", "to": { "name": "Done" } }] })).reply(204, Value::Null);
    let update = UpdateParams { workspace_id: "ws1".into(), task_id: task.task_id.clone(), status: Some("done".into()), sync_to_external: Some(true), ..Default::default() };
    let updated = service::update_task(&db, &secrets, &t, update).await.unwrap();
    assert_eq!(updated.status, "done");
    let calls = t.requests();
    assert_eq!(calls.len(), 2);
    assert_eq!((calls[1].method, calls[1].url.as_str()), (Method::Post, "https://jira.example.com/rest/api/3/issue/jira-99/transitions"));
    assert!(calls[1].header_value("authorization").unwrap().starts_with("Basic "));

    // 5. Sync: remote already matches → nothing pushed, link stays synced.
    let t = MockTransport::new().reply(200, jira_issue("Done", "2026-09-08T12:00:00Z"));
    let res = service::sync_status(&db, &secrets, &t, "ws1", None).await.unwrap();
    assert!(res.timestamp > 0);
    assert_eq!((res.synced_inbound, res.synced_outbound, res.conflicts), (0, 0, 0));

    // 6. Disconnect removes the token and links; the task stays.
    assert!(service::disconnect(&db, &secrets, &conn.id).unwrap());
    assert!(!secrets.has(&format!("issue-token:{}", conn.id)));
    assert!(service::list_connections(&db).unwrap().is_empty());
    let tasks = service::list_tasks(&db, "ws1", None).unwrap();
    assert_eq!((tasks.len(), tasks[0].external_link.is_none()), (1, true));
    assert!(!service::disconnect(&db, &secrets, &conn.id).unwrap());
}

#[tokio::test]
async fn failed_connect_stores_nothing() {
    let (db, secrets) = setup();
    let t = MockTransport::new().reply(401, Value::Null).reply(401, Value::Null);
    let err = service::connect(&db, &secrets, &t, connect_params("tok")).await.unwrap_err();
    assert_eq!(err, "Failed to connect to jira: Jira authentication failed: 401 Unauthorized");
    assert!(secrets.list().is_empty());
    assert!(service::list_connections(&db).unwrap().is_empty());

    let mut github = connect_params("tok");
    github.provider = "github".into();
    let err = service::connect(&db, &secrets, &MockTransport::new(), github).await.unwrap_err();
    assert_eq!(err, "Issue tracker provider \"github\" is not registered.");
}

#[tokio::test]
async fn missing_connections_and_tokens() {
    let (db, secrets) = setup();
    let t = MockTransport::new();
    assert_eq!(service::test_connection(&db, &secrets, &t, "nope").await.unwrap(), (false, Some("Connection not found".into())));
    assert_eq!(service::list_projects(&db, &secrets, &t, "nope").await.unwrap_err(), "Connection nope not found");

    let conn = service::connect(&db, &secrets, &MockTransport::new().reply(200, json!({})), connect_params("tok")).await.unwrap();
    secrets.delete(&format!("issue-token:{}", conn.id)).unwrap();
    assert_eq!(service::test_connection(&db, &secrets, &t, &conn.id).await.unwrap(), (false, Some("Credentials not found in secret store".into())));
    assert_eq!(service::list_projects(&db, &secrets, &t, &conn.id).await.unwrap_err(), "Credentials missing from secret store");
    assert_eq!(service::search_issues(&db, &secrets, &t, None, &Default::default()).await.unwrap(), (vec![], 0));
    assert!(t.requests().is_empty());

    let err = service::update_task(&db, &secrets, &t, UpdateParams { workspace_id: "ws1".into(), task_id: "missing".into(), ..Default::default() }).await.unwrap_err();
    assert_eq!(err, "Task missing not found");
}

#[tokio::test]
async fn test_connection_records_status_changes() {
    let (db, secrets) = setup();
    let conn = service::connect(&db, &secrets, &MockTransport::new().reply(200, json!({})), connect_params("tok")).await.unwrap();
    let t = MockTransport::new().reply(500, Value::Null).reply(500, Value::Null);
    let (ok, message) = service::test_connection(&db, &secrets, &t, &conn.id).await.unwrap();
    assert!(!ok);
    assert_eq!(message.as_deref(), Some("Jira authentication failed: 500 Internal Server Error"));
    assert_eq!(service::list_connections(&db).unwrap()[0].status, "error");
}

async fn imported(db: &Db, secrets: &SecretStore, direction: &str) -> (String, String) {
    let conn = service::connect(db, secrets, &MockTransport::new().reply(200, json!({})), connect_params("tok")).await.unwrap();
    let t = MockTransport::new().reply(200, jira_issue("To Do", "2026-09-08T11:00:00Z"));
    let params = ImportParams { workspace_id: "ws1".into(), connection_id: conn.id, external_issue_id: "jira-99".into(), sync_direction: Some(direction.into()) };
    let (task, link) = service::import_task(db, secrets, &t, params).await.unwrap();
    (task.task_id, link.link_id)
}

#[tokio::test]
async fn inbound_sync_pulls_remote_status_without_pushing() {
    let (db, secrets) = setup();
    let (task_id, _) = imported(&db, &secrets, "inbound").await;
    let t = MockTransport::new().reply(200, jira_issue("Done", "2026-09-09T00:00:00Z"));
    let res = service::sync_status(&db, &secrets, &t, "ws1", Some(&task_id)).await.unwrap();
    assert_eq!((res.synced_inbound, res.synced_outbound), (1, 0));
    assert_eq!(t.requests().len(), 1, "only the GET; inbound links are never pushed");
    assert_eq!(service::list_tasks(&db, "ws1", Some("done")).unwrap().len(), 1);
}

#[tokio::test]
async fn outbound_sync_pushes_and_failures_mark_the_link() {
    let (db, secrets) = setup();
    let (task_id, _) = imported(&db, &secrets, "outbound").await;
    let local = UpdateParams { workspace_id: "ws1".into(), task_id: task_id.clone(), status: Some("in_review".into()), sync_to_external: Some(false), ..Default::default() };
    service::update_task(&db, &secrets, &MockTransport::new(), local).await.unwrap();

    let t = MockTransport::new()
        .reply(200, jira_issue("To Do", "2026-09-08T11:00:00Z"))
        .reply(200, json!({ "transitions": [{ "id": "5", "name": "Review", "to": { "name": "In Review" } }] }))
        .reply(204, Value::Null);
    let res = service::sync_status(&db, &secrets, &t, "ws1", None).await.unwrap();
    assert_eq!((res.synced_inbound, res.synced_outbound), (0, 1));

    let t = MockTransport::new().reply(500, json!({ "error": "boom" }));
    service::sync_status(&db, &secrets, &t, "ws1", None).await.unwrap();
    let link = service::list_tasks(&db, "ws1", None).unwrap().remove(0).external_link.unwrap();
    assert_eq!(link.sync_status, "error");
}

#[tokio::test]
async fn bidirectional_conflict_favours_the_newer_side() {
    let (db, secrets) = setup();
    let (task_id, _) = imported(&db, &secrets, "bidirectional").await;
    // Both sides changed after the last sync: remote is far in the future, so it wins.
    let local = UpdateParams { workspace_id: "ws1".into(), task_id: task_id.clone(), status: Some("in_progress".into()), sync_to_external: Some(false), ..Default::default() };
    service::update_task(&db, &secrets, &MockTransport::new(), local).await.unwrap();
    db.with(|c| {
        c.execute("UPDATE external_issue_links SET last_synced_at = 1000", [])?;
        c.execute("UPDATE conflux_tasks SET updated_at = 2000", [])
    })
    .unwrap();
    let t = MockTransport::new().reply(200, jira_issue("Done", "2999-01-01T00:00:00Z"));
    let res = service::sync_status(&db, &secrets, &t, "ws1", None).await.unwrap();
    assert_eq!((res.synced_inbound, res.synced_outbound, res.conflicts), (1, 0, 1));
    assert_eq!(service::list_tasks(&db, "ws1", None).unwrap()[0].status, "done");
}

#[tokio::test]
async fn update_task_applies_partial_fields_and_clears_assignee() {
    let (db, secrets) = setup();
    let (task_id, _) = imported(&db, &secrets, "bidirectional").await;
    let t = MockTransport::new();
    let p = UpdateParams {
        workspace_id: "ws1".into(),
        task_id: task_id.clone(),
        title: Some("Renamed".into()),
        priority: Some("low".into()),
        assignee: Some(None),
        labels: Some(vec!["a".into(), "b".into()]),
        ..Default::default()
    };
    let task = service::update_task(&db, &secrets, &t, p).await.unwrap();
    assert_eq!((task.title.as_str(), task.priority.as_str(), task.assignee.as_deref()), ("Renamed", "low", None));
    assert_eq!(task.labels, vec!["a".to_string(), "b".to_string()]);
    assert_eq!(task.description, "Section 51 requirement");
    assert!(t.requests().is_empty(), "no status change, nothing pushed");
    let json = serde_json::to_value(&task).unwrap();
    assert!(json["assignee"].is_null() && json.as_object().unwrap().contains_key("assignee"));
}

#[test]
fn request_validation_mirrors_zod() {
    let req = |v: Value| serde_json::from_value::<ConnectReq>(v).unwrap();
    let base = json!({ "provider": "jira", "name": "J", "baseUrl": "https://jira.example.com", "token": "t", "extra": 1 });
    assert!(validate_connect(&req(base.clone())).is_ok());
    for (field, value) in [
        ("provider", json!("trello")),
        ("name", json!("")),
        ("name", json!("x".repeat(101))),
        ("authType", json!("password")),
        ("token", json!("")),
        ("baseUrl", json!("")),
        ("baseUrl", json!("http://169.254.169.254/")),
        ("baseUrl", json!("http://localhost:8080")),
        ("baseUrl", json!("file:///etc/passwd")),
    ] {
        let mut v = base.clone();
        v[field] = value;
        assert_eq!(validate_connect(&req(v)).unwrap_err().code, "INVALID_PAYLOAD", "{field}");
    }

    let upd: UpdateTaskReq = serde_json::from_value(json!({ "workspaceId": "w", "taskId": "t", "assignee": null })).unwrap();
    assert_eq!(upd.assignee, Some(None));
    let upd: UpdateTaskReq = serde_json::from_value(json!({ "workspaceId": "w", "taskId": "t" })).unwrap();
    assert_eq!(upd.assignee, None);
    assert!(int_in("limit", 101.0, Some(1.0), Some(100.0)).is_err());
}
