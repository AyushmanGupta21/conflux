//! Desktop side of collaborative editing (port of `cloud/collabClient.ts`, TASK-COLLAB-008/010).
//!
//! Rust holds the authoritative local document (a `yrs::Doc`, wire-compatible with the
//! server's Yjs v1 updates) for every shared file that is open. It is persisted to SQLite
//! (`collab_docs`) so edits made offline survive a restart, and reconciled with the server
//! through the state-vector exchange on every (re)join: the server sends what we lack, we send
//! what it lacks. The renderer keeps its own Y.Doc bound to the editor and exchanges base64
//! updates with this one over IPC.
//!
//! **Live agent edits** (docs/plans/multi-device-agents.md, slice 5): after a team run writes
//! a file, [`Collab::push_agent_edit`] puts the change into that file's shared document as
//! minimal edits (`textdiff`), tagged with the server agent id, so teammates with the file open
//! watch it appear. Only documents that already exist are touched (someone opened the file as
//! a shared document); the server checks that the agent is the sender's and holds a claim on
//! the file. The disk write stays the agent's source of truth: a push that cannot happen
//! (offline, view only, overlapping unsaved edits, too large) is reported, never retried
//! blindly and never fails the write.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, Options, ReadTxn, StateVector, Text, Transact, Update};

use super::store::DbSource;
use super::textdiff;
use crate::db::now_ms;
use crate::domains::auth::service::encode_component as enc;
use crate::domains::auth::Api;
use crate::services::tasks;

const PERSIST_DEBOUNCE: Duration = Duration::from_millis(400);
const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
/// The shared text of a document (the renderer binds `getText("content")` to Monaco).
pub const TEXT_NAME: &str = "content";
/// Largest agent update pushed live. The realtime gateway closes a socket whose frame exceeds
/// 256 KiB, and base64 adds a third, so this keeps one push well inside one frame.
pub const MAX_AGENT_UPDATE_BYTES: usize = 128 * 1024;
/// How long a push waits for the document's state-vector exchange, and then for the server's
/// acknowledgement, before giving up (the file is already written; only the live view waits).
/// 3 s was too short on a loaded machine: the gateway loads the document and checks the
/// agent's claim in the database first (two-device live test, 2026-11-30).
pub const AGENT_JOIN_TIMEOUT: Duration = Duration::from_secs(10);
/// Agent pushes kept for a late answer at most (the oldest is forgotten first; a rejoin's
/// state-vector exchange still brings back any change the server has).
const MAX_LATE_PUSHES: usize = 32;

pub fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn unb64(text: &str) -> Result<Vec<u8>, String> {
    B64.decode(text).map_err(|_| "The update is not valid base64.".to_string())
}

/// Applies a Yjs v1 update (as produced by `Y.encodeStateAsUpdate` / the `update` event).
pub fn apply_update(doc: &Doc, bytes: &[u8]) -> Result<(), String> {
    let update = Update::decode_v1(bytes).map_err(|_| "The update could not be decoded.".to_string())?;
    doc.transact_mut().apply_update(update).map_err(|_| "The update could not be applied.".to_string())
}

/// `Y.encodeStateAsUpdate(doc, stateVector?)`
pub fn encode_state(doc: &Doc, state_vector: Option<&StateVector>) -> Vec<u8> {
    let empty = StateVector::default();
    doc.transact().encode_state_as_update_v1(state_vector.unwrap_or(&empty))
}

/// `Y.encodeStateVector(doc)`
pub fn encode_state_vector(doc: &Doc) -> Vec<u8> {
    doc.transact().state_vector().encode_v1()
}

/// Sends frames on the realtime socket.
pub trait CollabTransport: Send + Sync {
    /// False when not connected.
    fn send(&self, message: Value) -> bool;
    fn is_live(&self) -> bool;
}

/// The agent an update came from: a server agent id and the member who sent it. From the
/// server it is only a claim the gateway checked (the agent is the sender's and holds a claim
/// on the file); the renderer trusts it only if the team registry agrees.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentOrigin {
    pub agent_id: String,
    pub user_id: String,
}

