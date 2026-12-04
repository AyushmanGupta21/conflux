//! Ports of `observability/*.test.ts` plus SSRF, secret-handling and redaction cases.
//! No test touches the network: providers run against [`MockTransport`].

use serde_json::json;

use super::providers::*;
use super::service::{self, ConnectParams, IncidentFilter};
use super::validate_instance_url;
use crate::db::Db;
use crate::domains::checks::testing::seed;
use crate::domains::integrations::{Method, MockTransport, Target};
use crate::services::secrets::SecretStore;

fn creds(instance: Option<&str>) -> Credentials {
    Credentials { token: "tok-secret-123".into(), instance_url: instance.map(Into::into), organization: Some("conflux-org".into()), project: Some("core-api".into()) }
}

#[tokio::test]
async fn sentry_tests_connection_lists_and_maps_issues() {
    let t = MockTransport::new().reply(200, json!({ "slug": "core-api" }));
    let r = Provider::Sentry.test_connection(&t, &creds(None)).await;
    assert!(r.ok);
    let req = &t.requests()[0];
    assert_eq!(req.url, "https://sentry.io/api/0/projects/conflux-org/core-api/");
    assert_eq!(req.header_value("authorization"), Some("Bearer tok-secret-123"));
    assert_eq!(req.target, Target::Fixed);

    let t = MockTransport::new().reply(
        200,
        json!([{
            "id": "12345",
            "title": "Unhandled TypeError: Cannot read property 'id' of undefined",
            "culprit": "src/renderer/Workspace.tsx in handleSelect",
            "level": "error",
            "status": "unresolved",
            "count": "42",
            "firstSeen": "2026-09-08T10:00:00Z",
            "lastSeen": "2026-09-08T12:00:00Z",
            "permalink": "https://sentry.example.com/issues/12345/",
            "metadata": { "value": "Cannot read property 'id' of undefined" },
            "tags": [{ "key": "environment", "value": "staging" }, { "key": "browser", "value": "Chrome 128" }]
        }]),
    );
    let incidents = Provider::Sentry.list_incidents(&t, &creds(None), Some("type error")).await.unwrap();
    assert_eq!(t.requests()[0].url, "https://sentry.io/api/0/projects/conflux-org/core-api/issues/?query=type%20error");
    assert_eq!(incidents.len(), 1);
    let inc = &incidents[0];
    assert_eq!((inc.external_id.as_str(), inc.provider.as_str()), ("12345", "sentry"));
    assert!(inc.title.contains("Unhandled TypeError"));
    assert_eq!((inc.severity.as_str(), inc.status.as_str()), ("high", "triggered"));
    assert_eq!(inc.event_count, Some(42));
    assert_eq!(inc.environment.as_deref(), Some("staging"));
    assert_eq!(inc.tags.as_ref().unwrap()["browser"], "Chrome 128");
    assert_eq!(inc.first_seen_at, crate::domains::integrations::iso_ms("2026-09-08T10:00:00Z"));
    assert_eq!(inc.service_name.as_deref(), Some("core-api"));
}

