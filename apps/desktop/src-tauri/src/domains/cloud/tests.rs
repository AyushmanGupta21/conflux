//! Ports of `cloud/cloudSync.test.ts`, `realtimeClient.test.ts` and `collabClient.test.ts`.
//! Network tests talk to a WebSocket server on 127.0.0.1 only.

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use yrs::updates::decoder::Decode;
use yrs::{GetString, ReadTxn, Text, Transact};

use super::collab::{self, Collab, CollabEvent, CollabTransport};
use super::realtime::{websocket_url, Realtime, RealtimeHost};
use super::store::{CloudStore, ServerEvent, ServerProject, ServerTask};
use super::sync::{ulid, CloudChange, CloudSync, LiveChannel, TaskInput, TaskPatch, MAX_ATTEMPTS};
use crate::db::{now_ms, Db};
use crate::domains::auth::testing::{ApiCall, FakeApi, Script};

const P: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DOC: &str = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn project() -> ServerProject {
    serde_json::from_value(json!({ "project_id": P, "organization_id": "org_1", "name": "Apollo", "status": "active", "version": 1 })).unwrap()
}

fn task(id: &str, title: &str, version: i64) -> Value {
    json!({ "task_id": id, "project_id": P, "title": title, "description": null, "status": "backlog", "priority": "medium",
        "assignee": null, "blocked_reason": null, "version": version, "created_at": "2026-11-01T00:00:00.000Z",
        "updated_at": "2026-11-01T00:00:00.000Z", "completed_at": null })
}

fn server_task(id: &str, title: &str, version: i64) -> ServerTask {
    serde_json::from_value(task(id, title, version)).unwrap()
}

fn event(sequence: i64, event_type: &str, payload: Value) -> ServerEvent {
    ServerEvent { event_id: format!("evt_{sequence}"), project_id: P.into(), sequence, event_type: event_type.into(), payload }
}

fn store() -> CloudStore {
    let store = CloudStore::new(Arc::new(Db::memory().unwrap()));
    store.upsert_projects(&[project()], false).unwrap();
    store
}

fn service(script: Script) -> (Arc<CloudSync>, Arc<FakeApi>, Arc<Mutex<Vec<CloudChange>>>) {
    let api = FakeApi::new(script);
    let sync = CloudSync::new(store(), api.clone(), Box::new(now_ms));
    let changes = Arc::new(Mutex::new(Vec::new()));
    let c = changes.clone();
    sync.on_change(Arc::new(move |change| c.lock().push(change.clone())));
    (sync, api, changes)
}

fn replay() -> Result<(u16, Value), String> {
    Ok((200, json!({ "mode": "REPLAY", "head_sequence": 0, "events": [] })))
}

