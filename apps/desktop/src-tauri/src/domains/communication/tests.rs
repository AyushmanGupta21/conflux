//! Service tests (port of `communicationService.test.ts` plus security cases). No network:
//! every send goes through `MockTransport`.

use serde_json::Value;

use super::providers::NotificationField;
use super::service::*;
use crate::db::Db;
use crate::domains::checks::testing::seed;
use crate::domains::integrations::MockTransport;
use crate::services::secrets::SecretStore;

const WS: &str = "ws1";

fn setup() -> (Db, SecretStore) {
    let db = Db::memory().unwrap();
    seed(&db, "C:/Workspace/CommTest");
    (db, SecretStore::ephemeral())
}

fn create(db: &Db, secrets: &SecretStore, provider: &str, name: &str, url: &str, events: &[&str]) -> Channel {
    let params = CreateParams {
        provider: provider.into(),
        name: name.into(),
        destination_url: url.into(),
        enabled_events: events.iter().map(|e| e.to_string()).collect(),
    };
    create_channel(db, secrets, "user-1", WS, params).unwrap()
}

fn approval_notification() -> Notification {
    Notification {
        event_type: "approval_required".into(),
        title: "Agent needs approval for rm -rf /tmp/cache".into(),
        description: "Destructive deletion tool call".into(),
        severity: Some("high".into()),
        fields: Some(vec![
            NotificationField { label: "Tool".into(), value: "execute_command".into() },
            NotificationField { label: "Risk".into(), value: "high".into() },
        ]),
        action_url: Some("conflux://workspaces/ws1/approvals".into()),
    }
}

#[tokio::test]
async fn creates_lists_tests_updates_and_deletes_channels() {
    let (db, secrets) = setup();
    let channel = create(&db, &secrets, "slack", "  Engineering Alerts ", "https://hooks.slack.com/services/T11/B22/K33", &["approval_required", "verification_failed"]);
    assert!(channel.channel_id.starts_with("comm-chan-"));
    assert_eq!(channel.name, "Engineering Alerts");
    assert_eq!(channel.destination_url, "https://hooks.slack.com/***");
    assert_eq!(channel.status, "active");
    assert_eq!(secrets.get(&format!("comm:url:{}", channel.channel_id)).as_deref(), Some("https://hooks.slack.com/services/T11/B22/K33"));

    let list = list_channels(&db, WS).unwrap();
    assert_eq!(list, vec![channel.clone()]);
    let json = serde_json::to_string(&list).unwrap();
    assert!(!json.contains("K33") && !json.contains("comm:url"), "the webhook URL never leaves the secret store: {json}");
    assert!(!json.contains("lastNotifiedAt") && !json.contains("lastError"), "absent optionals are omitted: {json}");

    let t = MockTransport::new().reply_text(200, "ok");
    let tested = test_channel(&db, &secrets, &t, WS, &channel.channel_id).await.unwrap();
    assert!(tested.ok);
    assert_eq!(tested.message.as_deref(), Some("Slack webhook verified successfully!"));
    assert_eq!(t.requests()[0].url, "https://hooks.slack.com/services/T11/B22/K33");
    assert!(list_channels(&db, WS).unwrap()[0].last_notified_at.is_some());

    let updated = update_channel(
        &db,
        &secrets,
        "user-1",
        WS,
        &channel.channel_id,
        UpdateParams { name: Some("Updated Alerts".into()), enabled_events: Some(vec!["approval_required".into(), "verification_failed".into(), "agent_completed".into()]), ..Default::default() },
    )
    .unwrap();
    assert_eq!(updated.name, "Updated Alerts");
    assert_eq!(updated.enabled_events.len(), 3);
    assert_eq!(updated.destination_url, "https://hooks.slack.com/***");

    let moved = update_channel(&db, &secrets, "user-1", WS, &channel.channel_id, UpdateParams { destination_url: Some("https://example.com:8443/hook/abc".into()), ..Default::default() }).unwrap();
    assert_eq!(moved.destination_url, "https://example.com:8443/***");
    assert_eq!(secrets.get(&format!("comm:url:{}", channel.channel_id)).as_deref(), Some("https://example.com:8443/hook/abc"));

    let missing = update_channel(&db, &secrets, "user-1", WS, "nope", UpdateParams::default()).unwrap_err();
    assert_eq!(missing, "Communication channel not found: nope");

    assert!(delete_channel(&db, &secrets, "user-1", WS, &channel.channel_id).unwrap());
    assert!(!secrets.has(&format!("comm:url:{}", channel.channel_id)));
    assert!(list_channels(&db, WS).unwrap().is_empty());
    assert!(!delete_channel(&db, &secrets, "user-1", WS, &channel.channel_id).unwrap());

    let audited: i64 = db.with(|c| c.query_row("SELECT COUNT(*) FROM audit_events WHERE category = 'integration'", [], |r| r.get(0))).unwrap();
    assert_eq!(audited, 4, "create, update, destination change and delete are audited");
    let metadata: Vec<String> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT metadata_json FROM audit_events")?;
            let rows = stmt.query_map([], |r| r.get(0))?.collect();
            rows
        })
        .unwrap();
    assert!(metadata.iter().all(|m| !m.contains("hook")), "audit never stores destinations");
}