#[tokio::test]
async fn sentry_fetches_issue_with_stack_trace_and_resolves() {
    let t = MockTransport::new()
        .reply(200, json!({ "id": "12345", "title": "NetworkError: Failed to fetch", "level": "warning", "status": "resolved", "count": 5, "lastSeen": "2026-09-08T12:00:00Z" }))
        .reply(
            200,
            json!({ "entries": [{ "type": "exception", "data": { "values": [{
                "type": "NetworkError", "value": "Failed to fetch",
                "stacktrace": { "frames": [{ "function": "request", "filename": "http.ts", "lineNo": 42, "colNo": 10 }] }
            }] } }] }),
        )
        .reply(200, json!({}));
    let incident = Provider::Sentry.get_incident(&t, &creds(None), "12345").await.unwrap();
    assert_eq!(incident.external_id, "12345");
    assert_eq!((incident.severity.as_str(), incident.status.as_str()), ("medium", "resolved"));
    let trace = incident.stack_trace.unwrap();
    assert!(trace.contains("NetworkError: Failed to fetch"), "{trace}");
    assert!(trace.contains("at request (http.ts:42:10)"), "{trace}");

    assert!(Provider::Sentry.update_incident_status(&t, &creds(None), "12345", "resolved").await.unwrap());
    let put = &t.requests()[2];
    assert_eq!((put.method, put.url.as_str()), (Method::Put, "https://sentry.io/api/0/issues/12345/"));
    assert_eq!(put.body.as_deref(), Some(r#"{"status":"resolved"}"#));
}

#[tokio::test]
async fn datadog_validates_maps_monitors_and_mutes() {
    let t = MockTransport::new().reply(200, json!({ "valid": true }));
    assert!(Provider::Datadog.test_connection(&t, &creds(None)).await.ok);
    let req = &t.requests()[0];
    assert_eq!(req.url, "https://api.datadoghq.com/api/v1/validate");
    assert_eq!(req.header_value("dd-api-key"), Some("tok-secret-123"));
    assert!(!req.url.contains("tok-secret"), "the key never goes in the URL");

    let t = MockTransport::new().reply(
        200,
        json!([{ "id": 98765, "name": "High Memory Usage on Worker Node", "overall_state": "Alert", "message": "Memory > 90%",
                 "query": "avg:system.mem.used{*} > 0.9", "tags": ["service:worker", "env:production", "team:platform", "a:b:c"] }]),
    );
    let incidents = Provider::Datadog.list_incidents(&t, &creds(None), None).await.unwrap();
    let inc = &incidents[0];
    assert_eq!((inc.external_id.as_str(), inc.provider.as_str(), inc.title.as_str()), ("98765", "datadog", "High Memory Usage on Worker Node"));
    assert_eq!((inc.severity.as_str(), inc.status.as_str()), ("critical", "triggered"));
    assert_eq!(inc.service_name.as_deref(), Some("worker"));
    assert_eq!(inc.environment.as_deref(), Some("production"));
    let tags = inc.tags.as_ref().unwrap();
    assert_eq!(tags["team"], "platform");
    assert_eq!(tags["a"], "b", "JS split(':', 2) keeps only the second piece");
    assert_eq!(inc.external_url.as_deref(), Some("https://api.datadoghq.com/monitors/98765"));

    let t = MockTransport::new().reply(200, json!({}));
    assert!(Provider::Datadog.update_incident_status(&t, &creds(None), "98765", "acknowledged").await.unwrap());
    let req = &t.requests()[0];
    assert_eq!((req.method, req.url.as_str()), (Method::Post, "https://api.datadoghq.com/api/v1/monitor/98765/mute"));
    assert!(Provider::Datadog.update_incident_status(&MockTransport::new(), &creds(None), "1", "triggered").await.unwrap());
}

#[tokio::test]
async fn grafana_checks_health_lists_alerts_and_silences() {
    let t = MockTransport::new().reply(200, json!({ "database": "ok" }));
    assert!(Provider::Grafana.test_connection(&t, &creds(Some("https://grafana.example.com/"))).await.ok);
    let req = &t.requests()[0];
    assert_eq!(req.url, "https://grafana.example.com/api/health");
    assert_eq!(req.target, Target::User(crate::services::ssrf::Options::LOCAL_DEV));

    let t = MockTransport::new().reply(
        200,
        json!([{
            "fingerprint": "graf-fp-101",
            "labels": { "alertname": "PostgresConnectionPoolExhaustion", "severity": "critical", "service": "postgres-primary" },
            "annotations": { "description": "Connection pool has reached capacity (100/100)" },
            "status": { "state": "active" },
            "startsAt": "2026-09-08T12:00:00Z"
        }]),
    );
    let incidents = Provider::Grafana.list_incidents(&t, &creds(None), None).await.unwrap();
    assert_eq!(t.requests()[0].url, "http://localhost:3000/api/alertmanager/grafana/api/v2/alerts", "local dev default");
    let inc = &incidents[0];
    assert_eq!((inc.external_id.as_str(), inc.provider.as_str(), inc.title.as_str()), ("graf-fp-101", "grafana", "PostgresConnectionPoolExhaustion"));
    assert_eq!((inc.severity.as_str(), inc.status.as_str()), ("critical", "triggered"));
    assert_eq!(inc.service_name.as_deref(), Some("postgres-primary"));
    assert!(inc.summary.contains("Connection pool has reached capacity"));

    let t = MockTransport::new().reply(200, json!({ "silenceID": "s1" }));
    assert!(Provider::Grafana.update_incident_status(&t, &creds(None), "PostgresConnectionPoolExhaustion", "acknowledged").await.unwrap());
    let req = &t.requests()[0];
    assert_eq!((req.method, req.url.as_str()), (Method::Post, "http://localhost:3000/api/alertmanager/grafana/api/v2/silences"));
    let body: serde_json::Value = serde_json::from_str(req.body.as_deref().unwrap()).unwrap();
    assert_eq!(body["matchers"][0]["value"], "PostgresConnectionPoolExhaustion");
    assert_eq!(body["createdBy"], "Conflux Workspace");

    // Alertmanager unavailable → provisioning rules fallback.
    let t = MockTransport::new().reply(404, json!({})).reply(200, json!([{ "uid": "r1", "title": "Disk", "labels": { "team": "ops" } }]));
    let rules = Provider::Grafana.list_incidents(&t, &creds(None), None).await.unwrap();
    assert_eq!((rules[0].external_id.as_str(), rules[0].service_name.as_deref()), ("r1", Some("grafana-rules")));
    assert_eq!(rules[0].external_url.as_deref(), Some("http://localhost:3000/alerting/grafana/r1/view"));
}

#[tokio::test]
async fn pagerduty_connects_lists_with_urgency_mapping_and_updates() {
    let t = MockTransport::new().reply(200, json!({ "user": { "name": "On-Call Engineer" } }));
    let r = Provider::Pagerduty.test_connection(&t, &creds(None)).await;
    assert!(r.ok);
    assert!(r.message.unwrap().contains("On-Call Engineer"));
    assert_eq!(t.requests()[0].header_value("authorization"), Some("Token token=tok-secret-123"));

    let t = MockTransport::new().reply(
        200,
        json!({ "incidents": [{
            "id": "PD-INC-991", "incident_number": 991, "title": "Database Read Replica Latency Spike",
            "summary": "P99 replication lag exceeded 15 seconds", "status": "triggered", "urgency": "high",
            "service": { "summary": "billing-db" }, "html_url": "https://conflux.pagerduty.com/incidents/PD-INC-991",
            "created_at": "2026-09-08T12:00:00Z", "last_status_change_at": "2026-09-08T12:05:00Z"
        }] }),
    );
    let incidents = Provider::Pagerduty.list_incidents(&t, &creds(None), None).await.unwrap();
    assert_eq!(t.requests()[0].url, "https://api.pagerduty.com/incidents?limit=25&total=false");
    let inc = &incidents[0];
    assert_eq!((inc.external_id.as_str(), inc.provider.as_str(), inc.title.as_str()), ("PD-INC-991", "pagerduty", "Database Read Replica Latency Spike"));
    assert_eq!((inc.severity.as_str(), inc.status.as_str()), ("critical", "triggered"));
    assert_eq!(inc.service_name.as_deref(), Some("billing-db"));
    assert_eq!(inc.tags.as_ref().unwrap()["incidentNumber"], "991");

    let t = MockTransport::new().reply(200, json!({}));
    assert!(Provider::Pagerduty.update_incident_status(&t, &creds(None), "PD-INC-991", "acknowledged").await.unwrap());
    let req = &t.requests()[0];
    assert_eq!((req.method, req.url.as_str()), (Method::Put, "https://api.pagerduty.com/incidents/PD-INC-991"));
    assert!(req.body.as_deref().unwrap().contains(r#""status":"acknowledged""#));
}

#[test]
fn severity_and_status_mappings() {
    assert_eq!(sentry_severity("FATAL"), "critical");
    assert_eq!(sentry_severity("info"), "low");
    assert_eq!(sentry_severity(""), "medium");
    assert_eq!(sentry_status("ignored"), "acknowledged");
    assert_eq!(datadog_severity("No Data"), "low");
    assert_eq!(datadog_severity("OK"), "info");
    assert_eq!(datadog_severity("weird"), "high");
    assert_eq!(datadog_status("ok"), "resolved");
    assert_eq!(grafana_severity("page"), "critical");
    assert_eq!(grafana_severity("warn"), "high");
    assert_eq!(map_pagerduty_incident(&json!({ "id": "X", "urgency": "low", "status": "resolved" })).severity, "low");
}

#[tokio::test]
async fn instance_urls_are_ssrf_checked() {
    for bad in ["http://169.254.169.254/latest/meta-data", "http://10.0.0.5", "http://localhost:9000", "file:///etc/passwd"] {
        assert!(validate_instance_url(Provider::Sentry, bad).is_err(), "{bad}");
    }
    assert!(validate_instance_url(Provider::Sentry, "https://sentry.corp.example").is_ok());
    assert!(validate_instance_url(Provider::Grafana, "http://localhost:3000").is_ok(), "Grafana local dev");
    assert!(validate_instance_url(Provider::Grafana, "http://192.168.1.20:3000").is_err());
    assert!(validate_instance_url(Provider::Grafana, "http://169.254.169.254").is_err());

    // A stored private instance URL is refused at request time too.
    let t = MockTransport::new();
    let err = Provider::Datadog.list_incidents(&t, &creds(Some("http://169.254.169.254")), None).await.unwrap_err();
    assert!(err.contains("blocked"), "{err}");
    assert!(t.requests().is_empty());
    let r = Provider::Sentry.test_connection(&t, &creds(Some("http://127.0.0.1:9000"))).await;
    assert!(!r.ok && r.message.unwrap().contains("blocked"));
}

fn setup() -> (Db, SecretStore) {
    let db = Db::memory().unwrap();
    seed(&db, "C:/ws");
    (db, SecretStore::ephemeral())
}

fn connect(db: &Db, secrets: &SecretStore) -> service::Connection {
    service::connect_account(
        db,
        secrets,
        ConnectParams {
            workspace_id: "ws1".into(),
            provider: Provider::Sentry,
            name: "Production Sentry".into(),
            token: "test-sentry-token".into(),
            instance_url: None,
            organization: Some("conflux-org".into()),
            project: Some("core-api".into()),
        },
    )
    .unwrap()
}

#[tokio::test]
async fn service_connects_ingests_updates_imports_and_disconnects() {
    let (db, secrets) = setup();
    let conn = connect(&db, &secrets);
    assert!(conn.connection_id.starts_with("obs-conn-"));
    assert_eq!(conn.status, "connected");
    let key = format!("obs_token_{}", conn.connection_id);
    assert_eq!(secrets.get(&key).as_deref(), Some("test-sentry-token"));

    // Secrets never cross the bridge.
    let listed = service::list_connections(&db, "ws1").unwrap();
    let json = serde_json::to_string(&listed).unwrap();
    assert!(!json.contains("test-sentry-token") && !json.contains("obs_token_"), "{json}");
    assert!(!json.contains("instanceUrl") && !json.contains("lastSyncedAt"), "absent optionals are omitted: {json}");

    let t = MockTransport::new().reply(200, json!({}));
    assert!(service::test_connection(&db, &secrets, &t, "ws1", &conn.connection_id).await.unwrap().ok);
    let missing = service::test_connection(&db, &secrets, &t, "ws1", "nope").await.unwrap();
    assert_eq!(missing.message.as_deref(), Some("Connection not found"));

    let issue = json!([{
        "id": "ISSUE-404", "title": "Cannot read properties of null (reading 'token')", "level": "error", "status": "unresolved",
        "count": 15, "lastSeen": "2026-09-08T12:00:00Z", "permalink": "https://sentry.io/issues/ISSUE-404",
        "metadata": { "value": "TypeError in AuthService.authenticate ghp_abcdefghijklmnopqrstuvwxyz0123456789AB" }
    }]);
    let t = MockTransport::new().reply(200, issue.clone());
    let filter = IncidentFilter { workspace_id: "ws1", provider: Some("sentry"), status: None, query: None };
    let incidents = service::list_incidents(&db, &secrets, &t, &filter).await.unwrap();
    assert_eq!(incidents.len(), 1);
    let inc = incidents[0].clone();
    assert!(inc.incident_id.starts_with("obs-inc-"));
    assert_eq!((inc.external_id.as_str(), inc.status.as_str(), inc.event_count), ("ISSUE-404", "triggered", Some(15)));

    // A second sync updates the same row instead of duplicating it.
    let t = MockTransport::new().reply(200, issue);
    assert_eq!(service::list_incidents(&db, &secrets, &t, &filter).await.unwrap().len(), 1);
    assert!(service::list_connections(&db, "ws1").unwrap()[0].last_synced_at.is_some());
    // Local filters.
    let none = IncidentFilter { workspace_id: "ws1", provider: None, status: Some("resolved"), query: None };
    assert!(service::list_incidents(&db, &secrets, &MockTransport::new().reply(500, json!({})), &none).await.unwrap().is_empty());

    let t = MockTransport::new().reply(200, json!({}));
    let updated = service::update_incident_status(&db, &secrets, &t, "ws1", &inc.incident_id, "acknowledged").await.unwrap();
    assert_eq!(updated.status, "acknowledged");
    assert_eq!(t.requests()[0].body.as_deref(), Some(r#"{"status":"ignored"}"#));

    let imported = service::import_incident_to_task(&db, "ws1", &inc.incident_id, Some("Fix token null check in AuthService")).unwrap();
    assert!(imported.success && imported.proposal_created);
    assert_eq!(imported.task_title, "Fix token null check in AuthService");
    let (title, description, labels, priority): (String, String, String, String) = db
        .with(|c| c.query_row("SELECT title, description, labels, priority FROM conflux_tasks WHERE task_id = ?1", [&imported.task_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))))
        .unwrap();
    assert_eq!(title, "Fix token null check in AuthService");
    assert!(labels.contains("sentry"));
    assert_eq!(priority, "medium");
    assert!(description.contains("TypeError in AuthService"), "{description}");
    assert!(!description.contains("ghp_"), "incident text is redacted: {description}");
    let (source_type, confidence): (String, f64) = db
        .with(|c| c.query_row("SELECT source_type, confidence FROM project_brain WHERE source_id = 'ISSUE-404'", [], |r| Ok((r.get(0)?, r.get(1)?))))
        .unwrap();
    assert_eq!((source_type.as_str(), confidence), ("incident", 0.95));
    let fetched = service::get_incident(&db, &secrets, &MockTransport::new().reply(500, json!({})), "ws1", &inc.incident_id).await.unwrap();
    assert_eq!(fetched.imported_task_id.as_deref(), Some(imported.task_id.as_str()));

    assert!(service::get_incident(&db, &secrets, &MockTransport::new(), "ws1", "missing").await.unwrap_err().contains("not found"));
    assert!(service::import_incident_to_task(&db, "ws1", "missing", None).is_err());

    // Disconnect removes the token, the incidents and the connection.
    assert!(service::disconnect_account(&db, &secrets, "ws1", &conn.connection_id).unwrap());
    assert!(!secrets.has(&key));
    assert!(service::list_connections(&db, "ws1").unwrap().is_empty());
    assert!(!service::disconnect_account(&db, &secrets, "ws1", &conn.connection_id).unwrap());
}

#[tokio::test]
async fn get_incident_refreshes_stack_trace_and_default_task_title() {
    let (db, secrets) = setup();
    let conn = connect(&db, &secrets);
    let t = MockTransport::new().reply(200, json!([{ "id": "9", "title": "Boom", "level": "fatal", "lastSeen": "2026-09-08T12:00:00Z" }]));
    let filter = IncidentFilter { workspace_id: "ws1", provider: None, status: None, query: Some("boom") };
    let inc = service::list_incidents(&db, &secrets, &t, &filter).await.unwrap().remove(0);
    assert_eq!(inc.severity, "critical");
    assert_eq!(inc.connection_id, conn.connection_id);

    let t = MockTransport::new()
        .reply(200, json!({ "id": "9", "title": "Boom" }))
        .reply(200, json!({ "entries": [{ "type": "exception", "data": { "values": [{ "type": "Error", "value": "boom" }] } }] }));
    let fresh = service::get_incident(&db, &secrets, &t, "ws1", &inc.incident_id).await.unwrap();
    assert_eq!(fresh.stack_trace.as_deref(), Some("Error: boom"));
    assert_eq!(t.requests()[0].url, "https://sentry.io/api/0/issues/9/");

    let imported = service::import_incident_to_task(&db, "ws1", &inc.incident_id, None).unwrap();
    assert_eq!(imported.task_title, "Triage Incident: Boom");
    let priority: String = db.with(|c| c.query_row("SELECT priority FROM conflux_tasks WHERE task_id = ?1", [&imported.task_id], |r| r.get(0))).unwrap();
    assert_eq!(priority, "high");
}

#[test]
fn incident_json_matches_the_schema() {
    let inc = map_pagerduty_incident(&json!({ "id": "P1", "title": "T", "urgency": "high" }));
    let v = serde_json::to_value(&inc).unwrap();
    for key in ["incidentId", "connectionId", "workspaceId", "provider", "externalId", "title", "summary", "severity", "status", "lastSeenAt", "tags"] {
        assert!(v.get(key).is_some(), "{key}");
    }
    assert!(v.get("importedTaskId").is_none() && v.get("firstSeenAt").is_none() && v.get("externalUrl").is_none());
}
