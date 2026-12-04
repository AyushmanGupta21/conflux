//! Desktop side of the realtime channel (port of `cloud/realtimeClient.ts`,
//! TASK-COLLAB-001..007, PRESENCE-001..008). Lives in Rust so the access token never reaches
//! the renderer; it is sent once, inside the `hello` frame (never in the URL).
//!
//! Lifecycle: connect → hello(access token) → auth.ok → for each watched project: subscribe →
//! sync.resume(after = local cursor) → event.batch → live events. On any drop: reconnect with
//! exponential backoff + jitter and resume from the cursor (COLLAB-006). Gaps and
//! `sync.snapshot_required` fall back to the REST bootstrap (COLLAB-007). Close 4401 refreshes
//! the session once; 4426 (protocol mismatch) stays down until an app update.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

use super::store::ServerEvent;
use super::sync::{parse_events, LiveChannel};
use crate::services::tasks;

pub const PROTOCOL_VERSION: i64 = 1;
const BACKOFF_MIN_MS: u64 = 1_000;
const BACKOFF_MAX_MS: u64 = 30_000;
const PING_EVERY: Duration = Duration::from_secs(15);
const SILENCE_LIMIT: Duration = Duration::from_secs(45);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const PRESENCE_MIN: Duration = Duration::from_millis(100);
const CLOSE_AUTH: u16 = 4401;
const CLOSE_PROTOCOL: u16 = 4426;

#[async_trait]
pub trait RealtimeHost: Send + Sync {
    fn api_url(&self) -> String;
    fn is_signed_in(&self) -> bool;
    async fn access_token(&self) -> Result<String, String>;
    async fn refresh_session(&self) -> bool;
    /// Local cursor for a project (`sync_state.last_server_sequence`).
    fn cursor(&self, project_id: &str) -> i64;
    /// Applies events atomically; returns the first missing sequence if there was a gap.
    fn apply_events(&self, project_id: &str, events: &[ServerEvent]) -> Option<i64>;
    /// REST catch-up (bootstrap: replay or snapshot), in the background.
    fn resync(&self, project_id: &str);
    /// The server revoked our access to the project.
    fn revoked(&self, project_id: &str);
    fn on_status(&self, status: &'static str);
    fn on_presence(&self, project_id: &str, members: Vec<Value>);
    /// Collaborative-document frames (doc.sync / doc.update / doc.ack / doc errors).
    fn on_doc_message(&self, message: Value);
    /// The person's own label for this device (G2, opt-in), sent with every presence frame.
    /// Never the hostname, an address or a location.
    fn device_label(&self) -> Option<String> {
        None
    }
}

enum Closed {
    Auth,
    Protocol,
    Other,
}

#[derive(Default)]
struct RtState {
    status: &'static str,
    authed: bool,
    projects: BTreeSet<String>,
    live: HashSet<String>,
    /// project → members in arrival order, keyed by connection id.
    presence: HashMap<String, Vec<(String, Value)>>,
    attempt: u32,
    out: Option<mpsc::UnboundedSender<String>>,
    presence_latest: HashMap<String, Value>,
    /// project → what this device's agents are doing (`agents` on every presence frame).
    agents_latest: HashMap<String, Value>,
    presence_last: HashMap<String, Instant>,
    presence_timers: HashSet<String>,
}

pub struct Realtime {
    me: Weak<Realtime>,
    host: Arc<dyn RealtimeHost>,
    state: Mutex<RtState>,
    stopped: AtomicBool,
    task: Mutex<Option<(u64, AbortHandle)>>,
    task_seq: AtomicU64,
}

impl Realtime {
    pub fn new(host: Arc<dyn RealtimeHost>) -> Arc<Self> {
        Arc::new_cyclic(|me| Realtime {
            me: me.clone(),
            host,
            state: Mutex::new(RtState { status: "disconnected", ..Default::default() }),
            stopped: AtomicBool::new(true),
            task: Mutex::new(None),
            task_seq: AtomicU64::new(0),
        })
    }

    pub fn status(&self) -> &'static str {
        self.state.lock().status
    }

    pub fn presence_for(&self, project_id: &str) -> Vec<Value> {
        self.state.lock().presence.get(project_id).map(|m| m.iter().map(|(_, v)| v.clone()).collect()).unwrap_or_default()
    }

    /// Sends a frame if connected (collaborative documents).
    pub fn send_message(&self, message: &Value) -> bool {
        let state = self.state.lock();
        match (&state.out, state.status) {
            (Some(out), "live") => out.send(message.to_string()).is_ok(),
            _ => false,
        }
    }

