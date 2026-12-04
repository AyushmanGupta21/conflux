//! Public platform API engine (port of `platform/platformService.ts`, TASK-PLATFORM-001..007):
//! projects, tasks, agents, runs, events, verifications, API keys and webhooks.
//!
//! Like the TS service the state lives in memory for the session. Differences:
//! - API keys are shown once at creation; only their SHA-256 is kept and
//!   [`PlatformService::validate_api_key`] compares in constant time.
//! - Webhooks are delivered for real (the TS simulated delivery): a JSON `POST` signed with
//!   HMAC-SHA256 over `"<timestamp>.<body>"` (`X-Conflux-Signature: sha256=<hex>`,
//!   `X-Conflux-Timestamp`, `X-Conflux-Event`), sent through the SSRF guard (strict) by the
//!   integrations [`Transport`]. Destinations are SSRF-checked at registration as well.
//! - The webhook secret is returned once by `registerWebhook`; listings mask it.
//! - The event history is capped at [`MAX_EVENTS`] (the TS kept every event).

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::db::now_ms;
use crate::domains::ecosystem::service::hmac_hex;
use crate::domains::integrations::{HttpRequest, Target, Transport};
use crate::domains::remote_agent::service::{constant_time_eq, sha256_hex};
use crate::services::ssrf;

pub const MAX_EVENTS: usize = 1000;
pub const MASKED_SECRET: &str = "********";
pub const SIGNATURE_HEADER: &str = "X-Conflux-Signature";
pub const TIMESTAMP_HEADER: &str = "X-Conflux-Timestamp";
pub const EVENT_HEADER: &str = "X-Conflux-Event";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assigned_agent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub role: String,
    pub model: String,
    pub capabilities: Vec<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub task_id: String,
    pub agent_id: String,
    pub status: String,
    pub duration_ms: i64,
    pub tokens_used: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub event_id: String,
    pub event_type: String,
    pub payload: Value,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub verification_id: String,
    pub project_id: String,
    pub status: String,
    pub passed: bool,
    pub diagnostic_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<Vec<String>>,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub key_id: String,
    pub name: String,
    pub prefix: String,
    pub scopes: Vec<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Webhook {
    pub webhook_id: String,
    pub url: String,
    pub events: Vec<String>,
    /// The secret right after registration; [`MASKED_SECRET`] in listings.
    pub secret: String,
    pub is_active: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub delivered: bool,
    /// HTTP status of the endpoint; 404 for an unknown/inactive webhook, 0 when no response.
    pub status_code: i64,
}

/// `<prefix>-<ms>-<4 base36 chars>` like `Date.now()` + `Math.random().toString(36).slice(2, 6)`.
fn new_id(prefix: &str) -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let r: [u8; 4] = rand::random();
    let suffix: String = r.iter().map(|b| ALPHABET[(*b as usize) % 36] as char).collect();
    format!("{prefix}-{}-{suffix}", now_ms())
}

fn random_hex(bytes: usize) -> String {
    let mut out = Vec::with_capacity(bytes);
    while out.len() < bytes {
        out.extend_from_slice(&rand::random::<[u8; 8]>());
    }
    out.truncate(bytes);
    hex::encode(out)
}

/// `X-Conflux-Signature` value for a delivery: `sha256=` + HMAC-SHA256(secret, "<ts>.<body>").
pub fn sign_webhook(secret: &str, timestamp: i64, body: &str) -> String {
    format!("sha256={}", hmac_hex(secret.as_bytes(), format!("{timestamp}.{body}").as_bytes()))
}

/// Receiver-side check (constant time).
pub fn verify_webhook_signature(secret: &str, timestamp: i64, body: &str, signature: &str) -> bool {
    constant_time_eq(sign_webhook(secret, timestamp, body).as_bytes(), signature.as_bytes())
}