impl AgentOrigin {
    /// Reads `{ agent_id, user_id }` from a server frame; anything malformed is dropped.
    fn from_frame(value: Option<&Value>) -> Option<Self> {
        let v = value?;
        let agent_id = v.get("agent_id").and_then(Value::as_str)?;
        let user_id = v.get("user_id").and_then(Value::as_str)?;
        (server_id(agent_id, "agt_") && server_id(user_id, "usr_")).then(|| Self { agent_id: agent_id.into(), user_id: user_id.into() })
    }
}

fn server_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase()))
}

/// `collab:remote` (`update`) and `collab:status` (`status`) payload source.
#[derive(Debug, Clone, PartialEq)]
pub enum CollabEvent {
    /// `agent` is set when an agent made the change (another device's, or this device's own).
    Remote { document_id: String, update: String, agent: Option<AgentOrigin> },
    Status { document_id: String, live: bool, can_edit: bool },
}

/// One file write of a team run, to be shown live in the file's shared document.
pub struct AgentEdit<'a> {
    pub project_id: &'a str,
    /// Project-relative, normalised (the claim key).
    pub path: &'a str,
    /// The file before the write (`""` for a new file).
    pub before: &'a str,
    pub after: &'a str,
    /// Server agent id (`agt_…`).
    pub agent_id: &'a str,
}

/// What became of a live agent edit. Only `Shared` and `UpToDate` mean teammates see it.
#[derive(Debug, Clone, PartialEq)]
pub enum PushOutcome {
    Shared,
    /// The shared document already had this text.
    UpToDate,
    /// Nobody shares this file (no document exists): nothing to show.
    NoDocument,
    /// The realtime connection is down.
    Offline,
    /// The document did not sync in time, or the server refused to join it.
    NotJoined,
    /// This member can only view the document.
    ViewOnly,
    /// Someone's unsaved edits in the shared document touch the same text.
    Overlap,
    TooLarge,
    Failed(String),
}

/// Pushes agent edits into shared documents (implemented by [`Collab`]; faked in tests).
#[async_trait]
pub trait AgentDocs: Send + Sync {
    async fn push_agent_edit(&self, edit: AgentEdit<'_>) -> PushOutcome;
}

pub type CollabListener = Arc<dyn Fn(CollabEvent) + Send + Sync>;

#[derive(Debug, Clone, PartialEq)]
pub struct OpenDocument {
    pub document_id: String,
    pub created: bool,
    pub can_edit: bool,
    pub live: bool,
    /// Full local state (base64) for the renderer to initialise its Y.Doc.
    pub state: String,
}

struct Entry {
    document_id: String,
    project_id: String,
    path: String,
    doc: Doc,
    can_edit: bool,
    joined: bool,
    /// The server refused to join (not found / forbidden) since the last join request.
    refused: bool,
    /// Editors in the renderer holding the document open.
    users: u32,
    /// Agent edits being pushed (hold the document without an editor).
    pushers: u32,
    persist_scheduled: bool,
}

pub struct Collab {
    me: Weak<Collab>,
    db: Arc<dyn DbSource>,
    api: Arc<dyn Api>,
    transport: Arc<dyn CollabTransport>,
    docs: Mutex<HashMap<String, Entry>>,
    listener: CollabListener,
    /// Woken on every `doc.sync` and join refusal (agent pushes wait for their document).
    synced: tokio::sync::Notify,
    /// Agent pushes waiting for the server's `doc.ack` (or error), by update id.
    acks: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<(), String>>>>,
    /// Agent pushes that stopped waiting before the server answered (oldest first).
    late: Mutex<VecDeque<LatePush>>,
    /// How long a push waits to join, then for its acknowledgement ([`AGENT_JOIN_TIMEOUT`]).
    push_timeout: Mutex<Duration>,
}

/// An agent push the server had not answered when the push stopped waiting. The server applies
/// an update before acknowledging it and never sends it back to its sender, so a late `doc.ack`
/// is the only way this device learns that its own change is in the shared document. Without
/// applying it then, this device's copy would lack the change for as long as the socket stays
/// up, and every later change built on it (a teammate's line after it, this agent's next
/// write) would wait in the copy as an update it cannot integrate: never shown in the editor.
struct LatePush {
    update_id: String,
    document_id: String,
    update: Vec<u8>,
    origin: AgentOrigin,
}

/// Who holds an open document.
#[derive(Clone, Copy, PartialEq)]
enum Holder {
    Editor,
    Pusher,
}

impl Collab {
    pub fn new(db: Arc<dyn DbSource>, api: Arc<dyn Api>, transport: Arc<dyn CollabTransport>, listener: CollabListener) -> Arc<Self> {
        Arc::new_cyclic(|me| Collab {
            me: me.clone(),
            db,
            api,
            transport,
            docs: Mutex::new(HashMap::new()),
            listener,
            synced: tokio::sync::Notify::new(),
            acks: Mutex::default(),
            late: Mutex::default(),
            push_timeout: Mutex::new(AGENT_JOIN_TIMEOUT),
        })
    }