#[test]
fn private_and_malformed_destinations_are_refused() {
    let (db, secrets) = setup();
    for url in ["http://169.254.169.254/latest/meta-data/", "http://localhost:9000/hook", "http://192.168.1.10/hook", "file:///etc/passwd", "not a url"] {
        let params = CreateParams { provider: "webhook".into(), name: "x".into(), destination_url: url.into(), enabled_events: vec![] };
        let err = create_channel(&db, &secrets, "user-1", WS, params).unwrap_err();
        assert!(err.starts_with("Destination URL is not allowed"), "{url}: {err}");
    }
    assert!(list_channels(&db, WS).unwrap().is_empty());
    assert!(secrets.list().is_empty(), "nothing stored for refused destinations");

    let ch = create(&db, &secrets, "webhook", "Hook", "https://example.com/hook", &["agent_failed"]);
    let err = update_channel(&db, &secrets, "user-1", WS, &ch.channel_id, UpdateParams { destination_url: Some("http://10.1.2.3/x".into()), ..Default::default() }).unwrap_err();
    assert!(err.starts_with("Destination URL is not allowed"), "{err}");
    assert_eq!(secrets.get(&format!("comm:url:{}", ch.channel_id)).as_deref(), Some("https://example.com/hook"));
}

#[tokio::test]
async fn dispatches_to_matching_channels_and_logs_each_attempt() {
    let (db, secrets) = setup();
    let approvals = create(&db, &secrets, "slack", "Approvals Channel", "https://hooks.slack.com/services/T11/B22/Approvals", &["approval_required"]);
    create(&db, &secrets, "slack", "Completions Channel", "https://hooks.slack.com/services/T11/B22/Completions", &["agent_completed"]);
    let disabled = create(&db, &secrets, "webhook", "Disabled", "https://example.com/disabled", &["approval_required"]);
    update_channel(&db, &secrets, "user-1", WS, &disabled.channel_id, UpdateParams { status: Some("disabled".into()), ..Default::default() }).unwrap();

    let t = MockTransport::new().reply_text(200, "ok");
    let result = dispatch_notification(&db, &secrets, &t, WS, approval_notification()).await.unwrap();
    assert_eq!((result.delivered_count, result.failed_count, result.dispatches.len()), (1, 0, 1));
    let d = &result.dispatches[0];
    assert_eq!((d.channel_id.as_str(), d.event_type.as_str(), d.status.as_str(), d.http_status_code), (approvals.channel_id.as_str(), "approval_required", "delivered", Some(200)));
    assert_eq!(t.requests().len(), 1);
    assert_eq!(t.requests()[0].url, "https://hooks.slack.com/services/T11/B22/Approvals");

    let payload: Value = serde_json::from_str(&d.payload_json).unwrap();
    assert_eq!(payload["workspaceName"], "ws");
    assert_eq!(payload["severity"], "high");
    assert_eq!(payload["fields"][0]["label"], "Tool");
    assert!(d.payload_json.starts_with(r#"{"eventType":"approval_required","workspaceName":"ws","#), "{}", d.payload_json);

    let logs = list_dispatches(&db, WS, None, 50).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0], *d);
    assert_eq!(list_dispatches(&db, WS, Some("other"), 50).unwrap().len(), 0);

    let none = dispatch_notification(&db, &secrets, &t, WS, Notification { event_type: "verification_passed".into(), ..approval_notification() }).await.unwrap();
    assert_eq!(none, DispatchResult::default());
}