    pub fn start(&self) {
        self.stopped.store(false, Ordering::SeqCst);
        if !self.host.is_signed_in() {
            return;
        }
        let mut task = self.task.lock();
        if task.is_some() {
            return;
        }
        let Some(this) = self.me.upgrade() else { return };
        let id = self.task_seq.fetch_add(1, Ordering::SeqCst) + 1;
        *task = Some((id, tasks::spawn(async move { this.run(id).await })));
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some((_, handle)) = self.task.lock().take() {
            handle.abort();
        }
        self.teardown();
        self.set_status("disconnected");
    }

    /// PRESENCE-002..006: throttled to one frame per 100 ms; the latest state always goes out.
    pub fn update_presence(&self, project_id: &str, status: &str, active_file: Option<Option<String>>, cursor: Option<Option<Value>>) {
        let mut message = Map::new();
        message.insert("type".into(), json!("presence.update"));
        message.insert("project_id".into(), json!(project_id));
        message.insert("status".into(), json!(status));
        if let Some(file) = active_file {
            message.insert("active_file".into(), json!(file));
        }
        if let Some(cursor) = cursor {
            message.insert("cursor".into(), cursor.unwrap_or(Value::Null));
        }
        self.state.lock().presence_latest.insert(project_id.into(), Value::Object(message));
        self.schedule_presence(project_id);
    }

    /// What this device's agents are doing in a shared project (ephemeral presence, never
    /// stored by the server). `agents` is `[{ agent_id, current_file, current_tool }]`; it is
    /// sent with the member's latest presence state (or `active` if none was sent yet).
    pub fn update_agents(&self, project_id: &str, agents: Vec<Value>) {
        {
            let mut state = self.state.lock();
            state.agents_latest.insert(project_id.into(), Value::Array(agents));
            state
                .presence_latest
                .entry(project_id.into())
                .or_insert_with(|| json!({ "type": "presence.update", "project_id": project_id, "status": "active" }));
        }
        self.schedule_presence(project_id);
    }

    /// The device label changed: every project with presence sends it again.
    pub fn republish_presence(&self) {
        let projects: Vec<String> = self.state.lock().presence_latest.keys().cloned().collect();
        for project_id in projects {
            self.schedule_presence(&project_id);
        }
    }

    /// Sends now, or once the throttle window passes (the latest state is what goes out).
    fn schedule_presence(&self, project_id: &str) {
        let wait = {
            let mut state = self.state.lock();
            let elapsed = state.presence_last.get(project_id).map(Instant::elapsed).unwrap_or(PRESENCE_MIN);
            if elapsed >= PRESENCE_MIN {
                None
            } else if state.presence_timers.insert(project_id.to_string()) {
                Some(PRESENCE_MIN - elapsed)
            } else {
                return; // a flush is already scheduled and will send the latest state
            }
        };
        match wait {
            None => self.flush_presence(project_id),
            Some(wait) => {
                let me = self.me.clone();
                let id = project_id.to_string();
                tasks::spawn(async move {
                    tokio::time::sleep(wait).await;
                    if let Some(this) = me.upgrade() {
                        this.state.lock().presence_timers.remove(&id);
                        this.flush_presence(&id);
                    }
                });
            }
        }
    }

    // ------------------------------------------------------------------ connection loop

    async fn run(self: Arc<Self>, id: u64) {
        loop {
            if self.stopped.load(Ordering::SeqCst) || !self.host.is_signed_in() {
                break;
            }
            self.set_status("connecting");
            let closed = self.connect_once().await;
            self.teardown();
            if self.stopped.load(Ordering::SeqCst) {
                break;
            }
            // Token rejected: refresh, then reconnect at once. A refresh that fails because the
            // session is gone signs out (the loop then ends above); one that fails because the
            // server is unreachable (it restarted) backs off and tries again, never staying down.
            let refreshed = matches!(closed, Closed::Auth) && self.host.refresh_session().await;
            let delay = match closed {
                Closed::Protocol => break, // needs an app update
                Closed::Auth if refreshed => {
                    self.state.lock().attempt += 1;
                    Duration::ZERO
                }
                Closed::Auth | Closed::Other => {
                    let mut state = self.state.lock();
                    let base = BACKOFF_MAX_MS.min(BACKOFF_MIN_MS.saturating_mul(1u64 << state.attempt.min(16)));
                    state.attempt += 1;
                    // Jitter: half the base plus up to another half.
                    Duration::from_millis(base / 2 + (rand::random::<f64>() * (base / 2) as f64) as u64)
                }
            };
            self.set_status("connecting");
            tokio::time::sleep(delay).await;
        }
        self.set_status("disconnected");
        let mut task = self.task.lock();
        if task.as_ref().is_some_and(|(t, _)| *t == id) {
            *task = None;
        }
    }