    /// Tests: a shorter wait than [`AGENT_JOIN_TIMEOUT`] for agent pushes.
    #[cfg(test)]
    pub fn set_push_timeout(&self, timeout: Duration) {
        *self.push_timeout.lock() = timeout;
    }

    /// Resolves the server document for a file, loads local state, and joins if online.
    pub async fn open(&self, project_id: &str, path: &str) -> Result<OpenDocument, String> {
        self.open_as(project_id, path, Holder::Editor).await?.ok_or_else(|| "Could not open the shared document.".to_string())
    }

    /// `Ok(None)`: a pusher asked for a document that does not exist (it is never created).
    async fn open_as(&self, project_id: &str, path: &str, holder: Holder) -> Result<Option<OpenDocument>, String> {
        let route = format!("/projects/{}/documents", enc(project_id));
        let body = match holder {
            Holder::Editor => json!({ "path": path }),
            Holder::Pusher => json!({ "path": path, "create": false }),
        };
        let res = self.api.request("POST", &route, Some(body), vec![]).await?;
        if holder == Holder::Pusher && res.status == 404 {
            return Ok(None);
        }
        if res.status != 200 && res.status != 201 {
            return Err(res.error_message("Could not open the shared document."));
        }
        let document_id = res.data.get("document_id").and_then(Value::as_str).unwrap_or_default().to_string();
        if document_id.is_empty() {
            return Err("Could not open the shared document.".into());
        }
        let created = res.data.get("created").and_then(Value::as_bool).unwrap_or(false);
        let can_edit = res.data.get("can_edit").and_then(Value::as_bool).unwrap_or(false);

        let mut docs = self.docs.lock();
        if !docs.contains_key(&document_id) {
            let doc = Doc::new();
            let stored: Option<Vec<u8>> = self
                .db
                .db()
                .with(|c| c.query_row("SELECT state FROM collab_docs WHERE document_id = ?1", [&document_id], |r| r.get(0)).optional())
                .map_err(|e| {
                    log::error!("reading a shared document failed: {e}");
                    "A local database operation failed.".to_string()
                })?;
            if let Some(state) = stored {
                if let Err(e) = apply_update(&doc, &state) {
                    log::warn!("ignoring an unreadable local copy of a shared document: {e}");
                }
            }
            let entry = Entry {
                document_id: document_id.clone(),
                project_id: project_id.into(),
                path: path.into(),
                doc,
                can_edit,
                joined: false,
                refused: false,
                users: 0,
                pushers: 0,
                persist_scheduled: false,
            };
            docs.insert(document_id.clone(), entry);
        }
        let entry = docs.get_mut(&document_id).expect("inserted above");
        match holder {
            Holder::Editor => entry.users += 1,
            Holder::Pusher => entry.pushers += 1,
        }
        entry.can_edit = can_edit;
        if holder == Holder::Editor || !entry.joined {
            self.join(entry);
        }
        Ok(Some(OpenDocument { document_id, created, can_edit: entry.can_edit, live: entry.joined, state: b64(&encode_state(&entry.doc, None)) }))
    }