#[tokio::test]
async fn failed_dispatch_marks_channel_failing_and_redacts_everything() {
    let (db, secrets) = setup();
    let ch = create(&db, &secrets, "teams", "Teams", "https://example.webhook.office.com/webhookb2/SECRETPATH", &["agent_failed"]);
    let missing = create(&db, &secrets, "webhook", "Lost", "https://example.com/lost", &["agent_failed"]);
    secrets.delete(&format!("comm:url:{}", missing.channel_id)).unwrap();

    let t = MockTransport::new().reply_text(500, "boom Bearer abcdefghijklmnopqrstuvwxyz0123");
    let n = Notification {
        event_type: "agent_failed".into(),
        title: "Run failed with ghp_abcdefghijklmnopqrstuvwxyz0123456789AB".into(),
        description: "api_key=abcdefghijklmnopqrstuvwxyz123456".into(),
        severity: None,
        fields: None,
        action_url: Some(String::new()),
    };
    let result = dispatch_notification(&db, &secrets, &t, WS, n).await.unwrap();
    assert_eq!((result.delivered_count, result.failed_count, result.dispatches.len()), (0, 2, 1), "missing secret counts as failed without a log row");
    let d = &result.dispatches[0];
    assert_eq!((d.status.as_str(), d.http_status_code), ("failed", Some(500)));
    let error = d.error.clone().unwrap();
    assert!(error.starts_with("Teams responded with HTTP 500: boom"), "{error}");
    let everything = serde_json::to_string(&result).unwrap() + t.requests()[0].body.as_deref().unwrap();
    for leak in ["ghp_", "abcdefghijklmnopqrstuvwxyz123456", "abcdefghijklmnopqrstuvwxyz0123", "SECRETPATH"] {
        assert!(!everything.contains(leak), "{leak} leaked: {everything}");
    }
    assert!(!d.payload_json.contains("actionUrl") && !d.payload_json.contains("severity"), "empty optionals dropped like the TS handler");

    let after = list_channels(&db, WS).unwrap().into_iter().find(|c| c.channel_id == ch.channel_id).unwrap();
    assert_eq!(after.status, "failing");
    assert_eq!(after.last_error.as_deref(), Some(error.as_str()));

    // A failing channel recovers on the next successful delivery.
    let ok = MockTransport::new().reply_text(200, "1");
    dispatch_notification(&db, &secrets, &ok, WS, Notification { event_type: "agent_failed".into(), title: "t".into(), description: "d".into(), ..Default::default() }).await.unwrap();
    let healed = list_channels(&db, WS).unwrap().into_iter().find(|c| c.channel_id == ch.channel_id).unwrap();
    assert_eq!((healed.status.as_str(), healed.last_error), ("active", None));
}

#[tokio::test]
async fn test_channel_reports_missing_channel_secret_and_failures() {
    let (db, secrets) = setup();
    let t = MockTransport::new().fail("Network error: connection failed");
    let missing = test_channel(&db, &secrets, &t, WS, "nope").await.unwrap();
    assert_eq!(missing.message.as_deref(), Some("Channel not found"));

    let ch = create(&db, &secrets, "webhook", "Hook", "https://example.com/hook", &[]);
    let failed = test_channel(&db, &secrets, &t, WS, &ch.channel_id).await.unwrap();
    assert_eq!((failed.ok, failed.message.as_deref()), (false, Some("Network error: connection failed")));
    let row = &list_channels(&db, WS).unwrap()[0];
    assert_eq!((row.status.as_str(), row.last_error.as_deref()), ("failing", Some("Network error: connection failed")));

    secrets.delete(&format!("comm:url:{}", ch.channel_id)).unwrap();
    let no_secret = test_channel(&db, &secrets, &t, WS, &ch.channel_id).await.unwrap();
    assert_eq!(no_secret.message.as_deref(), Some("Webhook URL secret could not be retrieved"));
}

#[test]
fn display_urls_keep_only_scheme_and_host() {
    assert_eq!(sanitize_display_url("https://hooks.slack.com/services/T/B/K"), "https://hooks.slack.com/***");
    assert_eq!(sanitize_display_url("http://example.com:8080/x?token=1"), "http://example.com:8080/***");
    assert_eq!(sanitize_display_url("garbage"), "https://***");
}