fn op_state(sync: &CloudSync, aggregate: &str) -> (String, i64, Option<i64>, String) {
    sync.store
        .db()
        .with(|c| {
            c.query_row(
                "SELECT state, attempt_count, next_attempt_at, idempotency_key FROM sync_outbox WHERE aggregate_id = ?1 ORDER BY local_seq DESC LIMIT 1",
                [aggregate],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        })
        .unwrap()
}

// ------------------------------------------------------------------ store

#[test]
fn applies_events_atomically_skips_duplicates_and_stops_at_gaps() {
    let store = store();
    let r1 = store
        .apply_events(P, &[event(1, "task.created", json!({ "task": task("task_A", "First", 1) })), event(2, "task.updated", json!({ "task": task("task_A", "Renamed", 2) }))])
        .unwrap();
    assert_eq!((r1.applied, r1.duplicates, r1.gap_at), (2, 0, None));
    assert_eq!(store.get_task("task_A").unwrap().unwrap().title, "Renamed");
    assert_eq!(store.get_state(P).unwrap().unwrap().last_server_sequence, 2);

    let dup = store.apply_events(P, &[event(2, "task.updated", json!({ "task": task("task_A", "Old", 2) }))]).unwrap();
    assert_eq!(dup.duplicates, 1);
    assert_eq!(store.get_task("task_A").unwrap().unwrap().title, "Renamed");

    let gap = store.apply_events(P, &[event(5, "task.created", json!({ "task": task("task_B", "B", 1) }))]).unwrap();
    assert_eq!(gap.gap_at, Some(3));
    assert!(store.get_task("task_B").unwrap().is_none());
    assert_eq!(store.get_state(P).unwrap().unwrap().last_server_sequence, 2);
}

#[test]
fn never_lets_an_older_server_version_overwrite_a_newer_one() {
    let store = store();
    store.apply_server_task(&server_task("task_A", "v3", 3)).unwrap();
    store.apply_server_task(&server_task("task_A", "v2", 2)).unwrap();
    assert_eq!(store.get_task("task_A").unwrap().unwrap().title, "v3");
}

#[test]
fn rebuilds_from_a_snapshot_but_keeps_pending_optimistic_rows() {
    let store = store();
    store.apply_server_task(&server_task("task_old", "old", 1)).unwrap();
    let mut local = store.get_task("task_old").unwrap().unwrap();
    local.task_id = "task_local".into();
    local.version = 0;
    store.db().with(|c| super::store::put_local_task_in(c, &local)).unwrap();
    store.apply_snapshot(P, 40, &project(), &[server_task("task_new", "new", 1)]).unwrap();
    let mut ids: Vec<String> = store.list_tasks(P).unwrap().into_iter().map(|t| t.task_id).collect();
    ids.sort();
    assert_eq!(ids, vec!["task_local", "task_new"]);
    let state = store.get_state(P).unwrap().unwrap();
    assert_eq!((state.last_server_sequence, state.snapshot_sequence), (40, Some(40)));
}

#[test]
fn generates_sortable_ulids() {
    let a = ulid(1_000);
    let b = ulid(2_000);
    assert_eq!(a.len(), 26);
    assert!(a < b);
    assert!(a.chars().all(|c| "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c)));
}

// ------------------------------------------------------------------ service

#[tokio::test]
async fn creates_tasks_optimistically_and_acknowledges_with_the_idempotency_key() {
    let (sync, api, _) = service(Arc::new(|call: &ApiCall| {
        if call.method == "POST" && call.route.ends_with("/tasks") {
            let body = call.body.clone().unwrap();
            let mut data = task(body["task_id"].as_str().unwrap(), body["title"].as_str().unwrap(), 1);
            data["__meta"] = json!({ "event_sequence": 3 });
            return Ok((201, data));
        }
        replay()
    }));
    api.set_signed_in(false); // hold the flush so the optimistic row is observable
    let id = sync.create_task(P, &TaskInput { title: "Write tests".into(), ..Default::default() }).unwrap();
    let row = sync.store.get_task(&id).unwrap().unwrap();
    assert_eq!((row.origin.as_str(), row.title.as_str()), ("local", "Write tests"));

    api.set_signed_in(true);
    sync.flush(false).await;
    sync.flush(false).await;
    let row = sync.store.get_task(&id).unwrap().unwrap();
    assert_eq!((row.origin.as_str(), row.version), ("server", 1));
    let post = api.calls().into_iter().find(|c| c.method == "POST").unwrap();
    let key = post.header("idempotency-key").unwrap().to_string();
    assert!(key.starts_with("op_") && key.len() == 29, "{key}");
    assert!(id.starts_with("task_") && id.len() == 31);
    assert!(post.body.as_ref().unwrap().get("description").is_none(), "absent fields are not sent");
    assert_eq!(sync.store.pending_count(None).unwrap(), 0);
    let (state, _, _, _) = op_state(&sync, &id);
    assert_eq!(state, "acknowledged");
}

#[tokio::test]
async fn keeps_commands_durable_offline_and_retries_with_the_same_key() {
    let online = Arc::new(AtomicBool::new(false));
    let o = online.clone();
    let (sync, api, _) = service(Arc::new(move |call: &ApiCall| {
        if !o.load(Ordering::SeqCst) {
            return Err("fetch failed".into());
        }
        if call.method == "POST" {
            return Ok((201, task(call.body.as_ref().unwrap()["task_id"].as_str().unwrap(), "x", 1)));
        }
        replay()
    }));
    let id = sync.create_task(P, &TaskInput { title: "Offline".into(), ..Default::default() }).unwrap();
    sync.flush(false).await;
    let (state, attempts, next, key) = op_state(&sync, &id);
    assert_eq!((state.as_str(), attempts), ("pending", 1));
    assert!(next.unwrap() > now_ms(), "backoff before the next attempt");
    assert_eq!(sync.store.get_task(&id).unwrap().unwrap().origin, "local");

    sync.flush(false).await; // still backing off: nothing is sent
    assert_eq!(api.calls().iter().filter(|c| c.method == "POST").count(), 1);

    online.store(true, Ordering::SeqCst);
    sync.flush(true).await; // the user asked to sync: ignore the backoff
    let posts: Vec<_> = api.calls().into_iter().filter(|c| c.method == "POST").collect();
    assert_eq!(posts.len(), 2);
    assert!(posts.iter().all(|c| c.header("idempotency-key") == Some(key.as_str())));
    assert_eq!(op_state(&sync, &id).0, "acknowledged");
}

#[tokio::test]
async fn sends_in_causal_order_and_holds_later_operations_while_one_retries() {
    let (sync, api, _) = service(Arc::new(|call: &ApiCall| match call.method.as_str() {
        "POST" => Ok((503, json!({ "message": "busy" }))),
        "PATCH" => Ok((200, task("task_B", "x", 2))),
        _ => replay(),
    }));
    sync.store.apply_server_task(&server_task("task_B", "B", 1)).unwrap();
    api.set_signed_in(false);
    let created = sync.create_task(P, &TaskInput { title: "first".into(), ..Default::default() }).unwrap();
    sync.update_task(P, "task_B", &TaskPatch { title: Some("second".into()), ..Default::default() }).unwrap();
    api.set_signed_in(true);
    sync.flush(true).await;
    sync.flush(true).await;
    let calls = api.calls();
    assert_eq!(calls.iter().filter(|c| c.method == "POST").count(), 2);
    assert_eq!(calls.iter().filter(|c| c.method == "PATCH").count(), 0, "the later operation waits for the earlier one");
    assert_eq!(op_state(&sync, &created).1, 2);
    assert_eq!(op_state(&sync, "task_B").0, "pending");
}

#[tokio::test]
async fn marks_version_conflicts_and_replaces_optimistic_state() {
    let (sync, api, changes) = service(Arc::new(|call: &ApiCall| match call.method.as_str() {
        "PATCH" => Ok((409, json!({ "message": "Version mismatch" }))),
        "GET" if call.route.ends_with("/tasks/task_B") => Ok((200, task("task_B", "Server title", 5))),
        _ => replay(),
    }));
    sync.store.apply_server_task(&server_task("task_B", "B", 4)).unwrap();
    api.set_signed_in(false);
    sync.update_task(P, "task_B", &TaskPatch { title: Some("Mine".into()), description: Some(None), ..Default::default() }).unwrap();
    assert_eq!(sync.store.get_task("task_B").unwrap().unwrap().title, "Mine");
    api.set_signed_in(true);
    sync.flush(false).await;
    let patch = api.calls().into_iter().find(|c| c.method == "PATCH").unwrap();
    assert_eq!(patch.header("if-match"), Some("\"4\""));
    let body = patch.body.unwrap();
    assert!(body.get("expected_version").is_none());
    assert_eq!(body["description"], Value::Null, "an explicit null clears the description");
    assert_eq!(op_state(&sync, "task_B").0, "conflict");
    let row = sync.store.get_task("task_B").unwrap().unwrap();
    assert_eq!((row.title.as_str(), row.origin.as_str(), row.version), ("Server title", "server", 5));
    assert!(changes.lock().iter().any(|c| c.kind == "conflict" && c.message.as_deref() == Some("Version mismatch")));
}

#[tokio::test]
async fn rolls_back_a_rejected_create_and_waits_for_sign_in_on_401() {
    let status = Arc::new(AtomicUsize::new(401));
    let s = status.clone();
    let (sync, _api, _) = service(Arc::new(move |call: &ApiCall| match call.method.as_str() {
        "POST" => Ok((s.load(Ordering::SeqCst) as u16, json!({ "message": "nope" }))),
        "GET" if call.route.contains("/tasks/") => Ok((404, json!({}))),
        _ => replay(),
    }));
    let id = sync.create_task(P, &TaskInput { title: "x".into(), ..Default::default() }).unwrap();
    sync.flush(false).await;
    let (state, attempts, _, _) = op_state(&sync, &id);
    assert_eq!((state.as_str(), attempts), ("pending", 0), "401 keeps the command for the next sign-in");

    status.store(400, Ordering::SeqCst);
    sync.flush(false).await;
    assert_eq!(op_state(&sync, &id).0, "rejected");
    assert!(sync.store.get_task(&id).unwrap().is_none(), "the optimistic row is rolled back");
    let failed = sync.get_project(P).unwrap().unwrap().failed_operations;
    assert_eq!(failed[0].last_error.as_deref(), Some("nope"));
}

#[tokio::test]
async fn sets_an_operation_aside_after_the_last_attempt() {
    let (sync, api, changes) = service(Arc::new(|call: &ApiCall| match call.method.as_str() {
        "POST" => Err("fetch failed".into()),
        _ => replay(),
    }));
    api.set_signed_in(false);
    let id = sync.create_task(P, &TaskInput { title: "x".into(), ..Default::default() }).unwrap();
    sync.store.db().with(|c| c.execute("UPDATE sync_outbox SET attempt_count = ?1", [MAX_ATTEMPTS - 1])).unwrap();
    api.set_signed_in(true);
    sync.flush(true).await;
    assert_eq!(op_state(&sync, &id).0, "dead_letter");
    assert!(changes.lock().iter().any(|c| c.kind == "conflict"));
}

#[tokio::test]
async fn syncs_by_replay_and_drops_projects_the_user_lost_access_to() {
    let gone = Arc::new(AtomicBool::new(false));
    let g = gone.clone();
    let (sync, _api, _) = service(Arc::new(move |call: &ApiCall| {
        if g.load(Ordering::SeqCst) {
            return Ok((404, json!({})));
        }
        assert!(call.route.ends_with("/sync/bootstrap?after=0"), "{}", call.route);
        Ok((200, json!({ "mode": "REPLAY", "head_sequence": 2, "events": [
            { "event_id": "e1", "project_id": P, "sequence": 1, "event_type": "task.created", "payload": { "task": task("task_A", "A", 1) } },
            { "event_id": "e2", "project_id": P, "sequence": 2, "event_type": "task.created", "payload": { "task": task("task_B", "B", 1) } }
        ] })))
    }));
    sync.sync_project(P).await;
    assert_eq!(sync.store.list_tasks(P).unwrap().len(), 2);
    assert_eq!(sync.store.get_state(P).unwrap().unwrap().connection_state, "synced");
    gone.store(true, Ordering::SeqCst);
    sync.sync_project(P).await;
    assert!(sync.store.get_project(P).unwrap().is_none());
    assert!(sync.store.list_tasks(P).unwrap().is_empty());
}

#[tokio::test]
async fn retries_adding_a_member_once_after_a_transient_failure() {
    let posts = Arc::new(AtomicUsize::new(0));
    let p = posts.clone();
    let (sync, _api, _) = service(Arc::new(move |call: &ApiCall| match call.method.as_str() {
        "POST" => match p.fetch_add(1, Ordering::SeqCst) {
            0 => Ok((503, json!({ "message": "busy" }))),
            _ => Ok((201, json!({}))),
        },
        _ => Ok((200, json!([{ "user_id": "usr_2", "email": "bo@example.com", "display_name": "Bo", "role": "developer", "status": "active", "joined_at": "x" }]))),
    }));
    let members = sync.add_member(P, "bo@example.com", "developer").await.unwrap();
    assert_eq!((posts.load(Ordering::SeqCst), members.len()), (2, 1));

    // A dropped connection whose first attempt landed: the retry's "already a member" is success.
    let tries = Arc::new(AtomicUsize::new(0));
    let t = tries.clone();
    let (sync, _api, _) = service(Arc::new(move |call: &ApiCall| match call.method.as_str() {
        "POST" => match t.fetch_add(1, Ordering::SeqCst) {
            0 => Err("socket hang up".into()),
            _ => Ok((409, json!({ "message": "That user is already a member of this project." }))),
        },
        _ => Ok((200, json!([]))),
    }));
    assert!(sync.add_member(P, "bo@example.com", "developer").await.is_ok());

    // Client errors are not retried.
    let tries = Arc::new(AtomicUsize::new(0));
    let t = tries.clone();
    let (sync, _api, _) = service(Arc::new(move |_: &ApiCall| {
        t.fetch_add(1, Ordering::SeqCst);
        Ok((400, json!({ "message": "Invalid email." })))
    }));
    assert_eq!(sync.add_member(P, "bo@example.com", "developer").await.unwrap_err(), "Invalid email.");
    assert_eq!(tries.load(Ordering::SeqCst), 1);
}

// ------------------------------------------------------------------ realtime

#[derive(Default)]
struct TestHost {
    url: String,
    cursor: AtomicI64,
    applied: Mutex<Vec<i64>>,
    resyncs: Mutex<Vec<String>>,
    revoked: Mutex<Vec<String>>,
    statuses: Mutex<Vec<&'static str>>,
    presence: Mutex<Vec<(String, usize)>>,
    docs: Mutex<Vec<Value>>,
    refreshes: AtomicUsize,
    /// How many of the next refreshes fail (the server is unreachable while it restarts).
    failing_refreshes: AtomicUsize,
    label: Mutex<Option<String>>,
}

#[async_trait]
impl RealtimeHost for TestHost {
    fn api_url(&self) -> String {
        self.url.clone()
    }
    fn is_signed_in(&self) -> bool {
        true
    }
    async fn access_token(&self) -> Result<String, String> {
        Ok("access-token-abcdefghijklmnopqrstuvwxyz".into())
    }
    async fn refresh_session(&self) -> bool {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        self.failing_refreshes.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_err()
    }
    fn cursor(&self, _: &str) -> i64 {
        self.cursor.load(Ordering::SeqCst)
    }
    fn apply_events(&self, _: &str, events: &[ServerEvent]) -> Option<i64> {
        for e in events {
            let cursor = self.cursor.load(Ordering::SeqCst);
            if e.sequence <= cursor {
                continue;
            }
            if e.sequence != cursor + 1 {
                return Some(cursor + 1);
            }
            self.cursor.store(e.sequence, Ordering::SeqCst);
            self.applied.lock().push(e.sequence);
        }
        None
    }
    fn resync(&self, project_id: &str) {
        self.resyncs.lock().push(project_id.into());
    }
    fn revoked(&self, project_id: &str) {
        self.revoked.lock().push(project_id.into());
    }
    fn on_status(&self, status: &'static str) {
        self.statuses.lock().push(status);
    }
    fn on_presence(&self, project_id: &str, members: Vec<Value>) {
        self.presence.lock().push((project_id.into(), members.len()));
    }
    fn on_doc_message(&self, message: Value) {
        self.docs.lock().push(message);
    }
    fn device_label(&self) -> Option<String> {
        self.label.lock().clone()
    }
}

type Ws = WebSocketStream<tokio::net::TcpStream>;

async fn ws_server() -> (String, tokio::sync::mpsc::UnboundedReceiver<Ws>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            if let Ok(ws) = tokio_tungstenite::accept_async(socket).await {
                let _ = tx.send(ws);
            }
        }
    });
    (url, rx)
}