    /// An edit made in the renderer (ignored on view-only documents).
    pub fn apply_local(&self, document_id: &str, update: &str) -> Result<(), String> {
        let mut docs = self.docs.lock();
        let Some(entry) = docs.get_mut(document_id) else { return Ok(()) };
        if !entry.can_edit {
            return Ok(());
        }
        apply_update(&entry.doc, &unb64(update)?)?;
        self.schedule_persist(entry);
        // Online: forward to the server. Offline: the state-vector exchange on the next join
        // sends it.
        if entry.joined {
            self.transport.send(json!({ "type": "doc.update", "document_id": document_id, "update": update }));
        }
        Ok(())
    }

    pub fn close(&self, document_id: &str) {
        self.release(document_id, Holder::Editor);
    }

    fn release(&self, document_id: &str, holder: Holder) {
        let mut docs = self.docs.lock();
        let Some(entry) = docs.get_mut(document_id) else { return };
        match holder {
            Holder::Editor => entry.users = entry.users.saturating_sub(1),
            Holder::Pusher => entry.pushers = entry.pushers.saturating_sub(1),
        }
        if entry.users > 0 || entry.pushers > 0 {
            return;
        }
        self.persist_now(entry);
        if entry.joined {
            self.transport.send(json!({ "type": "doc.leave", "document_id": document_id }));
        }
        docs.remove(document_id);
    }

