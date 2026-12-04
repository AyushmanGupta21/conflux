//! Port of `platformService.test.ts` plus API key hashing, HMAC-signed webhook delivery to a
//! loopback stub (real HTTP, no external network) and SSRF refusal of webhook destinations.

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::service::*;
use crate::domains::integrations::{LiveTransport, MockTransport};
use crate::services::ssrf;

fn svc() -> PlatformService {
    PlatformService::new(Arc::new(MockTransport::new()), ssrf::Options::STRICT)
}

#[test]
fn projects_tasks_and_agents() {
    let p = svc();
    let project = p.create_project("Conflux", "C:/src/conflux", Some("IDE".into()));
    assert!(project.id.starts_with("proj-"));
    assert_eq!(p.get_project(&project.id).unwrap().name, "Conflux");
    assert!(p.get_project("missing").is_none());
    assert_eq!(p.list_projects().len(), 1);

    let task = p.create_task(&project.id, "Fix login", None, None);
    assert_eq!(task.status, "todo");
    let v = serde_json::to_value(&task).unwrap();
    assert!(v.get("description").is_none() && v.get("assignedAgentId").is_none(), "optional fields are omitted");
    let updated = p.update_task(&task.id, Some("blocked"), Some("agent-coder".into())).unwrap();
    assert_eq!((updated.status.as_str(), updated.assigned_agent_id.as_deref()), ("blocked", Some("agent-coder")));
    assert_eq!(p.update_task(&task.id, None, None).unwrap().assigned_agent_id.as_deref(), Some("agent-coder"));
    assert_eq!(p.update_task("missing", None, None).unwrap_err(), "Task not found: missing");
    assert_eq!(p.list_tasks(Some(&project.id)).len(), 1);
    assert_eq!(p.list_tasks(Some("other")).len(), 0);
    assert_eq!(p.list_tasks(None).len(), 1);

    assert_eq!(p.list_agents().len(), 2, "default agents are seeded");
    let agent = p.register_agent(None, "Reviewer", "QA", "model-x", None);
    assert_eq!(agent.capabilities, vec!["general"]);
    assert_eq!(p.get_agent(&agent.id).unwrap().status, "idle");
    p.register_agent(Some("agent-coder".into()), "Coder 2", "Eng", "m", Some(vec!["coding".into()]));
    assert_eq!(p.list_agents().len(), 3, "re-registering an id replaces it");
    assert_eq!(p.get_agent("agent-coder").unwrap().name, "Coder 2");
}

#[test]
fn runs_start_and_cancel() {
    let p = svc();
    let project = p.create_project("P", "/p", None);
    let task = p.create_task(&project.id, "T", None, None);
    assert_eq!(p.trigger_run("missing", "agent-coder").unwrap_err(), "Task not found: missing");
    assert_eq!(p.trigger_run(&task.id, "missing").unwrap_err(), "Agent not found: missing");

    let run = p.trigger_run(&task.id, "agent-coder").unwrap();
    assert_eq!((run.status.as_str(), run.duration_ms, run.tokens_used), ("running", 0, 0));
    assert_eq!(p.get_task(&task.id).unwrap().status, "in_progress");
    assert_eq!(p.get_agent("agent-coder").unwrap().status, "busy");
    assert_eq!(p.list_runs(Some(&task.id), None).len(), 1);
    assert_eq!(p.list_runs(None, Some("agent-architect")).len(), 0);

    let cancelled = p.cancel_run(&run.id).unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(p.get_agent("agent-coder").unwrap().status, "idle");
    assert_eq!(p.cancel_run("missing").unwrap_err(), "Run not found: missing");
}

#[test]
fn events_notify_subscribers_and_respect_limits() {
    let p = svc();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = seen.clone();
    let id = p.subscribe(Arc::new(move |e: &Event| sink.lock().push(e.event_type.clone())));
    p.publish_event("custom.one", json!({ "a": 1 }));
    p.publish_event("custom.two", json!({}));
    p.unsubscribe(id);
    p.publish_event("custom.one", json!({}));
    assert_eq!(*seen.lock(), vec!["custom.one", "custom.two"]);

    assert_eq!(p.get_events(Some("custom.one"), None).len(), 2);
    let last = p.get_events(None, Some(1));
    assert_eq!(last.len(), 1);
    assert_eq!(last[0].event_type, "custom.one");

    for i in 0..(MAX_EVENTS + 10) {
        p.publish_event("bulk", json!({ "i": i }));
    }
    assert_eq!(p.get_events(None, Some(usize::MAX)).len(), MAX_EVENTS, "history is capped");
}

#[test]
fn verification_is_recorded() {
    let p = svc();
    let v = p.trigger_verification("proj-1");
    assert!(v.passed);
    assert_eq!(p.get_verification(&v.verification_id).unwrap().status, "passed");
    assert!(p.get_verification("missing").is_none());
    assert_eq!(p.get_events(Some("verification.completed"), None).len(), 1);
}

#[test]
fn api_keys_are_shown_once_and_stored_hashed() {
    let p = svc();
    let (key, raw) = p.create_api_key("CI Integration Key", Some(vec!["read".into(), "write".into(), "runs:trigger".into()]));
    assert!(raw.starts_with("cfx_live_"));
    assert_eq!(raw.len(), "cfx_live_".len() + 48);
    assert_eq!(key.prefix, &raw[..12]);
    assert!(key.scopes.contains(&"runs:trigger".to_string()));
    assert!(key.is_active);
    let listed = serde_json::to_string(&p.list_api_keys()).unwrap();
    assert!(!listed.contains(&raw), "the raw token never comes back");
    assert!(!listed.contains(&crate::domains::remote_agent::service::sha256_hex(&raw)), "nor its hash");

    assert_eq!(p.validate_api_key(&raw).unwrap().key_id, key.key_id);
    assert!(p.validate_api_key("cfx_live_wrong").is_none());
    assert!(p.revoke_api_key(&key.key_id));
    assert!(!p.revoke_api_key("missing"));
    assert!(p.validate_api_key(&raw).is_none(), "revoked keys no longer validate");
    assert_eq!(p.create_api_key("default", None).0.scopes, vec!["read", "write"]);
}