    async fn connect_once(&self) -> Closed {
        let url = websocket_url(&self.host.api_url());
        let (socket, _) = match tokio::time::timeout(HANDSHAKE_TIMEOUT, tokio_tungstenite::connect_async(url.as_str())).await {
            Ok(Ok(connected)) => connected,
            _ => return Closed::Other,
        };
        let (mut sink, mut stream) = socket.split();
        let hello = match self.host.access_token().await {
            Ok(token) => json!({ "type": "hello", "protocol_version": PROTOCOL_VERSION, "client_version": "desktop", "access_token": token }),
            Err(_) => {
                let _ = sink.close().await;
                return Closed::Other;
            }
        };
        if sink.send(Message::Text(hello.to_string().into())).await.is_err() {
            return Closed::Other;
        }
        drop(hello);

        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.state.lock().out = Some(tx);
        let mut last_message = Instant::now();
        let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        loop {
            tokio::select! {
                frame = stream.next() => match frame {
                    Some(Ok(Message::Text(text))) => {
                        last_message = Instant::now();
                        self.on_message(text.as_str());
                    }
                    Some(Ok(Message::Close(frame))) => {
                        return match frame.map(|f| u16::from(f.code)) {
                            Some(CLOSE_AUTH) => Closed::Auth,
                            Some(CLOSE_PROTOCOL) => Closed::Protocol,
                            _ => Closed::Other,
                        };
                    }
                    Some(Ok(_)) => last_message = Instant::now(),
                    Some(Err(_)) | None => return Closed::Other,
                },
                outgoing = rx.recv() => match outgoing {
                    Some(text) => {
                        if sink.send(Message::Text(text.into())).await.is_err() {
                            return Closed::Other;
                        }
                    }
                    None => return Closed::Other,
                },
                _ = ping.tick() => {
                    if !self.state.lock().authed {
                        continue;
                    }
                    if last_message.elapsed() > SILENCE_LIMIT {
                        return Closed::Other; // half-open connection: reconnect
                    }
                    if sink.send(Message::Text(json!({ "type": "ping" }).to_string().into())).await.is_err() {
                        return Closed::Other;
                    }
                }
            }
        }
    }