#[derive(Default)]
struct Store {
    projects: Vec<Project>,
    tasks: Vec<Task>,
    agents: Vec<Agent>,
    runs: Vec<Run>,
    events: Vec<Event>,
    verifications: Vec<Verification>,
    api_keys: Vec<(ApiKey, String)>,
    webhooks: Vec<Webhook>,
}

fn upsert_by<T>(list: &mut Vec<T>, item: T, same: impl Fn(&T) -> bool) {
    match list.iter_mut().find(|x| same(x)) {
        Some(slot) => *slot = item,
        None => list.push(item),
    }
}

pub type Subscriber = Arc<dyn Fn(&Event) + Send + Sync>;

pub struct PlatformService {
    store: Mutex<Store>,
    subscribers: Mutex<HashMap<u64, Subscriber>>,
    next_subscriber: Mutex<u64>,
    transport: Arc<dyn Transport>,
    /// SSRF rules for webhook destinations (strict in the app; tests use loopback stubs).
    pub ssrf_options: ssrf::Options,
}

impl PlatformService {
    pub fn new(transport: Arc<dyn Transport>, ssrf_options: ssrf::Options) -> Self {
        let svc = Self {
            store: Mutex::new(Store::default()),
            subscribers: Mutex::new(HashMap::new()),
            next_subscriber: Mutex::new(0),
            transport,
            ssrf_options,
        };
        svc.seed_default_agents();
        svc
    }

    fn seed_default_agents(&self) {
        let mut s = self.store.lock();
        s.agents = vec![
            Agent {
                id: "agent-architect".into(),
                name: "Architect".into(),
                role: "System Designer".into(),
                model: "claude-3-7-sonnet".into(),
                capabilities: vec!["architecture".into(), "code_review".into(), "system_design".into()],
                status: "idle".into(),
            },
            Agent {
                id: "agent-coder".into(),
                name: "Coder".into(),
                role: "Fullstack Engineer".into(),
                model: "gemini-2-5-pro".into(),
                capabilities: vec!["coding".into(), "debugging".into(), "refactoring".into()],
                status: "idle".into(),
            },
        ];
    }

    // ---------------------------------------------------------------- projects

    pub fn list_projects(&self) -> Vec<Project> {
        self.store.lock().projects.clone()
    }

    pub fn get_project(&self, id: &str) -> Option<Project> {
        self.store.lock().projects.iter().find(|p| p.id == id).cloned()
    }

    pub fn create_project(&self, name: &str, path: &str, description: Option<String>) -> Project {
        let project = Project { id: new_id("proj"), name: name.into(), path: path.into(), description, created_at: now_ms() };
        self.store.lock().projects.push(project.clone());
        self.publish_event("project.created", json!({ "projectId": project.id, "name": name }));
        project
    }

    // ---------------------------------------------------------------- tasks

    pub fn list_tasks(&self, project_id: Option<&str>) -> Vec<Task> {
        self.store.lock().tasks.iter().filter(|t| project_id.filter(|p| !p.is_empty()).is_none_or(|p| t.project_id == p)).cloned().collect()
    }

    pub fn get_task(&self, id: &str) -> Option<Task> {
        self.store.lock().tasks.iter().find(|t| t.id == id).cloned()
    }

    pub fn create_task(&self, project_id: &str, title: &str, description: Option<String>, assigned_agent_id: Option<String>) -> Task {
        let now = now_ms();
        let task = Task {
            id: new_id("task"),
            project_id: project_id.into(),
            title: title.into(),
            description,
            status: "todo".into(),
            assigned_agent_id,
            created_at: now,
            updated_at: now,
        };
        self.store.lock().tasks.push(task.clone());
        self.publish_event("task.created", json!({ "taskId": task.id, "projectId": project_id, "title": title }));
        task
    }