#[test]
fn webhook_signatures() {
    let sig = sign_webhook("s3cret", 1700000000000, r#"{"a":1}"#);
    // HMAC-SHA256("s3cret", "1700000000000.{\"a\":1}") computed with Node's crypto.
    assert_eq!(sig, "sha256=8a6f992378d0d47b6fcdf1cc8d72e46ba5c789b2c9d3a538be31fe07d598ba6d");
    assert!(verify_webhook_signature("s3cret", 1700000000000, r#"{"a":1}"#, &sig));
    assert!(!verify_webhook_signature("other", 1700000000000, r#"{"a":1}"#, &sig));
    assert!(!verify_webhook_signature("s3cret", 1700000000001, r#"{"a":1}"#, &sig), "the timestamp is signed");
    assert!(!verify_webhook_signature("s3cret", 1700000000000, r#"{"a":2}"#, &sig));
}

#[tokio::test]
async fn webhooks_register_mask_secrets_and_refuse_private_destinations() {
    let p = svc();
    for bad in ["http://127.0.0.1:9/hook", "http://169.254.169.254/latest", "http://printer.local/x", "file:///etc/passwd"] {
        let err = p.register_webhook(bad, vec!["*".into()], None).unwrap_err();
        assert!(err.starts_with("Destination URL is not allowed"), "{bad}: {err}");
    }
    let w = p.register_webhook("https://ci.example.com/webhooks/conflux", vec!["run.started".into(), "run.cancelled".into()], None).unwrap();
    assert_eq!(w.secret.len(), 32, "generated secret is returned once");
    assert_eq!(p.list_webhooks()[0].secret, MASKED_SECRET);
    assert_eq!(p.register_webhook("https://x.example/h", vec!["*".into()], Some(String::new())).unwrap().secret.len(), 32);

    assert_eq!(p.trigger_webhook("missing", "x", json!({})).await, Delivery { delivered: false, status_code: 404 });
}

#[tokio::test]
async fn webhook_delivery_is_signed_and_goes_through_the_transport() {
    let t = Arc::new(MockTransport::new().reply(200, json!({ "ok": true })).reply(500, Value::Null));
    let p = PlatformService::new(t.clone(), ssrf::Options::STRICT);
    let w = p.register_webhook("https://ci.example.com/hook", vec!["run.started".into()], Some("whsec".into())).unwrap();

    assert_eq!(p.trigger_webhook(&w.webhook_id, "run.started", json!({ "runId": "run-test-1" })).await, Delivery { delivered: true, status_code: 200 });
    assert_eq!(p.trigger_webhook(&w.webhook_id, "run.started", json!({})).await, Delivery { delivered: false, status_code: 500 });

    let req = &t.requests()[0];
    let body = req.body.clone().unwrap();
    let ts: i64 = req.header_value("X-Conflux-Timestamp").unwrap().parse().unwrap();
    assert!(verify_webhook_signature("whsec", ts, &body, req.header_value("X-Conflux-Signature").unwrap()));
    assert_eq!(req.header_value("X-Conflux-Event"), Some("run.started"));
    let parsed: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(parsed["payload"]["runId"], "run-test-1");
    assert_eq!(parsed["webhookId"], w.webhook_id.as_str());
}

/// One-shot HTTP stub on 127.0.0.1: captures the request (head + body) and replies 204.
async fn http_stub() -> (String, tokio::sync::oneshot::Receiver<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = socket.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf).to_string();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let len = text[..head_end]
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                    .unwrap_or(0);
                if buf.len() >= head_end + 4 + len {
                    break;
                }
            }
        }
        let _ = socket.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await;
        let _ = tx.send(String::from_utf8_lossy(&buf).to_string());
    });
    (format!("http://{addr}/hooks/conflux"), rx)
}

#[tokio::test]
async fn published_events_are_delivered_to_a_live_endpoint_with_a_valid_signature() {
    let (url, captured) = http_stub().await;
    // Loopback is only reachable with the local-dev SSRF options; the app uses STRICT.
    assert!(PlatformService::new(Arc::new(LiveTransport), ssrf::Options::STRICT).register_webhook(&url, vec!["*".into()], None).is_err());
    let p = PlatformService::new(Arc::new(LiveTransport), ssrf::Options::LOCAL_DEV);
    let w = p.register_webhook(&url, vec!["task.created".into()], Some("live-secret".into())).unwrap();

    p.create_task("proj-1", "Ship it", None, None); // fires task.created → background delivery
    let raw = tokio::time::timeout(Duration::from_secs(10), captured).await.expect("delivered").unwrap();
    let (head, body) = raw.split_once("\r\n\r\n").unwrap();
    let header = |name: &str| {
        head.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().to_string())).unwrap()
    };
    assert!(head.starts_with("POST /hooks/conflux"));
    let ts: i64 = header("x-conflux-timestamp").parse().unwrap();
    assert!(verify_webhook_signature("live-secret", ts, body, &header("x-conflux-signature")));
    let parsed: Value = serde_json::from_str(body).unwrap();
    assert_eq!((parsed["eventType"].as_str(), parsed["webhookId"].as_str()), (Some("task.created"), Some(w.webhook_id.as_str())));
    assert_eq!(parsed["payload"]["title"], "Ship it");
}