    /// Server frames routed here by the realtime client.
    pub fn handle_message(&self, message: &Value) {
        let Some(document_id) = message.get("document_id").and_then(Value::as_str) else { return };
        // The answer to an agent push: settle it, and never treat it as losing the document.
        let kind = message.get("type").and_then(Value::as_str);
        let update_id = match kind {
            Some("doc.ack") => message.get("update_id"),
            Some("error") => message.pointer("/details/update_id"),
            _ => None,
        }
        .and_then(Value::as_str);
        if let Some(waiter) = update_id.and_then(|id| self.acks.lock().remove(id)) {
            let result = if kind == Some("doc.ack") {
                Ok(())
            } else {
                Err(message.get("message").and_then(Value::as_str).map(|m| crate::domains::checks::truncate_chars(m, 200).to_string()).unwrap_or_else(|| "The server refused the change.".into()))
            };
            let _ = waiter.send(result);
            return;
        }
        // A late answer to a push that stopped waiting: an acknowledged change is in the shared
        // document, so it goes into this device's copy and editor now (see `LatePush`); a
        // refused one is only forgotten (logged below).
        if let Some(late) = update_id.and_then(|id| self.take_late(id)) {
            if kind == Some("doc.ack") {
                log::info!("the server confirmed an agent's live edit after its push stopped waiting; applying it here");
                self.apply_acknowledged(&late.document_id, &late.update, late.origin);
                return;
            }
        }
        let mut events = Vec::new();
        {
            let mut docs = self.docs.lock();
            let Some(entry) = docs.get_mut(document_id) else { return };
            // Agent pushes wait for their document's sync (or refusal).
            self.synced.notify_waiters();
            let update = message.get("update").and_then(Value::as_str).unwrap_or_default();
            match message.get("type").and_then(Value::as_str) {
                Some("doc.sync") => {
                    if let Err(e) = unb64(update).and_then(|bytes| apply_update(&entry.doc, &bytes)) {
                        log::warn!("ignoring an unreadable doc.sync: {e}");
                        return;
                    }
                    self.schedule_persist(entry);
                    events.push(CollabEvent::Remote { document_id: document_id.into(), update: update.into(), agent: None });
                    entry.can_edit = message.get("can_edit") == Some(&Value::Bool(true));
                    entry.joined = true;
                    entry.refused = false;
                    // Second half of the exchange: send what the server is missing (offline edits).
                    let server_vector = message
                        .get("state_vector")
                        .and_then(Value::as_str)
                        .and_then(|s| unb64(s).ok())
                        .and_then(|bytes| StateVector::decode_v1(&bytes).ok())
                        .unwrap_or_default();
                    let missing = encode_state(&entry.doc, Some(&server_vector));
                    if entry.can_edit && missing.len() > 2 {
                        self.transport.send(json!({ "type": "doc.update", "document_id": document_id, "update": b64(&missing) }));
                    }
                    events.push(CollabEvent::Status { document_id: document_id.into(), live: true, can_edit: entry.can_edit });
                }
                Some("doc.update") => {
                    if let Err(e) = unb64(update).and_then(|bytes| apply_update(&entry.doc, &bytes)) {
                        log::warn!("ignoring an unreadable doc.update: {e}");
                        return;
                    }
                    self.schedule_persist(entry);
                    // An agent's change names the agent (checked by the gateway; the renderer
                    // still trusts it only if the team registry agrees).
                    let agent = AgentOrigin::from_frame(message.get("agent"));
                    events.push(CollabEvent::Remote { document_id: document_id.into(), update: update.into(), agent });
                }
                Some("error") => {
                    let code = message.get("code").and_then(Value::as_str);
                    // A late answer to an agent push (its waiter gave up) is about that push only.
                    let about_agent_push = message.pointer("/details/agent_id").is_some();
                    if about_agent_push {
                        let why = message.get("message").and_then(Value::as_str).unwrap_or("");
                        log::warn!("the server refused an agent's live edit after its push stopped waiting ({}): {}", code.unwrap_or("?"), crate::domains::checks::truncate_chars(why, 200));
                    }
                    if matches!(code, Some("NOT_FOUND" | "FORBIDDEN")) && !about_agent_push {
                        entry.joined = false;
                        entry.refused = true;
                        events.push(CollabEvent::Status { document_id: document_id.into(), live: false, can_edit: false });
                    }
                }
                _ => {}
            }
            // A document held only by agent pushes has no editor in the renderer to tell.
            if entry.users == 0 {
                events.clear();
            }
        }
        for event in events {
            (self.listener)(event);
        }
    }

    /// The socket (re)connected: rejoin every open document with our state vector.
    pub fn rejoin_all(&self) {
        let mut docs = self.docs.lock();
        for entry in docs.values_mut() {
            entry.joined = false;
            entry.refused = false;
            self.join(entry);
        }
        drop(docs);
        self.synced.notify_waiters();
    }

    /// The socket dropped: keep editing locally; mark documents offline.
    pub fn disconnected(&self) {
        let events: Vec<CollabEvent> = {
            let mut docs = self.docs.lock();
            docs.values_mut()
                .filter_map(|entry| {
                    entry.joined = false;
                    (entry.users > 0).then(|| CollabEvent::Status { document_id: entry.document_id.clone(), live: false, can_edit: entry.can_edit })
                })
                .collect()
        };
        for event in events {
            (self.listener)(event);
        }
    }

    /// Persists every open document (app exit).
    pub fn dispose(&self) {
        let mut docs = self.docs.lock();
        for entry in docs.values_mut() {
            self.persist_now(entry);
        }
    }

    // ------------------------------------------------------------ live agent edits (slice 5)