async fn next_conn(rx: &mut tokio::sync::mpsc::UnboundedReceiver<Ws>) -> Ws {
    tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("client connects").unwrap()
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("frame").unwrap().unwrap();
        if let Message::Text(text) = frame {
            return serde_json::from_str(text.as_str()).unwrap();
        }
    }
}

async fn send(ws: &mut Ws, value: Value) {
    ws.send(Message::Text(value.to_string().into())).await.unwrap();
}

async fn eventually(what: &str, check: impl Fn() -> bool) {
    for _ in 0..300 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for: {what}");
}

/// hello → auth.ok → subscribe → subscribe.ok → sync.resume; returns the resume cursor.
async fn handshake(ws: &mut Ws) -> i64 {
    let hello = recv(ws).await;
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["protocol_version"], 1);
    assert_eq!(hello["access_token"], "access-token-abcdefghijklmnopqrstuvwxyz");
    send(ws, json!({ "type": "auth.ok", "session_id": "ses_x", "user_id": "usr_1", "heartbeat_interval_ms": 15000 })).await;
    let subscribe = recv(ws).await;
    assert_eq!(subscribe, json!({ "type": "subscribe", "channel": format!("project:{P}") }));
    send(ws, json!({ "type": "subscribe.ok", "channel": format!("project:{P}"), "head_sequence": 9 })).await;
    let resume = recv(ws).await;
    assert_eq!((resume["type"].as_str(), resume["project_id"].as_str()), (Some("sync.resume"), Some(P)));
    resume["after_sequence"].as_i64().unwrap()
}

fn ev(sequence: i64) -> Value {
    json!({ "event_id": format!("e{sequence}"), "project_id": P, "sequence": sequence, "event_type": "task.updated", "payload": {} })
}