    fn on_message(&self, raw: &str) {
        let Ok(message) = serde_json::from_str::<Value>(raw) else { return };
        let kind = message.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
        let project = message
            .get("project_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| message.get("channel").and_then(Value::as_str).and_then(|c| c.strip_prefix("project:")).map(str::to_string));
        let doc_id = message.pointer("/details/document_id").and_then(Value::as_str).filter(|d| !d.is_empty()).map(str::to_string);
        if kind.starts_with("doc.") || (kind == "error" && doc_id.is_some()) {
            let mut message = message;
            if let Some(doc_id) = doc_id {
                message["document_id"] = json!(doc_id);
            }
            self.host.on_doc_message(message);
            return;
        }
        match (kind.as_str(), project) {
            ("auth.ok", _) => {
                let projects: Vec<String> = {
                    let mut state = self.state.lock();
                    state.attempt = 0;
                    state.authed = true;
                    state.projects.iter().cloned().collect()
                };
                self.set_status("live");
                for id in projects {
                    self.subscribe(&id);
                }
            }
            ("subscribe.ok", Some(p)) => {
                let cursor = self.host.cursor(&p);
                self.send_raw(&json!({ "type": "sync.resume", "project_id": p, "after_sequence": cursor }));
                // A (re)joined member starts with empty presence: restate what our agents do.
                let agents_active = self.state.lock().agents_latest.get(&p).and_then(Value::as_array).is_some_and(|a| !a.is_empty());
                if agents_active {
                    self.schedule_presence(&p);
                }
            }
            ("event.batch", Some(p)) => {
                let events = parse_events(message.get("events"));
                if self.host.apply_events(&p, &events).is_some() {
                    self.host.resync(&p);
                }
                self.state.lock().live.insert(p);
            }
            ("event", Some(p)) => {
                let events: Vec<ServerEvent> = serde_json::from_value(message.clone()).into_iter().collect();
                if self.host.apply_events(&p, &events).is_some() {
                    self.host.resync(&p);
                }
            }
            ("sync.snapshot_required", Some(p)) => {
                self.state.lock().live.insert(p.clone());
                self.host.resync(&p);
            }
            ("subscription.revoked", Some(p)) => {
                {
                    let mut state = self.state.lock();
                    state.projects.remove(&p);
                    state.live.remove(&p);
                    state.presence.remove(&p);
                }
                self.host.revoked(&p);
            }
            ("presence", Some(p)) => {
                let members: Vec<(String, Value)> = message
                    .get("members")
                    .and_then(Value::as_array)
                    .map(|m| m.iter().map(|v| (connection_id(v), v.clone())).collect())
                    .unwrap_or_default();
                self.state.lock().presence.insert(p.clone(), members);
                self.host.on_presence(&p, self.presence_for(&p));
            }
            ("presence.update", Some(p)) => {
                let Some(member) = message.get("member").cloned() else { return };
                {
                    let mut state = self.state.lock();
                    let list = state.presence.entry(p.clone()).or_default();
                    let key = connection_id(&member);
                    match list.iter_mut().find(|(k, _)| *k == key) {
                        Some(entry) => entry.1 = member,
                        None => list.push((key, member)),
                    }
                }
                self.host.on_presence(&p, self.presence_for(&p));
            }
            ("presence.left", Some(p)) => {
                let key = message.get("connection_id").and_then(Value::as_str).unwrap_or_default().to_string();
                if let Some(list) = self.state.lock().presence.get_mut(&p) {
                    list.retain(|(k, _)| *k != key);
                }
                self.host.on_presence(&p, self.presence_for(&p));
            }
            ("error", Some(p)) if message.get("code").and_then(Value::as_str) == Some("NOT_FOUND") => {
                self.state.lock().projects.remove(&p);
                self.host.revoked(&p);
            }
            _ => {}
        }
    }

    fn subscribe(&self, project_id: &str) {
        self.send_raw(&json!({ "type": "subscribe", "channel": format!("project:{project_id}") }));
    }

    fn flush_presence(&self, project_id: &str) {
        // Always stated (null when none), so clearing the label reaches teammates too.
        let label = self.host.device_label();
        let message = {
            let mut state = self.state.lock();
            let Some(mut message) = state.presence_latest.get(project_id).cloned() else { return };
            if state.status != "live" {
                return;
            }
            state.presence_last.insert(project_id.to_string(), Instant::now());
            if let Some(agents) = state.agents_latest.get(project_id) {
                message["agents"] = agents.clone();
            }
            message["device_label"] = json!(label);
            message
        };
        self.send_raw(&message);
    }

    /// Drops the socket state. Presence is only true while connected.
    fn teardown(&self) {
        let projects: Vec<String> = {
            let mut state = self.state.lock();
            state.authed = false;
            state.out = None;
            state.live.clear();
            state.presence.drain().map(|(k, _)| k).collect()
        };
        for project_id in projects {
            self.host.on_presence(&project_id, vec![]);
        }
    }

    fn send_raw(&self, message: &Value) {
        if let Some(out) = &self.state.lock().out {
            let _ = out.send(message.to_string());
        }
    }

    fn set_status(&self, status: &'static str) {
        {
            let mut state = self.state.lock();
            if state.status == status {
                return;
            }
            state.status = status;
        }
        self.host.on_status(status);
    }
}

impl LiveChannel for Realtime {
    /// True when the project is receiving live events (polling can pause).
    fn is_live(&self, project_id: &str) -> bool {
        let state = self.state.lock();
        state.status == "live" && state.live.contains(project_id)
    }

    fn watch(&self, project_id: &str) {
        let live = {
            let mut state = self.state.lock();
            if !state.projects.insert(project_id.to_string()) {
                return;
            }
            state.status == "live"
        };
        if live {
            self.subscribe(project_id);
        } else {
            self.start();
        }
    }

    fn unwatch(&self, project_id: &str) {
        {
            let mut state = self.state.lock();
            state.projects.remove(project_id);
            state.live.remove(project_id);
            state.presence.remove(project_id);
        }
        self.send_raw(&json!({ "type": "unsubscribe", "channel": format!("project:{project_id}") }));
    }
}

fn connection_id(member: &Value) -> String {
    member.get("connection_id").and_then(Value::as_str).unwrap_or_default().to_string()
}

/// `http(s)://host[/]` → `ws(s)://host/realtime`.
pub fn websocket_url(api_url: &str) -> String {
    let base = api_url.trim_end_matches('/');
    let base = match base.strip_prefix("http") {
        Some(rest) => format!("ws{rest}"),
        None => base.to_string(),
    };
    format!("{base}/realtime")
}