    /// Puts a team run's file write into the file's shared document, if one exists, as minimal
    /// edits tagged with the agent. Applied locally only once the server acknowledged it, so a
    /// refused change never lingers in this device's copy (and is never re-sent untagged by a
    /// later state-vector exchange). A push that stops waiting for the answer reports
    /// `Failed`, but if the server acknowledges it later the change is applied here then
    /// (see `LatePush`).
    pub async fn push_agent_edit(&self, edit: AgentEdit<'_>) -> PushOutcome {
        if !self.transport.is_live() {
            return PushOutcome::Offline;
        }
        let timeout = *self.push_timeout.lock();
        // A document already open here is reused without a request, so the change reaches this
        // device's editor before the file watcher's reload does.
        let document_id = match self.hold_open(edit.project_id, edit.path) {
            Some(id) => id,
            None => match self.open_as(edit.project_id, edit.path, Holder::Pusher).await {
                Ok(Some(opened)) => opened.document_id,
                Ok(None) => return PushOutcome::NoDocument,
                Err(e) => return PushOutcome::Failed(e),
            },
        };
        let _release = Release { collab: self, document_id: document_id.clone() };
        match self.wait_joined(&document_id, timeout).await {
            None => return PushOutcome::NotJoined,
            Some(false) => return PushOutcome::ViewOnly,
            Some(true) => {}
        }
        let update = match self.agent_update(&document_id, &edit) {
            Ok(update) => update,
            Err(outcome) => return outcome,
        };

        let origin = AgentOrigin { agent_id: edit.agent_id.to_string(), user_id: self.api.current_user_id().unwrap_or_default() };
        let update_id = format!("agent-{}", uuid::Uuid::new_v4());
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        self.acks.lock().insert(update_id.clone(), tx);
        let frame = json!({ "type": "doc.update", "document_id": document_id, "update": b64(&update), "update_id": update_id, "agent_id": edit.agent_id });
        if !self.transport.send(frame) {
            self.acks.lock().remove(&update_id);
            return PushOutcome::Offline;
        }
        let waited = tokio::time::timeout(timeout, &mut rx).await;
        let answer = match waited {
            Ok(answer) => answer.ok(),
            // Stopped waiting: a late answer is handled when it comes. Unless it came just now.
            Err(_) if self.wait_late(&update_id, &document_id, &update, &origin) => None,
            Err(_) => rx.try_recv().ok(),
        };
        match answer {
            Some(Ok(())) => {}
            Some(Err(message)) => return PushOutcome::Failed(message),
            None => {
                log::warn!("an agent's live edit was not confirmed within {timeout:?}");
                return PushOutcome::Failed("The server did not confirm the change in time.".into());
            }
        }
        self.apply_acknowledged(&document_id, &update, origin);
        PushOutcome::Shared
    }

    /// The push of `update_id` stops waiting: keeps it for a late answer (`true`), unless the
    /// answer already arrived (`false`: it is in the push's channel).
    fn wait_late(&self, update_id: &str, document_id: &str, update: &[u8], origin: &AgentOrigin) -> bool {
        // Under the acks lock, so `handle_message` finds the push in one of the two places.
        let mut acks = self.acks.lock();
        if acks.remove(update_id).is_none() {
            return false;
        }
        let mut late = self.late.lock();
        if late.len() >= MAX_LATE_PUSHES {
            late.pop_front();
        }
        late.push_back(LatePush { update_id: update_id.into(), document_id: document_id.into(), update: update.to_vec(), origin: origin.clone() });
        true
    }

    fn take_late(&self, update_id: &str) -> Option<LatePush> {
        let mut late = self.late.lock();
        let at = late.iter().position(|l| l.update_id == update_id)?;
        late.remove(at)
    }

    /// An agent's change the server acknowledged: into this device's copy, and to the editor
    /// holding the document (named as the agent's). A document no longer open here gets it
    /// from the server on its next join.
    fn apply_acknowledged(&self, document_id: &str, update: &[u8], origin: AgentOrigin) {
        let mut event = None;
        {
            let mut docs = self.docs.lock();
            if let Some(entry) = docs.get_mut(document_id) {
                if let Err(e) = apply_update(&entry.doc, update) {
                    log::warn!("applying an acknowledged agent edit locally failed: {e}");
                }
                self.schedule_persist(entry);
                if entry.users > 0 {
                    event = Some(CollabEvent::Remote { document_id: document_id.to_string(), update: b64(update), agent: Some(origin) });
                }
            }
        }
        if let Some(event) = event {
            (self.listener)(event);
        }
    }