#[test]
fn derives_the_websocket_url_from_the_api_url() {
    assert_eq!(websocket_url("http://127.0.0.1:4000/"), "ws://127.0.0.1:4000/realtime");
    assert_eq!(websocket_url("https://api.conflux.dev"), "wss://api.conflux.dev/realtime");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resumes_from_the_cursor_detects_gaps_tracks_presence_and_reconnects() {
    let (url, mut conns) = ws_server().await;
    let host = Arc::new(TestHost { url, ..Default::default() });
    host.cursor.store(7, Ordering::SeqCst);
    let rt = Realtime::new(host.clone());
    rt.watch(P);

    let mut ws = next_conn(&mut conns).await;
    assert_eq!(handshake(&mut ws).await, 7, "resumes after the local cursor");
    send(&mut ws, json!({ "type": "event.batch", "project_id": P, "from_sequence": 8, "to_sequence": 9, "events": [ev(8), ev(9)], "caught_up": true })).await;
    eventually("replayed events applied", || host.applied.lock().clone() == vec![8, 9]).await;
    assert!(rt.is_live(P));
    assert_eq!(rt.status(), "live");

    send(&mut ws, json!({ "type": "presence", "project_id": P, "members": [{ "connection_id": "c1", "user_id": "usr_2", "status": "active" }] })).await;
    eventually("presence tracked", || rt.presence_for(P).len() == 1).await;
    send(&mut ws, json!({ "type": "presence.update", "project_id": P, "member": { "connection_id": "c2", "user_id": "usr_3", "status": "idle" } })).await;
    eventually("presence update", || rt.presence_for(P).len() == 2).await;
    send(&mut ws, json!({ "type": "presence.left", "project_id": P, "connection_id": "c1" })).await;
    eventually("presence left", || rt.presence_for(P).len() == 1).await;

    // A live event after a gap falls back to the REST bootstrap.
    let mut gap = ev(12);
    gap["type"] = json!("event");
    send(&mut ws, gap).await;
    eventually("gap triggers a resync", || host.resyncs.lock().len() == 1).await;
    send(&mut ws, json!({ "type": "sync.snapshot_required", "project_id": P, "head_sequence": 40 })).await;
    eventually("snapshot triggers a resync", || host.resyncs.lock().len() == 2).await;

    // Collaborative document frames go to collab, keyed by document.
    send(&mut ws, json!({ "type": "error", "code": "FORBIDDEN", "message": "x", "details": { "document_id": DOC } })).await;
    eventually("doc error routed", || host.docs.lock().first().is_some_and(|m| m["document_id"] == DOC)).await;

    // The server drops: presence clears, then the client reconnects and resumes from the cursor.
    drop(ws);
    eventually("presence cleared on disconnect", || host.presence.lock().last() == Some(&(P.to_string(), 0))).await;
    let mut ws = next_conn(&mut conns).await;
    assert_eq!(handshake(&mut ws).await, 9);

    // Token rejected: refresh once, then reconnect immediately.
    ws.send(Message::Close(Some(CloseFrame { code: CloseCode::from(4401), reason: "authentication failed".into() }))).await.unwrap();
    let mut ws = next_conn(&mut conns).await;
    assert_eq!(recv(&mut ws).await["type"], "hello");
    assert_eq!(host.refreshes.load(Ordering::SeqCst), 1);

    rt.stop();
    assert_eq!(rt.status(), "disconnected");
    assert!(host.statuses.lock().contains(&"live"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refresh_that_fails_while_the_server_restarts_backs_off_and_reconnects() {
    let (url, mut conns) = ws_server().await;
    let host = Arc::new(TestHost { url, ..Default::default() });
    let rt = Realtime::new(host.clone());
    rt.watch(P);
    let mut ws = next_conn(&mut conns).await;
    handshake(&mut ws).await;

    // The server restarted with a new signing key and is still coming up: the token is
    // rejected and the refresh fails. The connection must not stay down for good.
    host.failing_refreshes.store(1, Ordering::SeqCst);
    ws.send(Message::Close(Some(CloseFrame { code: CloseCode::from(4401), reason: "authentication failed".into() }))).await.unwrap();
    eventually("refresh attempted", || host.refreshes.load(Ordering::SeqCst) == 1).await;
    assert_eq!(rt.status(), "connecting", "still trying, not disconnected");
    let mut ws = next_conn(&mut conns).await;
    handshake(&mut ws).await;
    send(&mut ws, json!({ "type": "event.batch", "project_id": P, "from_sequence": 1, "to_sequence": 1, "events": [ev(1)], "caught_up": true })).await;
    eventually("live again", || rt.status() == "live").await;

    rt.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn throttles_presence_and_reports_revoked_subscriptions() {
    let (url, mut conns) = ws_server().await;
    let host = Arc::new(TestHost { url, ..Default::default() });
    let rt = Realtime::new(host.clone());
    rt.watch(P);
    let mut ws = next_conn(&mut conns).await;
    handshake(&mut ws).await;
    eventually("live", || rt.status() == "live").await;

    rt.update_presence(P, "active", Some(Some("src/a.ts".into())), None);
    rt.update_presence(P, "active", Some(Some("src/b.ts".into())), Some(Some(json!({ "line": 3, "column": 1 }))));
    rt.update_presence(P, "idle", Some(None), None);
    let first = recv(&mut ws).await;
    assert_eq!((first["type"].as_str(), first["active_file"].as_str()), (Some("presence.update"), Some("src/a.ts")));
    assert!(first.get("cursor").is_none(), "absent fields are not sent");
    let latest = recv(&mut ws).await;
    assert_eq!((latest["status"].as_str(), latest["active_file"].clone()), (Some("idle"), Value::Null), "only the latest state follows");

    send(&mut ws, json!({ "type": "subscription.revoked", "channel": format!("project:{P}") })).await;
    eventually("revoked", || host.revoked.lock().as_slice() == [P.to_string()]).await;
    rt.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sends_what_this_device_s_agents_are_doing_with_presence() {
    let (url, mut conns) = ws_server().await;
    let host = Arc::new(TestHost { url, ..Default::default() });
    let rt = Realtime::new(host.clone());
    rt.watch(P);
    let mut ws = next_conn(&mut conns).await;
    handshake(&mut ws).await;
    eventually("live", || rt.status() == "live").await;

    let agents = vec![json!({ "agent_id": "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV", "current_file": "src/a.ts", "current_tool": "write_file" })];
    rt.update_agents(P, agents.clone());
    let first = recv(&mut ws).await;
    assert_eq!((first["type"].as_str(), first["project_id"].as_str(), first["status"].as_str()), (Some("presence.update"), Some(P), Some("active")));
    assert_eq!(first["agents"], json!(agents));
    tokio::time::sleep(Duration::from_millis(150)).await;
    // The member's own updates carry the agents along.
    rt.update_presence(P, "idle", Some(Some("README.md".into())), None);
    let next = recv(&mut ws).await;
    assert_eq!((next["status"].as_str(), next["active_file"].as_str()), (Some("idle"), Some("README.md")));
    assert_eq!(next["agents"], json!(agents));
    tokio::time::sleep(Duration::from_millis(150)).await;
    rt.update_agents(P, vec![]);
    let cleared = recv(&mut ws).await;
    assert_eq!((cleared["agents"].clone(), cleared["status"].as_str()), (json!([]), Some("idle")), "the member's own state is kept");
    rt.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presence_carries_the_person_s_own_device_label_and_its_removal() {
    let (url, mut conns) = ws_server().await;
    let host = Arc::new(TestHost { url, ..Default::default() });
    let rt = Realtime::new(host.clone());
    rt.watch(P);
    let mut ws = next_conn(&mut conns).await;
    handshake(&mut ws).await;
    eventually("live", || rt.status() == "live").await;

    // Off by default: stated as none.
    rt.update_presence(P, "active", Some(Some("src/a.ts".into())), None);
    let first = recv(&mut ws).await;
    assert_eq!(first["device_label"], Value::Null);
    // The person sets a label: every project with presence says it again, with its own state.
    *host.label.lock() = Some("Desktop · Bengaluru".into());
    tokio::time::sleep(Duration::from_millis(150)).await;
    rt.republish_presence();
    let labelled = recv(&mut ws).await;
    assert_eq!((labelled["device_label"].as_str(), labelled["active_file"].as_str()), (Some("Desktop · Bengaluru"), Some("src/a.ts")));
    // Agents' updates carry it too; removing it is sent as null.
    tokio::time::sleep(Duration::from_millis(150)).await;
    rt.update_agents(P, vec![]);
    assert_eq!(recv(&mut ws).await["device_label"], "Desktop · Bengaluru");
    *host.label.lock() = None;
    tokio::time::sleep(Duration::from_millis(150)).await;
    rt.republish_presence();
    assert_eq!(recv(&mut ws).await["device_label"], Value::Null);
    rt.stop();
}

// ------------------------------------------------------------------ collab

#[derive(Default)]
struct TestTransport {
    live: AtomicBool,
    sent: Mutex<Vec<Value>>,
}

impl CollabTransport for TestTransport {
    fn send(&self, message: Value) -> bool {
        if !self.live.load(Ordering::SeqCst) {
            return false;
        }
        self.sent.lock().push(message);
        true
    }
    fn is_live(&self) -> bool {
        self.live.load(Ordering::SeqCst)
    }
}

fn docs_api(can_edit: bool) -> Arc<FakeApi> {
    FakeApi::new(Arc::new(move |_: &ApiCall| Ok((200, json!({ "document_id": DOC, "created": false, "can_edit": can_edit })))))
}

/// An edit as the renderer's Y.Doc would produce it (the `update` event payload).
fn renderer_edit(state: &str, text: &str) -> String {
    let doc = yrs::Doc::new();
    collab::apply_update(&doc, &collab::unb64(state).unwrap()).unwrap();
    let before = doc.transact().state_vector();
    let content = doc.get_or_insert_text("content");
    {
        let mut txn = doc.transact_mut();
        let len = content.len(&txn);
        content.insert(&mut txn, len, text);
    }
    collab::b64(&collab::encode_state(&doc, Some(&before)))
}

fn text_of(state: &[u8]) -> String {
    let doc = yrs::Doc::new();
    collab::apply_update(&doc, state).unwrap();
    let content = doc.get_or_insert_text("content");
    let txn = doc.transact();
    content.get_string(&txn)
}

#[test]
fn yrs_updates_round_trip_through_base64_and_match_the_yjs_wire_format() {
    let a = yrs::Doc::new();
    let text = a.get_or_insert_text("content");
    text.insert(&mut a.transact_mut(), 0, "hello");
    let wire = collab::b64(&collab::encode_state(&a, None));
    assert_eq!(text_of(&collab::unb64(&wire).unwrap()), "hello");

    // Bytes Yjs 13 produces for `getText("content").insert(0, "hi")` by client 1
    // (Y.encodeStateAsUpdate, v1): 1 client, 1 struct, client 1, clock 0, ContentString item
    // with a root parent key, empty delete set.
    let mut yjs = vec![1, 1, 1, 0, 4, 1, 7];
    yjs.extend_from_slice(b"content");
    yjs.push(2);
    yjs.extend_from_slice(b"hi");
    yjs.push(0);
    assert_eq!(text_of(&yjs), "hi");
    let empty = collab::encode_state(&yrs::Doc::new(), None);
    assert_eq!(empty, vec![0, 0], "an empty update is two bytes, as in Yjs");
}

#[tokio::test]
async fn keeps_offline_edits_in_sqlite_across_a_restart() {
    let db = Arc::new(Db::memory().unwrap());
    let transport = Arc::new(TestTransport::default());
    let first = Collab::new(db.clone(), docs_api(true), transport.clone(), Arc::new(|_| {}));
    let opened = first.open(P, "src/a.ts").await.unwrap();
    first.apply_local(DOC, &renderer_edit(&opened.state, "offline work\n")).unwrap();
    first.dispose();
    drop(first);

    let second = Collab::new(db, docs_api(true), transport.clone(), Arc::new(|_| {}));
    let reopened = second.open(P, "src/a.ts").await.unwrap();
    assert_eq!(text_of(&collab::unb64(&reopened.state).unwrap()), "offline work\n");
    assert!(transport.sent.lock().is_empty());
}

#[tokio::test]
async fn rejoins_with_its_state_vector_and_sends_what_the_server_lacks() {
    let transport = Arc::new(TestTransport::default());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    let client = Collab::new(Arc::new(Db::memory().unwrap()), docs_api(true), transport.clone(), Arc::new(move |ev| e.lock().push(ev)));
    let opened = client.open(P, "src/a.ts").await.unwrap();
    client.apply_local(DOC, &renderer_edit(&opened.state, "local\n")).unwrap();
    assert!(transport.sent.lock().is_empty(), "offline: nothing sent");

    transport.live.store(true, Ordering::SeqCst);
    client.rejoin_all();
    let join = transport.sent.lock()[0].clone();
    assert_eq!((join["type"].as_str(), join["document_id"].as_str()), (Some("doc.join"), Some(DOC)));
    assert!(join["state_vector"].as_str().is_some());

    // The server knew nothing: it replies with an empty diff and its (empty) state vector.
    let empty = yrs::Doc::new();
    client.handle_message(&json!({ "type": "doc.sync", "document_id": DOC, "update": collab::b64(&collab::encode_state(&empty, None)),
        "state_vector": collab::b64(&collab::encode_state_vector(&empty)), "can_edit": true }));
    let push = transport.sent.lock().iter().find(|m| m["type"] == "doc.update").cloned().unwrap();
    assert_eq!(text_of(&collab::unb64(push["update"].as_str().unwrap()).unwrap()), "local\n");
    assert!(events.lock().contains(&CollabEvent::Status { document_id: DOC.into(), live: true, can_edit: true }));

    // Remote updates are applied and forwarded to the renderer.
    let remote = yrs::Doc::new();
    remote.get_or_insert_text("content").insert(&mut remote.transact_mut(), 0, "from bob ");
    let update = collab::b64(&collab::encode_state(&remote, None));
    client.handle_message(&json!({ "type": "doc.update", "document_id": DOC, "update": update }));
    assert!(events.lock().contains(&CollabEvent::Remote { document_id: DOC.into(), update, agent: None }));
}

#[tokio::test]
async fn ignores_local_edits_on_view_only_documents() {
    let transport = Arc::new(TestTransport { live: AtomicBool::new(true), ..Default::default() });
    let client = Collab::new(Arc::new(Db::memory().unwrap()), docs_api(false), transport.clone(), Arc::new(|_| {}));
    let opened = client.open(P, "src/a.ts").await.unwrap();
    assert!(!opened.can_edit);
    let empty = yrs::Doc::new();
    client.handle_message(&json!({ "type": "doc.sync", "document_id": DOC, "update": collab::b64(&collab::encode_state(&empty, None)),
        "state_vector": collab::b64(&collab::encode_state_vector(&empty)), "can_edit": false }));
    client.apply_local(DOC, &renderer_edit(&opened.state, "nope")).unwrap();
    assert_eq!(transport.sent.lock().iter().filter(|m| m["type"] == "doc.update").count(), 0);
}

// ------------------------------------------------------------------ live agent edits (slice 5)

const AGENT: &str = "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV";

/// The gateway's document side, answering asynchronously like a socket: joins get the server
/// state, updates are applied and acknowledged, or agent edits refused with `refuse` (a code).
struct DocServer {
    collab: Mutex<std::sync::Weak<Collab>>,
    doc: Mutex<yrs::Doc>,
    live: AtomicBool,
    can_edit: bool,
    refuse: Option<&'static str>,
    sent: Mutex<Vec<Value>>,
    /// Answers to updates (ack or refusal) arrive this late; the update itself is applied at
    /// once, as the gateway persists it before answering.
    answer_delay: Mutex<Duration>,
}

impl DocServer {
    fn new(text: &str, can_edit: bool, refuse: Option<&'static str>) -> Arc<Self> {
        let doc = yrs::Doc::new();
        doc.get_or_insert_text("content").insert(&mut doc.transact_mut(), 0, text);
        Arc::new(Self {
            collab: Mutex::new(std::sync::Weak::new()),
            doc: Mutex::new(doc),
            live: AtomicBool::new(true),
            can_edit,
            refuse,
            sent: Mutex::default(),
            answer_delay: Mutex::new(Duration::ZERO),
        })
    }
    fn attach(&self, collab: &Arc<Collab>) {
        *self.collab.lock() = Arc::downgrade(collab);
    }
    fn text(&self) -> String {
        text_of(&collab::encode_state(&self.doc.lock(), None))
    }
    fn pushes(&self) -> Vec<Value> {
        self.sent.lock().iter().filter(|m| m["type"] == "doc.update").cloned().collect()
    }
}

impl CollabTransport for DocServer {
    fn send(&self, message: Value) -> bool {
        if !self.live.load(Ordering::SeqCst) {
            return false;
        }
        self.sent.lock().push(message.clone());
        let doc_id = message["document_id"].clone();
        let reply = match message["type"].as_str() {
            Some("doc.join") => {
                let sv = yrs::StateVector::decode_v1(&collab::unb64(message["state_vector"].as_str().unwrap()).unwrap()).unwrap();
                let doc = self.doc.lock();
                Some(json!({ "type": "doc.sync", "document_id": doc_id, "update": collab::b64(&collab::encode_state(&doc, Some(&sv))),
                    "state_vector": collab::b64(&collab::encode_state_vector(&doc)), "can_edit": self.can_edit }))
            }
            Some("doc.update") => match (self.refuse, message.get("agent_id")) {
                (Some(code), Some(agent)) => Some(json!({ "type": "error", "code": code, "message": "The agent does not hold a claim on this file.",
                    "document_id": doc_id, "details": { "document_id": doc_id, "update_id": message["update_id"], "agent_id": agent } })),
                _ => {
                    collab::apply_update(&self.doc.lock(), &collab::unb64(message["update"].as_str().unwrap()).unwrap()).unwrap();
                    Some(json!({ "type": "doc.ack", "document_id": doc_id, "update_id": message.get("update_id").cloned().unwrap_or(Value::Null), "seq": 1 }))
                }
            },
            _ => None,
        };
        if let Some(reply) = reply {
            let collab = self.collab.lock().clone();
            let delay = if message["type"] == "doc.update" { *self.answer_delay.lock() } else { Duration::ZERO };
            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                if let Some(c) = collab.upgrade() {
                    c.handle_message(&reply);
                }
            });
        }
        true
    }
    fn is_live(&self) -> bool {
        self.live.load(Ordering::SeqCst)
    }
}

fn agent_client(server: &Arc<DocServer>, api: Arc<FakeApi>) -> (Arc<Collab>, Arc<Mutex<Vec<CollabEvent>>>, Arc<Db>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    let db = Arc::new(Db::memory().unwrap());
    let client = Collab::new(db.clone(), api, server.clone(), Arc::new(move |ev| e.lock().push(ev)));
    server.attach(&client);
    (client, events, db)
}

fn edit<'a>(before: &'a str, after: &'a str) -> collab::AgentEdit<'a> {
    collab::AgentEdit { project_id: P, path: "src/a.ts", before, after, agent_id: AGENT }
}

#[tokio::test]
async fn an_agent_write_reaches_the_shared_document_as_minimal_edits_and_keeps_teammates_unsaved_work() {
    let base: String = (1..=200).map(|i| format!("line {i}\n")).collect();
    // The shared document: the file as it was, plus a teammate's unsaved line at the top.
    let server = DocServer::new(&format!("// teammate: reviewing\n{base}"), true, None);
    let api = docs_api(true);
    let (client, events, db) = agent_client(&server, api.clone());

    let after = base.replace("line 120\n", "line 120 // checked by the agent\n");
    assert_eq!(client.push_agent_edit(edit(&base, &after)).await, collab::PushOutcome::Shared);
    assert_eq!(server.text(), format!("// teammate: reviewing\n{after}"));

    // One small update (not the whole file rewritten), tagged with the agent.
    let pushes = server.pushes();
    assert_eq!(pushes.len(), 1);
    assert_eq!(pushes[0]["agent_id"], AGENT);
    assert!(pushes[0]["update_id"].as_str().unwrap().starts_with("agent-"));
    let bytes = collab::unb64(pushes[0]["update"].as_str().unwrap()).unwrap();
    assert!(bytes.len() < 120 && base.len() > 1500, "update of {} bytes", bytes.len());
    // The document was only looked up, never created, and left once the push was confirmed.
    let calls = api.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!((calls[0].route.as_str(), calls[0].body.as_ref().unwrap()["create"].as_bool()), ("/projects/proj_01ARZ3NDEKTSV4RRFFQ69G5FAV/documents", Some(false)));
    assert!(server.sent.lock().iter().any(|m| m["type"] == "doc.leave"));
    // Nobody had the file open on this device: nothing for the renderer.
    assert!(events.lock().is_empty());
    // The local copy keeps the acknowledged change.
    let stored: Vec<u8> = db.with(|c| c.query_row("SELECT state FROM collab_docs WHERE document_id = ?1", [DOC], |r| r.get(0))).unwrap();
    assert_eq!(text_of(&stored), server.text());
}

#[tokio::test]
async fn an_open_editor_on_this_device_gets_the_agent_s_change_named_without_another_request() {
    let server = DocServer::new("a\nb\nc\n", true, None);
    let api = docs_api(true);
    let (client, events, _db) = agent_client(&server, api.clone());
    client.open(P, "src/a.ts").await.unwrap();
    assert_eq!(client.push_agent_edit(edit("a\nb\nc\n", "a\nB\nc\n")).await, collab::PushOutcome::Shared);
    assert_eq!(api.calls().len(), 1, "the open document is reused");
    let agent_event = events.lock().iter().find_map(|e| match e {
        CollabEvent::Remote { agent: Some(a), update, .. } => Some((a.clone(), update.clone())),
        _ => None,
    });
    let (origin, update) = agent_event.expect("the editor is told");
    assert_eq!((origin.agent_id.as_str(), origin.user_id.as_str()), (AGENT, "usr_me"));
    assert_eq!(update, server.pushes()[0]["update"].as_str().unwrap());
    // The editor still holds the document: not left.
    assert!(!server.sent.lock().iter().any(|m| m["type"] == "doc.leave"));
}

#[tokio::test]
async fn an_agent_write_is_not_pushed_when_it_cannot_be_shown_safely() {
    // Offline: no request at all.
    let server = DocServer::new("a\n", true, None);
    server.live.store(false, Ordering::SeqCst);
    let api = docs_api(true);
    let (client, _, _) = agent_client(&server, api.clone());
    assert_eq!(client.push_agent_edit(edit("a\n", "b\n")).await, collab::PushOutcome::Offline);
    assert!(api.calls().is_empty());

    // Nobody shares the file: nothing is created or joined.
    let server = DocServer::new("", true, None);
    let missing = FakeApi::new(Arc::new(|_: &ApiCall| Ok((404, json!({ "message": "Nobody shares this file yet." })))));
    let (client, _, _) = agent_client(&server, missing);
    assert_eq!(client.push_agent_edit(edit("a\n", "b\n")).await, collab::PushOutcome::NoDocument);
    assert!(server.sent.lock().is_empty());

    // View-only members never push.
    let server = DocServer::new("a\n", false, None);
    let (client, _, _) = agent_client(&server, docs_api(false));
    assert_eq!(client.push_agent_edit(edit("a\n", "b\n")).await, collab::PushOutcome::ViewOnly);
    assert!(server.pushes().is_empty());

    // A teammate's unsaved edit in the same line: both versions are kept, nothing is overwritten.
    let server = DocServer::new("a\nteammate b\nc\n", true, None);
    let (client, _, _) = agent_client(&server, docs_api(true));
    assert_eq!(client.push_agent_edit(edit("a\nb\nc\n", "a\nagent b\nc\n")).await, collab::PushOutcome::Overlap);
    assert!(server.pushes().is_empty());
    assert_eq!(server.text(), "a\nteammate b\nc\n");

    // Already there (e.g. this device's editor reloaded the file first).
    let server = DocServer::new("a\nB\n", true, None);
    let (client, _, _) = agent_client(&server, docs_api(true));
    assert_eq!(client.push_agent_edit(edit("a\nb\n", "a\nB\n")).await, collab::PushOutcome::UpToDate);
    assert!(server.pushes().is_empty());

    // Too large for one realtime frame.
    let server = DocServer::new("a\n", true, None);
    let (client, _, _) = agent_client(&server, docs_api(true));
    let big = format!("a\n{}", "x".repeat(collab::MAX_AGENT_UPDATE_BYTES + 1));
    assert_eq!(client.push_agent_edit(edit("a\n", &big)).await, collab::PushOutcome::TooLarge);
    assert!(server.pushes().is_empty());
}

#[tokio::test]
async fn a_change_the_server_refuses_never_lingers_in_this_device_s_copy() {
    let server = DocServer::new("a\nb\n", true, Some("CONFLICT"));
    let (client, events, db) = agent_client(&server, docs_api(true));
    let outcome = client.push_agent_edit(edit("a\nb\n", "a\nb\nagent\n")).await;
    assert_eq!(outcome, collab::PushOutcome::Failed("The agent does not hold a claim on this file.".into()));
    assert_eq!(server.text(), "a\nb\n");
    let stored: Vec<u8> = db.with(|c| c.query_row("SELECT state FROM collab_docs WHERE document_id = ?1", [DOC], |r| r.get(0))).unwrap();
    assert_eq!(text_of(&stored), "a\nb\n", "a later sync cannot re-send it untagged");
    assert!(events.lock().is_empty());
    // A refused agent edit does not take an open editor offline.
    let opened = client.open(P, "src/a.ts").await.unwrap();
    for _ in 0..100 {
        if events.lock().iter().any(|e| matches!(e, CollabEvent::Status { live: true, .. })) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let _ = client.push_agent_edit(edit("a\nb\n", "a\nb\nagent\n")).await;
    assert!(!events.lock().iter().any(|e| matches!(e, CollabEvent::Status { live: false, .. })), "{:?}", events.lock());
    assert!(!opened.document_id.is_empty());
}

/// The text the renderer's Y.Doc shows: the state it opened with, then every update it was given.
fn renderer_text(opened: &str, events: &[CollabEvent]) -> String {
    let doc = yrs::Doc::new();
    collab::apply_update(&doc, &collab::unb64(opened).unwrap()).unwrap();
    for event in events {
        if let CollabEvent::Remote { update, .. } = event {
            collab::apply_update(&doc, &collab::unb64(update).unwrap()).unwrap();
        }
    }
    let content = doc.get_or_insert_text("content");
    let txn = doc.transact();
    content.get_string(&txn)
}

/// A teammate (another client) appends `text` to the server's document; returns the update the
/// gateway relays.
fn teammate_appends(server: &DocServer, text: &str) -> String {
    let state = collab::b64(&collab::encode_state(&server.doc.lock(), None));
    let update = renderer_edit(&state, text);
    collab::apply_update(&server.doc.lock(), &collab::unb64(&update).unwrap()).unwrap();
    update
}

async fn synced(events: &Mutex<Vec<CollabEvent>>) {
    eventually("the document syncs", || events.lock().iter().any(|e| matches!(e, CollabEvent::Status { live: true, .. }))).await;
}

#[tokio::test]
async fn a_change_the_server_confirms_late_still_reaches_this_device_s_copy_and_editor() {
    // Seen live (two devices, an overloaded server): the server applied Bob's agent's change
    // after his push stopped waiting, and his copy never got it (the server does not send an
    // update back to its sender). Alice's agent's line, appended after that change, then
    // waited in his copy as an update it could not integrate: never shown in his editor.
    let server = DocServer::new("a\nb\n", true, None);
    let (client, events, db) = agent_client(&server, docs_api(true));
    client.set_push_timeout(Duration::from_millis(100));
    let opened = client.open(P, "src/a.ts").await.unwrap();
    synced(&events).await;
    *server.answer_delay.lock() = Duration::from_millis(800);

    let outcome = client.push_agent_edit(edit("a\nb\n", "a\nb\nagent\n")).await;
    assert_eq!(outcome, collab::PushOutcome::Failed("The server did not confirm the change in time.".into()));
    assert_eq!(server.text(), "a\nb\nagent\n", "the server has it");
    // A teammate's line after the agent's arrives first: it builds on the agent's change, so it
    // waits here until that change is in this copy.
    let teammate = teammate_appends(&server, "teammate\n");
    client.handle_message(&json!({ "type": "doc.update", "document_id": DOC, "update": teammate }));
    assert_eq!(renderer_text(&opened.state, &events.lock()), "a\nb\n");

    // The late acknowledgement brings the agent's change, named as the agent's, and with it the
    // teammate's line.
    eventually("the late answer is applied", || renderer_text(&opened.state, &events.lock()) == "a\nb\nagent\nteammate\n").await;
    let named = events.lock().iter().filter(|e| matches!(e, CollabEvent::Remote { agent: Some(a), .. } if a.agent_id == AGENT)).count();
    assert_eq!(named, 1);
    eventually("persisted", || {
        db.with(|c| c.query_row("SELECT state FROM collab_docs WHERE document_id = ?1", [DOC], |r| r.get::<_, Vec<u8>>(0)))
            .map(|s| text_of(&s) == "a\nb\nagent\nteammate\n")
            .unwrap_or(false)
    })
    .await;

    // The agent's next write builds on the whole document: it lands after the teammate's line.
    *server.answer_delay.lock() = Duration::ZERO;
    client.set_push_timeout(collab::AGENT_JOIN_TIMEOUT);
    assert_eq!(client.push_agent_edit(edit("a\nb\nagent\n", "a\nb\nagent\nmore\n")).await, collab::PushOutcome::Shared);
    assert_eq!(server.text(), "a\nb\nagent\nteammate\nmore\n");
    assert_eq!(renderer_text(&opened.state, &events.lock()), server.text());
}

#[tokio::test]
async fn a_late_refusal_leaves_this_device_s_copy_as_it_was() {
    let server = DocServer::new("a\nb\n", true, Some("CONFLICT"));
    let (client, events, _db) = agent_client(&server, docs_api(true));
    client.set_push_timeout(Duration::from_millis(100));
    let opened = client.open(P, "src/a.ts").await.unwrap();
    synced(&events).await;
    *server.answer_delay.lock() = Duration::from_millis(300);

    let outcome = client.push_agent_edit(edit("a\nb\n", "a\nb\nagent\n")).await;
    assert_eq!(outcome, collab::PushOutcome::Failed("The server did not confirm the change in time.".into()));
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(server.text(), "a\nb\n");
    assert_eq!(renderer_text(&opened.state, &events.lock()), "a\nb\n");
    assert!(!events.lock().iter().any(|e| matches!(e, CollabEvent::Remote { agent: Some(_), .. })));
    assert!(!events.lock().iter().any(|e| matches!(e, CollabEvent::Status { live: false, .. })), "a late refusal does not take the editor offline");
}

#[tokio::test]
async fn remote_agent_edits_carry_a_checked_origin_to_the_renderer() {
    let transport = Arc::new(TestTransport { live: AtomicBool::new(true), ..Default::default() });
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    let client = Collab::new(Arc::new(Db::memory().unwrap()), docs_api(true), transport, Arc::new(move |ev| e.lock().push(ev)));
    client.open(P, "src/a.ts").await.unwrap();
    let remote = yrs::Doc::new();
    remote.get_or_insert_text("content").insert(&mut remote.transact_mut(), 0, "x");
    let update = collab::b64(&collab::encode_state(&remote, None));
    const BOB: &str = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    client.handle_message(&json!({ "type": "doc.update", "document_id": DOC, "update": update, "agent": { "agent_id": AGENT, "user_id": BOB } }));
    // Malformed origins are dropped (the change itself still applies).
    client.handle_message(&json!({ "type": "doc.update", "document_id": DOC, "update": update, "agent": { "agent_id": "agt_<script>", "user_id": BOB } }));
    let agents: Vec<Option<collab::AgentOrigin>> = events
        .lock()
        .iter()
        .filter_map(|e| match e {
            CollabEvent::Remote { agent, .. } => Some(agent.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(agents, vec![Some(collab::AgentOrigin { agent_id: AGENT.into(), user_id: BOB.into() }), None]);
}

// ------------------------------------------------------------------ "use the file on disk for everyone"

#[tokio::test]
async fn a_person_can_make_a_drifted_shared_document_the_file_on_disk_for_everyone() {
    // Seen live: a type defined twice in the shared buffer while the file on disk was right.
    let disk = "export type Discount = { value: number };\nexport const apply = (d: Discount) => d.value;\n";
    let drifted = format!("export type Discount = {{ value: number }};\n{disk}");
    let server = DocServer::new(&drifted, true, None);
    let api = docs_api(true);
    let (client, events, db) = agent_client(&server, api);
    assert!(client.replace_text(DOC, disk).is_err(), "only a document open in an editor here");
    client.open(P, "src\\a.ts").await.unwrap();
    eventually("the document syncs", || events.lock().iter().any(|e| matches!(e, CollabEvent::Remote { .. }))).await;
    assert_eq!(client.document_file(DOC), Some((P.to_string(), "src/a.ts".to_string())));
    // A teammate's copy of the drifted document, to show they converge too.
    let teammate = yrs::Doc::new();
    collab::apply_update(&teammate, &collab::encode_state(&server.doc.lock(), None)).unwrap();
    events.lock().clear();

    let out = client.replace_text(DOC, disk).unwrap();
    assert!(out.edits > 0);
    assert_eq!(server.text(), disk, "the shared document is the file on disk");
    // One small update, made by a person: not tagged with an agent, no agent update id.
    let pushes = server.pushes();
    let push = pushes.last().unwrap();
    assert!(push.get("agent_id").is_none() && push.get("update_id").is_none(), "{push}");
    let bytes = collab::unb64(push["update"].as_str().unwrap()).unwrap();
    assert!(bytes.len() < disk.len(), "minimal edits, not the whole file: {} bytes", bytes.len());
    collab::apply_update(&teammate, &bytes).unwrap();
    assert_eq!(text_of(&collab::encode_state(&teammate, None)), disk, "every collaborator converges");
    // This device's editor gets the same change as a person's (untagged) remote update.
    let given: Vec<CollabEvent> = events.lock().clone();
    assert_eq!(given, vec![CollabEvent::Remote { document_id: DOC.into(), update: push["update"].as_str().unwrap().to_string(), agent: None }]);
    // Already the disk's text: nothing is sent again.
    let before = server.pushes().len();
    assert_eq!(client.replace_text(DOC, disk).unwrap().edits, 0);
    assert_eq!(server.pushes().len(), before);
    // CRLF on disk only: the shared document keeps its own line endings.
    assert_eq!(client.replace_text(DOC, &disk.replace('\n', "\r\n")).unwrap().edits, 0);
    // The local copy keeps it across a restart.
    eventually("persisted", || {
        db.with(|c| c.query_row("SELECT state FROM collab_docs WHERE document_id = ?1", [DOC], |r| r.get::<_, Vec<u8>>(0))).map(|s| text_of(&s) == disk).unwrap_or(false)
    })
    .await;
}

#[tokio::test]
async fn a_view_only_member_or_a_closed_document_cannot_replace_the_shared_text() {
    let server = DocServer::new("a\n", false, None);
    let (client, events, _db) = agent_client(&server, docs_api(false));
    client.open(P, "src/a.ts").await.unwrap();
    eventually("the document syncs", || events.lock().iter().any(|e| matches!(e, CollabEvent::Remote { .. }))).await;
    assert_eq!(client.replace_text(DOC, "b\n").unwrap_err(), "You can only view this shared document.");
    assert_eq!(server.text(), "a\n");
    client.close(DOC);
    assert!(client.document_file(DOC).is_none());
    assert_eq!(client.replace_text(DOC, "b\n").unwrap_err(), "This shared document is not open.");
}

#[tokio::test]
async fn owners_and_admins_turn_sharing_agents_changes_on_and_off() {
    let shared = Arc::new(AtomicBool::new(true));
    let role = Arc::new(Mutex::new("owner"));
    let (s, r) = (shared.clone(), role.clone());
    let (sync, api, _) = service(Arc::new(move |call: &ApiCall| match call.method.as_str() {
        "PATCH" => {
            s.store(call.body.as_ref().unwrap()["share_agent_changes"].as_bool().unwrap(), Ordering::SeqCst);
            Ok((200, json!({ "project_id": P, "share_agent_changes": s.load(Ordering::SeqCst) })))
        }
        _ => Ok((200, json!({ "project_id": P, "share_agent_changes": s.load(Ordering::SeqCst), "your_role": *r.lock() }))),
    }));
    let now = sync.sharing(P).await.unwrap();
    assert_eq!((now.share_agent_changes, now.can_change), (Some(true), true));
    let off = sync.set_sharing(P, false).await.unwrap();
    assert_eq!(off.share_agent_changes, Some(false));
    let patch = api.calls().into_iter().find(|c| c.method == "PATCH").unwrap();
    assert_eq!((patch.route.as_str(), patch.body.clone().unwrap()), (format!("/projects/{P}").as_str(), json!({ "share_agent_changes": false })));
    *role.lock() = "developer";
    assert!(!sync.sharing(P).await.unwrap().can_change, "only owners and admins may change it");
    *role.lock() = "admin";
    assert!(sync.sharing(P).await.unwrap().can_change);

    // An older server that does not know the setting.
    let (old, _, _) = service(Arc::new(|_: &ApiCall| Ok((200, json!({ "project_id": P, "your_role": "owner" })))));
    assert_eq!(old.sharing(P).await.unwrap().share_agent_changes, None);
    assert_eq!(old.set_sharing(P, false).await.unwrap_err(), "The server did not keep the setting.");
    // Refused by the server (not an owner or admin there).
    let (refused, _, _) = service(Arc::new(|_: &ApiCall| Ok((403, json!({ "message": "You do not have permission." })))));
    assert!(refused.set_sharing(P, true).await.is_err());
}