    pub fn update_task(&self, id: &str, status: Option<&str>, assigned_agent_id: Option<String>) -> Result<Task, String> {
        let updated = {
            let mut s = self.store.lock();
            let task = s.tasks.iter_mut().find(|t| t.id == id).ok_or_else(|| format!("Task not found: {id}"))?;
            if let Some(status) = status {
                task.status = status.into();
            }
            if assigned_agent_id.is_some() {
                task.assigned_agent_id = assigned_agent_id;
            }
            task.updated_at = now_ms();
            task.clone()
        };
        self.publish_event("task.updated", json!({ "taskId": id, "status": updated.status }));
        Ok(updated)
    }

    // ---------------------------------------------------------------- agents

    pub fn list_agents(&self) -> Vec<Agent> {
        self.store.lock().agents.clone()
    }

    pub fn get_agent(&self, id: &str) -> Option<Agent> {
        self.store.lock().agents.iter().find(|a| a.id == id).cloned()
    }

    pub fn register_agent(&self, id: Option<String>, name: &str, role: &str, model: &str, capabilities: Option<Vec<String>>) -> Agent {
        let agent = Agent {
            id: id.unwrap_or_else(|| new_id("agent")),
            name: name.into(),
            role: role.into(),
            model: model.into(),
            capabilities: capabilities.unwrap_or_else(|| vec!["general".into()]),
            status: "idle".into(),
        };
        upsert_by(&mut self.store.lock().agents, agent.clone(), |a| a.id == agent.id);
        self.publish_event("agent.registered", json!({ "agentId": agent.id, "name": name, "role": role }));
        agent
    }

    // ---------------------------------------------------------------- runs

    pub fn trigger_run(&self, task_id: &str, agent_id: &str) -> Result<Run, String> {
        if self.get_task(task_id).is_none() {
            return Err(format!("Task not found: {task_id}"));
        }
        if self.get_agent(agent_id).is_none() {
            return Err(format!("Agent not found: {agent_id}"));
        }
        self.update_task(task_id, Some("in_progress"), Some(agent_id.into()))?;
        let run = Run {
            id: new_id("run"),
            task_id: task_id.into(),
            agent_id: agent_id.into(),
            status: "running".into(),
            duration_ms: 0,
            tokens_used: 0,
            output: None,
            created_at: now_ms(),
        };
        {
            let mut s = self.store.lock();
            if let Some(a) = s.agents.iter_mut().find(|a| a.id == agent_id) {
                a.status = "busy".into();
            }
            s.runs.push(run.clone());
        }
        self.publish_event("run.started", json!({ "runId": run.id, "taskId": task_id, "agentId": agent_id }));
        Ok(run)
    }

    pub fn get_run(&self, id: &str) -> Option<Run> {
        self.store.lock().runs.iter().find(|r| r.id == id).cloned()
    }

    pub fn list_runs(&self, task_id: Option<&str>, agent_id: Option<&str>) -> Vec<Run> {
        self.store
            .lock()
            .runs
            .iter()
            .filter(|r| task_id.filter(|t| !t.is_empty()).is_none_or(|t| r.task_id == t))
            .filter(|r| agent_id.filter(|a| !a.is_empty()).is_none_or(|a| r.agent_id == a))
            .cloned()
            .collect()
    }

    pub fn cancel_run(&self, id: &str) -> Result<Run, String> {
        let run = {
            let mut s = self.store.lock();
            let run = s.runs.iter_mut().find(|r| r.id == id).ok_or_else(|| format!("Run not found: {id}"))?;
            run.status = "cancelled".into();
            let run = run.clone();
            if let Some(a) = s.agents.iter_mut().find(|a| a.id == run.agent_id) {
                a.status = "idle".into();
            }
            run
        };
        self.publish_event("run.cancelled", json!({ "runId": id, "taskId": run.task_id }));
        Ok(run)
    }

    // ---------------------------------------------------------------- events