    /// The shared project and file of a document open in an editor here.
    pub fn document_file(&self, document_id: &str) -> Option<(String, String)> {
        let docs = self.docs.lock();
        docs.get(document_id).filter(|e| e.users > 0).map(|e| (e.project_id.clone(), e.path.replace('\\', "/")))
    }

    /// "Use the file on disk for everyone": a person replaces the shared document's text with
    /// `text` (the file on this disk), as minimal edits made from this device (a person's change,
    /// untagged: never an agent's). The change is applied here, sent to the server like an
    /// edit typed in the editor (or on the next join when offline), and given to this device's
    /// editor, so every collaborator converges on that text.
    pub fn replace_text(&self, document_id: &str, text: &str) -> Result<DiskReplace, String> {
        let (update, edits) = {
            let mut docs = self.docs.lock();
            let entry = docs.get_mut(document_id).filter(|e| e.users > 0).ok_or("This shared document is not open.")?;
            if !entry.can_edit {
                return Err("You can only view this shared document.".into());
            }
            let current = {
                let shared = entry.doc.get_or_insert_text(TEXT_NAME);
                let txn = entry.doc.transact();
                shared.get_string(&txn)
            };
            // The shared text keeps its own line endings when only the disk's differ.
            let wanted = if !current.contains("\r\n") && text.contains("\r\n") { text.replace("\r\n", "\n") } else { text.to_string() };
            if current == wanted {
                return Ok(DiskReplace { edits: 0 });
            }
            let edits = textdiff::edits(&current, &wanted);
            let update = edits_update(&entry.doc, &current, &edits)?;
            if update.len() > MAX_PERSON_UPDATE_BYTES {
                return Err("The change is too large to share.".into());
            }
            apply_update(&entry.doc, &update)?;
            let now = {
                let shared = entry.doc.get_or_insert_text(TEXT_NAME);
                let txn = entry.doc.transact();
                shared.get_string(&txn)
            };
            if now != wanted {
                // Never leave a half-applied text: the next sync repairs this copy.
                log::warn!("a disk replace did not produce the disk text");
                return Err("The shared document could not be updated.".into());
            }
            self.schedule_persist(entry);
            if entry.joined {
                self.transport.send(json!({ "type": "doc.update", "document_id": document_id, "update": b64(&update) }));
            }
            (update, edits.len())
        };
        (self.listener)(CollabEvent::Remote { document_id: document_id.to_string(), update: b64(&update), agent: None });
        Ok(DiskReplace { edits })
    }

    /// Takes a pusher hold on a document of `project_id`/`path` already open here.
    fn hold_open(&self, project_id: &str, path: &str) -> Option<String> {
        let mut docs = self.docs.lock();
        let entry = docs.values_mut().find(|e| e.project_id == project_id && e.path.replace('\\', "/") == path)?;
        entry.pushers += 1;
        if !entry.joined {
            self.join(entry);
        }
        Some(entry.document_id.clone())
    }