    /// Records an event, notifies in-process subscribers and dispatches matching webhooks in
    /// the background.
    pub fn publish_event(&self, event_type: &str, payload: Value) -> Event {
        let payload = if payload.is_object() { payload } else { Value::Object(Map::new()) };
        let event = Event { event_id: new_id("evt"), event_type: event_type.into(), payload, timestamp: now_ms() };
        {
            let mut s = self.store.lock();
            s.events.push(event.clone());
            let overflow = s.events.len().saturating_sub(MAX_EVENTS);
            s.events.drain(..overflow);
        }
        let subscribers: Vec<Subscriber> = self.subscribers.lock().values().cloned().collect();
        for sub in subscribers {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sub(&event))).is_err() {
                log::warn!("platform event subscriber panicked");
            }
        }
        self.dispatch_webhooks(&event);
        event
    }

    /// The last `limit` (default 50) events, oldest first.
    pub fn get_events(&self, event_type: Option<&str>, limit: Option<usize>) -> Vec<Event> {
        let s = self.store.lock();
        let matched: Vec<&Event> = s.events.iter().filter(|e| event_type.filter(|t| !t.is_empty()).is_none_or(|t| e.event_type == t)).collect();
        let limit = limit.unwrap_or(50);
        matched[matched.len().saturating_sub(limit)..].iter().map(|e| (*e).clone()).collect()
    }

    /// In-process subscription; returns the id for [`PlatformService::unsubscribe`].
    pub fn subscribe(&self, listener: Subscriber) -> u64 {
        let mut next = self.next_subscriber.lock();
        *next += 1;
        self.subscribers.lock().insert(*next, listener);
        *next
    }

    pub fn unsubscribe(&self, id: u64) {
        self.subscribers.lock().remove(&id);
    }

    // ---------------------------------------------------------------- verification

    /// Simulated like the TS (immediately `passed`, no diagnostics).
    pub fn trigger_verification(&self, project_id: &str) -> Verification {
        let v = Verification {
            verification_id: new_id("ver"),
            project_id: project_id.into(),
            status: "passed".into(),
            passed: true,
            diagnostic_count: 0,
            diagnostics: Some(Vec::new()),
            timestamp: now_ms(),
        };
        self.store.lock().verifications.push(v.clone());
        self.publish_event("verification.completed", json!({ "verificationId": v.verification_id, "projectId": project_id, "passed": true }));
        v
    }

    pub fn get_verification(&self, id: &str) -> Option<Verification> {
        self.store.lock().verifications.iter().find(|v| v.verification_id == id).cloned()
    }

    // ---------------------------------------------------------------- API keys

    /// Returns the key metadata and the raw token (shown once; only its hash is kept).
    pub fn create_api_key(&self, name: &str, scopes: Option<Vec<String>>) -> (ApiKey, String) {
        let raw = format!("cfx_live_{}", random_hex(24));
        let key = ApiKey {
            key_id: new_id("key"),
            name: name.into(),
            prefix: raw[..12].to_string(),
            scopes: scopes.unwrap_or_else(|| vec!["read".into(), "write".into()]),
            created_at: now_ms(),
            expires_at: None,
            is_active: true,
        };
        self.store.lock().api_keys.push((key.clone(), sha256_hex(&raw)));
        log::info!("platform API key created: {} ({})", key.key_id, key.prefix);
        (key, raw)
    }

    pub fn list_api_keys(&self) -> Vec<ApiKey> {
        self.store.lock().api_keys.iter().map(|(k, _)| k.clone()).collect()
    }

    pub fn revoke_api_key(&self, key_id: &str) -> bool {
        let mut s = self.store.lock();
        match s.api_keys.iter_mut().find(|(k, _)| k.key_id == key_id) {
            Some((k, _)) => {
                k.is_active = false;
                log::info!("platform API key revoked: {key_id}");
                true
            }
            None => false,
        }
    }

    /// `validateApiKey`: the active key whose hash matches (constant-time comparison).
    pub fn validate_api_key(&self, raw: &str) -> Option<ApiKey> {
        let hash = sha256_hex(raw);
        let s = self.store.lock();
        let mut found = None;
        for (key, stored) in &s.api_keys {
            if constant_time_eq(stored.as_bytes(), hash.as_bytes()) && key.is_active && found.is_none() {
                found = Some(key.clone());
            }
        }
        found
    }

    // ---------------------------------------------------------------- webhooks

    /// Registers a webhook; the destination must pass the SSRF rules. An empty or missing
    /// secret gets a generated one. The returned webhook carries the secret (shown once).
    pub fn register_webhook(&self, url: &str, events: Vec<String>, secret: Option<String>) -> Result<Webhook, String> {
        ssrf::validate_target(url, self.ssrf_options).map_err(|reason| format!("Destination URL is not allowed: {reason}"))?;
        let webhook = Webhook {
            webhook_id: new_id("whk"),
            url: url.into(),
            events,
            secret: secret.filter(|s| !s.is_empty()).unwrap_or_else(|| random_hex(16)),
            is_active: true,
            created_at: now_ms(),
        };
        self.store.lock().webhooks.push(webhook.clone());
        Ok(webhook)
    }

    /// Listing with secrets masked.
    pub fn list_webhooks(&self) -> Vec<Webhook> {
        self.store.lock().webhooks.iter().map(|w| Webhook { secret: MASKED_SECRET.into(), ..w.clone() }).collect()
    }

    fn webhook(&self, id: &str) -> Option<Webhook> {
        self.store.lock().webhooks.iter().find(|w| w.webhook_id == id).cloned()
    }

    /// Delivers one signed event to a webhook.
    pub async fn trigger_webhook(&self, webhook_id: &str, event_type: &str, payload: Value) -> Delivery {
        match self.webhook(webhook_id).filter(|w| w.is_active) {
            Some(w) => deliver(self.transport.as_ref(), self.ssrf_options, &w, event_type, payload).await,
            None => Delivery { delivered: false, status_code: 404 },
        }
    }

    fn dispatch_webhooks(&self, event: &Event) {
        let targets: Vec<Webhook> = self
            .store
            .lock()
            .webhooks
            .iter()
            .filter(|w| w.is_active && w.events.iter().any(|e| e == "*" || *e == event.event_type))
            .cloned()
            .collect();
        for w in targets {
            let transport = self.transport.clone();
            let opts = self.ssrf_options;
            let (event_type, payload) = (event.event_type.clone(), event.payload.clone());
            crate::services::tasks::spawn(async move {
                let d = deliver(transport.as_ref(), opts, &w, &event_type, payload).await;
                if !d.delivered {
                    log::warn!("webhook {} delivery of {event_type} failed (status {})", w.webhook_id, d.status_code);
                }
            });
        }
    }
}

/// Signed `POST` through the SSRF guard. Failures never include the URL (it may carry secrets).
async fn deliver(transport: &dyn Transport, opts: ssrf::Options, w: &Webhook, event_type: &str, payload: Value) -> Delivery {
    let timestamp = now_ms();
    let body = json!({ "webhookId": w.webhook_id, "eventType": event_type, "payload": payload, "timestamp": timestamp }).to_string();
    let mut req = HttpRequest::post(&w.url, Target::User(opts))
        .header("Content-Type", "application/json")
        .header(EVENT_HEADER, event_type)
        .header(TIMESTAMP_HEADER, timestamp.to_string())
        .header(SIGNATURE_HEADER, sign_webhook(&w.secret, timestamp, &body));
    req.body = Some(body);
    match transport.send(req).await {
        Ok(res) => Delivery { delivered: res.ok(), status_code: i64::from(res.status) },
        Err(e) => {
            log::warn!("webhook {} not delivered: {e}", w.webhook_id);
            Delivery { delivered: false, status_code: 0 }
        }
    }
}