    /// `Some(can_edit)` once the document is synced; `None` if it is refused or times out.
    async fn wait_joined(&self, document_id: &str, timeout: Duration) -> Option<bool> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.synced.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let docs = self.docs.lock();
                let entry = docs.get(document_id)?;
                if entry.joined {
                    return Some(entry.can_edit);
                }
                if entry.refused {
                    return None;
                }
            }
            tokio::time::timeout_at(deadline, notified).await.ok()?;
        }
    }

    /// The Yjs update that turns the document's text into the agent's, built on a scratch copy
    /// (with its own client id) so nothing changes here before the server accepts it.
    fn agent_update(&self, document_id: &str, edit: &AgentEdit<'_>) -> Result<Vec<u8>, PushOutcome> {
        let docs = self.docs.lock();
        let entry = docs.get(document_id).ok_or(PushOutcome::NotJoined)?;
        let current = {
            let text = entry.doc.get_or_insert_text(TEXT_NAME);
            let txn = entry.doc.transact();
            text.get_string(&txn)
        };
        if current == edit.after {
            return Err(PushOutcome::UpToDate);
        }
        let edits = textdiff::rebase(edit.before, edit.after, &current).map_err(|_| PushOutcome::Overlap)?;
        let update = edits_update(&entry.doc, &current, &edits).map_err(PushOutcome::Failed)?;
        drop(docs);
        if update.len() > MAX_AGENT_UPDATE_BYTES {
            return Err(PushOutcome::TooLarge);
        }
        Ok(update)
    }

    fn join(&self, entry: &Entry) {
        if !self.transport.is_live() {
            return;
        }
        self.transport.send(json!({ "type": "doc.join", "document_id": entry.document_id, "state_vector": b64(&encode_state_vector(&entry.doc)) }));
    }

    fn schedule_persist(&self, entry: &mut Entry) {
        if entry.persist_scheduled {
            return;
        }
        entry.persist_scheduled = true;
        let me = self.me.clone();
        let id = entry.document_id.clone();
        tasks::spawn(async move {
            tokio::time::sleep(PERSIST_DEBOUNCE).await;
            let Some(this) = me.upgrade() else { return };
            let mut docs = this.docs.lock();
            if let Some(entry) = docs.get_mut(&id) {
                this.persist_now(entry);
            }
        });
    }

    fn persist_now(&self, entry: &mut Entry) {
        entry.persist_scheduled = false;
        let state = encode_state(&entry.doc, None);
        let result = self.db.db().with(|c| {
            c.execute(
                "INSERT INTO collab_docs (document_id, project_id, path, state, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
                params![entry.document_id, entry.project_id, entry.path, state, now_ms()],
            )
        });
        if let Err(e) = result {
            log::error!("saving a shared document failed: {e}");
        }
    }
}

/// What "Use the file on disk for everyone" changed (`edits == 0`: the shared text already
/// was the disk's).
#[derive(Debug, Clone, PartialEq)]
pub struct DiskReplace {
    pub edits: usize,
}

/// Largest update a person's disk replace sends (the renderer's own updates are capped at
/// 1.5 MB base64 by `collab:update`).
pub const MAX_PERSON_UPDATE_BYTES: usize = 1024 * 1024;

/// The Yjs update that applies `edits` (minimal edits from `current`) to `doc`'s text, built on
/// a scratch copy with its own client id, so `doc` itself does not change here.
fn edits_update(doc: &Doc, current: &str, edits: &[textdiff::Edit]) -> Result<Vec<u8>, String> {
    let scratch = Doc::with_options(Options::default());
    apply_update(&scratch, &encode_state(doc, None))?;
    let before = scratch.transact().state_vector();
    let text = scratch.get_or_insert_text(TEXT_NAME);
    {
        let mut txn = scratch.transact_mut();
        for e in edits.iter().rev() {
            if e.end > e.start {
                text.remove_range(&mut txn, e.start as u32, (e.end - e.start) as u32);
            }
            if !e.text.is_empty() {
                text.insert(&mut txn, e.start as u32, &e.text);
            }
        }
    }
    let result = text.get_string(&scratch.transact());
    if result != textdiff::apply(current, edits) {
        return Err("The change could not be mapped onto the shared document.".into());
    }
    Ok(scratch.transact().encode_state_as_update_v1(&before))
}

/// Releases a pusher's hold on a document when the push ends (also when it is cancelled).
struct Release<'a> {
    collab: &'a Collab,
    document_id: String,
}

impl Drop for Release<'_> {
    fn drop(&mut self) {
        self.collab.release(&self.document_id, Holder::Pusher);
    }
}

#[async_trait]
impl AgentDocs for Collab {
    async fn push_agent_edit(&self, edit: AgentEdit<'_>) -> PushOutcome {
        Collab::push_agent_edit(self, edit).await
    }
}
